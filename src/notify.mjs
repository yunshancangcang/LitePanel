import { randomBytes } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { PanelError } from './errors.mjs';

// 受限外部通知：仅允许 Webhook（https；仅本机回环允许 http）、Telegram 固定 API、SMTP（远端强制 TLS/STARTTLS）。
// 固定消息模板，不转发任意请求体；失败按指数退避重试，同一事件去重，状态与历史落盘。
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const TG_TOKEN_RE = /^[0-9]{5,20}:[A-Za-z0-9_-]{20,100}$/;
const TG_CHAT_RE = /^(@[A-Za-z0-9_]{5,32}|-?\d{1,20})$/;
const DEFAULT_TIMEOUT_MS = 8000;

function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host || '').toLowerCase());
}

export function notificationConfigError(cfg = {}) {
  if (!cfg || typeof cfg !== 'object') return '通知设置无效';
  if (cfg.channel === 'webhook') {
    if (!cfg.webhookUrl) return '未配置 Webhook 地址';
    let url;
    try {
      url = new URL(cfg.webhookUrl);
    } catch {
      return 'Webhook 地址无效';
    }
    if (url.username || url.password) return 'Webhook 地址不能包含账号密码';
    if (url.protocol === 'https:') return '';
    if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return '';
    return 'Webhook 地址必须使用 https（仅本机回环允许 http）';
  }
  if (cfg.channel === 'telegram') {
    if (!TG_TOKEN_RE.test(String(cfg.telegramToken || ''))) return 'Telegram Bot Token 缺失或格式无效';
    if (!TG_CHAT_RE.test(String(cfg.telegramChatId || ''))) return 'Telegram Chat ID 缺失或格式无效';
    return '';
  }
  if (cfg.channel === 'email') {
    if (!HOST_RE.test(String(cfg.smtpHost || '')) || !Number.isInteger(cfg.smtpPort) || cfg.smtpPort < 1 || cfg.smtpPort > 65535) {
      return 'SMTP 主机或端口未配置';
    }
    if (!EMAIL_RE.test(String(cfg.smtpFrom || ''))) return '发件人邮箱缺失或格式无效';
    if (!EMAIL_RE.test(String(cfg.smtpTo || ''))) return '收件人邮箱缺失或格式无效';
    if (cfg.smtpUser && !cfg.smtpPass) return '已填写 SMTP 用户名但缺少密码';
    if (String(cfg.smtpUser || '').includes('\0') || String(cfg.smtpPass || '').includes('\0')) return 'SMTP 凭据包含非法字符';
    return '';
  }
  return '通知通道只能是 webhook、telegram 或 email';
}

export function eventText(event = {}) {
  const label = event.level === 'resolved' ? '【恢复】' : event.level === 'reminder' ? '【持续】' : '【告警】';
  return `LitePanel ${label}${String(event.message || `${event.metric || ''} ${event.value ?? ''}`).slice(0, 300)}`;
}

function scrub(text, cfg = {}) {
  let value = String(text ?? '');
  for (const secret of [cfg.telegramToken, cfg.smtpPass, cfg.webhookUrl]) {
    if (typeof secret === 'string' && secret.length >= 4) value = value.split(secret).join('***');
  }
  return value
    .replace(/\/bot[^/\s]+/g, '/bot***')
    .replace(/((?:password|passwd|secret|token|authorization)\s*[=:]\s*)[^\s,;&]+/gi, '$1***')
    .slice(0, 300);
}

async function postJson(json, cfg, url, body, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (typeof json !== 'function') throw new Error('当前运行环境不支持 fetch，无法发送通知');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const response = await json(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'LitePanel-Notifier' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: controller.signal,
    });
    let text = '';
    try {
      text = (await response.text()).slice(0, 300);
    } catch {
      text = '';
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}${text ? `：${scrub(text, cfg)}` : ''}`);
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error('发送超时');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function encodeHeaderWord(text) {
  return `=?UTF-8?B?${Buffer.from(String(text), 'utf8').toString('base64')}?=`;
}

function buildMail({ from, to, subject, text }) {
  const body = Buffer.from(String(text), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n').replace(/\r\n$/, '');
  return [
    `From: <${from}>`,
    `To: <${to}>`,
    `Subject: ${encodeHeaderWord(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ].join('\r\n');
}

// 最小 SMTP 客户端：隐式 TLS 或 STARTTLS（远端不允许明文），AUTH PLAIN，固定邮件模板。
function sendSmtp(cfg, { subject, text, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const host = cfg.smtpHost;
    const port = cfg.smtpPort;
    const loopback = isLoopbackHost(host);
    let socket = null;
    let listeners = null;
    let buffer = '';
    let multiText = '';
    let waiter = null;
    let replies = [];
    let finished = false;

    const timer = setTimeout(() => fail(new Error('SMTP 超时')), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    function fail(error) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const pending = waiter;
      waiter = null;
      try {
        socket?.destroy();
      } catch { /* 忽略 */ }
      if (pending) pending.reject(error);
      reject(error);
    }

    function succeed() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        socket?.end();
      } catch { /* 忽略 */ }
      resolve();
    }

    function detach() {
      if (!listeners) return;
      const { sock, onData, onError, onClose } = listeners;
      sock.removeListener('data', onData);
      sock.removeListener('error', onError);
      sock.removeListener('close', onClose);
      listeners = null;
    }

    function attach(sock) {
      detach();
      socket = sock;
      buffer = '';
      multiText = '';
      replies = [];
      const onData = (chunk) => {
        if (finished) return;
        buffer += chunk.toString('utf8');
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const rawLine = buffer.slice(0, index).replace(/\r$/, '');
          buffer = buffer.slice(index + 1);
          if (!rawLine) continue;
          if (rawLine.length >= 4 && rawLine[3] === '-') {
            multiText += `${rawLine.slice(4)}\n`;
            continue;
          }
          const reply = { code: Number(rawLine.slice(0, 3)), text: (multiText + rawLine.slice(4)).replace(/\n$/, '') };
          multiText = '';
          const current = waiter;
          waiter = null;
          if (current) current.resolve(reply);
          else replies.push(reply);
        }
      };
      const onError = (error) => fail(new Error(`SMTP 连接错误（${error.code || error.message}）`));
      const onClose = () => { if (!finished) fail(new Error('SMTP 连接意外关闭')); };
      sock.on('data', onData);
      sock.on('error', onError);
      sock.on('close', onClose);
      listeners = { sock, onData, onError, onClose };
    }

    function waitReply() {
      if (finished) return Promise.reject(new Error('SMTP 连接已结束'));
      if (replies.length) return Promise.resolve(replies.shift());
      return new Promise((resolveReply, rejectReply) => {
        waiter = { resolve: resolveReply, reject: rejectReply };
      });
    }

    function command(line) {
      const pending = waitReply();
      try {
        socket.write(`${line}\r\n`);
      } catch (error) {
        fail(new Error(`SMTP 写入失败（${error.code || error.message}）`));
      }
      return pending;
    }

    function expect(reply, codes) {
      const allowed = Array.isArray(codes) ? codes : [codes];
      if (!allowed.includes(reply.code)) throw new Error(`SMTP 响应异常（${reply.code}）`);
      return reply;
    }

    async function run() {
      const isTls = Boolean(cfg.smtpSecure);
      const servername = net.isIP(host) || host.toLowerCase() === 'localhost' ? undefined : host;
      const initial = isTls
        ? tls.connect({ host, port, servername, rejectUnauthorized: true })
        : net.connect({ host, port });
      attach(initial);
      if (isTls) {
        await new Promise((resolveSecure, rejectSecure) => {
          initial.once('secureConnect', resolveSecure);
          initial.once('error', (error) => rejectSecure(new Error(`SMTP TLS 握手失败（${error.code || error.message}）`)));
        });
      }
      expect(await waitReply(), 220);

      async function ehlo() {
        const reply = expect(await command('EHLO litepanel.local'), 250);
        return String(reply.text || '').toUpperCase();
      }

      let caps = await ehlo();
      if (!isTls) {
        if (caps.includes('STARTTLS')) {
          expect(await command('STARTTLS'), 220);
          detach();
          const secured = tls.connect({ socket, servername, rejectUnauthorized: true });
          attach(secured);
          await new Promise((resolveSecure, rejectSecure) => {
            secured.once('secureConnect', resolveSecure);
            secured.once('error', (error) => rejectSecure(new Error(`SMTP STARTTLS 失败（${error.code || error.message}）`)));
          });
          caps = await ehlo();
        } else if (!loopback) {
          throw new Error('SMTP 服务器不支持 STARTTLS，已拒绝明文发送（仅本机回环中继允许明文）');
        }
      }

      if (cfg.smtpUser) {
        const token = Buffer.from(`\0${cfg.smtpUser}\0${cfg.smtpPass}`, 'utf8').toString('base64');
        expect(await command(`AUTH PLAIN ${token}`), 235);
      }
      expect(await command(`MAIL FROM:<${cfg.smtpFrom}>`), 250);
      expect(await command(`RCPT TO:<${cfg.smtpTo}>`), [250, 251]);
      expect(await command('DATA'), 354);
      const mail = buildMail({ from: cfg.smtpFrom, to: cfg.smtpTo, subject, text }).replace(/\r\n\./g, '\r\n..');
      const dataReply = waitReply();
      socket.write(`${mail}\r\n.\r\n`);
      expect(await dataReply, 250);
      // 已收到 250 投递确认；QUIT 仅尽力而为，服务器立即断开也不影响结果。
      try {
        socket.write('QUIT\r\n');
      } catch { /* 忽略 */ }
      succeed();
    }

    run().catch((error) => fail(error));
  });
}

async function send(cfg, event, { test = false, json } = {}) {
  const text = eventText(event);
  if (cfg.channel === 'webhook') {
    await postJson(json, cfg, cfg.webhookUrl, {
      source: 'litepanel',
      test,
      text,
      event: {
        level: event.level,
        metric: event.metric,
        value: Number.isFinite(Number(event.value)) ? Number(event.value) : null,
        threshold: Number.isFinite(Number(event.threshold)) ? Number(event.threshold) : null,
        message: String(event.message || '').slice(0, 300),
        time: Number.isFinite(Number(event.time)) ? new Date(Number(event.time)).toISOString() : String(event.time || ''),
      },
    });
    return;
  }
  if (cfg.channel === 'telegram') {
    const url = `https://api.telegram.org/bot${cfg.telegramToken}/sendMessage`;
    await postJson(json, cfg, url, { chat_id: cfg.telegramChatId, text, disable_web_page_preview: true });
    return;
  }
  if (cfg.channel === 'email') {
    await sendSmtp(cfg, { subject: test ? 'LitePanel 测试通知' : `LitePanel ${event.level === 'resolved' ? '恢复' : '告警'}通知`, text });
    return;
  }
  throw new Error('不支持的通知通道');
}

export function createNotifier({
  settings, now = Date.now, stateFile = '', fetchImpl, logger, maxAttempts = 5, historyLimit = 50,
} = {}) {
  if (!settings) throw new Error('通知模块缺少设置');
  const json = fetchImpl || globalThis.fetch;
  const maxTries = Math.max(1, Math.trunc(Number(maxAttempts) || 5));
  let state = { deliveries: {}, history: [] };
  const busy = new Set();
  let saveQueue = Promise.resolve();
  let ticking = false;
  let timer = null;

  function pushHistory(entry) {
    state.history.unshift({ ...entry, time: Number.isFinite(entry.time) ? entry.time : now() });
    if (state.history.length > historyLimit) state.history.length = historyLimit;
  }

  function serialize() {
    return `${JSON.stringify({ version: 1, deliveries: state.deliveries, history: state.history }, null, 2)}\n`;
  }

  function scheduleSave() {
    if (!stateFile) return;
    const text = serialize();
    saveQueue = saveQueue.then(async () => {
      const temp = `${stateFile}.tmp-${randomBytes(4).toString('hex')}`;
      try {
        await writeFile(temp, text, { encoding: 'utf8', mode: 0o600 });
        await rename(temp, stateFile);
      } catch (error) {
        await unlink(temp).catch(() => {});
        logger?.error?.('[notify] 保存通知状态失败：', error.code || error.message);
      }
    });
  }

  function pruneDeliveries() {
    const keys = Object.keys(state.deliveries);
    if (keys.length <= 200) return;
    keys.sort((a, b) => (state.deliveries[a]?.createdAt || 0) - (state.deliveries[b]?.createdAt || 0));
    for (const key of keys.slice(0, keys.length - 200)) {
      const record = state.deliveries[key];
      if (record && record.status !== 'retrying' && !busy.has(key)) delete state.deliveries[key];
    }
  }

  async function init() {
    if (!stateFile) return api;
    try {
      const loaded = JSON.parse(await readFile(stateFile, 'utf8'));
      if (loaded && typeof loaded === 'object') {
        const deliveries = {};
        for (const [key, record] of Object.entries(loaded.deliveries && typeof loaded.deliveries === 'object' ? loaded.deliveries : {})) {
          if (!record || typeof record !== 'object' || !record.event) continue;
          deliveries[key] = {
            key,
            event: record.event,
            channel: String(record.channel || ''),
            status: ['sent', 'failed', 'retrying', 'pending'].includes(record.status) ? record.status : 'failed',
            attempts: Number.isFinite(record.attempts) ? record.attempts : 0,
            nextAt: Number.isFinite(record.nextAt) ? record.nextAt : null,
            createdAt: Number.isFinite(record.createdAt) ? record.createdAt : now(),
            lastAt: Number.isFinite(record.lastAt) ? record.lastAt : null,
            lastError: typeof record.lastError === 'string' ? record.lastError.slice(0, 300) : '',
          };
        }
        state = {
          deliveries,
          history: (Array.isArray(loaded.history) ? loaded.history : []).filter((item) => item && typeof item === 'object' && Number.isFinite(item.time)).slice(0, historyLimit),
        };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') logger?.error?.('[notify] 通知状态文件损坏，已重置：', error.message);
    }
    return api;
  }

  function normalizeEvent(event = {}) {
    return {
      level: ['fired', 'reminder', 'resolved'].includes(event.level) ? event.level : 'fired',
      metric: String(event.metric || 'unknown').slice(0, 40),
      value: Number.isFinite(Number(event.value)) ? Number(event.value) : null,
      threshold: Number.isFinite(Number(event.threshold)) ? Number(event.threshold) : null,
      message: String(event.message || '').slice(0, 300),
      time: Number.isFinite(Number(event.time)) ? Number(event.time) : now(),
    };
  }

  async function attempt(key) {
    const delivery = state.deliveries[key];
    if (!delivery || delivery.status === 'sent' || delivery.status === 'failed' || busy.has(key)) {
      return { skipped: 'in-progress' };
    }
    const cfg = settings.get().notifications || {};
    const configError = notificationConfigError(cfg);
    busy.add(key);
    delivery.attempts += 1;
    delivery.lastAt = now();
    try {
      if (configError) throw new Error(configError);
      await send(cfg, delivery.event, { json });
      delivery.status = 'sent';
      delivery.nextAt = null;
      delivery.lastError = '';
      pushHistory({ time: now(), level: delivery.event.level, metric: delivery.event.metric, channel: delivery.channel, ok: true, message: `已发送（第 ${delivery.attempts} 次尝试）`, attempts: delivery.attempts });
      return { ok: true, attempts: delivery.attempts };
    } catch (error) {
      const message = scrub(error?.message || error, cfg);
      delivery.lastError = message;
      if (delivery.attempts >= maxTries) {
        delivery.status = 'failed';
        delivery.nextAt = null;
        pushHistory({ time: now(), level: delivery.event.level, metric: delivery.event.metric, channel: delivery.channel, ok: false, message: `发送失败（已重试 ${delivery.attempts} 次）：${message}`, attempts: delivery.attempts });
      } else {
        const baseMs = Math.max(1, Number(cfg.retryBaseSeconds) || 30) * 1000;
        const delay = Math.min(baseMs * 2 ** (delivery.attempts - 1), 3600_000);
        delivery.status = 'retrying';
        delivery.nextAt = now() + delay;
        pushHistory({ time: now(), level: delivery.event.level, metric: delivery.event.metric, channel: delivery.channel, ok: false, message: `发送失败（第 ${delivery.attempts} 次，${Math.round(delay / 1000)} 秒后重试）：${message}`, attempts: delivery.attempts });
      }
      return { ok: false, error: message, status: delivery.status, attempts: delivery.attempts, nextAt: delivery.nextAt };
    } finally {
      busy.delete(key);
      scheduleSave();
    }
  }

  async function notify(event, meta = {}) {
    const cfg = settings.get().notifications || {};
    if (!cfg.enabled) return { skipped: 'disabled' };
    if (meta && meta.muted) return { skipped: 'muted' };
    if (event?.level === 'resolved' && meta && meta.resumeNotify === false) return { skipped: 'resume-disabled' };
    const configError = notificationConfigError(cfg);
    if (configError) {
      pushHistory({ time: now(), level: event?.level || 'fired', metric: event?.metric || 'unknown', channel: cfg.channel || '', ok: false, message: configError });
      scheduleSave();
      return { skipped: 'unconfigured', error: configError };
    }
    const normalized = normalizeEvent(event);
    const key = `${normalized.metric}|${normalized.level}|${normalized.time}`;
    if (state.deliveries[key]) return { deduped: true };
    state.deliveries[key] = {
      key,
      event: normalized,
      channel: cfg.channel,
      status: 'pending',
      attempts: 0,
      nextAt: now(),
      createdAt: now(),
      lastAt: null,
      lastError: '',
    };
    pruneDeliveries();
    scheduleSave();
    return await attempt(key);
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const due = Object.values(state.deliveries)
        .filter((item) => item.status === 'retrying' && Number.isFinite(item.nextAt) && item.nextAt <= now())
        .map((item) => item.key);
      for (const key of due) await attempt(key);
    } finally {
      ticking = false;
    }
  }

  async function test() {
    const cfg = settings.get().notifications || {};
    const configError = notificationConfigError(cfg);
    if (configError) throw new PanelError(400, `通知通道配置不完整：${configError}`);
    const event = { time: now(), level: 'fired', metric: 'test', value: 0, threshold: 0, message: 'LitePanel 测试通知：通知通道配置有效' };
    try {
      await send(cfg, event, { test: true, json });
    } catch (error) {
      const message = scrub(error?.message || error, cfg);
      pushHistory({ time: now(), level: 'test', metric: 'test', channel: cfg.channel, ok: false, message: `测试发送失败：${message}` });
      scheduleSave();
      throw new PanelError(502, `测试通知发送失败：${message}`);
    }
    pushHistory({ time: now(), level: 'test', metric: 'test', channel: cfg.channel, ok: true, message: '测试通知已发送' });
    scheduleSave();
    return { ok: true, channel: cfg.channel, message: `测试通知已通过 ${cfg.channel} 发送` };
  }

  function describeConfig(cfg) {
    let target = '';
    if (cfg.channel === 'webhook') {
      try {
        const url = new URL(cfg.webhookUrl);
        target = `${url.protocol}//${url.host}`;
      } catch {
        target = '';
      }
    } else if (cfg.channel === 'telegram') {
      target = cfg.telegramChatId ? `Telegram 会话 ${cfg.telegramChatId}` : '';
    } else if (cfg.channel === 'email') {
      target = cfg.smtpHost ? `${cfg.smtpHost}:${cfg.smtpPort}` : '';
    }
    return {
      enabled: Boolean(cfg.enabled),
      channel: cfg.channel || 'webhook',
      target,
      configError: notificationConfigError(cfg),
      retryBaseSeconds: Number(cfg.retryBaseSeconds) || 30,
      maxAttempts: maxTries,
    };
  }

  function summary() {
    const cfg = settings.get().notifications || {};
    const deliveries = Object.values(state.deliveries);
    return {
      ...describeConfig(cfg),
      retrying: deliveries.filter((item) => item.status === 'retrying').length,
      failed: deliveries.filter((item) => item.status === 'failed').length,
      sent: deliveries.filter((item) => item.status === 'sent').length,
      history: state.history.slice(0, 20).map((item) => ({ ...item, time: new Date(item.time).toISOString() })),
    };
  }

  function start({ intervalMs = 5000 } = {}) {
    if (timer) return;
    timer = setInterval(() => { tick().catch((error) => logger?.error?.('[notify] 重试任务异常：', error.message)); }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function flush() {
    return saveQueue;
  }

  const api = { init, notify, tick, test, summary, start, stop, flush, close: stop };
  return api;
}
