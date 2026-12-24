import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';

// 认证独立模块：scrypt 密码、短时内存会话、双提交 CSRF、按 IP+账号失败限速；旧 Bearer 令牌保持兼容。
const scrypt = promisify(scryptCallback);
export const SCRYPT_DEFAULTS = Object.freeze({ N: 32768, r: 8, p: 1, keylen: 64 });

function b64url(buffer) {
  return Buffer.from(buffer).toString('base64url');
}

function decodeB64url(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error(`管理员密码哈希中的 ${label} 无效`);
  const buffer = Buffer.from(value, 'base64url');
  if (!buffer.length) throw new Error(`管理员密码哈希中的 ${label} 无效`);
  return buffer;
}

function intField(value, label, min, max) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(`管理员密码哈希参数 ${label} 超出范围`);
  return number;
}

function normalizeRecord(input) {
  let raw = input;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) throw new Error('管理员密码哈希为空');
    if (text.startsWith('{')) {
      try {
        raw = JSON.parse(text);
      } catch {
        throw new Error('管理员密码哈希 JSON 无法解析');
      }
    } else {
      const parts = text.split('$');
      if (parts.length !== 6 || parts[0] !== 'scrypt') {
        throw new Error('管理员密码哈希格式应为 scrypt$N$r$p$salt$hash');
      }
      raw = { algorithm: 'scrypt', N: parts[1], r: parts[2], p: parts[3], salt: parts[4], hash: parts[5] };
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('管理员密码哈希无效');
  if (raw.algorithm !== undefined && raw.algorithm !== 'scrypt') throw new Error('仅支持 scrypt 管理员密码哈希');
  const N = intField(raw.N, 'N', 16384, 131072);
  if ((N & (N - 1)) !== 0) throw new Error('管理员密码哈希参数 N 必须是 2 的幂');
  const r = intField(raw.r, 'r', 8, 32);
  const p = intField(raw.p, 'p', 1, 4);
  const salt = decodeB64url(raw.salt, 'salt');
  const hash = decodeB64url(raw.hash, 'hash');
  if (salt.length < 8 || salt.length > 64) throw new Error('管理员密码哈希 salt 长度无效');
  if (hash.length < 32 || hash.length > 64) throw new Error('管理员密码哈希 hash 长度无效');
  const keylen = raw.keylen === undefined ? hash.length : intField(raw.keylen, 'keylen', 32, 64);
  if (keylen !== hash.length) throw new Error('管理员密码哈希 keylen 与 hash 长度不一致');
  return { algorithm: 'scrypt', N, r, p, keylen, salt: raw.salt, hash: raw.hash };
}

function maxmemFor(N, r) {
  return Math.max(64 * 1024 * 1024, 256 * N * r);
}

export function passwordRecordToString(record) {
  const clean = normalizeRecord(record);
  return `scrypt$${clean.N}$${clean.r}$${clean.p}$${clean.salt}$${clean.hash}`;
}

export async function hashPassword(password, { N = SCRYPT_DEFAULTS.N, r = SCRYPT_DEFAULTS.r, p = SCRYPT_DEFAULTS.p, keylen = SCRYPT_DEFAULTS.keylen, salt } = {}) {
  if (typeof password !== 'string' || !password.length || password.length > 1024) throw new Error('密码长度必须在 1-1024 个字符之间');
  const params = normalizeRecord({ algorithm: 'scrypt', N, r, p, keylen, salt: b64url(salt || randomBytes(16)), hash: b64url(Buffer.alloc(keylen, 1)) });
  const saltBuffer = decodeB64url(params.salt, 'salt');
  const derived = await scrypt(password, saltBuffer, keylen, { N, r, p, maxmem: maxmemFor(N, r) });
  return { algorithm: 'scrypt', N, r, p, keylen, salt: params.salt, hash: b64url(derived) };
}

export async function verifyPassword(password, record) {
  if (typeof password !== 'string') return false;
  let clean;
  try {
    clean = normalizeRecord(record);
  } catch {
    return false;
  }
  try {
    const salt = Buffer.from(clean.salt, 'base64url');
    const expected = Buffer.from(clean.hash, 'base64url');
    const derived = await scrypt(password, salt, clean.keylen, { N: clean.N, r: clean.r, p: clean.p, maxmem: maxmemFor(clean.N, clean.r) });
    return derived.length === expected.length && timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export async function loadPasswordRecord({ file = '', hash = '' } = {}) {
  if (hash) return normalizeRecord(hash);
  if (!file) throw new Error('配置错误：PANEL_AUTH_MODE=password 时必须配置 PANEL_PASSWORD_FILE 或 PANEL_PASSWORD_HASH');
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    throw new Error(`配置错误：无法读取 PANEL_PASSWORD_FILE（${error.code || error.message}）`);
  }
  try {
    return normalizeRecord(text);
  } catch (error) {
    throw new Error(`配置错误：PANEL_PASSWORD_FILE 内容无效（${error.message}）`);
  }
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function hashSessionId(id) {
  return createHash('sha256').update(String(id)).digest('hex');
}

export function parseCookies(header) {
  const result = {};
  if (typeof header !== 'string' || !header) return result;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    let value = part.slice(index + 1).trim();
    if (!name) continue;
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      result[name] = decodeURIComponent(value);
    } catch {
      result[name] = value;
    }
  }
  return result;
}

export function serializeCookie(name, value, { maxAge, httpOnly = false, secure = false } = {}) {
  const parts = [`${name}=${value}`, 'Path=/', 'SameSite=Strict'];
  if(secure) parts.push('Secure');
  if (httpOnly) parts.push('HttpOnly');
  if (Number.isFinite(maxAge)) parts.push(`Max-Age=${Math.max(0, Math.trunc(maxAge))}`);
  return parts.join('; ');
}

export function createAuth({
  mode = 'token',
  token,
  passwordRecord,
  now = Date.now,
  sessionTtlMs = 30 * 60_000,
  idleTtlMs = 15 * 60_000,
  maxSessions = 64,
  maxFailures = 5,
  failureWindowMs = 15 * 60_000,
  lockMs = 15 * 60_000,
  maxAttemptKeys = 1024,
  random = (size) => randomBytes(size).toString('base64url'),
} = {}) {
  if (mode !== 'token' && mode !== 'password') throw new Error('认证模式只能是 token 或 password');
  if (typeof token !== 'string' || !token) throw new Error('认证模块缺少访问令牌');
  if (mode === 'password' && !passwordRecord) throw new Error('密码模式缺少管理员密码哈希');
  const record = mode === 'password' ? normalizeRecord(passwordRecord) : null;
  const sessions = new Map();
  const failures = new Map();
  const effectiveIdleTtlMs = Math.min(idleTtlMs, sessionTtlMs);

  function purgeSessions() {
    const at = now();
    for (const [key, session] of sessions) {
      if (at >= session.expiresAt || at >= session.idleExpiresAt) sessions.delete(key);
    }
  }

  function createSession({ ip = '', account = 'admin' } = {}) {
    purgeSessions();
    while (sessions.size >= maxSessions) sessions.delete(sessions.keys().next().value);
    const rawId = random(32);
    const csrf = random(24);
    const at = now();
    const session = {
      idHash: hashSessionId(rawId), csrf, account, ip: String(ip).slice(0, 80),
      createdAt: at, lastSeenAt: at, expiresAt: at + sessionTtlMs, idleExpiresAt: Math.min(at + sessionTtlMs, at + effectiveIdleTtlMs),
    };
    sessions.set(session.idHash, session);
    return { id: rawId, csrf, account, createdAt: at, expiresAt: session.expiresAt, idleExpiresAt: session.idleExpiresAt };
  }

  function getSession(rawId) {
    if (typeof rawId !== 'string' || rawId.length < 20 || rawId.length > 200) return null;
    purgeSessions();
    const key = hashSessionId(rawId);
    const session = sessions.get(key);
    if (!session) return null;
    const at = now();
    if (at >= session.expiresAt || at >= session.idleExpiresAt) {
      sessions.delete(key);
      return null;
    }
    session.lastSeenAt = at;
    session.idleExpiresAt = Math.min(session.expiresAt, at + effectiveIdleTtlMs);
    sessions.delete(key);
    sessions.set(key, session); // 维持最近使用顺序，便于容量淘汰
    return session;
  }

  function destroySession(rawId) {
    if (typeof rawId !== 'string' || !rawId) return false;
    purgeSessions();
    return sessions.delete(hashSessionId(rawId));
  }

  function failureState(key) {
    const at = now();
    let recordItem = failures.get(key);
    if (recordItem && recordItem.lockedUntil) {
      if (at < recordItem.lockedUntil) return recordItem;
      failures.delete(key); // 锁定期满后重新计数
      return null;
    }
    if (recordItem && at - recordItem.windowStart > failureWindowMs) {
      failures.delete(key);
      return null;
    }
    return recordItem || null;
  }

  function lockInfo(key) {
    const recordItem = failureState(key);
    if (recordItem && recordItem.lockedUntil && now() < recordItem.lockedUntil) {
      return { locked: true, retryAfter: Math.max(1, Math.ceil((recordItem.lockedUntil - now()) / 1000)), count: recordItem.count };
    }
    return { locked: false, retryAfter: 0, count: recordItem?.count || 0 };
  }

  function recordFailure(key) {
    const at = now();
    let recordItem = failureState(key);
    if (!recordItem) recordItem = { count: 0, windowStart: at, lockedUntil: 0 };
    recordItem.count += 1;
    if (recordItem.count >= maxFailures) recordItem.lockedUntil = at + lockMs;
    while (failures.size >= maxAttemptKeys && !failures.has(key)) failures.delete(failures.keys().next().value);
    failures.set(key, recordItem);
    return { count: recordItem.count, locked: Boolean(recordItem.lockedUntil), lockedUntil: recordItem.lockedUntil, remaining: Math.max(0, maxFailures - recordItem.count) };
  }

  function verifyTokenValue(provided) {
    return safeEqual(provided, token);
  }

  function verifyAuthorization(header) {
    if (typeof header !== 'string') return false;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    return Boolean(match) && verifyTokenValue(match[1]);
  }

  async function login({ ip = '', account = 'admin', password = '', tokenValue = '' } = {}) {
    const key = `${String(ip).slice(0, 80)}|${String(account).slice(0, 60)}`;
    const lock = lockInfo(key);
    if (lock.locked) {
      return { ok: false, status: 429, code: 'AUTH_LOCKED', error: '登录失败次数过多，已暂时锁定，请稍后再试', retryAfter: lock.retryAfter, locked: true, justLocked: false, count: lock.count };
    }
    const valid = mode === 'password' ? await verifyPassword(password, record) : verifyTokenValue(typeof tokenValue === 'string' ? tokenValue : '');
    if (!valid) {
      const failed = recordFailure(key);
      const justLocked = failed.locked;
      return {
        ok: false,
        status: justLocked ? 429 : 401,
        code: justLocked ? 'AUTH_LOCKED' : 'AUTH_FAILED',
        error: justLocked
          ? (mode === 'password' ? `密码错误次数过多，已锁定 ${Math.ceil(lockMs / 60_000)} 分钟` : `令牌错误次数过多，已锁定 ${Math.ceil(lockMs / 60_000)} 分钟`)
          : (mode === 'password' ? '用户名或密码错误' : '令牌无效'),
        retryAfter: justLocked ? Math.max(1, Math.ceil(lockMs / 1000)) : 0,
        locked: justLocked,
        justLocked,
        count: failed.count,
      };
    }
    failures.delete(key);
    const session = createSession({ ip, account });
    return { ok: true, status: 200, session };
  }

  function checkCsrf(cookieCsrf, headerCsrf, session) {
    if (!session || typeof cookieCsrf !== 'string' || typeof headerCsrf !== 'string') return false;
    if (!cookieCsrf || !headerCsrf) return false;
    return safeEqual(cookieCsrf, headerCsrf) && safeEqual(headerCsrf, session.csrf);
  }

  function describeSession(session) {
    if (!session) return null;
    return { account: session.account, createdAt: session.createdAt, lastSeenAt: session.lastSeenAt, expiresAt: session.expiresAt, idleExpiresAt: session.idleExpiresAt, csrfToken: session.csrf };
  }

  return {
    mode, verifyToken: verifyTokenValue, verifyAuthorization, login, verifyPassword: (password) => verifyPassword(password, record),
    createSession, getSession, destroySession, checkCsrf, lockInfo, describeSession, parseCookies, serializeCookie,
    sessionTtlMs, idleTtlMs: effectiveIdleTtlMs, maxFailures, lockMs, failureWindowMs,
  };
}
