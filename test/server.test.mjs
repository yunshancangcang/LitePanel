import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { startupBanner } from '../server.mjs';

const root = path.resolve(import.meta.dirname, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startServer(t, { useTokenFile = false, env = {} } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'litepanel-entry-'));
  const port = await freePort();
  const dataDir = path.join(dir, 'data');
  const tokenFile = path.join(dir, 'token');
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      PANEL_PORT: String(port),
      PANEL_DATA_DIR: dataDir,
      PANEL_TOKEN_FILE: useTokenFile ? tokenFile : '',
      PANEL_ENABLE_WRITES: '',
      PANEL_SYSTEMD_SERVICES: '',
      PANEL_DOCKER_CONTAINERS: '',
      PANEL_ALLOWED_ORIGINS: '',
      PANEL_AUTH_MODE: '',
      PANEL_PASSWORD_FILE: '',
      PANEL_PASSWORD_HASH: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGKILL');
    await exited.catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  async function waitForStartup() {
    const deadline = Date.now() + 8000;
    while (!stdout.includes('按 Ctrl+C 停止')) {
      if (child.exitCode !== null) assert.fail(`server.mjs 提前退出：code=${child.exitCode} stderr=${stderr}`);
      if (Date.now() > deadline) assert.fail(`等待启动超时：stdout=${stdout} stderr=${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  return {
    child, dir, dataDir, tokenFile, port, exited, waitForStartup,
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

async function stopServer(srv) {
  srv.child.kill('SIGTERM');
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('发送终止信号后进程未退出')), 5000);
  });
  const result = await Promise.race([srv.exited, timeout]);
  clearTimeout(timer);
  return result;
}

test('入口 server.mjs：PANEL_TOKEN_FILE 模式不打印令牌与含令牌 URL，只读启动、鉴权、令牌文件 0600 与退出', async (t) => {
  const server = await startServer(t, { useTokenFile: true });
  await server.waitForStartup();
  const stdout = server.stdout();
  assert.match(stdout, /写入\s+关闭（只读模式/, '默认应为只读模式');
  assert.doesNotMatch(stdout, /直达/, '不应打印含令牌直达 URL');
  assert.doesNotMatch(stdout, /#?token=/i, '启动输出不应包含令牌 URL 参数');

  // 令牌写入 PANEL_TOKEN_FILE，且不出现在启动输出中
  const token = (await readFile(server.tokenFile, 'utf8')).trim();
  assert.match(token, /^[A-Za-z0-9_-]{16,}$/);
  assert.equal(stdout.includes(token), false, 'PANEL_TOKEN_FILE 模式下不得打印令牌');
  assert.doesNotMatch(stdout, /令牌\s+[A-Za-z0-9_-]{16,}/, '启动输出不应有明文令牌行');
  assert.match(stdout, /令牌文件/, '应提示令牌文件位置');

  const base = `http://127.0.0.1:${server.port}`;
  const index = await fetch(`${base}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-security-policy'), /script-src 'self'/);
  const unauth = await fetch(`${base}/api/meta`);
  assert.equal(unauth.status, 401);
  const metaRes = await fetch(`${base}/api/meta`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(metaRes.status, 200);
  const meta = await metaRes.json();
  assert.equal(meta.readonly, true);
  assert.equal(meta.writeEnabled, false);
  assert.equal(meta.systemd.configured, false);
  assert.equal(meta.docker.configured, false);
  assert.equal(meta.paths.filesRoot, path.join(await realpath(server.dir), 'data', 'files'));

  if (process.platform !== 'win32') {
    assert.equal((await stat(server.tokenFile)).mode & 0o777, 0o600);
    assert.equal((await stat(server.dataDir)).mode & 0o777, 0o700);
  }

  // 写操作在默认只读下被拒
  const mkdir = await fetch(`${base}/api/files/mkdir`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ path: 'docs' }),
  });
  assert.equal(mkdir.status, 403);
  assert.equal((await mkdir.json()).code, 'READ_ONLY');

  const result = await stopServer(server);
  if (process.platform !== 'win32') assert.equal(result.code, 0, '应优雅退出');
});

test('入口 server.mjs：非交互且未设置 PANEL_TOKEN_FILE 时不打印临时令牌，并提示设置 PANEL_TOKEN_FILE', async (t) => {
  const server = await startServer(t);
  await server.waitForStartup();
  const stdout = server.stdout();
  assert.match(stdout, /PANEL_TOKEN_FILE/, '应提示设置 PANEL_TOKEN_FILE');
  assert.match(stdout, /未设置 PANEL_TOKEN_FILE/);
  assert.doesNotMatch(stdout, /#?token=/i, '不应输出含令牌 URL');
  assert.doesNotMatch(stdout, /直达/, '不应打印含令牌直达 URL');
  assert.doesNotMatch(stdout, /令牌\s+[A-Za-z0-9_-]{16,}/, '非交互临时令牌不应出现在输出中');

  const index = await fetch(`http://127.0.0.1:${server.port}/`);
  assert.equal(index.status, 200);
  await stopServer(server);
});

test('启动横幅：仅交互式 TTY 的临时令牌模式显示一次令牌，任何模式都不输出含令牌 URL', () => {
  const secret = 'StartupTempToken_0123456789abcdef';
  const baseConfig = {
    authMode: 'token',
    tokenFile: '',
    writeEnabled: false,
    filesRoot: '/tmp/litepanel-files',
    systemdUnits: [],
    dockerContainers: [],
    sessionMinutes: 30,
    sessionIdleMinutes: 15,
  };
  const render = (overrides, interactive) => startupBanner({
    config: { ...baseConfig, ...overrides },
    token: secret,
    base: 'http://127.0.0.1:8765/',
    interactive,
  }).join('\n');
  const assertNoTokenOrUrl = (text, label) => {
    assert.equal(text.includes(secret), false, `${label}：不得输出令牌`);
    assert.doesNotMatch(text, /#?token=/i, `${label}：不得输出含令牌 URL`);
    assert.doesNotMatch(text, /直达/, `${label}：不得输出直达链接`);
  };

  // 交互式 + 临时 token：仅显示一次令牌，且不输出含令牌 URL
  const interactiveTemp = render({}, true);
  assert.equal(interactiveTemp.split(secret).length - 1, 1, '交互式临时令牌应且仅应显示一次');
  assert.match(interactiveTemp, /令牌\s+StartupTempToken_0123456789abcdef/);
  assert.match(interactiveTemp, /地址\s+http:\/\/127\.0\.0\.1:8765\//);
  assert.doesNotMatch(interactiveTemp, /#?token=/i);
  assert.doesNotMatch(interactiveTemp, /直达/);

  // 非交互 + 临时 token：不显示令牌，提示设置 PANEL_TOKEN_FILE
  const nonInteractiveTemp = render({}, false);
  assertNoTokenOrUrl(nonInteractiveTemp, '非交互临时令牌');
  assert.match(nonInteractiveTemp, /未设置 PANEL_TOKEN_FILE/);
  assert.match(nonInteractiveTemp, /请设置 PANEL_TOKEN_FILE/);

  // PANEL_TOKEN_FILE：无论是否 TTY 都不显示令牌
  for (const interactive of [true, false]) {
    const text = render({ tokenFile: '/tmp/litepanel-token' }, interactive);
    assertNoTokenOrUrl(text, `令牌文件模式 interactive=${interactive}`);
    assert.match(text, /令牌文件\s+\/tmp\/litepanel-token/);
  }

  // 密码模式：无论是否 TTY、是否配置令牌文件都不显示令牌
  for (const [overrides, interactive] of [
    [{ authMode: 'password', tokenFile: '' }, true],
    [{ authMode: 'password', tokenFile: '' }, false],
    [{ authMode: 'password', tokenFile: '/tmp/litepanel-token' }, true],
    [{ authMode: 'password', tokenFile: '/tmp/litepanel-token' }, false],
  ]) {
    const text = render(overrides, interactive);
    assertNoTokenOrUrl(text, `密码模式 interactive=${interactive} tokenFile=${overrides.tokenFile}`);
    assert.match(text, /密码模式不显示启动令牌/);
    assert.doesNotMatch(text, /PANEL_TOKEN_FILE/, '密码模式无需提示 PANEL_TOKEN_FILE');
  }
});
