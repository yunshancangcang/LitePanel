import path from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { PanelError } from './errors.mjs';
import {
  isFleetNodeId, normalizeFleetName, normalizeFleetToken, normalizeFleetUrl,
} from './validate.mjs';

// 多机聚合（Fleet）：中心只保存各节点只读地址与加密令牌（AES-256-GCM，密钥单独存放），
// 定时/手动拉取节点 /api/meta、/api/stats、/api/alerts、/api/caddy、/api/backups 做统一健康视图；
// 单节点失败/超时互不影响；中心不保存任何节点写权限，写操作需要到源站确认。
const POLL_PATHS = Object.freeze({
  meta: '/api/meta', stats: '/api/stats', alerts: '/api/alerts', caddy: '/api/caddy', backups: '/api/backups',
});
const CERT_WARN_DAYS = 14;

function stamp(ms) {
  const d = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function encryptToken(key, token) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function decryptToken(key, box) {
  if (!box || typeof box !== 'object') throw new Error('令牌密文缺失');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(String(box.iv || ''), 'base64'));
  decipher.setAuthTag(Buffer.from(String(box.tag || ''), 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(String(box.data || ''), 'base64')), decipher.final()]).toString('utf8');
}

// 环境变量引导配置：PANEL_FLEET_NODES="名称=地址|令牌,名称2=地址2|令牌2"（仅首次初始化或补充新节点时使用）。
export function parseFleetBootstrap(raw) {
  const out = [];
  for (const piece of String(raw || '').split(',').map((item) => item.trim()).filter(Boolean)) {
    const eq = piece.indexOf('=');
    if (eq <= 0) throw new PanelError(400, 'PANEL_FLEET_NODES 条目必须为 名称=地址|令牌');
    const name = normalizeFleetName(piece.slice(0, eq));
    const rest = piece.slice(eq + 1);
    const bar = rest.lastIndexOf('|');
    if (bar <= 0) throw new PanelError(400, `PANEL_FLEET_NODES 节点 ${name} 缺少 |令牌`);
    const url = normalizeFleetUrl(rest.slice(0, bar));
    const token = normalizeFleetToken(rest.slice(bar + 1).trim());
    if (out.some((item) => item.name === name)) throw new PanelError(400, `PANEL_FLEET_NODES 节点名称重复：${name}`);
    if (out.some((item) => item.url === url)) throw new PanelError(400, `PANEL_FLEET_NODES 节点地址重复：${url}`);
    out.push({ name, url, token });
  }
  if (out.length > 50) throw new PanelError(400, 'PANEL_FLEET_NODES 最多 50 个节点');
  return out;
}

export function createFleet({
  file, keyFile, intervalSec = 60, timeoutMs = 5000, centerVersion = '', fetchImpl, alertsWarnThreshold = 1,
  certWarnDays = CERT_WARN_DAYS, bootstrapRaw = '', now = Date.now, logger,
} = {}) {
  if (!file) throw new Error('Fleet 缺少配置文件路径');
  if (!keyFile) throw new Error('Fleet 缺少密钥文件');
  const storeFile = path.resolve(file);
  const keyAbs = path.resolve(keyFile);
  const fetchFn = fetchImpl || globalThis.fetch;
  const pollIntervalMs = Math.min(3600, Math.max(10, Math.trunc(Number(intervalSec) || 60))) * 1000;
  const requestTimeoutMs = Math.min(60_000, Math.max(500, Math.trunc(Number(timeoutMs) || 5000)));
  const warnDays = Math.max(1, Math.trunc(Number(certWarnDays) || CERT_WARN_DAYS));
  const pollState = new Map(); // id -> 最近一次结果（内存）
  let store = { version: 1, nodes: [] };
  let keyCache = null;
  let loaded = false;
  let timer = null;
  let inflight = null;
  let lastPollAt = '';
  let queue = Promise.resolve();
  let writeFailed = false;

  function serial(fn) {
    const task = queue.then(fn);
    queue = task.catch(() => {});
    return task;
  }

  async function loadKey() {
    if (keyCache) return keyCache;
    try {
      const raw = await readFile(keyAbs);
      if (raw.length < 32) throw new Error('密钥长度不足');
      keyCache = raw.subarray(0, 32);
    } catch (error) {
      if (error.code !== 'ENOENT') throw new PanelError(500, `Fleet 密钥文件不可读（${error.code || error.message}）`);
      await mkdir(path.dirname(keyAbs), { recursive: true, mode: 0o700 });
      const fresh = randomBytes(32);
      try {
        await writeFile(keyAbs, fresh, { mode: 0o600, flag: 'wx' });
        keyCache = fresh;
      } catch (writeError) {
        if (writeError.code !== 'EEXIST') throw new PanelError(500, `Fleet 密钥文件无法写入（${writeError.code || writeError.message}）`);
        keyCache = (await readFile(keyAbs)).subarray(0, 32);
      }
      await chmod(keyAbs, 0o600).catch(() => {});
    }
    return keyCache;
  }

  async function saveStore() {
    const target = storeFile;
    const temp = `${target}.tmp-${randomBytes(4).toString('hex')}`;
    try {
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(temp, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(temp, target);
      writeFailed = false;
    } catch (error) {
      await unlink(temp).catch(() => {});
      if (!writeFailed) {
        writeFailed = true;
        logger?.error?.('[fleet] 保存节点配置失败：', error.code || error.message);
      }
      throw new PanelError(500, `保存 Fleet 配置失败（${error.code || error.message}）`);
    }
  }

  async function init() {
    await loadKey();
    let raw = null;
    try {
      raw = await readFile(storeFile, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw new PanelError(500, `Fleet 配置文件不可读（${error.code || error.message}）`);
    }
    if (raw !== null) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.nodes)) {
          store = {
            version: 1,
            nodes: parsed.nodes
              .filter((node) => node && isFleetNodeId(node.id) && typeof node.name === 'string' && typeof node.url === 'string')
              .map((node) => ({ id: node.id, name: node.name, url: node.url, tokenEnc: node.tokenEnc || null, createdAt: node.createdAt || '' })),
          };
        }
      } catch {
        logger?.error?.('[fleet] fleet.json 损坏，已忽略并使用空节点列表');
        store = { version: 1, nodes: [] };
      }
    }
    loaded = true;
    // 引导节点：仅当存储中不存在同地址节点时补充，令牌加密后写入存储。
    let bootstrap = [];
    try {
      bootstrap = parseFleetBootstrap(bootstrapRaw);
    } catch (error) {
      logger?.error?.('[fleet] PANEL_FLEET_NODES 配置无效，已忽略：', error.message);
    }
    let changed = false;
    for (const item of bootstrap) {
      if (store.nodes.some((node) => node.url === item.url || node.name === item.name)) continue;
      const tokenEnc = encryptToken(await loadKey(), item.token);
      store.nodes.push({ id: newFleetId(), name: item.name, url: item.url, tokenEnc, createdAt: new Date(now()).toISOString() });
      changed = true;
    }
    if (changed) {
      // 引导配置首次写入失败不阻止面板启动
      try { await saveStore(); } catch (error) { logger?.error?.('[fleet] 初始化配置保存失败：', error.message); }
    }
    return status();
  }

  function newFleetId() {
    for (let i = 0; i < 20; i += 1) {
      const id = `nd-${randomBytes(4).toString('hex')}`;
      if (!store.nodes.some((node) => node.id === id)) return id;
    }
    throw new PanelError(500, '无法生成唯一 Fleet 节点编号');
  }

  function start() {
    if (timer || !store.nodes.length) return;
    timer = setInterval(() => { refresh().catch((error) => logger?.error?.('[fleet] 定时聚合失败：', error.message)); }, pollIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function restartTimer() {
    if (timer) clearInterval(timer);
    timer = null;
    if (store.nodes.length) start();
  }

  function requireNode(idInput) {
    if (!isFleetNodeId(idInput)) throw new PanelError(400, 'Fleet 节点编号无效');
    const node = store.nodes.find((item) => item.id === idInput);
    if (!node) throw new PanelError(404, 'Fleet 节点不存在');
    return node;
  }

  async function addNode(input = {}) {
    return await serial(async () => {
      const name = normalizeFleetName(input.name);
      const url = normalizeFleetUrl(input.url);
      const token = normalizeFleetToken(input.token);
      if (store.nodes.length >= 50) throw new PanelError(400, 'Fleet 节点数量已达上限（50）');
      if (store.nodes.some((node) => node.name === name)) throw new PanelError(409, `节点名称已存在：${name}`);
      if (store.nodes.some((node) => node.url === url)) throw new PanelError(409, `节点地址已存在：${url}`);
      const tokenEnc = encryptToken(await loadKey(), token);
      const node = { id: newFleetId(), name, url, tokenEnc, createdAt: new Date(now()).toISOString() };
      store.nodes.push(node);
      try {
        await saveStore();
      } catch (error) {
        store.nodes = store.nodes.filter((item) => item.id !== node.id);
        throw error;
      }
      pollState.delete(node.id);
      restartTimer();
      return { ok: true, node: publicNode(node), message: `已接入 Fleet 节点：${name}（${url}）；令牌已加密保存，仅具备该节点只读权限` };
    });
  }

  async function updateNode(input = {}) {
    return await serial(async () => {
      const node = requireNode(input.id);
      const nextName = input.name === undefined ? node.name : normalizeFleetName(input.name);
      const nextUrl = input.url === undefined ? node.url : normalizeFleetUrl(input.url);
      if (store.nodes.some((item) => item.id !== node.id && item.name === nextName)) throw new PanelError(409, `节点名称已存在：${nextName}`);
      if (store.nodes.some((item) => item.id !== node.id && item.url === nextUrl)) throw new PanelError(409, `节点地址已存在：${nextUrl}`);
      const hasNewToken = typeof input.token === 'string' && input.token !== '';
      const nextTokenEnc = hasNewToken ? encryptToken(await loadKey(), normalizeFleetToken(input.token)) : node.tokenEnc;
      const before = { ...node };
      node.name = nextName;
      node.url = nextUrl;
      node.tokenEnc = nextTokenEnc;
      try {
        await saveStore();
      } catch (error) {
        Object.assign(node, before);
        throw error;
      }
      pollState.delete(node.id);
      return {
        ok: true, node: publicNode(node),
        message: `已更新 Fleet 节点：${nextName}${hasNewToken ? '（已轮换令牌）' : ''}`,
      };
    });
  }

  async function removeNode(idInput) {
    return await serial(async () => {
      const node = requireNode(idInput);
      store.nodes = store.nodes.filter((item) => item.id !== node.id);
      try {
        await saveStore();
      } catch (error) {
        store.nodes.push(node);
        throw error;
      }
      pollState.delete(node.id);
      if (!store.nodes.length && timer) {
        clearInterval(timer);
        timer = null;
      }
      return { ok: true, id: node.id, name: node.name, message: `已移除 Fleet 节点并吊销其令牌：${node.name}` };
    });
  }

  function publicNode(node) {
    return { id: node.id, name: node.name, url: node.url, hasToken: Boolean(node.tokenEnc), createdAt: node.createdAt || '' };
  }

  async function fetchJson(baseUrl, token, apiPath) {
    if (typeof fetchFn !== 'function') throw new Error('当前运行环境不支持 fetch');
    const controller = new AbortController();
    let timerId = null;
    const timeout = new Promise((_, reject) => {
      timerId = setTimeout(() => {
        controller.abort();
        reject(new Error(`请求超时（${requestTimeoutMs} ms）`));
      }, requestTimeoutMs);
      if (typeof timerId.unref === 'function') timerId.unref();
    });
    try {
      const task = (async () => {
        const response = await fetchFn(`${baseUrl}${apiPath}`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          signal: controller.signal,
          redirect: 'error',
        });
        if (!response || typeof response.status !== 'number') throw new Error('无效响应');
        if (response.status === 401 || response.status === 403) throw new Error(`节点令牌被拒绝（HTTP ${response.status}）`);
        if (!response.ok) throw new Error(`节点返回 HTTP ${response.status}`);
        const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
        if (contentType && !contentType.includes('application/json')) throw new Error('节点响应不是 JSON');
        return await response.json();
      })();
      return await Promise.race([task, timeout]);
    } finally {
      if (timerId) clearTimeout(timerId);
    }
  }

  function evaluateNode(node, payloads, latencyMs) {
    const { meta, stats, alerts, caddy, backups } = payloads;
    const issues = [];
    const warnings = [];
    const version = typeof meta.version === 'string' ? meta.version : '';
    const versionMismatch = Boolean(centerVersion && version && version !== centerVersion);
    if (versionMismatch) warnings.push(`版本偏差：节点 ${version || '未知'}，中心 ${centerVersion}`);
    const activeAlerts = Array.isArray(alerts.active) ? alerts.active : [];
    if (alerts.enabled !== false && activeAlerts.length >= Math.max(1, alertsWarnThreshold)) {
      warnings.push(`活动告警 ${activeAlerts.length} 项：${activeAlerts.slice(0, 3).map((item) => item.message || item.metric || '告警').join('；')}`);
    }
    const backupState = backups && typeof backups.state === 'object' && backups.state ? backups.state : {};
    const backupFailed = backupState.lastStatus === 'failed' || Boolean(backupState.lastError);
    if (backupFailed) warnings.push(`备份失败：${String(backupState.lastError || '最近一次定时备份失败').slice(0, 160)}`);
    const certs = Array.isArray(caddy?.certificates) ? caddy.certificates : [];
    const certIssues = [];
    for (const cert of certs) {
      if (cert.error) {
        certIssues.push({ file: cert.file || '', daysLeft: null, expired: false, error: String(cert.error).slice(0, 120) });
        warnings.push(`证书解析异常：${cert.file || '未知'}（${String(cert.error).slice(0, 80)}）`);
        continue;
      }
      const daysLeft = Number.isFinite(Number(cert.daysLeft)) ? Number(cert.daysLeft) : null;
      if (cert.expired === true || (daysLeft !== null && daysLeft <= warnDays)) {
        const expired = cert.expired === true || (daysLeft !== null && daysLeft < 0);
        certIssues.push({ file: cert.file || '', daysLeft, expired, validTo: cert.validTo || '' });
        warnings.push(expired ? `证书已过期：${cert.file || '证书'}` : `证书即将到期（剩余 ${daysLeft} 天）：${cert.file || '证书'}`);
      }
    }
    if (caddy && caddy.enabled === false && caddy.warning) warnings.push(`证书目录：${String(caddy.warning).slice(0, 120)}`);
    const diskUsage = stats?.disk?.usage ?? null;
    return {
      id: node.id, name: node.name, url: node.url, sourceUrl: node.url,
      online: true, error: '', issues, warnings, latencyMs,
      checkedAt: new Date(now()).toISOString(), lastSeenAt: new Date(now()).toISOString(),
      hostname: meta.hostname || stats.host || '', version, versionMismatch, centerVersion,
      writeEnabled: Boolean(meta.writeEnabled),
      stats: {
        cpu: stats?.cpu?.usage ?? null, memory: stats?.memory?.usage ?? null, disk: diskUsage,
        uptime: stats?.uptime ?? null, host: stats.host || '', time: stats.now || null,
      },
      alerts: {
        enabled: alerts.enabled !== false, activeCount: activeAlerts.length,
        active: activeAlerts.slice(0, 8).map((item) => ({ metric: item.metric || '', value: item.value ?? null, threshold: item.threshold ?? null, message: item.message || '', since: item.since || '' })),
      },
      backup: {
        scheduleEnabled: Boolean(backups?.schedule?.enabled), lastStatus: backupState.lastStatus || '',
        lastRunAt: backupState.lastRunAt || null, lastError: backupState.lastError || '',
        failed: backupFailed, nextRunAt: backupState.nextRunAt || null, count: Array.isArray(backups?.backups) ? backups.backups.length : null,
      },
      certificates: { checked: Boolean(caddy), enabled: Boolean(caddy?.enabled), total: certs.length, issues: certIssues },
    };
  }

  async function pollNode(node) {
    const started = now();
    let token = '';
    try {
      token = decryptToken(await loadKey(), node.tokenEnc);
    } catch (error) {
      return offlineResult(node, `令牌无法解密（${error.code || error.message}），请更新该节点令牌`, 0);
    }
    const optional = (key, apiPath) => fetchJson(node.url, token, apiPath).then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error }),
    );
    try {
      const [meta, stats] = await Promise.all([
        fetchJson(node.url, token, POLL_PATHS.meta),
        fetchJson(node.url, token, POLL_PATHS.stats),
      ]);
      if (!meta || typeof meta !== 'object' || !stats || typeof stats !== 'object') throw new Error('节点响应结构无效');
      const [alertsRes, caddyRes, backupsRes] = await Promise.all([
        optional('alerts', POLL_PATHS.alerts), optional('caddy', POLL_PATHS.caddy), optional('backups', POLL_PATHS.backups),
      ]);
      const payloads = {
        meta,
        stats,
        alerts: alertsRes.ok && alertsRes.value && typeof alertsRes.value === 'object' ? alertsRes.value : { enabled: false, active: [] },
        caddy: caddyRes.ok && caddyRes.value && typeof caddyRes.value === 'object' ? caddyRes.value : null,
        backups: backupsRes.ok && backupsRes.value && typeof backupsRes.value === 'object' ? backupsRes.value : null,
      };
      const result = evaluateNode(node, payloads, Math.max(0, now() - started));
      const degraded = [];
      if (!alertsRes.ok) degraded.push(`告警摘要不可用：${alertsRes.error?.message || '请求失败'}`);
      if (!caddyRes.ok) degraded.push(`证书摘要不可用：${caddyRes.error?.message || '请求失败'}`);
      if (!backupsRes.ok) degraded.push(`备份摘要不可用：${backupsRes.error?.message || '请求失败'}`);
      if (degraded.length) {
        result.warnings.push(...degraded);
        result.partial = true;
      }
      return result;
    } catch (error) {
      const message = error?.name === 'AbortError' ? `请求超时（${requestTimeoutMs} ms）` : (error?.message || '请求失败');
      return offlineResult(node, message, Math.max(0, now() - started));
    }
  }

  function offlineResult(node, error, latencyMs) {
    const previous = pollState.get(node.id);
    return {
      id: node.id, name: node.name, url: node.url, sourceUrl: node.url,
      online: false, error: String(error).slice(0, 240), issues: [`节点离线：${String(error).slice(0, 200)}`], warnings: [],
      latencyMs, checkedAt: new Date(now()).toISOString(), lastSeenAt: previous?.lastSeenAt || null,
      hostname: '', version: '', versionMismatch: false, centerVersion, writeEnabled: null,
      stats: null, alerts: null, backup: null, certificates: null,
    };
  }

  async function doPoll() {
    const nodes = store.nodes.slice();
    const results = await Promise.all(nodes.map(async (node) => {
      let result;
      try {
        result = await pollNode(node);
      } catch (error) {
        result = offlineResult(node, error?.message || '聚合失败', 0);
      }
      pollState.set(node.id, result);
      return result;
    }));
    lastPollAt = new Date(now()).toISOString();
    return results;
  }

  function refresh() {
    if (!inflight) {
      inflight = doPoll().finally(() => { inflight = null; });
    }
    return inflight;
  }

  function status() {
    if (!loaded) {
      return { enabled: store.nodes.length > 0, intervalSec: Math.round(pollIntervalMs / 1000), timeoutMs: requestTimeoutMs, lastPollAt, polling: Boolean(inflight), nodes: [], summary: { total: 0, online: 0, offline: 0, warningNodes: 0, healthy: store.nodes.length === 0, issues: 0 } };
    }
    const nodes = store.nodes.map((node) => {
      const stored = pollState.get(node.id);
      if (stored) return { ...stored, name: node.name, url: node.url, sourceUrl: node.url };
      return {
        id: node.id, name: node.name, url: node.url, sourceUrl: node.url,
        online: null, pending: true, error: '', issues: [], warnings: [], latencyMs: 0,
        checkedAt: '', lastSeenAt: '', hostname: '', version: '', versionMismatch: false, centerVersion,
        stats: null, alerts: null, backup: null, certificates: null,
      };
    });
    const online = nodes.filter((node) => node.online === true).length;
    const offline = nodes.filter((node) => node.online === false).length;
    const warningNodes = nodes.filter((node) => node.online === true && (node.issues.length > 0 || node.warnings.length > 0)).length;
    return {
      enabled: store.nodes.length > 0,
      intervalSec: Math.round(pollIntervalMs / 1000),
      timeoutMs: requestTimeoutMs,
      lastPollAt,
      polling: Boolean(inflight),
      nodes,
      summary: {
        total: nodes.length, online, offline, warningNodes,
        healthy: nodes.length > 0 && offline === 0 && warningNodes === 0,
        issues: nodes.reduce((sum, node) => sum + node.issues.length + node.warnings.length, 0),
      },
    };
  }

  function flush() {
    return queue;
  }

  function close() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    init, start, close, status, refresh, flush,
    addNode, updateNode, removeNode,
    describe: () => ({ file: storeFile, keyFile: keyAbs, intervalSec: Math.round(pollIntervalMs / 1000), timeoutMs: requestTimeoutMs, nodes: store.nodes.map(publicNode) }),
  };
}
