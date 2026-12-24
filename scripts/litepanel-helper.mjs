#!/usr/bin/env node
// LitePanel 独立最小权限特权助手（零第三方依赖）。
// 面板进程只通过 Unix 套接字提交“动作 + 白名单目标”，不持有 Docker 套接字或通用 sudo。
// 助手自行校验 HMAC-SHA256 签名、时间窗与一次性 nonce，并再次按白名单构造固定命令与参数数组；
// 绝不执行任意命令/参数，绝不经过 shell；输出脱敏、截断，并设置超时与大小上限。
import path from 'node:path';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const HELPER_PROTOCOL = 'litepanel-helper-v1';
export const HELPER_CLIENT_TIMEOUT_MS = 35_000;
export const HELPER_MAX_RESPONSE_BYTES = 64 * 1024;
export const HELPER_ACTIONS = Object.freeze([
  'systemd.restart',
  'docker.start', 'docker.stop', 'docker.restart',
  'caddy.validate', 'caddy.reload',
]);

const DEFAULT_SOCKET = '/run/litepanel-helper/helper.sock';
const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_OUTPUT_CHARS = 4000;
const MAX_SECRET_BYTES = 4096;
const MIN_SECRET_BYTES = 32;
const MAX_NONCE_ENTRIES = 4096;
const UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9@._:-]*\.service$/;
const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const ACTION_RE = /^[a-z][a-z0-9.]{2,63}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const SIGNATURE_RE = /^[0-9a-f]{64}$/;
const REQUEST_FIELDS = new Set(['version', 'action', 'target', 'timestamp', 'nonce', 'signature']);

export class HelperError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'HelperError';
    this.code = code;
    this.status = status;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function redactSecrets(input) {
  if (typeof input !== 'string') return '';
  return input
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[已脱敏私钥]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1***:***@')
    .replace(/((?:password|passwd|pwd|secret|token|api[_-]?key|authorization)\s*[=:]\s*)(?!Bearer\s+\*\*\*)[^\s,;&]+/gi, '$1***');
}

function clipText(text, maxChars = MAX_OUTPUT_CHARS) {
  const value = String(text ?? '');
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n…（已截断，共 ${value.length} 字符）`;
}

function secretBuffer(secret) {
  let key;
  if (Buffer.isBuffer(secret)) key = secret;
  else if (typeof secret === 'string') key = Buffer.from(secret, 'utf8');
  else throw new Error('助手密钥必须是 Buffer 或字符串');
  if (key.length < MIN_SECRET_BYTES) throw new Error(`助手密钥至少需要 ${MIN_SECRET_BYTES} 字节`);
  if (key.length > MAX_SECRET_BYTES) throw new Error(`助手密钥不能超过 ${MAX_SECRET_BYTES} 字节`);
  return key;
}

function absolutePath(value, label) {
  const raw = String(value ?? '').trim();
  if (!raw || !path.isAbsolute(raw)) throw new HelperError('CONFIG', `${label}必须是绝对路径`);
  return path.resolve(raw);
}

function normalizeUnit(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || raw.length > 120 || raw.includes('..')) return '';
  const unit = raw.endsWith('.service') ? raw : `${raw}.service`;
  return UNIT_RE.test(unit) ? unit : '';
}

function parseUnits(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return [];
  const list = String(raw).split(',').map((item) => item.trim()).filter(Boolean);
  if (list.length > 12) throw new HelperError('CONFIG', 'PANEL_SYSTEMD_SERVICES 最多 12 个单元');
  const units = [];
  for (const item of list) {
    const unit = normalizeUnit(item);
    if (!unit) throw new HelperError('CONFIG', `PANEL_SYSTEMD_SERVICES 单元名无效：${item}`);
    if (units.includes(unit)) throw new HelperError('CONFIG', `PANEL_SYSTEMD_SERVICES 单元重复：${unit}`);
    units.push(unit);
  }
  return units;
}

function parseContainers(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return [];
  const list = String(raw).split(',').map((item) => item.trim()).filter(Boolean);
  if (list.length > 20) throw new HelperError('CONFIG', 'PANEL_DOCKER_CONTAINERS 最多 20 个容器');
  const containers = [];
  for (const item of list) {
    if (!CONTAINER_RE.test(item)) throw new HelperError('CONFIG', `PANEL_DOCKER_CONTAINERS 容器名无效：${item}`);
    if (containers.includes(item)) throw new HelperError('CONFIG', `PANEL_DOCKER_CONTAINERS 容器重复：${item}`);
    containers.push(item);
  }
  return containers;
}

function parseWindowSeconds(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return 30_000;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 5 || seconds > 120) {
    throw new HelperError('CONFIG', 'PANEL_HELPER_WINDOW_SECONDS 必须在 5–120 秒之间');
  }
  return Math.trunc(seconds * 1000);
}

export function loadHelperConfig(env = process.env) {
  const bins = {
    systemctl: absolutePath(env.PANEL_HELPER_SYSTEMCTL || '/usr/bin/systemctl', 'PANEL_HELPER_SYSTEMCTL'),
    docker: absolutePath(env.PANEL_HELPER_DOCKER || '/usr/bin/docker', 'PANEL_HELPER_DOCKER'),
    caddy: absolutePath(env.PANEL_HELPER_CADDY || '/usr/bin/caddy', 'PANEL_HELPER_CADDY'),
  };
  const caddyDir = env.PANEL_CADDY_DIR ? absolutePath(env.PANEL_CADDY_DIR, 'PANEL_CADDY_DIR') : '';
  const caddySystemFile = env.PANEL_CADDY_SYSTEM_FILE ? absolutePath(env.PANEL_CADDY_SYSTEM_FILE, 'PANEL_CADDY_SYSTEM_FILE') : '';
  return Object.freeze({
    socketPath: env.PANEL_HELPER_SOCKET ? absolutePath(env.PANEL_HELPER_SOCKET, 'PANEL_HELPER_SOCKET') : DEFAULT_SOCKET,
    secretFile: env.PANEL_HELPER_SECRET_FILE ? absolutePath(env.PANEL_HELPER_SECRET_FILE, 'PANEL_HELPER_SECRET_FILE') : '',
    windowMs: parseWindowSeconds(env.PANEL_HELPER_WINDOW_SECONDS),
    units: Object.freeze(parseUnits(env.PANEL_SYSTEMD_SERVICES)),
    containers: Object.freeze(parseContainers(env.PANEL_DOCKER_CONTAINERS)),
    bins: Object.freeze(bins),
    caddyManagedFile: caddyDir ? path.join(caddyDir, 'Caddyfile') : '',
    caddySystemFile,
  });
}

// ---------- 签名与请求校验 ----------

function canonicalRequest(request) {
  return [
    HELPER_PROTOCOL,
    String(request.version),
    request.action,
    request.target,
    String(request.timestamp),
    request.nonce,
  ].join('\n');
}

export function signRequest(secret, request) {
  if (!isPlainObject(request)) throw new Error('签名请求必须是对象');
  const payload = {
    version: request.version === undefined ? 1 : request.version,
    action: request.action,
    target: request.target,
    timestamp: request.timestamp,
    nonce: request.nonce,
  };
  return createHmac('sha256', secretBuffer(secret)).update(canonicalRequest(payload)).digest('hex');
}

export function verifyRequest({ request, secret, now = Date.now(), windowMs = 30_000 } = {}) {
  if (!isPlainObject(request)) throw new HelperError('BAD_REQUEST', '请求必须是 JSON 对象');
  for (const key of Object.keys(request)) {
    if (!REQUEST_FIELDS.has(key)) throw new HelperError('BAD_REQUEST', `请求包含不允许的字段：${key}`);
  }
  if (request.version !== 1) throw new HelperError('BAD_REQUEST', '请求协议版本无效');
  if (typeof request.action !== 'string' || !ACTION_RE.test(request.action)) throw new HelperError('BAD_REQUEST', '动作格式无效');
  if (typeof request.target !== 'string' || request.target.length < 1 || request.target.length > 256) throw new HelperError('BAD_REQUEST', '目标格式无效');
  if (!Number.isInteger(request.timestamp)) throw new HelperError('BAD_REQUEST', '时间戳必须是整数毫秒');
  if (typeof request.nonce !== 'string' || !NONCE_RE.test(request.nonce)) throw new HelperError('BAD_REQUEST', 'nonce 格式无效');
  if (typeof request.signature !== 'string' || !SIGNATURE_RE.test(request.signature)) throw new HelperError('UNAUTHORIZED', '签名格式无效');

  const expected = Buffer.from(signRequest(secret, request), 'hex');
  const supplied = Buffer.from(request.signature, 'hex');
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
    throw new HelperError('UNAUTHORIZED', '签名校验失败');
  }
  if (!Number.isFinite(now)) throw new HelperError('INTERNAL', '内部时钟不可用', 500);
  const limit = Math.max(1000, Math.trunc(Number(windowMs) || 30_000));
  if (Math.abs(now - request.timestamp) > limit) {
    throw new HelperError('STALE_REQUEST', '请求时间戳超出允许窗口（可能已过期或时钟不一致）');
  }
  return { action: request.action, target: request.target, timestamp: request.timestamp, nonce: request.nonce };
}

export function createNonceStore({ maxEntries = MAX_NONCE_ENTRIES } = {}) {
  const seen = new Map();
  const limit = Math.max(16, Math.trunc(Number(maxEntries) || MAX_NONCE_ENTRIES));
  return {
    consume(nonce, expiresAt, now) {
      for (const [key, expire] of seen) {
        if (expire <= now) seen.delete(key);
      }
      const previous = seen.get(nonce);
      if (previous !== undefined && previous > now) return 'replay';
      if (seen.size >= limit) return 'full';
      seen.set(nonce, expiresAt);
      return 'ok';
    },
    get size() {
      return seen.size;
    },
  };
}

// ---------- 路径与固定命令执行 ----------

async function lstatOrNull(file, lstatImpl) {
  try {
    return await lstatImpl(file);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  }
}

async function assertRegularExecutable(file, label, lstatImpl) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) {
    throw new HelperError('CONFIG', `${label}必须是绝对路径`, 500);
  }
  const info = await lstatOrNull(file, lstatImpl);
  if (!info) throw new HelperError('PATH_NOT_FOUND', `${label}不存在：${file}`);
  if (info.isSymbolicLink()) throw new HelperError('SYMLINK_REJECTED', `${label}不能是符号链接：${file}`);
  if (!info.isFile()) throw new HelperError('NOT_REGULAR_FILE', `${label}必须是普通文件：${file}`);
  if (process.platform !== 'win32' && typeof info.mode === 'number' && (info.mode & 0o111) === 0) {
    throw new HelperError('NOT_EXECUTABLE', `${label}没有可执行权限：${file}`, 500);
  }
}

async function assertSafeCaddyFile(file, label, lstatImpl) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) {
    throw new HelperError('PATH_NOT_ALLOWED', `${label}不在助手配置的白名单中`);
  }
  const root = path.parse(file).root;
  const chain = [];
  let current = path.resolve(file);
  while (true) {
    chain.push(current);
    const parent = path.dirname(current);
    if (current === root || parent === current) break;
    current = parent;
  }
  chain.reverse();
  for (const item of chain) {
    const info = await lstatOrNull(item, lstatImpl);
    if (!info) throw new HelperError('PATH_NOT_FOUND', `${label}路径不存在：${item}`);
    if (info.isSymbolicLink()) throw new HelperError('SYMLINK_REJECTED', `${label}路径包含符号链接：${item}`);
  }
  const finalInfo = await lstatOrNull(file, lstatImpl);
  if (!finalInfo || !finalInfo.isFile()) throw new HelperError('NOT_REGULAR_FILE', `${label}必须是普通文件：${file}`);
}

async function buildPlan(validated, config, lstatImpl) {
  const { action, target } = validated;
  const bins = config.bins || {};
  switch (action) {
    case 'systemd.restart': {
      if (!UNIT_RE.test(target) || !config.units.includes(target)) {
        throw new HelperError('WHITELIST_DENIED', 'systemd 单元不在助手白名单中（PANEL_SYSTEMD_SERVICES）', 403);
      }
      await assertRegularExecutable(bins.systemctl, 'systemctl 命令', lstatImpl);
      return { file: bins.systemctl, args: ['restart', target], timeoutMs: 20_000, maxBuffer: 128 * 1024, target };
    }
    case 'docker.start':
    case 'docker.stop':
    case 'docker.restart': {
      if (!CONTAINER_RE.test(target) || !config.containers.includes(target)) {
        throw new HelperError('WHITELIST_DENIED', '容器不在助手白名单中（PANEL_DOCKER_CONTAINERS）', 403);
      }
      const verb = action.slice('docker.'.length);
      await assertRegularExecutable(bins.docker, 'docker 命令', lstatImpl);
      return { file: bins.docker, args: [verb, target], timeoutMs: 30_000, maxBuffer: 128 * 1024, target };
    }
    case 'caddy.validate': {
      let file = '';
      if (target === 'managed') file = config.caddyManagedFile;
      else if (target === 'system') file = config.caddySystemFile;
      else throw new HelperError('PATH_NOT_ALLOWED', 'caddy.validate 只允许目标 system 或 managed');
      if (!file) throw new HelperError('PATH_NOT_ALLOWED', `${target === 'system' ? 'PANEL_CADDY_SYSTEM_FILE' : 'PANEL_CADDY_DIR'} 未配置，无法校验该配置`);
      await assertSafeCaddyFile(file, 'Caddy 配置', lstatImpl);
      await assertRegularExecutable(bins.caddy, 'caddy 命令', lstatImpl);
      return {
        file: bins.caddy,
        args: ['validate', '--config', file, '--adapter', 'caddyfile'],
        timeoutMs: 15_000,
        maxBuffer: 256 * 1024,
        target,
      };
    }
    case 'caddy.reload': {
      if (target !== 'caddy.service' || !config.units.includes('caddy.service')) {
        throw new HelperError('WHITELIST_DENIED', 'caddy.reload 只允许 caddy.service，且必须列入 PANEL_SYSTEMD_SERVICES', 403);
      }
      await assertRegularExecutable(bins.systemctl, 'systemctl 命令', lstatImpl);
      return { file: bins.systemctl, args: ['reload', 'caddy.service'], timeoutMs: 15_000, maxBuffer: 64 * 1024, target: 'caddy.service' };
    }
    default:
      throw new HelperError('UNKNOWN_ACTION', `未知动作：${action}`);
  }
}

export function createFixedExecutor({ execFileImpl = execFile } = {}) {
  return {
    async run(file, args, { timeoutMs = 15_000, maxBuffer = 128 * 1024 } = {}) {
      if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('固定命令必须是绝对路径');
      if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) throw new Error('命令参数必须是字符串数组');
      const timeout = Math.max(100, Math.min(120_000, Math.trunc(Number(timeoutMs) || 15_000)));
      const limit = Math.max(1024, Math.min(1024 * 1024, Math.trunc(Number(maxBuffer) || 128 * 1024)));
      return await new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
        let child;
        try {
          child = execFileImpl(file, args, {
            timeout,
            maxBuffer: limit,
            killSignal: 'SIGKILL',
            windowsHide: true,
            encoding: 'utf8',
            shell: false,
            env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', LANG: 'C' },
          }, (error, stdout, stderr) => {
            const cleanOut = redactSecrets(String(stdout ?? ''));
            const cleanErr = redactSecrets(String(stderr ?? ''));
            if (!error) {
              return finish({ ok: true, code: 0, signal: null, stdout: cleanOut, stderr: cleanErr, missing: false, timedOut: false, tooLarge: false, message: '' });
            }
            const result = {
              ok: false,
              code: typeof error.code === 'number' ? error.code : (error.code || null),
              signal: error.signal || null,
              stdout: cleanOut,
              stderr: cleanErr,
              missing: error.code === 'ENOENT',
              timedOut: Boolean(error.killed) || error.code === 'ETIMEDOUT',
              tooLarge: error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
              message: '',
            };
            result.message = result.missing
              ? '未找到固定命令'
              : result.timedOut
                ? `命令执行超时（${timeout} ms）`
                : result.tooLarge
                  ? '命令输出超过大小限制'
                  : `命令执行失败（退出码 ${result.code ?? '未知'}）`;
            return finish(result);
          });
        } catch (error) {
          return finish({
            ok: false, code: null, signal: null, stdout: '', stderr: '',
            missing: false, timedOut: false, tooLarge: false, message: `无法执行固定命令：${error.message}`,
          });
        }
        if (child && typeof child.on === 'function') child.on('error', () => {});
      });
    },
  };
}

function errorResponse(error) {
  if (error instanceof HelperError) return { ok: false, error: { code: error.code, message: error.message } };
  return { ok: false, error: { code: 'INTERNAL', message: '助手内部错误' } };
}

export function createHelper({
  secret,
  config,
  executor = createFixedExecutor(),
  now = Date.now,
  windowMs = config?.windowMs ?? 30_000,
  lstatImpl = lstat,
  maxOutputChars = MAX_OUTPUT_CHARS,
  maxNonceEntries = MAX_NONCE_ENTRIES,
} = {}) {
  const key = secretBuffer(secret);
  if (!config || !Array.isArray(config.units) || !Array.isArray(config.containers)) {
    throw new Error('助手配置无效');
  }
  const nonces = createNonceStore({ maxEntries: maxNonceEntries });
  const limit = Math.max(1000, Math.trunc(Number(windowMs) || 30_000));
  const outputLimit = Math.max(256, Math.min(MAX_OUTPUT_CHARS, Math.trunc(Number(maxOutputChars) || MAX_OUTPUT_CHARS)));

  async function handle(request) {
    const started = now();
    let validated;
    try {
      validated = verifyRequest({ request, secret: key, now: started, windowMs: limit });
    } catch (error) {
      return errorResponse(error);
    }
    const nonceState = nonces.consume(validated.nonce, validated.timestamp + limit, started);
    if (nonceState === 'replay') return errorResponse(new HelperError('REPLAY', '请求 nonce 已使用（重放被拒绝）', 409));
    if (nonceState === 'full') return errorResponse(new HelperError('BUSY', 'nonce 缓存已满，请稍后重试', 429));

    try {
      const plan = await buildPlan(validated, config, lstatImpl);
      const result = await executor.run(plan.file, plan.args, { timeoutMs: plan.timeoutMs, maxBuffer: plan.maxBuffer });
      if (!result || !result.ok) {
        const summary = result?.message || '固定命令执行失败';
        const detail = clipText(redactSecrets(String(result?.stderr || '').trim()), 300);
        return errorResponse(new HelperError('COMMAND_FAILED', detail ? `${summary}：${detail}` : summary, 502));
      }
      return {
        ok: true,
        data: {
          action: validated.action,
          target: plan.target,
          code: result.code ?? 0,
          stdout: clipText(redactSecrets(String(result.stdout ?? '')), outputLimit),
          stderr: clipText(redactSecrets(String(result.stderr ?? '')), outputLimit),
          durationMs: Math.max(0, now() - started),
        },
      };
    } catch (error) {
      return errorResponse(error);
    }
  }

  return {
    handle,
    nonces,
    verify: (request) => verifyRequest({ request, secret: key, now: now(), windowMs: limit }),
  };
}

// ---------- 密钥与 Unix 套接字服务 ----------

export async function readSecretFile(file, {
  lstatImpl = lstat,
  readFileImpl = readFile,
  platform = process.platform,
} = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('PANEL_HELPER_SECRET_FILE 必须是绝对路径');
  const info = await lstatOrNull(file, lstatImpl);
  if (!info) throw new Error(`助手密钥文件不存在：${file}`);
  if (info.isSymbolicLink()) throw new Error('助手密钥文件不能是符号链接');
  if (!info.isFile()) throw new Error('助手密钥文件必须是普通文件');
  if (platform !== 'win32' && typeof info.mode === 'number') {
    if ((info.mode & 0o022) !== 0) throw new Error('助手密钥文件不得对组或其他用户可写（请设为 0640 或 0600）');
    if ((info.mode & 0o004) !== 0) throw new Error('助手密钥文件不得对其他用户可读（请设为 0640 或 0600）');
  }
  if (typeof info.size === 'number' && info.size > MAX_SECRET_BYTES) throw new Error('助手密钥文件过大');
  const raw = String(await readFileImpl(file, 'utf8')).trim();
  if (raw.length < MIN_SECRET_BYTES || raw.length > MAX_SECRET_BYTES) {
    throw new Error(`助手密钥长度必须在 ${MIN_SECRET_BYTES}–${MAX_SECRET_BYTES} 字节之间`);
  }
  return Buffer.from(raw, 'utf8');
}

// ---------- 可选客户端（Web 面板显式启用后通过 Unix 套接字调用助手） ----------

function normalizeClientSocketPath(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (process.platform === 'win32' && /^\\\\[.?]\\pipe\\[A-Za-z0-9._-]+$/i.test(raw)) return raw;
  if (!path.isAbsolute(raw)) return '';
  return path.resolve(raw);
}

function clientFailure(code, message) {
  return { ok: false, error: { code, message } };
}

function parseHelperResponse(text) {
  let response;
  try {
    response = JSON.parse(text);
  } catch {
    return clientFailure('PROTOCOL', '特权助手响应不是有效 JSON');
  }
  if (!isPlainObject(response) || typeof response.ok !== 'boolean') {
    return clientFailure('PROTOCOL', '特权助手响应格式无效');
  }
  if (response.ok) {
    if (!isPlainObject(response.data)) return clientFailure('PROTOCOL', '特权助手响应缺少数据');
    const data = response.data;
    return {
      ok: true,
      data: {
        action: typeof data.action === 'string' ? data.action : '',
        target: typeof data.target === 'string' ? data.target : '',
        code: Number.isInteger(data.code) ? data.code : 0,
        stdout: typeof data.stdout === 'string' ? data.stdout : '',
        stderr: typeof data.stderr === 'string' ? data.stderr : '',
        durationMs: Number.isFinite(data.durationMs) ? data.durationMs : 0,
      },
    };
  }
  const error = isPlainObject(response.error) ? response.error : {};
  const code = typeof error.code === 'string' && error.code ? error.code.slice(0, 64) : 'INTERNAL';
  const message = typeof error.message === 'string' && error.message ? error.message.slice(0, 1000) : '特权助手请求失败';
  return clientFailure(code, message);
}

export async function createHelperClient({
  socketPath,
  secret,
  secretFile,
  timeoutMs = HELPER_CLIENT_TIMEOUT_MS,
  maxRequestBytes = MAX_REQUEST_BYTES,
  maxResponseBytes = HELPER_MAX_RESPONSE_BYTES,
  now = Date.now,
  lstatImpl = lstat,
  nonceFactory = () => randomBytes(18).toString('base64url'),
  createConnection = (options) => net.createConnection(options),
} = {}) {
  const finalSocket = normalizeClientSocketPath(socketPath);
  if (!finalSocket) throw new Error('特权助手套接字必须是绝对路径');
  let key;
  if (secret !== undefined) {
    key = Buffer.from(secretBuffer(secret));
  } else {
    if (!secretFile) throw new Error('缺少特权助手密钥文件（PANEL_HELPER_SECRET_FILE）');
    key = await readSecretFile(secretFile, { lstatImpl });
  }
  const defaultTimeout = Math.max(100, Math.min(120_000, Math.trunc(Number(timeoutMs) || HELPER_CLIENT_TIMEOUT_MS)));
  const requestLimit = Math.max(1024, Math.min(MAX_REQUEST_BYTES, Math.trunc(Number(maxRequestBytes) || MAX_REQUEST_BYTES)));
  const responseLimit = Math.max(1024, Math.min(1024 * 1024, Math.trunc(Number(maxResponseBytes) || HELPER_MAX_RESPONSE_BYTES)));

  function exchange(line, timeout) {
    return new Promise((resolve) => {
      let settled = false;
      let buffer = Buffer.alloc(0);
      let socket = null;
      const timer = setTimeout(() => {
        finish(clientFailure('TIMEOUT', `特权助手请求超时（${timeout} ms）`));
      }, timeout);
      if (typeof timer.unref === 'function') timer.unref();
      function finish(result) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (socket) {
          try { socket.destroy(); } catch { /* 忽略关闭错误 */ }
        }
        resolve(result);
      }
      try {
        socket = createConnection({ path: finalSocket });
      } catch (error) {
        finish(clientFailure('UNAVAILABLE', `无法连接特权助手（${error.code || '连接失败'}）`));
        return;
      }
      socket.on('connect', () => {
        try {
          socket.write(line);
        } catch (error) {
          finish(clientFailure('UNAVAILABLE', `无法向特权助手发送请求（${error.code || '写入失败'}）`));
        }
      });
      socket.on('data', (chunk) => {
        if (settled) return;
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length > responseLimit) {
          finish(clientFailure('TOO_LARGE', '特权助手响应超过大小限制'));
          return;
        }
        const index = buffer.indexOf(0x0a);
        if (index !== -1) finish(parseHelperResponse(buffer.subarray(0, index).toString('utf8')));
      });
      socket.on('end', () => {
        if (!settled) finish(clientFailure('PROTOCOL', '特权助手响应不完整'));
      });
      socket.on('error', (error) => {
        finish(clientFailure('UNAVAILABLE', `特权助手不可用（${error.code || '连接失败'}）`));
      });
      socket.on('close', () => {
        if (!settled) finish(clientFailure('UNAVAILABLE', '特权助手连接已关闭'));
      });
    });
  }

  async function execute(action, target, { timeoutMs: callTimeoutMs } = {}) {
    if (typeof action !== 'string' || !HELPER_ACTIONS.includes(action)) {
      return clientFailure('BAD_REQUEST', '不支持的特权助手动作');
    }
    if (typeof target !== 'string' || target.length < 1 || target.length > 256 || /[\r\n\0]/.test(target)) {
      return clientFailure('BAD_REQUEST', '特权助手目标格式无效');
    }
    const timestamp = Math.trunc(Number(now()));
    if (!Number.isFinite(timestamp)) return clientFailure('INTERNAL', '内部时钟不可用');
    const nonce = String(nonceFactory());
    if (!NONCE_RE.test(nonce)) return clientFailure('INTERNAL', '内部 nonce 生成失败');
    const payload = { version: 1, action, target, timestamp, nonce };
    let signature;
    try {
      signature = signRequest(key, payload);
    } catch {
      return clientFailure('CONFIG', '特权助手请求签名失败');
    }
    const line = `${JSON.stringify({ ...payload, signature })}\n`;
    if (Buffer.byteLength(line, 'utf8') > requestLimit) {
      return clientFailure('REQUEST_TOO_LARGE', '特权助手请求超过大小限制');
    }
    const timeout = Math.max(100, Math.min(120_000, Math.trunc(Number(callTimeoutMs) || defaultTimeout)));
    return await exchange(line, timeout);
  }

  return Object.freeze({ execute, socketPath: finalSocket, timeoutMs: defaultTimeout });
}

async function prepareSocket(socketPath) {
  const dir = path.dirname(socketPath);
  let dirInfo = await lstatOrNull(dir, lstat);
  if (!dirInfo) {
    await mkdir(dir, { recursive: true, mode: 0o750 });
    dirInfo = await lstat(dir);
  }
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) throw new Error(`套接字目录不安全：${dir}`);
  const existing = await lstatOrNull(socketPath, lstat);
  if (existing) {
    if (existing.isSymbolicLink()) throw new Error('套接字路径不能是符号链接');
    if (!existing.isSocket()) throw new Error('套接字路径已被非套接字文件占用');
    await unlink(socketPath);
  }
}

function sendJson(socket, response) {
  if (socket.destroyed) return;
  try {
    socket.end(`${JSON.stringify(response)}\n`);
  } catch {
    // 连接已断开，忽略
  }
}

function attachConnection(socket, helper, logger) {
  let buffer = Buffer.alloc(0);
  let handled = false;
  socket.setTimeout(5000, () => {
    if (handled) return;
    handled = true;
    sendJson(socket, { ok: false, error: { code: 'TIMEOUT', message: '请求读取超时' } });
  });

  const processLine = (line) => {
    if (handled) return;
    handled = true;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      sendJson(socket, { ok: false, error: { code: 'BAD_REQUEST', message: '请求不是有效 JSON' } });
      return;
    }
    helper.handle(request).then((response) => {
      const label = request && typeof request === 'object' ? `${String(request.action || '?')}/${String(request.target || '?')}` : '?';
      if (!response.ok) logger.warn(`助手拒绝 ${label}：${response.error.code}`);
      sendJson(socket, response);
    }).catch(() => {
      sendJson(socket, { ok: false, error: { code: 'INTERNAL', message: '助手内部错误' } });
    });
  };

  socket.on('data', (chunk) => {
    if (handled) return;
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > MAX_REQUEST_BYTES) {
      handled = true;
      sendJson(socket, { ok: false, error: { code: 'REQUEST_TOO_LARGE', message: '请求超过大小限制' } });
      return;
    }
    const index = buffer.indexOf(0x0a);
    if (index !== -1) processLine(buffer.subarray(0, index).toString('utf8'));
  });
  socket.on('end', () => {
    if (handled) return;
    if (buffer.length) processLine(buffer.toString('utf8'));
    else {
      handled = true;
      sendJson(socket, { ok: false, error: { code: 'BAD_REQUEST', message: '请求为空' } });
    }
  });
  socket.on('error', () => { handled = true; });
}

export async function startHelperServer({
  config,
  secret,
  secretFile,
  socketPath,
  now = Date.now,
  executor,
  lstatImpl = lstat,
  logger = { info() {}, warn() {} },
} = {}) {
  const finalConfig = config || loadHelperConfig(process.env);
  const finalSocket = socketPath || finalConfig.socketPath || DEFAULT_SOCKET;
  if (!path.isAbsolute(finalSocket)) throw new Error('助手套接字路径必须是绝对路径');
  const key = secret ? secretBuffer(secret) : await readSecretFile(secretFile || finalConfig.secretFile, { lstatImpl });
  const helper = createHelper({ secret: key, config: finalConfig, now, executor, lstatImpl });
  await prepareSocket(finalSocket);
  const server = net.createServer((socket) => attachConnection(socket, helper, logger));
  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(finalSocket, () => {
      server.off('error', onError);
      resolve();
    });
  });
  if (process.platform !== 'win32') await chmod(finalSocket, 0o660);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await new Promise((resolve) => server.close(() => resolve()));
    const current = await lstatOrNull(finalSocket, lstatImpl);
    if (current && current.isSocket()) await unlink(finalSocket).catch(() => {});
  };
  return { server, helper, socketPath: finalSocket, close };
}

async function main() {
  if (process.platform === 'win32') throw new Error('独立特权助手仅支持 Linux/Unix（需要 Unix 套接字与非 root 专用用户）');
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    throw new Error('助手拒绝以 root 身份运行，请使用专用非特权服务用户并只授予白名单所需的系统权限');
  }
  const config = loadHelperConfig(process.env);
  if (!config.secretFile) throw new Error('缺少 PANEL_HELPER_SECRET_FILE');
  const started = await startHelperServer({
    config,
    logger: {
      info: (message) => console.error(message),
      warn: (message) => console.error(message),
    },
  });
  console.error(`LitePanel 特权助手已启动：socket=${started.socketPath}；systemd 白名单=${config.units.join(',') || '无'}；Docker 白名单=${config.containers.join(',') || '无'}`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    const force = setTimeout(() => process.exit(0), 3000);
    if (typeof force.unref === 'function') force.unref();
    try {
      await started.close();
    } catch {
      // 退出阶段忽略清理错误
    }
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`特权助手启动失败：${error.message}`);
    process.exit(1);
  });
}
