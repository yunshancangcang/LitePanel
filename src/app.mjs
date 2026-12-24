import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createReadStream } from 'node:fs';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { loadConfig } from './config.mjs';
import { PanelError } from './errors.mjs';
import { createRunner } from './runner.mjs';
import { createHelperClient } from './helper-client.mjs';
import { createAudit } from './audit.mjs';
import { createConfirmService } from './confirm.mjs';
import { createSettings, redactSettings } from './settings.mjs';
import { createMonitor } from './monitor.mjs';
import { createFiles } from './files.mjs';
import { createSystemd } from './systemd.mjs';
import { createDocker } from './docker.mjs';
import { createCaddy } from './caddy.mjs';
import {adminName} from './access.mjs';
import { environment } from './environment.mjs';
import { createShop, SHOP_SOCKET, appHealth } from './shop.mjs';
import { createCompose } from './compose.mjs';
import { createWaf } from './waf.mjs';
import { createStaticSites } from './staticsite.mjs';
import { createBackup, createBackupScheduler } from './backup.mjs';
import { createOffsite } from './offsite.mjs';
import { listTemplates, getTemplate, applyTemplate } from './templates.mjs';
import { createAlerts } from './alerts.mjs';
import { createNotifier } from './notify.mjs';
import { createReport } from './report.mjs';
import { createFleet } from './fleet.mjs';
import { createTrash } from './trash.mjs';
import { streamZipToResponse } from './zip.mjs';
import { canonicalTarget, isMutationAction } from './policy.mjs';
import { normalizeBackupId, normalizeLines } from './validate.mjs';
import { createAuth, loadPasswordRecord, parseCookies, serializeCookie } from './auth.mjs';

export const VERSION = '3.1.0-rc.2';

function baseHeaders(config) {
  const connectSrc = ["'self'", ...config.allowedOrigins].join(' ');
  const csp = [
    "default-src 'self'",
    "base-uri 'none'",
    `connect-src ${connectSrc}`,
    "font-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "img-src 'self' data:",
    "object-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
  ].join('; ');
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': csp,
    'Cache-Control': 'no-store',
  };
}

export async function createPanel({ rootDir, env = process.env, token: tokenOption, execFileImpl, runner: runnerOption, shopTransport, envTransport, fetchImpl, now = Date.now, logger = console, platform = process.platform } = {}) {
  if (!rootDir) throw new Error('缺少 rootDir');
  const config = await loadConfig({ rootDir, env });
  if (env.PANEL_SHOP_SOCKET && env.PANEL_SHOP_SOCKET !== SHOP_SOCKET) throw new Error('PANEL_SHOP_SOCKET 需要使用独立商店服务的固定套接字');
  const admin=adminName(env.PANEL_ADMIN_USER??'admin');
  const managedShop=platform==='linux' && env.PANEL_MANAGED_SHOP==='1';
  const setup=envTransport || environment({enabled:managedShop,platform,now});
  const shop = createShop({enabled:managedShop || (platform==='linux' && env.PANEL_SHOP_SOCKET === SHOP_SOCKET), writeEnabled:managedShop || config.writeEnabled,send:shopTransport});
  let token = tokenOption || '';
  if (!token && config.tokenFile) {
    try {
      const existing = (await readFile(config.tokenFile, 'utf8')).trim();
      if (/^[A-Za-z0-9_-]{32,256}$/.test(existing)) token = existing;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`无法读取 PANEL_TOKEN_FILE（${error.code || error.message}）`);
    }
  }
  if (!token) token = randomBytes(32).toString('base64url');
  if (config.tokenFile) {
    try {
      await writeFile(config.tokenFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
      await chmod(config.tokenFile, 0o600).catch(() => {});
    } catch (error) {
      throw new Error(`无法写入 PANEL_TOKEN_FILE（${error.code || error.message}）`);
    }
  }
  let passwordRecord = null;
  if (config.authMode === 'password') {
    try {
      passwordRecord = await loadPasswordRecord({ file: config.passwordFile, hash: config.passwordHash });
    } catch (error) {
      throw new Error(error.message || '管理员密码哈希加载失败');
    }
  }
  const auth = createAuth({
    mode: config.authMode,
    token,
    passwordRecord,
    now,
    sessionTtlMs: config.sessionMinutes * 60_000,
    idleTtlMs: config.sessionIdleMinutes * 60_000,
    maxFailures: config.loginMaxFailures,
    failureWindowMs: config.loginWindowMinutes * 60_000,
    lockMs: config.loginLockMinutes * 60_000,
  });

  const [indexHtml, appJs, stylesCss] = await Promise.all([
    readFile(path.join(config.rootDir, 'index.html')),
    readFile(path.join(config.rootDir, 'app.js')),
    readFile(path.join(config.rootDir, 'styles.css')),
  ]);
  const base = baseHeaders(config);

  const runner = runnerOption || createRunner({ execFileImpl });
  let helper = null;
  if (config.helperEnabled) {
    try {
      helper = await createHelperClient({
        socketPath: config.helperSocket,
        secretFile: config.helperSecretFile,
        timeoutMs: config.helperTimeoutMs,
        now,
      });
    } catch (error) {
      throw new Error(`配置错误：特权助手客户端初始化失败（${error.message || '未知错误'}）`);
    }
  }
  const audit = createAudit({ file: config.auditFile, now, logger });
  const confirm = createConfirmService({ now });
  const settings = await createSettings({ file: config.settingsFile, now });
  const initialAuditSettings = settings.get().audit || {};
  let auditStartup = { ok: true, total: 0, brokenAt: null, errors: [] };
  try {
    auditStartup = await audit.init({ maxBytes: initialAuditSettings.maxBytes, retentionDays: initialAuditSettings.retentionDays });
  } catch (error) {
    logger.error?.('[audit] 初始化校验失败：', error.message || error);
    auditStartup = { ok: false, total: 0, brokenAt: null, errors: [{ reason: error.message || '审计初始化失败' }] };
  }
  const monitor = createMonitor({
    now, metricsDir: config.metricsDir, persist: config.metricsPersist, retentionDays: config.metricsRetentionDays,
  });
  const files = await createFiles({
    root: config.filesRoot, maxUploadBytes: config.maxUploadBytes, maxReadBytes: config.maxReadBytes, maxEditBytes: config.maxEditBytes,
  });
  const trash = createTrash({
    dir: config.trashDir, files, retentionDays: config.trashRetentionDays, now, logger,
  });
  await trash.init();
  const fleet = createFleet({
    file: config.fleetFile, keyFile: config.fleetKeyFile, intervalSec: config.fleetIntervalSec,
    centerVersion: VERSION, fetchImpl, bootstrapRaw: env.PANEL_FLEET_NODES || '', now, logger,
  });
  await fleet.init();
  fleet.start();
  // SSE 客户端集合与心跳由 close() 统一清理。
  const sseClients = new Set();
  const systemd = createSystemd({ units: [...config.systemdUnits], runner, now, helper, platform });
  const docker = createDocker({ containers: [...config.dockerContainers], runner, socketPath: config.dockerSocket, helper, platform });
  const caddy = createCaddy({
    dir: config.caddyDir, runner, now: () => new Date(now()),
    systemFile: config.caddySystemFile, certDir: config.caddyCertDir, helper,
  });
  const compose = createCompose({ projects: [...config.composeProjects], runner, snapshotDir: config.composeSnapshotDir, now });
  const waf = await createWaf({ wafDir: config.wafDir, caddyDir: config.caddyDir, caddy, crsDir: config.wafCrsDir, now });
  const staticSites = createStaticSites({
    projects: [...config.gitProjects], runner, previewDir: config.sitePreviewDir, releaseDir: config.siteReleaseDir, now,
  });
  const offsite = config.backupRemoteDir ? createOffsite({ remoteDir: config.backupRemoteDir, now }) : null;
  const backup = createBackup({
    backupDir: config.backupDir, files, runner, maxBytes: config.maxBackupBytes, now,
    keyFile: config.backupKeyFile, offsite, concurrency: config.backupConcurrency,
    rateBytesPerSec: config.backupRateKbps ? config.backupRateKbps * 1024 : 0,
  });
  const notifier = createNotifier({ settings, now, stateFile: config.notifyStateFile, fetchImpl, logger });
  await notifier.init();
  const alerts = createAlerts({
    settings,
    now,
    stateFile: config.alertsStateFile,
    logger,
    onEvent: (event, meta) => {
      if (meta?.transition) {
        audit.log({ action: `alert.${event.level}`, target: event.metric, ok: true, status: 200, message: event.message, remote: 'monitor' }).catch(() => {});
      }
      notifier.notify(event, meta).catch((error) => logger.error?.('[notify] 发送通知失败：', error.message));
    },
  });
  await alerts.init();
  notifier.start();
  let backupFailing = false;
  const scheduler = createBackupScheduler({
    backup,
    settings,
    stateFile: path.join(config.backupDir, 'schedule-state.json'),
    now,
    log: logger,
    offsite,
    onEvent: (result) => {
      if (!result.ran) return;
      audit.log({
        action: 'backup.scheduled', target: result.ok ? result.backup.id : (result.backupId || '定时备份'), ok: result.ok, status: result.ok ? 200 : 500,
        message: result.ok ? `定时备份完成：${result.backup.id}` : result.error, remote: 'scheduler',
      }).catch(() => {});
      const muteUntil = Date.parse(settings.get().alerts.muteUntil || '');
      const muted = Number.isFinite(muteUntil) && now() < muteUntil;
      if (!result.ok) {
        backupFailing = true;
        notifier.notify({ time: now(), level: 'fired', metric: 'backup', value: 0, threshold: 0, message: `备份任务失败：${result.error}` }, { muted, resumeNotify: true }).catch(() => {});
      } else if (backupFailing) {
        backupFailing = false;
        notifier.notify({ time: now(), level: 'resolved', metric: 'backup', value: 0, threshold: 0, message: `备份任务已恢复：${result.backup.id}` }, { muted, resumeNotify: true }).catch(() => {});
      }
    },
  });
  await scheduler.init();
  scheduler.start();
  const report = createReport({
    stateFile: config.reportStateFile, now, audit, alerts, backup, settings, caddy, config, logger,
  });
  await report.init();
  monitor.start();
  let alertTimer = setInterval(() => {
    monitor.stats().then((value) => {
      alerts.evaluate(value);
      report.record(value);
    }).catch(() => {});
  }, 5000);
  if (typeof alertTimer.unref === 'function') alertTimer.unref();

  function meta() {
    return {
      version: VERSION, managedShop,
      hostname: os.hostname(),
      platform,
      writeEnabled: config.writeEnabled,
      readonly: !config.writeEnabled,
      systemd: { supported: systemd.supported(), configured: config.systemdUnits.length > 0, units: [...config.systemdUnits] },
      docker: { supported: platform === 'linux', configured: config.dockerContainers.length > 0, containers: [...config.dockerContainers] },
      caddySystem: { configured: Boolean(config.caddySystemFile), file: config.caddySystemFile, certDir: config.caddyCertDir },
      compose: { configured: config.composeProjects.length > 0, projects: config.composeProjects.map((item) => item.name) },
      waf: { crsConfigured: Boolean(config.wafCrsDir) },
      staticSites: { configured: config.gitProjects.length > 0, projects: config.gitProjects.map((item) => item.name) },
      allowedOrigins: [...config.allowedOrigins],
      authMode: config.authMode,
      helper: { enabled: config.helperEnabled },
      backupProtection: { encryptionConfigured: Boolean(config.backupKeyFile), remoteConfigured: Boolean(config.backupRemoteDir) },
      fleet: { enabled: fleet.status().enabled, intervalSec: config.fleetIntervalSec },
      trash: { enabled: true, retentionDays: config.trashRetentionDays, dir: config.trashDir },
      metrics: { persist: config.metricsPersist, retentionDays: config.metricsRetentionDays },
      auditChain: {
        ok: auditStartup?.ok !== false, total: auditStartup?.total || 0,
        brokenAt: auditStartup?.brokenAt || null,
      },
      paths: {
        filesRoot: config.filesRoot, dataDir: config.dataDir, backupDir: config.backupDir, caddyDir: config.caddyDir,
        auditFile: config.auditFile, trashDir: config.trashDir, metricsDir: config.metricsDir,
      },
      limits: {
        maxUploadBytes: config.maxUploadBytes, maxReadBytes: config.maxReadBytes, maxEditBytes: config.maxEditBytes, maxBackupBytes: config.maxBackupBytes,
        backupConcurrency: config.backupConcurrency,
      },
      settingsWarning: settings.loadWarning || '',
    };
  }

  function resolveAuth(req) {
    const header = req.headers.authorization;
    if (typeof header === 'string' && header.trim() !== '') {
      return auth.verifyAuthorization(header) ? { ok: true, type: 'bearer' } : { ok: false };
    }
    const cookies = parseCookies(req.headers.cookie || '');
    if(req.socket.encrypted){
      cookies.lp_session=cookies['__Host-lp_session'];
      cookies.lp_csrf=cookies['__Host-lp_csrf'];
    }
    const session = auth.getSession(cookies.lp_session || '');
    if (!session) return { ok: false, expired: Boolean(cookies.lp_session) };
    return { ok: true, type: 'session', session, cookies };
  }

  function sessionPublic(session) {
    const info = auth.describeSession(session);
    return { authenticated: true, authType: 'session', mode: config.authMode, account: info.account, csrfToken: info.csrfToken, expiresAt: info.expiresAt, idleExpiresAt: info.idleExpiresAt };
  }

  function clearSessionCookies(req,res) {
    res.setHeader('Set-Cookie', [
      serializeCookie((req.socket.encrypted?'__Host-':'')+'lp_session', '', { secure:!!req.socket.encrypted, maxAge: 0, httpOnly: true }),
      serializeCookie((req.socket.encrypted?'__Host-':'')+'lp_csrf', '', { secure:!!req.socket.encrypted, maxAge: 0 }),
    ]);
  }

  function csrfOk(req, authInfo) {
    const cookies = authInfo.cookies || {};
    const header = req.headers['x-csrf-token'];
    return auth.checkCsrf(cookies.lp_csrf || '', typeof header === 'string' ? header : '', authInfo.session);
  }

  function originInfo(req) {
    const origin = req.headers.origin;
    if (origin === undefined) return { allowed: true, cors: false, sameOrigin: true };
    if (typeof origin !== 'string' || origin === 'null') return { allowed: false };
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return { allowed: false };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { allowed: false };
    if (req.headers.host && parsed.host === req.headers.host) return { allowed: true, cors: false, sameOrigin: true };
    if (config.allowedOrigins.includes(parsed.origin)) return { allowed: true, cors: true, origin: parsed.origin, sameOrigin: false };
    return { allowed: false };
  }

  function sendJson(res, status, data) {
    if (res.headersSent) {
      res.end();
      return;
    }
    const body = Buffer.from(JSON.stringify(data));
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length });
    res.end(body);
  }

  function sendRaw(res, status, body, contentType) {
    res.writeHead(status, { 'Content-Type': contentType, 'Content-Length': body.length });
    res.end(body);
  }

  let streamTimer = null;

  function cleanupSse(client) {
    if (!client) return;
    sseClients.delete(client);
    if (client.heartbeat) clearInterval(client.heartbeat);
    client.heartbeat = null;
  }

  function broadcastSse(event, data) {
    if (!sseClients.size) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of [...sseClients]) {
      const { res } = client;
      if (res.writableEnded || res.destroyed) {
        cleanupSse(client);
        continue;
      }
      if (res.writableLength > 512 * 1024) continue; // 慢客户端跳过本次推送，避免内存堆积
      try {
        res.write(payload);
      } catch {
        cleanupSse(client);
        try { res.destroy(); } catch { /* 忽略 */ }
      }
    }
  }

  function ensureStreamTimer() {
    if (streamTimer) return;
    streamTimer = setInterval(() => {
      if (!sseClients.size) return;
      monitor.stats().then((stats) => broadcastSse('stats', stats)).catch(() => {});
    }, 1000);
    if (typeof streamTimer.unref === 'function') streamTimer.unref();
  }

  async function openStatsStream(req, res) {
    const stats = await monitor.stats();
    alerts.evaluate(stats);
    report.record(stats);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 3000\n\nevent: stats\ndata: ${JSON.stringify(stats)}\n\n`);
    const client = { res, heartbeat: null };
    sseClients.add(client);
    client.heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        cleanupSse(client);
        return;
      }
      try { res.write(': ping\n\n'); } catch { cleanupSse(client); }
    }, 15_000);
    if (typeof client.heartbeat.unref === 'function') client.heartbeat.unref();
    const done = () => cleanupSse(client);
    req.on('close', done);
    res.on('close', done);
    res.on('error', done);
    ensureStreamTimer();
    return undefined;
  }

  function sseShutdown() {
    if (streamTimer) clearInterval(streamTimer);
    streamTimer = null;
    for (const client of [...sseClients]) {
      cleanupSse(client);
      try { client.res.end(); } catch { /* 忽略 */ }
    }
    sseClients.clear();
  }

  function methodNotAllowed(res, allow) {
    res.setHeader('Allow', allow);
    sendJson(res, 405, { error: `仅支持 ${allow} 请求` });
  }

  function failureMessage(error) {
    const baseMessage = error instanceof PanelError ? error.message : '服务器内部错误';
    return baseMessage;
  }

  // 读取请求体：超出上限时继续排空但丢弃数据，最后抛出 413，避免大文件占满内存。
  async function readRawBody(req, limit, tooLargeMessage) {
    const chunks = [];
    let total = 0;
    let exceeded = false;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > limit) {
        exceeded = true;
        chunks.length = 0;
        continue;
      }
      if (!exceeded) chunks.push(chunk);
    }
    if (exceeded) throw new PanelError(413, tooLargeMessage || '请求体超过大小上限');
    return Buffer.concat(chunks);
  }

  async function readJson(req, limit = config.maxJsonBytes) {
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (!contentType.startsWith('application/json')) throw new PanelError(415, '请求必须使用 Content-Type: application/json');
    const raw = await readRawBody(req, limit, 'JSON 请求体超过大小上限');
    if (!raw.length) return {};
    let parsed;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new PanelError(400, 'JSON 请求体无效');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new PanelError(400, 'JSON 请求体必须是对象');
    return parsed;
  }

  function assertWritable(action) {
    if(managedShop && ['environment.install','shop.install','shop.start','shop.stop','shop.remove','shop.publish'].includes(action))return;
    if (!config.writeEnabled) {
      throw new PanelError(403, '写入操作已关闭。请使用 PANEL_ENABLE_WRITES=1 重新启动面板后再试。', { code: 'READ_ONLY' });
    }
  }

  function remoteOf(req) {
    return req.socket?.remoteAddress || '';
  }

  // 所有写操作统一入口：写入开关 → 载荷规范化 → 一次性二次确认 → 执行 → 审计（成功/失败均记录）。
  async function runAuthorized(req, action, payload, execute) {
    let target = '';
    let ok = false;
    let status = 200;
    let message = '';
    try {
      assertWritable(action);
      const canonical = canonicalTarget(action, payload, config);
      target = canonical.target;
      const header = req.headers['x-panel-confirm'];
      const check = confirm.consume(typeof header === 'string' ? header : '', action, canonical.target, canonical.digest);
      if (!check.ok) throw new PanelError(403, check.reason, { code: 'CONFIRM_REQUIRED' });
      const result = await execute(canonical, payload);
      message = result?.message || '操作成功';
      ok = true;
      return result ?? { ok: true, message };
    } catch (error) {
      status = error instanceof PanelError ? error.status : 500;
      message = error instanceof Error ? error.message : '操作失败';
      const fallback = payload && typeof payload === 'object'
        ? (payload.path || payload.unit || payload.name || payload.domain || payload.id || '') : '';
      if (!target) target = String(fallback || '').slice(0, 300);
      throw error;
    } finally {
      await audit.log({ action, target, ok, status, message, remote: remoteOf(req) });
    }
  }

  async function handle(req, res) {
    const sha256Hex = (buffer) => createHash('sha256').update(buffer).digest('hex');
    for (const [name, value] of Object.entries(base)) res.setHeader(name, value);
    const origin = originInfo(req);
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (!origin.allowed || (fetchSite === 'cross-site' && !origin.cors)) {
      return sendJson(res, 403, { error: '已拒绝跨域请求' });
    }
    if (origin.cors) {
      res.setHeader('Access-Control-Allow-Origin', origin.origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Panel-Confirm, X-CSRF-Token');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
      res.setHeader('Access-Control-Max-Age', '600');
    }

    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || `${config.host}:${config.port}`}`);
    } catch {
      return sendJson(res, 400, { error: '请求地址无效' });
    }
    const method = req.method || 'GET';
    let pathname = url.pathname;
    if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);

    if (method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    if (method === 'GET' || method === 'HEAD') {
      if (pathname === '/healthz') return sendJson(res, 200, { ready:true,version:VERSION });
      if (pathname === '/' || pathname === '/index.html') return sendRaw(res, 200, indexHtml, 'text/html; charset=utf-8');
      if (pathname === '/app.js') return sendRaw(res, 200, appJs, 'text/javascript; charset=utf-8');
      if (pathname === '/styles.css') return sendRaw(res, 200, stylesCss, 'text/css; charset=utf-8');
      if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    }

    if (!pathname.startsWith('/api/')) return sendJson(res, 404, { error: '未找到' });

    const publicAuth = pathname === '/api/auth/login' || pathname === '/api/auth/session';
    const authInfo = resolveAuth(req);
    if (!publicAuth && !authInfo.ok) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return sendJson(res, 401, { error: authInfo.expired ? '未授权：会话已失效，请重新登录' : '未授权：令牌无效或已失效', code: authInfo.expired ? 'SESSION_EXPIRED' : 'UNAUTHORIZED' });
    }
    if (!publicAuth && authInfo.type === 'session' && !['GET', 'HEAD'].includes(method) && !csrfOk(req, authInfo)) {
      return sendJson(res, 403, { error: 'CSRF 校验失败，请刷新页面后重试', code: 'CSRF_FAILED' });
    }

    const query = url.searchParams;
    const json = () => readJson(req);

    switch (pathname) {
      case '/api/auth/session': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        if (authInfo.ok) {
          if (authInfo.type === 'session') return sendJson(res, 200, sessionPublic(authInfo.session));
          return sendJson(res, 200, { authenticated: true, authType: 'bearer', mode: config.authMode, account: 'token', csrfToken: '' });
        }
        res.setHeader('WWW-Authenticate', 'Bearer');
        return sendJson(res, 401, { error: '未登录或会话已失效', authenticated: false, mode: config.authMode });
      }

      case '/api/auth/login': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const ip = remoteOf(req);
        const account = config.authMode === 'password' ? admin : 'token';
        const accountOK=body.username===admin || (body.username===undefined && !env.PANEL_ADMIN_USER && !req.socket.encrypted);
        const result = config.authMode === 'password'
          ? await auth.login({ ip, account, password: accountOK && typeof body.password === 'string' ? body.password : '' })
          : await auth.login({ ip, account, tokenValue: typeof (body.token ?? body.password) === 'string' ? (body.token ?? body.password) : '' });
        if (!result.ok) {
          await audit.log({ action: 'auth.login', target: account, ok: false, status: result.status, message: result.error, remote: ip });
          if (result.status === 429) res.setHeader('Retry-After', String(result.retryAfter || 1));
          return sendJson(res, result.status, { error: result.error, code: result.code, retryAfter: result.retryAfter || 0, locked: Boolean(result.locked), mode: config.authMode });
        }
        const maxAge = Math.floor((result.session.expiresAt - now()) / 1000);
        res.setHeader('Set-Cookie', [
          serializeCookie((req.socket.encrypted?'__Host-':'')+'lp_session', result.session.id, { secure:!!req.socket.encrypted, maxAge, httpOnly: true }),
          serializeCookie((req.socket.encrypted?'__Host-':'')+'lp_csrf', result.session.csrf, { maxAge,secure:!!req.socket.encrypted }),
        ]);
        await audit.log({ action: 'auth.login', target: account, ok: true, status: 200, message: '登录成功，已建立短时会话', remote: ip });
        return sendJson(res, 200, sessionPublic(result.session));
      }

      case '/api/auth/logout': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const session = authInfo.type === 'session' ? authInfo.session : null;
        if (session) {
          auth.destroySession(authInfo.cookies.lp_session || '');
          clearSessionCookies(req,res);
        }
        await audit.log({
          action: 'auth.logout', target: session?.account || 'token', ok: true, status: 200,
          message: session ? '退出登录并销毁会话' : '退出请求（Bearer 令牌保持不变）', remote: remoteOf(req),
        });
        return sendJson(res, 200, { ok: true, message: session ? '已退出登录' : '已退出（Bearer 令牌仍有效，重启面板可轮换）' });
      }

      case '/api/meta':
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, meta());

      case '/api/stats': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        const stats = await monitor.stats();
        alerts.evaluate(stats);
        report.record(stats);
        return sendJson(res, 200, stats);
      }

      case '/api/stats/history': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await monitor.readHistory(query.get('hours') ?? 24));
      }

      case '/api/stats/stream': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return await openStatsStream(req, res);
      }

      case '/api/services':
      case '/api/systemd':
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await systemd.list());

      case '/api/systemd/logs': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        if (!config.systemdUnits.length) throw new PanelError(501, '未配置 systemd 服务白名单（PANEL_SYSTEMD_SERVICES）');
        return sendJson(res, 200, await systemd.logs(query.get('unit') ?? '', normalizeLines(query.get('lines'), { min: 10, max: 500, fallback: 100 })));
      }

      case '/api/systemd/restart': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const result = await runAuthorized(req, 'systemd.restart', { unit: body.unit }, (canonical) => systemd.restart(canonical.target));
        return sendJson(res, 200, result);
      }

      case '/api/docker':
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await docker.list());

      case '/api/docker/logs': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await docker.logs(query.get('name') ?? '', normalizeLines(query.get('lines'), { min: 10, max: 500, fallback: 100 })));
      }

      case '/api/docker/inspect': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await docker.inspect(query.get('name') ?? ''));
      }

      case '/api/docker/stats': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await docker.stats(query.get('name') ?? ''));
      }

      case '/api/docker/port': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await docker.port(query.get('name') ?? ''));
      }

      case '/api/docker/doctor':
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await docker.doctor());

      case '/api/docker/action': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const act = String(body.action || '');
        if (!['start', 'stop', 'restart'].includes(act)) throw new PanelError(400, '仅支持 start、stop、restart');
        const result = await runAuthorized(req, `docker.${act}`, { name: body.name }, (canonical) => docker.action(canonical.target, act));
        return sendJson(res, 200, result);
      }

      case '/api/compose':
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await compose.list());

      case '/api/compose/ps': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await compose.ps(query.get('name') ?? ''));
      }

      case '/api/compose/logs': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await compose.logs(query.get('name') ?? '', normalizeLines(query.get('lines'), { min: 10, max: 500, fallback: 100 })));
      }

      case '/api/compose/action': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const act = String(body.action || '');
        if (!['up', 'pull', 'stop', 'restart'].includes(act)) throw new PanelError(400, '仅支持 up、pull、stop、restart');
        const payload = { name: body.name };
        const result = await runAuthorized(req, `compose.${act}`, payload, (canonical) => compose.action(canonical.target, act));
        return sendJson(res, 200, result);
      }

      case '/api/compose/update': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const payload = { name: body.name };
        const result = await runAuthorized(req, 'compose.update', payload, (canonical) => compose.update(canonical.target));
        return sendJson(res, 200, result);
      }

      case '/api/compose/rollback': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const payload = { name: body.name };
        const result = await runAuthorized(req, 'compose.rollback', payload, (canonical) => compose.rollback(canonical.target));
        return sendJson(res, 200, result);
      }

      case '/api/confirm': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        assertWritable(body.action);
        if (!isMutationAction(body.action)) throw new PanelError(400, '不支持的敏感操作');
        const canonical = canonicalTarget(body.action, body.payload ?? {}, config);
        const issued = confirm.issue({ action: body.action, target: canonical.target, summary: canonical.summary, digest: canonical.digest });
        return sendJson(res, 200, { token: issued.token, expiresAt: issued.expiresAt, summary: canonical.summary, action: body.action, digest: canonical.digest });
      }

      case '/api/files':
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await files.list(query.get('path') ?? ''));

      case '/api/files/read':
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await files.readText(query.get('path') ?? ''));

      case '/api/files/download': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        const info = await files.fileForDownload(query.get('path') ?? '');
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': info.size,
          'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(info.name)}`,
        });
        await new Promise((resolve) => {
          const stream = createReadStream(info.abs);
          stream.on('error', () => { res.destroy(); resolve(); });
          res.on('close', resolve);
          stream.pipe(res);
        });
        return undefined;
      }

      case '/api/files/mkdir': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const result = await runAuthorized(req, 'files.mkdir', { path: body.path }, async (canonical) => ({ ok: true, ...(await files.mkdir(canonical.target)), message: `已创建文件夹：${canonical.target}` }));
        return sendJson(res, 200, result);
      }

      case '/api/files/write': {
        if (method !== 'PUT') return methodNotAllowed(res, 'PUT');
        const body = await json();
        const payload = { path: body.path };
        if (body.contentSha256 !== undefined) payload.contentSha256 = body.contentSha256;
        const result = await runAuthorized(req, 'files.write', payload, async (canonical) => {
          if (payload.contentSha256 !== undefined) {
            if (typeof payload.contentSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(payload.contentSha256)) {
              throw new PanelError(400, '内容摘要必须是 64 位小写十六进制 SHA-256');
            }
            const actual = sha256Hex(Buffer.from(String(body.content ?? ''), 'utf8'));
            if (actual !== payload.contentSha256) throw new PanelError(409, '写入内容与确认摘要不一致，已拒绝保存', { code: 'CONTENT_DIGEST_MISMATCH' });
          }
          const saved = await files.writeText(canonical.target, body.content, { expectedSha256: body.sha256 ?? undefined, mustNotExist: body.createOnly === true });
          return { ok: true, ...saved, message: saved.created ? `已创建文件：${saved.path}` : `已保存文件：${saved.path}` };
        });
        return sendJson(res, 200, result);
      }

      case '/api/files/upload': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const dir = query.get('path') ?? '';
        const name = query.get('name') ?? '';
        const shaParam = query.get('sha256');
        const payload = { path: dir, name };
        if (shaParam !== null && shaParam !== '') payload.contentSha256 = shaParam;
        const result = await runAuthorized(req, 'files.upload', payload, async (canonical) => {
          const contentType = String(req.headers['content-type'] || '').toLowerCase();
          if (!contentType.startsWith('application/octet-stream')) throw new PanelError(415, '上传请求必须使用 Content-Type: application/octet-stream');
          const contentLength = Number(req.headers['content-length']);
          if (Number.isFinite(contentLength) && contentLength > config.maxUploadBytes) {
            throw new PanelError(413, `文件超过上传上限（${Math.floor(config.maxUploadBytes / 1024 / 1024)} MB）`);
          }
          const buffer = await readRawBody(req, config.maxUploadBytes, `文件超过上传上限（${Math.floor(config.maxUploadBytes / 1024 / 1024)} MB）`);
          if (payload.contentSha256 !== undefined) {
            if (!/^[0-9a-f]{64}$/.test(payload.contentSha256)) throw new PanelError(400, '内容摘要必须是 64 位小写十六进制 SHA-256');
            if (sha256Hex(buffer) !== payload.contentSha256) throw new PanelError(409, '上传内容与确认摘要不一致，已拒绝保存', { code: 'CONTENT_DIGEST_MISMATCH' });
          }
          const saved = await files.writeUpload(dir, name, buffer);
          return { ok: true, ...saved, message: `已上传文件：${canonical.target}` };
        });
        return sendJson(res, 200, result);
      }

      case '/api/files/delete': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const result = await runAuthorized(req, 'files.delete', { path: body.path }, async (canonical) => {
          const info = await files.resolveExisting(canonical.target);
          if (info.type === 'dir') {
            const listing = await files.list(canonical.target);
            if (listing.entries.length > 0) throw new PanelError(409, '目录非空，仅支持删除空目录（可使用「删除到回收站」递归删除）');
          }
          const moved = await trash.moveToTrash(canonical.target);
          return { ok: true, path: moved.path, type: moved.type, trashId: moved.id, message: `已移入回收站：${moved.path}` };
        });
        return sendJson(res, 200, result);
      }

      case '/api/files/rename': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const result = await runAuthorized(req, 'files.rename', { path: body.path, name: body.name }, (canonical) => files.rename(canonical.target, body.name));
        return sendJson(res, 200, result);
      }

      case '/api/files/move': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const payload = { path: body.path, to: body.to };
        const result = await runAuthorized(req, 'files.move', payload, (canonical) => files.move(body.path, body.to));
        return sendJson(res, 200, result);
      }

      case '/api/files/copy': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const payload = { path: body.path, to: body.to };
        const result = await runAuthorized(req, 'files.copy', payload, (canonical) => files.copy(body.path, body.to));
        return sendJson(res, 200, result);
      }

      case '/api/files/trash': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const result = await runAuthorized(req, 'files.trash', { path: body.path }, (canonical) => trash.moveToTrash(canonical.target));
        return sendJson(res, 200, result);
      }

      case '/api/files/zip': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        const paths = query.getAll('path');
        const collected = await files.collectForZip(paths);
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': 'attachment; filename="litepanel-files.zip"',
          'Cache-Control': 'no-store',
        });
        let clientClosed = false;
        res.on('close', () => { clientClosed = true; });
        await streamZipToResponse(res, collected.files, { closed: () => clientClosed });
        return undefined;
      }

      case '/api/trash': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, { ...(await trash.list()), writeEnabled: config.writeEnabled });
      }

      case '/api/trash/restore': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const result = await runAuthorized(req, 'files.restore', { id: body.id }, (canonical) => trash.restore(canonical.target));
        return sendJson(res, 200, result);
      }

      case '/api/trash/purge': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const result = await runAuthorized(req, 'files.purge', { id: body.id }, (canonical) => trash.purge(canonical.target));
        return sendJson(res, 200, result);
      }

      case '/api/trash/empty': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const result = await runAuthorized(req, 'files.trash.empty', {}, () => trash.empty());
        return sendJson(res, 200, result);
      }

      case '/api/trash/prune': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const result = await runAuthorized(req, 'files.trash.prune', {}, () => trash.prune());
        return sendJson(res, 200, result);
      }

      case '/api/caddy':
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await caddy.list());

      case '/api/caddy/preview': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        return sendJson(res, 200, caddy.preview(body));
      }

      case '/api/caddy/preflight': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        return sendJson(res, 200, await caddy.preflight(body));
      }

      case '/api/caddy/apply': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const payload = { domain: body.domain, port: body.port, tls: body.tls };
        const result = await runAuthorized(req, 'caddy.apply', payload, () => caddy.apply(payload));
        return sendJson(res, 200, result);
      }

      case '/api/caddy/delete': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const result = await runAuthorized(req, 'caddy.delete', { domain: body.domain }, async (canonical) => {
          const removed = await caddy.remove(canonical.target);
          await waf.cleanup(canonical.target).catch(() => {});
          return removed;
        });
        return sendJson(res, 200, result);
      }

      case '/api/waf':
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, { ...(await waf.list()), writeEnabled: config.writeEnabled });

      case '/api/waf/apply': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const mode = String(body.mode || '');
        if (!['observe', 'protect'].includes(mode)) throw new PanelError(400, 'WAF 模式只能是 observe 或 protect');
        const payload = { domain: body.domain, mode };
        const result = await runAuthorized(req, `waf.${mode}`, payload, () => waf.apply(payload));
        return sendJson(res, 200, result);
      }

      case '/api/waf/revoke': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const payload = { domain: body.domain };
        const result = await runAuthorized(req, 'waf.revoke', payload, () => waf.revoke(payload.domain));
        return sendJson(res, 200, result);
      }

      case '/api/sites':
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, { ...(await staticSites.list()), writeEnabled: config.writeEnabled });

      case '/api/sites/preview': {
        if (method === 'GET') {
          return sendJson(res, 200, await staticSites.readPreview(query.get('project') ?? '', query.get('previewId') ?? '', query.get('file') || 'index.html'));
        }
        if (method !== 'POST') return methodNotAllowed(res, 'GET, POST');
        const body = await json();
        const payload = { project: body.project, commit: body.commit };
        const result = await runAuthorized(req, 'site.preview', payload, () => staticSites.preview(payload.project, payload.commit));
        return sendJson(res, 200, result);
      }

      case '/api/sites/publish': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const payload = { project: body.project, previewId: body.previewId };
        const result = await runAuthorized(req, 'site.publish', payload, () => staticSites.publish(payload.project, payload.previewId));
        return sendJson(res, 200, result);
      }

      case '/api/sites/rollback': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const payload = { project: body.project };
        const result = await runAuthorized(req, 'site.rollback', payload, () => staticSites.rollback(payload.project));
        return sendJson(res, 200, result);
      }

      case '/api/backups':
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        {
          let remoteBackups = [];
          let remoteError = '';
          if (offsite) {
            try {
              remoteBackups = await offsite.list();
            } catch (error) {
              remoteError = error.message || '异地备份目录不可用';
            }
          }
          return sendJson(res, 200, {
            backups: await backup.list(),
            snapshots: await backup.listSnapshots(),
            schedule: settings.get().backupSchedule,
            state: scheduler.describe(),
            drills: await backup.listDrills(),
            encryption: { configured: Boolean(config.backupKeyFile) },
            remote: {
              configured: Boolean(config.backupRemoteDir),
              retention: settings.get().backupSchedule.remoteRetention,
              backups: remoteBackups,
              error: remoteError,
            },
            writeEnabled: config.writeEnabled,
            authMode: config.authMode,
          });
        }

      case '/api/backups/create': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        if (body.encrypt !== undefined && typeof body.encrypt !== 'boolean') throw new PanelError(400, 'encrypt 必须是布尔值');
        if (body.remote !== undefined && typeof body.remote !== 'boolean') throw new PanelError(400, 'remote 必须是布尔值');
        const payload = { kind: body.kind, path: body.path };
        if (body.encrypt !== undefined) payload.encrypt = body.encrypt;
        if (body.remote !== undefined) payload.remote = body.remote;
        const result = await runAuthorized(req, 'backup.create', payload, async () => {
          const item = await backup.create({ ...payload, encrypt: payload.encrypt === true, remote: payload.remote === true });
          const notes = [];
          if (item.encrypted) notes.push('AES-256-GCM 加密');
          if (item.remoteSyncedAt) notes.push('已同步异地并校验');
          return { ok: true, backup: item, message: `备份完成：${item.id}${notes.length ? `（${notes.join('，')}）` : ''}` };
        });
        return sendJson(res, 200, result);
      }

      case '/api/backups/drill': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const result = await runAuthorized(req, 'backup.drill', { id: body.id }, (canonical) => backup.drill(canonical.target));
        return sendJson(res, 200, result);
      }

      case '/api/backups/preview': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        return sendJson(res, 200, await backup.previewRestore(body.id));
      }

      case '/api/backups/restore': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const result = await runAuthorized(req, 'backup.restore', { id: body.id }, (canonical) => backup.restore(canonical.target));
        return sendJson(res, 200, result);
      }

      case '/api/backups/rollback': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const result = await runAuthorized(req, 'backup.rollback', { id: body.id }, (canonical) => backup.rollbackSnapshot(canonical.target));
        return sendJson(res, 200, result);
      }

      case '/api/backups/delete': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const result = await runAuthorized(req, 'backup.delete', { id: body.id }, (canonical) => backup.remove(canonical.target));
        return sendJson(res, 200, result);
      }

      case '/api/environment': {
        if(method==='GET') return sendJson(res,200,await setup.read());
        if(method!=='POST')return methodNotAllowed(res,'GET, POST');
        const body=await json();
        const result=await runAuthorized(req,'environment.install',body,async()=>{
          if(!managedShop)throw new PanelError(403,'未启用环境管理');
          if((await shop.read()).ready)throw new PanelError(409,'商店引擎已连接');
          return setup.start();
        });
        return sendJson(res,202,result);
      }
      case '/api/shop/health':
        if(method!=='GET')return methodNotAllowed(res,'GET');
        return sendJson(res,200,await appHealth(shop,query.get('id')));
      case '/api/shop':
        if (method !== 'GET') return methodNotAllowed(res,'GET');
        return sendJson(res,200,await shop.read());
      case '/api/shop/check': {
        if (method !== 'POST') return methodNotAllowed(res,'POST');
        const {id} = await json();
        if (typeof id!=='string') throw new PanelError(400,'请指定应用');
        return sendJson(res,200,await shop.read(id));
      }
      case '/api/shop/action': {
        if (method !== 'POST') return methodNotAllowed(res,'POST');
        const {op,payload} = await json();
        if (!['install','start','stop','remove','publish'].includes(op) || !payload || typeof payload!=='object' || Array.isArray(payload))
          throw new PanelError(400,'商店操作参数无效');
        const result=await runAuthorized(req,'shop.'+op,payload,()=>shop.mutate(op,payload));
        return sendJson(res,200,result);
      }
      case '/api/templates':
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, { templates: listTemplates(), writeEnabled: config.writeEnabled });

      case '/api/templates/preview': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const template = getTemplate(body.id);
        return sendJson(res, 200, { id: template.id, name: template.name, description: template.description, note: template.note, files: template.files });
      }

      case '/api/templates/apply': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const payload = { id: body.id, path: body.path };
        const result = await runAuthorized(req, 'templates.apply', payload, () => applyTemplate({ files, id: payload.id, path: payload.path }));
        return sendJson(res, 200, result);
      }

      case '/api/audit': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        const limit = Math.min(500, Math.max(1, Math.trunc(Number(query.get('limit')) || 100)));
        const offset = Math.max(0, Math.trunc(Number(query.get('offset')) || 0));
        const result = await audit.query({
          limit, offset,
          action: query.get('action') ?? '',
          ok: query.get('ok') ?? '',
          from: query.get('from') ?? '',
          to: query.get('to') ?? '',
        });
        return sendJson(res, 200, {
          entries: result.entries, limit: result.limit, offset: result.offset, hasMore: result.hasMore,
          chain: audit.chainStatus(),
        });
      }

      case '/api/audit/verify': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await audit.verify());
      }

      case '/api/audit/export': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        const exported = await audit.exportData(query.get('format') ?? 'json', {
          action: query.get('action') ?? '', ok: query.get('ok') ?? '',
          from: query.get('from') ?? '', to: query.get('to') ?? '',
        });
        const body = Buffer.from(exported.body, 'utf8');
        res.writeHead(200, {
          'Content-Type': exported.contentType,
          'Content-Length': body.length,
          'Content-Disposition': `attachment; filename="${exported.filename}"`,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return undefined;
      }

      case '/api/fleet':
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, { ...fleet.status(), writeEnabled: config.writeEnabled, centerVersion: VERSION });

      case '/api/fleet/refresh': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        if (!fleet.status().enabled) return sendJson(res, 200, { ...fleet.status(), writeEnabled: config.writeEnabled, centerVersion: VERSION, message: '未配置 Fleet 节点' });
        await fleet.refresh();
        return sendJson(res, 200, { ...fleet.status(), writeEnabled: config.writeEnabled, centerVersion: VERSION, message: '已完成 Fleet 聚合刷新' });
      }

      case '/api/fleet/node': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const op = String(body.op || '');
        const actions = { add: 'fleet.add', update: 'fleet.update', remove: 'fleet.remove' };
        if (!actions[op]) throw new PanelError(400, 'op 只能是 add、update 或 remove');
        const payload = { op, id: body.id, name: body.name, url: body.url, token: body.token };
        const result = await runAuthorized(req, actions[op], payload, async () => {
          if (op === 'add') return await fleet.addNode(payload);
          if (op === 'update') return await fleet.updateNode(payload);
          return await fleet.removeNode(payload.id);
        });
        return sendJson(res, 200, { ...result, fleet: { ...fleet.status(), writeEnabled: config.writeEnabled, centerVersion: VERSION } });
      }

      case '/api/settings':
        if (method === 'GET') return sendJson(res, 200, { settings: redactSettings(settings.get()), loadWarning: settings.loadWarning || '' });
        if (method === 'PUT') {
          const body = await json();
          const result = await runAuthorized(req, 'settings.update', {}, async () => {
            const saved = await settings.update(body.settings);
            scheduler.reschedule();
            if (saved.audit) await audit.configure({ maxBytes: saved.audit.maxBytes, retentionDays: saved.audit.retentionDays });
            return { ok: true, settings: redactSettings(saved), message: '设置已保存' };
          });
          return sendJson(res, 200, result);
        }
        return methodNotAllowed(res, 'GET, PUT');

      case '/api/alerts':
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, alerts.summary());

      case '/api/alerts/silence': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const body = await json();
        const payload = { minutes: Number(body.minutes) };
        const result = await runAuthorized(req, 'alerts.silence', payload, async () => {
          const minutes = payload.minutes;
          const muteUntil = minutes === 0 ? '' : new Date(now() + minutes * 60_000).toISOString();
          await settings.update({ alerts: { muteUntil } });
          return {
            ok: true, minutes, muteUntil,
            message: minutes === 0 ? '已取消告警静默' : `告警已静默 ${minutes} 分钟（期间仍记录历史，但不发送外部通知）`,
            alerts: alerts.summary(),
          };
        });
        return sendJson(res, 200, result);
      }

      case '/api/notifications':
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, { ...notifier.summary(), writeEnabled: config.writeEnabled });

      case '/api/notifications/test': {
        if (method !== 'POST') return methodNotAllowed(res, 'POST');
        const result = await runAuthorized(req, 'notify.test', {}, () => notifier.test());
        return sendJson(res, 200, result);
      }

      case '/api/reports/weekly': {
        if (method !== 'GET') return methodNotAllowed(res, 'GET');
        return sendJson(res, 200, await report.weekly({ offset: query.get('offset') ?? 0 }));
      }

      default:
        return sendJson(res, 404, { error: '未找到' });
    }
  }

  const listener = (req, res) => {
    const startedAt = performance.now();
    handle(req, res).catch((error) => {
      if (res.headersSent) {
        try { res.destroy(); } catch { /* 忽略 */ }
        return;
      }
      if (error instanceof PanelError) {
        const payload = { error: error.message };
        if (error.code) payload.code = error.code;
        if (error.detail) payload.detail = error.detail;
        sendJson(res, error.status, payload);
      } else {
        logger.error?.('[panel] 未处理异常：', error);
        sendJson(res, 500, { error: '服务器内部错误' });
      }
    }).finally(() => {
      monitor.recordRequest(performance.now() - startedAt);
    });
  };
  const server=http.createServer(listener);

  async function close() {
    clearInterval(alertTimer);
    sseShutdown();
    fleet.close();
    scheduler.stop();
    monitor.stop();
    notifier.stop();
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    await Promise.allSettled([
      audit.flush(), settings.flush(), scheduler.saveState(), alerts.flush(), notifier.flush(), report.flush(),
      trash.flush(), fleet.flush(), monitor.flush(),
    ]);
  }

  return {
    server, listener, config, token, close, meta, auth,
    modules: {
      audit, confirm, settings, monitor, files, trash, fleet, systemd, docker, caddy, compose, waf, staticSites,
      backup, scheduler, alerts, notifier, report, offsite, runner, auth,
    },
  };
}
