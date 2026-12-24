import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { startPanel, tempDir, makeFakeRunner, ROOT } from './helpers.mjs';
import { loadConfig } from '../src/config.mjs';
import { createSettings, defaultSettings, redactSettings, validateSettingsPatch } from '../src/settings.mjs';
import { createAlerts } from '../src/alerts.mjs';
import { createNotifier } from '../src/notify.mjs';
import { createReport } from '../src/report.mjs';
import { createBackupScheduler } from '../src/backup.mjs';
import { parseBackupKey, encryptBackup, decryptBackup, isEncryptedArchive, keyFingerprint } from '../src/backupcrypto.mjs';

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

async function waitFor(check, { timeout = 2000, interval = 25 } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  return false;
}

test('备份加密：AES-256-GCM 往返、密钥格式、调包/篡改/缺密钥拒绝', () => {
  const key = randomBytes(32);
  assert.deepEqual(parseBackupKey(key.toString('hex')), key);
  assert.deepEqual(parseBackupKey(`${key.toString('hex')}\n`), key);
  assert.deepEqual(parseBackupKey(key.toString('base64')), key);
  assert.throws(() => parseBackupKey('too-short'), /密钥/);
  assert.equal(keyFingerprint(key).length, 16);

  const plain = Buffer.from('hello backup payload '.repeat(50), 'utf8');
  const envelope = encryptBackup('bk-1', plain, key);
  assert.equal(envelope.alg, 'aes-256-gcm');
  assert.equal(isEncryptedArchive(envelope.data), true);
  assert.equal(envelope.data.includes(Buffer.from('hello backup')), false, '密文不应包含明文');
  assert.deepEqual(decryptBackup('bk-1', envelope.data, key), plain);

  // 缺少密钥 → 409 BACKUP_KEY_REQUIRED
  assert.throws(() => decryptBackup('bk-1', envelope.data, null), (error) => error.status === 409 && error.code === 'BACKUP_KEY_REQUIRED');
  // 换备份编号（AAD 不匹配）→ 解密失败
  assert.throws(() => decryptBackup('bk-2', envelope.data, key), (error) => error.status === 400 && error.code === 'BACKUP_DECRYPT_FAILED');
  // 篡改密文 → 解密失败
  const tampered = Buffer.from(envelope.data);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decryptBackup('bk-1', tampered, key), (error) => error.status === 400 && error.code === 'BACKUP_DECRYPT_FAILED');
  // 换密钥 → 解密失败
  assert.throws(() => decryptBackup('bk-1', envelope.data, randomBytes(32)), (error) => error.code === 'BACKUP_DECRYPT_FAILED');
});

test('设置扩展：通知/计划/告警新字段校验、脱敏与配置目录保护', async (t) => {
  const current = defaultSettings();
  // 通知通道校验
  assert.throws(() => validateSettingsPatch(current, { notifications: { webhookUrl: 'http://example.com/hook' } }), /https/);
  assert.throws(() => validateSettingsPatch(current, { notifications: { webhookUrl: 'https://user:pass@example.com/hook' } }), /账号密码/);
  const okWebhook = validateSettingsPatch(current, { notifications: { enabled: true, webhookUrl: 'https://example.com/hook' } });
  assert.equal(okWebhook.notifications.webhookUrl, 'https://example.com/hook');
  assert.equal(validateSettingsPatch(current, { notifications: { webhookUrl: 'http://127.0.0.1:9000/hook' } }).notifications.webhookUrl, 'http://127.0.0.1:9000/hook');
  assert.throws(() => validateSettingsPatch(current, { notifications: { channel: 'sms' } }), /通道/);
  assert.throws(() => validateSettingsPatch(current, { notifications: { telegramToken: 'bad token' } }), /Token/);
  assert.equal(validateSettingsPatch(current, { notifications: { telegramToken: '123456789:ABCDEFGHIJKLMNOPQRSTUVWX', telegramChatId: '-100123' } }).notifications.telegramChatId, '-100123');
  assert.throws(() => validateSettingsPatch(current, { notifications: { smtpHost: 'bad host!' } }), /SMTP 主机/);
  assert.throws(() => validateSettingsPatch(current, { notifications: { smtpFrom: 'not-an-email' } }), /发件人/);
  assert.throws(() => validateSettingsPatch(current, { notifications: { smtpTo: 'bad' } }), /收件人/);
  assert.throws(() => validateSettingsPatch(current, { notifications: { smtpPort: 70000 } }), /SMTP 端口/);

  // 定时计划加密/异地
  const sched = validateSettingsPatch(current, { backupSchedule: { encrypt: true, remote: true, remoteRetention: 5 } });
  assert.equal(sched.backupSchedule.encrypt, true);
  assert.equal(sched.backupSchedule.remote, true);
  assert.equal(sched.backupSchedule.remoteRetention, 5);
  assert.throws(() => validateSettingsPatch(current, { backupSchedule: { remoteRetention: 31 } }), /异地保留份数/);
  assert.throws(() => validateSettingsPatch(current, { backupSchedule: { encrypt: 'yes' } }), /布尔/);

  // 告警持续/恢复/静默
  assert.throws(() => validateSettingsPatch(current, { alerts: { sustainSeconds: 3601 } }), /持续时长/);
  assert.throws(() => validateSettingsPatch(current, { alerts: { resumeNotify: 'yes' } }), /恢复通知/);
  assert.throws(() => validateSettingsPatch(current, { alerts: { muteUntil: 'not-a-date' } }), /ISO/);
  const muted = validateSettingsPatch(current, { alerts: { sustainSeconds: 30, resumeNotify: false, muteUntil: '2026-12-19T00:00:00Z' } });
  assert.equal(muted.alerts.muteUntil, '2026-12-19T00:00:00.000Z');
  assert.equal(muted.alerts.resumeNotify, false);
  assert.equal(validateSettingsPatch(current, { alerts: { muteUntil: '' } }).alerts.muteUntil, '');

  // 脱敏：凭据不回显，仅标记已配置
  const full = validateSettingsPatch(current, {
    notifications: {
      enabled: true, webhookUrl: 'https://example.com/hook', telegramToken: '123456789:ABCDEFGHIJKLMNOPQRSTUVWX',
      smtpPass: 'super-secret-pass',
    },
  });
  const redacted = redactSettings(full);
  assert.equal(redacted.notifications.webhookUrl, '');
  assert.equal(redacted.notifications.telegramToken, '');
  assert.equal(redacted.notifications.smtpPass, '');
  assert.deepEqual(redacted.notifications.secretsSet, { webhookUrl: true, telegramToken: true, smtpPass: true });
  assert.equal(full.notifications.webhookUrl, 'https://example.com/hook', '脱敏不应修改原对象');
  assert.equal(JSON.stringify(redacted).includes('super-secret-pass'), false);

  // 持久化：重新加载后保留新字段
  const dir = await tempDir('lp3-settings-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await createSettings({ file: path.join(dir, 'settings.json') });
  await store.update({ notifications: { channel: 'email', smtpHost: 'smtp.example.com', smtpTo: 'admin@example.com' }, backupSchedule: { encrypt: true } });
  const reloaded = await createSettings({ file: path.join(dir, 'settings.json') });
  assert.equal(reloaded.get().notifications.smtpHost, 'smtp.example.com');
  assert.equal(reloaded.get().backupSchedule.encrypt, true);

  // 配置保护：缺密钥/异地目录约束
  const dataDir = await tempDir('lp3-config-');
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await assert.rejects(() => loadConfig({ rootDir: ROOT, env: { PANEL_DATA_DIR: dataDir, PANEL_BACKUP_REMOTE_DIR: path.join(dataDir, 'not-mounted') } }), /PANEL_BACKUP_REMOTE_DIR/);
  await assert.rejects(() => loadConfig({ rootDir: ROOT, env: { PANEL_DATA_DIR: dataDir, PANEL_BACKUP_KEY_FILE: path.join(dataDir, 'files', 'key.txt') } }), /PANEL_BACKUP_KEY_FILE/);
});

test('告警模块：持续时长、状态落盘重启恢复、静默与恢复通知', async (t) => {
  const dir = await tempDir('lp3-alerts-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'alerts-state.json');
  const current = defaultSettings();
  const settings = { get: () => structuredClone(current) };
  let clock = Date.parse('2026-12-18T08:00:00Z');
  const now = () => clock;
  const high = { cpu: { usage: 95 }, memory: { usage: 10 }, disk: { usage: 10 } };
  const low = { cpu: { usage: 5 }, memory: { usage: 10 }, disk: { usage: 10 } };
  const events = [];
  const onEvent = (event, meta) => events.push({ event, meta });

  current.alerts.sustainSeconds = 120;
  const first = createAlerts({ settings, now, stateFile, onEvent });
  await first.init();
  first.evaluate(high);
  let summary = first.summary();
  assert.equal(summary.active.length, 0, '持续时长未到不应触发');
  assert.equal(summary.pending.length, 1);
  assert.equal(summary.pending[0].metric, 'cpu');
  assert.equal(summary.rules.sustainSeconds, 120);

  // 重启：待定状态从状态文件恢复
  await first.flush();
  const second = createAlerts({ settings, now, stateFile, onEvent });
  await second.init();
  assert.equal(second.summary().pending.length, 1, '重启后应恢复待定告警');
  assert.equal(second.summary().pending[0].metric, 'cpu');

  clock += 60_000;
  second.evaluate(high);
  assert.equal(second.summary().active.length, 0, '未满 120 秒继续等待');
  clock += 61_000;
  second.evaluate(high);
  summary = second.summary();
  assert.equal(summary.active.length, 1, '满足持续时长后触发');
  assert.equal(summary.pending.length, 0);
  assert.equal(summary.history[0].level, 'fired');
  assert.equal(summary.history[0].muted, false);
  assert.equal(events.at(-1).meta.transition, true);
  assert.equal(events.at(-1).meta.muted, false);

  // 静默期：仍记录历史与活动告警，但事件标记 muted
  current.alerts.muteUntil = new Date(clock + 3600_000).toISOString();
  current.alerts.cooldownMinutes = 1;
  summary = second.summary();
  assert.equal(summary.muted, true);
  clock += 61_000;
  second.evaluate(high);
  summary = second.summary();
  assert.equal(summary.history[0].level, 'reminder');
  assert.equal(summary.history[0].muted, true);
  assert.equal(events.at(-1).meta.muted, true);

  // 恢复：resumeNotify=false 时事件元数据标记不外发；状态落盘
  current.alerts.resumeNotify = false;
  second.evaluate(low);
  summary = second.summary();
  assert.equal(summary.active.length, 0);
  assert.equal(summary.history[0].level, 'resolved');
  assert.equal(events.at(-1).meta.resumeNotify, false);
  await second.flush();
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(Array.isArray(saved.history), true);
  assert.equal(saved.history.length >= 3, true);
});

test('通知模块：Webhook 指数退避去重、静默/恢复跳过、Telegram 固定 API、SMTP 本地投递与测试发送', async (t) => {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({ url: req.url, body });
      const alwaysFail = req.url === '/fail';
      const fail = alwaysFail || (req.url === '/flaky' && received.filter((item) => item.url === '/flaky').length === 1);
      res.writeHead(fail ? 500 : 200, { 'content-type': 'application/json' });
      res.end(fail ? '{"ok":false}' : '{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const httpPort = server.address().port;

  // 本地模拟 SMTP（仅回环明文，支持 AUTH PLAIN）
  const mails = [];
  const sockets = new Set();
  const smtp = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = '';
    let inData = false;
    let authed = '';
    socket.write('220 mock.local ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      while (true) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) break;
          mails.push({ authed, data: buffer.slice(0, end) });
          buffer = buffer.slice(end + 5);
          inData = false;
          socket.write('250 OK queued\r\n');
          continue;
        }
        const index = buffer.indexOf('\r\n');
        if (index < 0) break;
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO')) socket.write('250-mock.local\r\n250 AUTH PLAIN\r\n');
        else if (upper.startsWith('AUTH PLAIN ')) { authed = line.slice('AUTH PLAIN '.length); socket.write('235 authenticated\r\n'); }
        else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) socket.write('250 OK\r\n');
        else if (upper === 'DATA') { inData = true; socket.write('354 go ahead\r\n'); }
        else if (upper === 'QUIT') { socket.write('221 bye\r\n'); socket.end(); }
        else socket.write('250 OK\r\n');
      }
    });
  });
  await new Promise((resolve) => smtp.listen(0, '127.0.0.1', resolve));
  const smtpPort = smtp.address().port;

  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => smtp.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  });

  const dir = await tempDir('lp3-notify-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const current = defaultSettings();
  const settings = { get: () => structuredClone(current) };
  let clock = Date.parse('2026-12-18T08:00:00Z');
  const now = () => clock;
  const logger = { error() {} };
  const notifier = createNotifier({ settings, now, stateFile: path.join(dir, 'notify-state.json'), logger, maxAttempts: 3 });
  await notifier.init();
  current.notifications = { ...current.notifications, enabled: true, channel: 'webhook', webhookUrl: `http://127.0.0.1:${httpPort}/flaky`, retryBaseSeconds: 10 };

  const fired = { time: clock, level: 'fired', metric: 'cpu', value: 95, threshold: 80, message: 'CPU 使用率达到 95%，超过阈值 80%' };
  const first = await notifier.notify(fired, { muted: false, resumeNotify: true });
  assert.equal(first.status, 'retrying');
  assert.equal(first.attempts, 1);
  assert.equal(first.nextAt, clock + 10_000);
  assert.equal(received.length, 1);
  assert.equal(JSON.parse(received[0].body).source, 'litepanel');
  assert.equal(JSON.parse(received[0].body).event.metric, 'cpu');

  // 同一事件去重
  const dedup = await notifier.notify(fired, {});
  assert.equal(dedup.deduped, true);
  assert.equal(received.length, 1);

  // 静默与关闭恢复通知的事件不发送
  assert.equal((await notifier.notify({ ...fired, time: clock + 1 }, { muted: true })).skipped, 'muted');
  assert.equal((await notifier.notify({ ...fired, time: clock + 2, level: 'resolved' }, { resumeNotify: false })).skipped, 'resume-disabled');
  assert.equal(received.length, 1);

  // 未到时间不重试；到时间后第二次成功
  clock += 9_000;
  await notifier.tick();
  assert.equal(received.length, 1);
  clock += 1_000;
  await notifier.tick();
  assert.equal(received.length, 2);
  let summary = notifier.summary();
  assert.equal(summary.sent, 1);
  assert.equal(summary.retrying, 0);
  assert.equal(summary.history[0].ok, true);
  assert.equal(summary.history[0].attempts, 2);

  // 指数退避与最大尝试次数：10s → 20s → 失败
  current.notifications.webhookUrl = `http://127.0.0.1:${httpPort}/fail`;
  const failAt = clock;
  const failing = { time: clock + 5, level: 'fired', metric: 'memory', value: 99, threshold: 90, message: '内存告警' };
  const f1 = await notifier.notify(failing, {});
  assert.equal(f1.attempts, 1);
  assert.equal(f1.nextAt, failAt + 10_000);
  clock += 9_999;
  await notifier.tick();
  assert.equal(notifier.summary().retrying, 1);
  clock += 1;
  await notifier.tick();
  summary = notifier.summary();
  assert.equal(summary.history[0].attempts, 2);
  // 第二次失败后 nextAt = now + 20_000
  clock += 19_999;
  await notifier.tick();
  assert.equal(notifier.summary().failed, 0);
  clock += 1;
  await notifier.tick();
  summary = notifier.summary();
  assert.equal(summary.failed, 1);
  assert.equal(summary.history[0].attempts, 3);
  const failCount = received.filter((item) => item.url === '/fail').length;
  assert.equal(failCount, 3);
  await notifier.tick();
  assert.equal(received.filter((item) => item.url === '/fail').length, 3, '最终失败后不再重试');

  // 状态落盘：重启后保留历史与投递记录
  await notifier.flush();
  const reloaded = createNotifier({ settings, now, stateFile: path.join(dir, 'notify-state.json'), logger });
  await reloaded.init();
  assert.equal(reloaded.summary().failed, 1);
  assert.equal(reloaded.summary().history.length >= 4, true);

  // Telegram：固定 API 地址与固定字段（注入 fetch，不联网）
  const tgToken = '123456789:ABCDEFGHIJKLMNOPQRSTUVWX';
  current.notifications = { ...current.notifications, enabled: true, channel: 'telegram', telegramToken: tgToken, telegramChatId: '-100123' };
  const captured = [];
  const fetchImpl = async (url, init) => {
    captured.push({ url, body: JSON.parse(init.body), headers: init.headers });
    return { ok: true, status: 200, text: async () => '{"ok":true}' };
  };
  const tg = createNotifier({ settings, now, fetchImpl, logger });
  const sent = await tg.notify({ time: clock + 100, level: 'reminder', metric: 'disk', value: 91, threshold: 90, message: '磁盘仍高于阈值' }, {});
  assert.equal(sent.ok, true);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, `https://api.telegram.org/bot${tgToken}/sendMessage`);
  assert.equal(captured[0].body.chat_id, '-100123');
  assert.equal(captured[0].body.disable_web_page_preview, true);
  assert.match(captured[0].body.text, /LitePanel/);

  // 测试发送：成功与失败（不回显凭据）
  const tested = await tg.test();
  assert.equal(tested.ok, true);
  assert.equal(captured.length, 2);
  const badFetch = async () => ({ ok: false, status: 500, text: async () => `bad token=${tgToken}` });
  const badNotifier = createNotifier({ settings, now, fetchImpl: badFetch, logger });
  await assert.rejects(() => badNotifier.test(), (error) => error.status === 502 && !error.message.includes(tgToken));
  const unconfigured = createNotifier({ settings: { get: () => defaultSettings() }, now, fetchImpl, logger });
  await assert.rejects(() => unconfigured.test(), (error) => error.status === 400);

  // SMTP：本地模拟服务器，AUTH PLAIN 与邮件模板
  current.notifications = {
    ...current.notifications, enabled: true, channel: 'email',
    smtpHost: '127.0.0.1', smtpPort, smtpSecure: false, smtpUser: 'mailer', smtpPass: 'smtp-secret-pass',
    smtpFrom: 'panel@example.com', smtpTo: 'admin@example.com', retryBaseSeconds: 30,
  };
  const mail = createNotifier({ settings, now, logger });
  const mailResult = await mail.notify({ time: clock + 200, level: 'fired', metric: 'cpu', value: 97, threshold: 90, message: '邮件告警测试' }, {});
  assert.equal(mailResult.ok, true);
  assert.equal(mails.length, 1);
  assert.equal(Buffer.from(mails[0].authed, 'base64').toString('utf8'), '\0mailer\0smtp-secret-pass');
  assert.match(mails[0].data, /From: <panel@example\.com>/);
  assert.match(mails[0].data, /To: <admin@example\.com>/);
  assert.match(mails[0].data, /Subject: =\?UTF-8\?B\?/);
  assert.equal(notifier.summary().configError, '');
  assert.equal(JSON.stringify(notifier.summary()).includes('smtp-secret-pass'), false);
});

test('定时备份调度：远端失败时保留本地备份、记录错误并通知；恢复后分别执行保留策略', async (t) => {
  const dir = await tempDir('lp3-sched-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const current = defaultSettings();
  current.backupSchedule = { ...current.backupSchedule, enabled: true, intervalHours: 1, kind: 'files', path: '', retention: 2, encrypt: true, remote: true, remoteRetention: 1 };
  const settings = { get: () => structuredClone(current) };
  let clock = Date.parse('2026-12-18T08:00:00Z');
  const now = () => clock;
  const existing = ['bk-old-1', 'bk-old-2', 'bk-old-3'].map((id) => ({ id, kind: 'files', source: '' }));
  const calls = { create: [], sync: [], removed: [], remotePruned: [] };
  let remoteFails = true;
  const backup = {
    async create(input) { calls.create.push(input); return { id: 'bk-new', kind: 'files', source: '' }; },
    async syncRemote(id) {
      calls.sync.push(id);
      if (remoteFails) throw new Error('remote mount down');
      return { id, remoteSyncedAt: new Date(now()).toISOString(), sha256: 'a'.repeat(64) };
    },
    async list() { return existing; },
    async remove(id) { calls.removed.push(id); },
  };
  const offsite = { async prune(input) { if (remoteFails) throw new Error('remote prune down'); calls.remotePruned.push(input); } };
  const events = [];
  const scheduler = createBackupScheduler({
    backup, settings, offsite, stateFile: path.join(dir, 'schedule-state.json'), now, onEvent: (result) => events.push(result), logger: { error() {} },
  });
  await scheduler.init();
  clock += 3600_000;
  const failed = await scheduler.runIfDue(clock);
  assert.equal(failed.ran, true);
  assert.equal(failed.ok, false);
  assert.equal(failed.backupId, 'bk-new');
  assert.match(failed.error, /remote mount down/);
  assert.deepEqual(calls.create, [{ kind: 'files', path: '', encrypt: true, remote: false }]);
  assert.equal(calls.removed.length, 0, '远端失败时不得清理本地旧备份');
  assert.equal(calls.remotePruned.length, 0);
  let state = scheduler.describe();
  assert.equal(state.lastStatus, 'error');
  assert.equal(state.lastId, 'bk-new');
  assert.equal(state.lastRemoteStatus, 'error');
  assert.match(state.lastRemoteError, /remote mount down/);
  assert.equal(events.length, 1);

  remoteFails = false;
  clock += 3600_000;
  const okResult = await scheduler.runIfDue(clock);
  assert.equal(okResult.ok, true);
  assert.equal(okResult.backup.id, 'bk-new');
  assert.equal(okResult.backup.remoteSyncedAt !== undefined, true);
  assert.deepEqual(calls.remotePruned, [{ kind: 'files', source: '', retention: 1 }]);
  assert.deepEqual(calls.removed, ['bk-old-3'], '本地按 retention=2 清理最旧备份');
  state = scheduler.describe();
  assert.equal(state.lastStatus, 'ok');
  assert.equal(state.lastRemoteStatus, 'ok');
  assert.equal(state.lastRemoteError, '');
  assert.equal(events.length, 2);
});

test('每周报表：日桶采样记录与持久化、可用率/安全统计/findings 与周偏移', async (t) => {
  const dir = await tempDir('lp3-report-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'report-state.json');
  let clock = Date.parse('2026-12-18T12:00:00Z');
  const now = () => clock;
  let activeAlerts = 0;
  const alerts = {
    summary: () => ({
      active: activeAlerts ? [{ metric: 'cpu' }] : [],
      history: [{ level: 'fired', time: new Date(clock - 86_400_000).toISOString() }, { level: 'resolved', time: new Date(clock - 86_000_000).toISOString() }],
    }),
  };
  const audit = {
    list: async () => [
      { time: new Date(clock - 2 * 86_400_000).toISOString(), action: 'auth.login', ok: false, status: 401, target: 'web', message: '密码错误' },
      { time: new Date(clock - 86_400_000).toISOString(), action: 'files.write', ok: true, status: 200, target: 'a.txt', message: '保存文件' },
      { time: new Date(clock - 8 * 86_400_000).toISOString(), action: 'auth.login', ok: false, status: 401, target: 'web', message: '窗口外' },
    ],
  };
  const backup = {
    list: async () => [{ id: 'bk-1', createdAt: new Date(clock - 3600_000).toISOString(), encrypted: true, remoteSyncedAt: new Date(clock - 3000_000).toISOString() }],
    listDrills: async () => [{ id: 'bk-1', at: new Date(clock - 1800_000).toISOString(), ok: true, error: '' }],
    remoteConfigured: true,
    encryptionConfigured: true,
  };
  const caddy = {
    certificates: async () => ({
      enabled: true,
      certificates: [{ name: 'ok.pem', daysLeft: 60, expired: false }, { name: 'soon.pem', daysLeft: 5, expired: false }, { name: 'old.pem', daysLeft: -1, expired: true }],
    }),
  };
  const settings = { get: () => ({ ...defaultSettings(), notifications: { ...defaultSettings().notifications, enabled: true } }) };
  const config = { writeEnabled: false, authMode: 'token', allowedOrigins: ['http://127.0.0.1:8765'] };
  const goodStats = { cpu: { ready: true, usage: 20 }, memory: { usage: 30 }, disk: { usage: 40 } };

  const report = createReport({ stateFile, now, audit, alerts, backup, settings, caddy, config, logger: { error() {} } });
  await report.init();
  report.record(goodStats);
  report.record(goodStats);
  activeAlerts = 1;
  report.record(goodStats);
  activeAlerts = 0;
  await report.flush();
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.days['2026-12-18'].samples, 3);
  assert.equal(saved.days['2026-12-18'].healthy, 2);
  assert.equal(saved.days['2026-12-18'].alertSamples, 1);

  // 重启后从状态文件恢复
  const reloaded = createReport({ stateFile, now, audit, alerts, backup, settings, caddy, config, logger: { error() {} } });
  await reloaded.init();
  const weekly = await reloaded.weekly({ offset: 0 });
  assert.equal(weekly.period.days, 7);
  assert.equal(weekly.period.offset, 0);
  assert.equal(weekly.availability.samples, 3);
  assert.equal(weekly.availability.healthySamples, 2);
  assert.equal(weekly.availability.degradedSamples, 1);
  assert.equal(weekly.availability.alertSamples, 1);
  assert.equal(weekly.availability.availabilityPercent, 66.67);
  assert.equal(weekly.availability.observedDays, 1);
  assert.equal(weekly.alerts.events.fired, 1);
  assert.equal(weekly.alerts.events.resolved, 1);
  assert.equal(weekly.security.audit.scanned, 3);
  assert.equal(weekly.security.audit.inWindow, 2, '窗口外审计不计入');
  assert.equal(weekly.security.audit.failed, 1);
  assert.equal(weekly.security.audit.authFailures, 1);
  assert.equal(weekly.security.certificates.total, 3);
  assert.equal(weekly.security.certificates.expired, 1);
  assert.equal(weekly.security.certificates.expiringSoon, 1);
  assert.equal(weekly.security.postures.writeEnabled, false);
  assert.equal(weekly.backups.total, 1);
  assert.equal(weekly.backups.encrypted, 1);
  assert.equal(weekly.backups.remoteSynced, 1);
  assert.equal(weekly.backups.rpoOk, true);
  assert.equal(weekly.backups.lastDrill.ok, true);
  assert.equal(weekly.findings.some((item) => item.level === 'risk' && /证书已过期/.test(item.text)), true);
  assert.equal(weekly.findings.some((item) => item.level === 'warn' && /登录失败/.test(item.text)), true);
  assert.equal(weekly.findings.some((item) => item.level === 'ok' && /只读模式/.test(item.text)), true);

  const previous = await reloaded.weekly({ offset: 1 });
  assert.equal(previous.period.offset, 1);
  assert.equal(previous.availability.samples, 0);
  assert.equal(previous.availability.availabilityPercent, null);
  assert.equal(previous.backups.rpoOk, false, '上周窗口内最近备份超过 24 小时');
  // 超范围偏移被夹紧
  assert.equal((await reloaded.weekly({ offset: 99 })).period.offset, 4);
});

test('API 集成：加密备份/异地副本校验/恢复演练/篡改拒绝/缺密钥与旧格式兼容/报表接口', async (t) => {
  const dataDir = await tempDir('lp3-api-data-');
  const keyDir = await tempDir('lp3-api-key-');
  const remoteDir = await tempDir('lp3-api-remote-');
  t.after(async () => {
    await rm(dataDir, { recursive: true, force: true });
    await rm(keyDir, { recursive: true, force: true });
    await rm(remoteDir, { recursive: true, force: true });
  });
  const keyFile = path.join(keyDir, 'backup.key');
  const key = randomBytes(32);
  await writeFile(keyFile, `${key.toString('hex')}\n`, { mode: 0o600 });
  const runner = makeFakeRunner().runner;
  const env = { PANEL_ENABLE_WRITES: '1', PANEL_DATA_DIR: dataDir, PANEL_BACKUP_KEY_FILE: keyFile, PANEL_BACKUP_REMOTE_DIR: remoteDir };
  const panel = await startPanel({ env, runner });
  t.after(() => panel.close());
  await mkdir(path.join(panel.panel.config.filesRoot, 'docs'), { recursive: true });
  await writeFile(path.join(panel.panel.config.filesRoot, 'docs', 'a.txt'), 'top-secret-content-12345');
  const body = { kind: 'files', path: 'docs', encrypt: true, remote: true };

  // 初始列表
  let list = await panel.request('/api/backups');
  assert.equal(list.status, 200);
  assert.equal(list.data.encryption.configured, true);
  assert.equal(list.data.remote.configured, true);
  assert.equal(list.data.remote.retention, 7);
  assert.deepEqual(list.data.remote.backups, []);
  assert.deepEqual(list.data.drills, []);
  const meta = await panel.request('/api/meta');
  assert.deepEqual(meta.data.backupProtection, { encryptionConfigured: true, remoteConfigured: true });

  // 创建加密 + 异地备份
  const created = await panel.confirmAnd('/api/backups/create', 'backup.create', body, { method: 'POST', body });
  assert.equal(created.response.status, 200, JSON.stringify(created.response.data));
  const bk = created.response.data.backup;
  assert.equal(bk.encrypted, true);
  assert.equal(bk.encryption.alg, 'aes-256-gcm');
  assert.equal(bk.encryption.keyFingerprint, keyFingerprint(key));
  assert.match(bk.sha256, /^[0-9a-f]{64}$/);
  assert.ok(bk.remoteSyncedAt);
  assert.equal(bk.remoteVerified, true);
  const archive = await readFile(path.join(panel.panel.config.backupDir, `${bk.id}.tar.gz`));
  assert.equal(archive.subarray(0, 6).toString('latin1'), 'LPBK1\0');
  assert.equal(archive.includes(Buffer.from('top-secret-content-12345')), false, '本地归档不应出现明文');
  assert.equal(sha256(archive), bk.sha256);

  // 异地副本：归档与元数据独立落盘并校验
  const remoteArchive = await readFile(path.join(remoteDir, `${bk.id}.tar.gz`));
  assert.equal(sha256(remoteArchive), bk.sha256);
  const remoteMeta = JSON.parse(await readFile(path.join(remoteDir, `${bk.id}.json`), 'utf8'));
  assert.equal(remoteMeta.id, bk.id);
  assert.equal(remoteMeta.remote, true);
  assert.equal(remoteMeta.sha256, bk.sha256);
  assert.equal(remoteMeta.bytes, archive.length);
  assert.equal(remoteMeta.encrypted, true);

  // 远端保留策略：上传多份后仅保留 remoteRetention 份
  const savedSchedule = await panel.confirmAnd('/api/settings', 'settings.update', {}, {
    method: 'PUT', body: { settings: { backupSchedule: { remoteRetention: 1 } } },
  });
  assert.equal(savedSchedule.response.status, 200);
  const secondBody = { kind: 'files', path: 'docs', encrypt: true, remote: true };
  const created2 = await panel.confirmAnd('/api/backups/create', 'backup.create', secondBody, { method: 'POST', body: secondBody });
  assert.equal(created2.response.status, 200);
  const bk2 = created2.response.data.backup;
  // 手动调用远端保留（按计划执行时由调度器触发）
  await panel.panel.modules.offsite.prune({ kind: 'files', source: 'docs', retention: 1 });
  list = await panel.request('/api/backups');
  assert.equal(list.data.remote.backups.length, 1);
  assert.equal(list.data.remote.backups[0].id, bk2.id, '远端应保留最新一份');
  assert.equal(list.data.backups.some((item) => item.id === bk.id), true, '本地备份不受远端保留影响');

  // 预览与恢复（解密 + 逐文件校验）
  const preview = await panel.request('/api/backups/preview', { method: 'POST', body: { id: bk.id } });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.format, 2);
  assert.equal(preview.data.encrypted, true);
  await writeFile(path.join(panel.panel.config.filesRoot, 'docs', 'a.txt'), 'broken-content');
  const restored = await panel.confirmAnd('/api/backups/restore', 'backup.restore', { id: bk.id }, { method: 'POST', body: { id: bk.id } });
  assert.equal(restored.response.status, 200, JSON.stringify(restored.response.data));
  assert.equal(restored.response.data.encrypted, true);
  assert.equal(await readFile(path.join(panel.panel.config.filesRoot, 'docs', 'a.txt'), 'utf8'), 'top-secret-content-12345');

  // 恢复演练：成功记录并清理沙箱
  const drill = await panel.confirmAnd('/api/backups/drill', 'backup.drill', { id: bk.id }, { method: 'POST', body: { id: bk.id } });
  assert.equal(drill.response.status, 200, JSON.stringify(drill.response.data));
  assert.equal(drill.response.data.ok, true);
  assert.equal(drill.response.data.files, 1);
  assert.equal(drill.response.data.encrypted, true);
  list = await panel.request('/api/backups');
  assert.equal(list.data.drills.length, 1);
  assert.equal(list.data.drills[0].ok, true);
  assert.equal(list.data.drills[0].id, bk.id);
  const leftover = (await readdir(panel.panel.config.backupDir)).filter((name) => name.startsWith('.drill-'));
  assert.deepEqual(leftover, [], '演练沙箱应被清理');
  assert.equal(await readFile(path.join(panel.panel.config.filesRoot, 'docs', 'a.txt'), 'utf8'), 'top-secret-content-12345', '演练不改动现有文件');

  // 篡改本地归档：解密失败，拒绝预览/演练并记录失败演练
  const tampered = Buffer.from(archive);
  tampered[tampered.length - 1] ^= 0xff;
  await writeFile(path.join(panel.panel.config.backupDir, `${bk.id}.tar.gz`), tampered);
  const badPreview = await panel.request('/api/backups/preview', { method: 'POST', body: { id: bk.id } });
  assert.equal(badPreview.status, 400);
  assert.equal(badPreview.data.code, 'BACKUP_DECRYPT_FAILED');
  const badDrill = await panel.confirmAnd('/api/backups/drill', 'backup.drill', { id: bk.id }, { method: 'POST', body: { id: bk.id } });
  assert.equal(badDrill.response.status, 400);
  list = await panel.request('/api/backups');
  assert.equal(list.data.drills[0].id, bk.id);
  assert.equal(list.data.drills[0].ok, false);

  // 旧（未加密）备份格式保持兼容
  const plainBody = { kind: 'files', path: 'docs' };
  const plain = await panel.confirmAnd('/api/backups/create', 'backup.create', plainBody, { method: 'POST', body: plainBody });
  assert.equal(plain.response.status, 200);
  const plainMeta = plain.response.data.backup;
  assert.equal(plainMeta.encrypted, false);
  assert.equal(plainMeta.encryption, undefined);
  assert.equal(plainMeta.remoteSyncedAt, undefined);

  // 报表接口
  assert.equal((await panel.request('/api/stats')).status, 200);
  const weekly = await panel.request('/api/reports/weekly?offset=0');
  assert.equal(weekly.status, 200);
  assert.equal(weekly.data.period.days, 7);
  assert.ok(weekly.data.availability.samples >= 1);
  assert.equal(weekly.data.security.postures.writeEnabled, true);
  assert.ok(Array.isArray(weekly.data.findings) && weekly.data.findings.length > 0);
  assert.equal((await panel.request('/api/reports/weekly', { method: 'POST', body: {} })).status, 405);
  await panel.panel.close();

  // 无密钥的第二实例：拒绝创建加密备份、拒绝解密/演练，但可恢复未加密备份
  const panel2 = await startPanel({ env: { PANEL_ENABLE_WRITES: '1', PANEL_DATA_DIR: dataDir }, runner });
  t.after(() => panel2.close());
  const noKeyCreate = await panel2.confirmAnd('/api/backups/create', 'backup.create', body, { method: 'POST', body });
  assert.equal(noKeyCreate.response.status, 409);
  assert.equal(noKeyCreate.response.data.code, 'BACKUP_KEY_REQUIRED');
  const noKeyPreview = await panel2.request('/api/backups/preview', { method: 'POST', body: { id: bk.id } });
  assert.equal(noKeyPreview.status, 409);
  assert.equal(noKeyPreview.data.code, 'BACKUP_KEY_REQUIRED');
  const noKeyDrill = await panel2.confirmAnd('/api/backups/drill', 'backup.drill', { id: bk.id }, { method: 'POST', body: { id: bk.id } });
  assert.equal(noKeyDrill.response.status, 409);
  const meta2 = await panel2.request('/api/meta');
  assert.deepEqual(meta2.data.backupProtection, { encryptionConfigured: false, remoteConfigured: false });
  await writeFile(path.join(panel2.panel.config.filesRoot, 'docs', 'a.txt'), 'changed-again');
  const plainRestore = await panel2.confirmAnd('/api/backups/restore', 'backup.restore', { id: plainMeta.id }, { method: 'POST', body: { id: plainMeta.id } });
  assert.equal(plainRestore.response.status, 200, JSON.stringify(plainRestore.response.data));
  assert.equal(plainRestore.response.data.encrypted, false);
  assert.equal(await readFile(path.join(panel2.panel.config.filesRoot, 'docs', 'a.txt'), 'utf8'), 'top-secret-content-12345');
});

test('API 集成：通知配置脱敏、测试发送、告警触发外发、静默期间不外发与恢复通知', async (t) => {
  const received = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      received.push(JSON.parse(raw || '{}'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const hookPort = server.address().port;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const panel = await startPanel({ env: { PANEL_ENABLE_WRITES: '1' }, runner: makeFakeRunner().runner });
  t.after(() => panel.close());

  let notifications = await panel.request('/api/notifications');
  assert.equal(notifications.status, 200);
  assert.equal(notifications.data.enabled, false);
  assert.match(notifications.data.configError, /Webhook/);
  assert.equal(notifications.data.writeEnabled, true);

  const webhookUrl = `http://127.0.0.1:${hookPort}/hook`;
  const saved = await panel.confirmAnd('/api/settings', 'settings.update', {}, {
    method: 'PUT', body: { settings: { notifications: { enabled: true, channel: 'webhook', webhookUrl, retryBaseSeconds: 1 } } },
  });
  assert.equal(saved.response.status, 200);
  assert.equal(saved.response.data.settings.notifications.webhookUrl, '');
  assert.equal(saved.response.data.settings.notifications.secretsSet.webhookUrl, true);
  const fetched = await panel.request('/api/settings');
  assert.equal(JSON.stringify(fetched.data).includes(webhookUrl), false, 'GET /api/settings 不应回显 Webhook 地址');
  const stored = JSON.parse(await readFile(path.join(panel.dataDir, 'settings.json'), 'utf8'));
  assert.equal(stored.notifications.webhookUrl, webhookUrl, '服务端应持久化真实地址');

  // 测试通知（需二次确认 + 审计）
  const tested = await panel.confirmAnd('/api/notifications/test', 'notify.test', {}, { method: 'POST', body: {} });
  assert.equal(tested.response.status, 200, JSON.stringify(tested.response.data));
  assert.equal(tested.response.data.ok, true);
  assert.equal(received.length, 1);
  assert.equal(received[0].source, 'litepanel');
  assert.equal(received[0].test, true);
  assert.match(received[0].text, /测试通知/);

  // 告警触发 → 外部通知
  assert.equal((await panel.confirmAnd('/api/settings', 'settings.update', {}, {
    method: 'PUT', body: { settings: { alerts: { memory: 1, cpu: 99, disk: 99, cooldownMinutes: 10 } } },
  })).response.status, 200);
  assert.equal((await panel.request('/api/stats')).status, 200);
  assert.equal(await waitFor(() => received.length >= 2), true, '告警触发后应发送外部通知');
  assert.equal(received[1].source, 'litepanel');
  assert.equal(received[1].event.metric, 'memory');
  assert.equal(received[1].event.level, 'fired');
  assert.match(received[1].text, /告警/);
  notifications = await panel.request('/api/notifications');
  assert.equal(notifications.data.sent >= 1, true);
  assert.equal(notifications.data.history.length >= 2, true);
  assert.equal(notifications.data.history.some((item) => item.ok && /已发送/.test(item.message)), true);
  assert.equal(JSON.stringify(notifications.data).includes(webhookUrl), false, '通知摘要不应回显完整 Webhook 地址');

  // 静默 30 分钟：告警事件仍记录，但不外发
  const silenced = await panel.confirmAnd('/api/alerts/silence', 'alerts.silence', { minutes: 30 }, { method: 'POST', body: { minutes: 30 } });
  assert.equal(silenced.response.status, 200);
  assert.equal(silenced.response.data.alerts.muted, true);
  assert.ok(silenced.response.data.muteUntil);
  const beforeMuted = received.length;
  await panel.confirmAnd('/api/settings', 'settings.update', {}, { method: 'PUT', body: { settings: { alerts: { enabled: false } } } });
  await panel.request('/api/stats');
  await panel.confirmAnd('/api/settings', 'settings.update', {}, { method: 'PUT', body: { settings: { alerts: { enabled: true, memory: 1 } } } });
  await panel.request('/api/stats');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(received.length, beforeMuted, '静默期间不应发送外部通知');
  const alertState = await panel.request('/api/alerts');
  assert.equal(alertState.data.muted, true);
  assert.equal(alertState.data.history[0].muted, true);
  assert.equal(alertState.data.history[0].level, 'fired');

  // 取消静默后恢复：关闭规则触发 resolved，恢复通知外发
  const unsilenced = await panel.confirmAnd('/api/alerts/silence', 'alerts.silence', { minutes: 0 }, { method: 'POST', body: { minutes: 0 } });
  assert.equal(unsilenced.response.status, 200);
  assert.equal(unsilenced.response.data.alerts.muted, false);
  assert.equal(unsilenced.response.data.muteUntil, '');
  await panel.confirmAnd('/api/settings', 'settings.update', {}, { method: 'PUT', body: { settings: { alerts: { enabled: false } } } });
  await panel.request('/api/stats');
  assert.equal(await waitFor(() => received.length > beforeMuted), true, '取消静默后应发送恢复通知');
  const recovery = received.at(-1);
  assert.equal(recovery.event.level, 'resolved');
  assert.equal(recovery.event.metric, 'memory');
  assert.match(recovery.text, /恢复/);

  // 非法静默分钟数在确认阶段被拒绝
  const badSilence = await panel.issueConfirm('alerts.silence', { minutes: 5.5 });
  assert.equal(badSilence.status, 400);
});
