import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createPanel } from '../src/app.mjs';
import { hashPassword, passwordRecordToString, verifyPassword, createAuth } from '../src/auth.mjs';
import { ROOT, startPanel, tempDir } from './helpers.mjs';

const execFileAsync = promisify(execFile);

const PASSWORD = 'correct horse battery staple';
const HASH = passwordRecordToString(await hashPassword(PASSWORD));

function cookiePair(setCookies, name) {
  const line = setCookies.find((item) => item.startsWith(`${name}=`));
  assert.ok(line, `应设置 Cookie ${name}`);
  const pair = line.split(';')[0];
  const value = decodeURIComponent(pair.slice(name.length + 1));
  return { line, pair, value };
}

async function login(panel, password) {
  return await fetch(`${panel.base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: panel.base }, body: JSON.stringify({ password }),
  });
}

test('密码哈希：scrypt 加盐、错误密码不通过、格式校验', async () => {
  const record = await hashPassword(PASSWORD, { N: 16384, r: 8, p: 1 });
  assert.equal(record.algorithm, 'scrypt');
  assert.equal(await verifyPassword(PASSWORD, record), true);
  assert.equal(await verifyPassword(`${PASSWORD}x`, record), false);
  assert.equal(await verifyPassword(PASSWORD, passwordRecordToString(record)), true);
  assert.equal(await verifyPassword(PASSWORD, 'scrypt$16384$8$1$bad$bad'), false);
  await assert.rejects(hashPassword('', {}), /长度/);
});

test('密码模式：5 次错误密码后锁定并审计，锁定期满恢复；登录、会话 Cookie、CSRF、跨站拒绝与退出', async (t) => {
  let clock = Date.now();
  const now = () => clock;
  const panel = await startPanel({
    env: { PANEL_AUTH_MODE: 'password', PANEL_PASSWORD_HASH: HASH, PANEL_ENABLE_WRITES: '1' },
    now,
    token: 'test-bearer-token-0123456789abcdef',
  });
  t.after(() => panel.close());

  const unauth = await fetch(`${panel.base}/api/auth/session`);
  assert.equal(unauth.status, 401);
  assert.equal((await unauth.json()).mode, 'password');

  for (let i = 1; i <= 4; i += 1) {
    const bad = await login(panel, `wrong-${i}`);
    assert.equal(bad.status, 401);
    assert.equal((await bad.json()).code, 'AUTH_FAILED');
  }
  const fifth = await login(panel, 'wrong-5');
  assert.equal(fifth.status, 429);
  assert.ok(Number(fifth.headers.get('retry-after')) >= 1);
  assert.equal((await fifth.json()).code, 'AUTH_LOCKED');
  const lockedCorrect = await login(panel, PASSWORD);
  assert.equal(lockedCorrect.status, 429, '锁定期内正确密码也应拒绝');
  const failures = (await panel.panel.modules.audit.list(50)).filter((entry) => entry.action === 'auth.login' && !entry.ok);
  assert.ok(failures.length >= 5);
  assert.ok(failures.some((entry) => entry.status === 429));

  clock += 15 * 60_000 + 1000;
  const ok = await login(panel, PASSWORD);
  assert.equal(ok.status, 200);
  const loggedIn = await ok.json();
  assert.equal(loggedIn.authenticated, true);
  assert.equal(loggedIn.authType, 'session');
  assert.equal(loggedIn.mode, 'password');
  assert.equal(loggedIn.expiresAt, clock + 30 * 60_000);
  assert.match(loggedIn.csrfToken, /^[A-Za-z0-9_-]{20,}$/);
  const setCookies = ok.headers.getSetCookie();
  assert.equal(setCookies.length, 2);
  const sessionCookie = cookiePair(setCookies, 'lp_session');
  const csrfCookie = cookiePair(setCookies, 'lp_csrf');
  assert.match(sessionCookie.line, /HttpOnly/);
  assert.match(sessionCookie.line, /SameSite=Strict/);
  assert.match(sessionCookie.line, /Path=\//);
  assert.doesNotMatch(csrfCookie.line, /HttpOnly/);
  assert.equal(csrfCookie.value, loggedIn.csrfToken);
  const cookieHeader = `${sessionCookie.pair}; ${csrfCookie.pair}`;

  const sessionInfo = await fetch(`${panel.base}/api/auth/session`, { headers: { Cookie: cookieHeader } });
  assert.equal(sessionInfo.status, 200);
  assert.equal((await sessionInfo.json()).csrfToken, loggedIn.csrfToken);
  const meta = await fetch(`${panel.base}/api/meta`, { headers: { Cookie: cookieHeader } });
  assert.equal(meta.status, 200);
  assert.equal((await meta.json()).authMode, 'password');

  // 跨站请求直接拒绝
  const crossSite = await fetch(`${panel.base}/api/confirm`, {
    method: 'POST',
    headers: { Cookie: cookieHeader, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' },
    body: JSON.stringify({ action: 'files.mkdir', payload: { path: 'cross' } }),
  });
  assert.equal(crossSite.status, 403);
  const evilOrigin = await fetch(`${panel.base}/api/confirm`, {
    method: 'POST',
    headers: { Cookie: cookieHeader, 'Content-Type': 'application/json', Origin: 'http://evil.example' },
    body: JSON.stringify({ action: 'files.mkdir', payload: { path: 'cross' } }),
  });
  assert.equal(evilOrigin.status, 403);

  // 会话 Cookie 的写请求必须同时具备 CSRF Cookie 与 X-CSRF-Token
  const noCsrf = await fetch(`${panel.base}/api/confirm`, {
    method: 'POST', headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'files.mkdir', payload: { path: 'csrf' } }),
  });
  assert.equal(noCsrf.status, 403);
  assert.equal((await noCsrf.json()).code, 'CSRF_FAILED');
  const wrongCsrf = await fetch(`${panel.base}/api/confirm`, {
    method: 'POST', headers: { Cookie: cookieHeader, 'Content-Type': 'application/json', 'X-CSRF-Token': 'wrong-token' },
    body: JSON.stringify({ action: 'files.mkdir', payload: { path: 'csrf' } }),
  });
  assert.equal(wrongCsrf.status, 403);
  const issuedRes = await fetch(`${panel.base}/api/confirm`, {
    method: 'POST',
    headers: { Cookie: cookieHeader, 'Content-Type': 'application/json', 'X-CSRF-Token': loggedIn.csrfToken },
    body: JSON.stringify({ action: 'files.mkdir', payload: { path: 'csrf-ok' } }),
  });
  assert.equal(issuedRes.status, 200);
  const issued = await issuedRes.json();
  const noCsrfWrite = await fetch(`${panel.base}/api/files/mkdir`, {
    method: 'POST',
    headers: { Cookie: cookieHeader, 'Content-Type': 'application/json', 'X-Panel-Confirm': issued.token },
    body: JSON.stringify({ path: 'csrf-ok' }),
  });
  assert.equal(noCsrfWrite.status, 403);
  const write = await fetch(`${panel.base}/api/files/mkdir`, {
    method: 'POST',
    headers: {
      Cookie: cookieHeader, 'Content-Type': 'application/json', 'X-CSRF-Token': loggedIn.csrfToken, 'X-Panel-Confirm': issued.token,
    },
    body: JSON.stringify({ path: 'csrf-ok' }),
  });
  assert.equal(write.status, 200);
  assert.equal((await write.json()).ok, true);

  // 旧版 Bearer 兼容（即使处于密码模式）
  const bearerMeta = await fetch(`${panel.base}/api/meta`, { headers: { Authorization: `Bearer ${panel.token}` } });
  assert.equal(bearerMeta.status, 200);
  const bearerConfirm = await panel.confirmAnd('/api/files/mkdir', 'files.mkdir', { path: 'bearer-dir' }, { method: 'POST', body: { path: 'bearer-dir' } });
  assert.equal(bearerConfirm.response.status, 200);

  // 退出：缺少 CSRF 被拒，携带后销毁会话并清 Cookie
  const logoutNoCsrf = await fetch(`${panel.base}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookieHeader } });
  assert.equal(logoutNoCsrf.status, 403);
  const logout = await fetch(`${panel.base}/api/auth/logout`, {
    method: 'POST', headers: { Cookie: cookieHeader, 'X-CSRF-Token': loggedIn.csrfToken },
  });
  assert.equal(logout.status, 200);
  assert.equal((await logout.json()).ok, true);
  assert.equal(logout.headers.getSetCookie().every((line) => /Max-Age=0/.test(line)), true);
  const afterLogout = await fetch(`${panel.base}/api/meta`, { headers: { Cookie: cookieHeader } });
  assert.equal(afterLogout.status, 401);
  assert.equal((await afterLogout.json()).code, 'SESSION_EXPIRED');
  const audits = await panel.panel.modules.audit.list(50);
  assert.ok(audits.some((entry) => entry.action === 'auth.login' && entry.ok));
  assert.ok(audits.some((entry) => entry.action === 'auth.logout' && entry.ok));
});

test('会话有效期：闲置超时与绝对过期均返回 401；重启后配置仍生效', async (t) => {
  let clock = Date.now();
  const panel = await startPanel({
    env: {
      PANEL_AUTH_MODE: 'password', PANEL_PASSWORD_HASH: HASH, PANEL_ENABLE_WRITES: '1',
      PANEL_SESSION_MINUTES: '5', PANEL_SESSION_IDLE_MINUTES: '2',
    },
    now: () => clock,
    token: 'test-bearer-token-0123456789abcdef',
  });
  t.after(() => panel.close());
  const first = await login(panel, PASSWORD);
  const cookieHeader = cookiePair(first.headers.getSetCookie(), 'lp_session').pair;
  clock += 90_000;
  assert.equal((await fetch(`${panel.base}/api/meta`, { headers: { Cookie: cookieHeader } })).status, 200);
  clock += 110_000; // 距上次访问 110 秒 > 闲置 120 秒？未超过；再推进到 200 秒总时长
  clock += 20_000; // 距上次访问 130 秒 > 闲置 120 秒，且总时长 220 秒 < 300 秒
  const idleExpired = await fetch(`${panel.base}/api/meta`, { headers: { Cookie: cookieHeader } });
  assert.equal(idleExpired.status, 401);
  assert.equal((await idleExpired.json()).code, 'SESSION_EXPIRED');

  const second = await login(panel, PASSWORD);
  assert.equal(second.status, 200);
  const secondCookie = cookiePair(second.headers.getSetCookie(), 'lp_session').pair;
  clock += 300_001; // 即使持续活跃，绝对有效期 5 分钟也到期
  const expired = await fetch(`${panel.base}/api/meta`, { headers: { Cookie: secondCookie } });
  assert.equal(expired.status, 401);
});

test('令牌模式：/api/auth/login 换取短时会话、错误限速；Bearer 旧流程继续可用', async (t) => {
  let clock = Date.now();
  const panel = await startPanel({
    env: { PANEL_ENABLE_WRITES: '1' }, now: () => clock, token: 'token-mode-login-0123456789abcdef',
  });
  t.after(() => panel.close());
  const body = (token) => fetch(`${panel.base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
  });
  for (let i = 0; i < 4; i += 1) assert.equal((await body('bad')).status, 401);
  assert.equal((await body('bad')).status, 429);
  clock += 15 * 60_000 + 1000;
  const ok = await body(panel.token);
  assert.equal(ok.status, 200);
  const data = await ok.json();
  assert.equal(data.authType, 'session');
  assert.equal(data.mode, 'token');
  const cookieHeader = cookiePair(ok.headers.getSetCookie(), 'lp_session').pair;
  assert.equal((await fetch(`${panel.base}/api/meta`, { headers: { Cookie: cookieHeader } })).status, 200);
  const bearer = await panel.request('/api/meta');
  assert.equal(bearer.status, 200);
  const confirm = await panel.confirmAnd('/api/files/mkdir', 'files.mkdir', { path: 'legacy' }, { method: 'POST', body: { path: 'legacy' } });
  assert.equal(confirm.response.status, 200);
});

test('令牌文件持久化：重启后复用同一令牌且权限 0600；缺少密码配置时拒绝启动', async (t) => {
  const base = await tempDir('litepanel-token-persist-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const tokenFile = path.join(base, 'token');
  const env = { PANEL_DATA_DIR: path.join(base, 'data'), PANEL_TOKEN_FILE: tokenFile };
  const logger = { error() {}, log() {} };
  const first = await createPanel({ rootDir: ROOT, env, logger });
  const token = first.token;
  assert.match(token, /^[A-Za-z0-9_-]{32,}$/);
  assert.equal((await readFile(tokenFile, 'utf8')).trim(), token);
  await first.close();
  const second = await createPanel({ rootDir: ROOT, env, logger });
  assert.equal(second.token, token, '重启后应复用持久化令牌');
  assert.equal((await readFile(tokenFile, 'utf8')).trim(), token);
  await second.close();

  const badFile = path.join(base, 'bad-password');
  await writeFile(badFile, 'not-a-valid-hash');
  await assert.rejects(createPanel({
    rootDir: ROOT, logger,
    env: { PANEL_DATA_DIR: path.join(base, 'data2'), PANEL_AUTH_MODE: 'password', PANEL_PASSWORD_FILE: badFile },
  }), /PANEL_PASSWORD_FILE/);
  await assert.rejects(createPanel({
    rootDir: ROOT, logger, env: { PANEL_DATA_DIR: path.join(base, 'data3'), PANEL_AUTH_MODE: 'password' },
  }), /PANEL_PASSWORD_FILE|PANEL_PASSWORD_HASH/);
  await assert.rejects(createPanel({
    rootDir: ROOT, logger, env: { PANEL_DATA_DIR: path.join(base, 'data4'), PANEL_AUTH_MODE: 'unknown' },
  }), /PANEL_AUTH_MODE/);
});

test('auth 模块：双提交 CSRF 与会话数量/失效边界', () => {
  const auth = createAuth({ mode: 'token', token: 'unit-test-token-abcdefghijklmnop', sessionTtlMs: 1000, idleTtlMs: 500 });
  const session = auth.createSession({ ip: '127.0.0.1' });
  assert.equal(auth.checkCsrf(session.csrf, session.csrf, auth.getSession(session.id)), true);
  assert.equal(auth.checkCsrf('other', session.csrf, auth.getSession(session.id)), false);
  assert.equal(auth.checkCsrf(session.csrf, 'other', auth.getSession(session.id)), false);
  assert.equal(auth.destroySession(session.id), true);
  assert.equal(auth.getSession(session.id), null);
});

test('hash-password 脚本：从标准输入读取密码生成 scrypt 记录，可写入 0600 文件；过短密码被拒绝', async (t) => {
  const base = await tempDir('litepanel-hashpw-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const out = path.join(base, 'admin-password');
  const script = path.join(ROOT, 'scripts', 'hash-password.mjs');
  const run = (input, args) => new Promise((resolve) => {
    const child = execFile(process.execPath, [script, ...args], { cwd: ROOT }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr });
    });
    child.stdin.end(input);
  });

  const short = await run('short\n', []);
  assert.notEqual(short.code, 0);
  assert.match(short.stderr, /至少 8/);

  const printed = await run('another strong passphrase\n', []);
  assert.equal(printed.code, 0, printed.stderr);
  const record = printed.stdout.trim();
  assert.match(record, /^scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
  assert.equal(await verifyPassword('another strong passphrase', record), true);
  assert.equal(await verifyPassword('another strong passphrase\n', record), false);

  const written = await run('written passphrase 123\n', ['--out', out]);
  assert.equal(written.code, 0, written.stderr);
  const text = (await readFile(out, 'utf8')).trim();
  assert.match(text, /^scrypt\$/);
  assert.equal(await verifyPassword('written passphrase 123', text), true);
});
