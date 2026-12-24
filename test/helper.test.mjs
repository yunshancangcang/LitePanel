import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import {
  createFixedExecutor,
  createHelper,
  loadHelperConfig,
  readSecretFile,
  signRequest,
} from '../scripts/litepanel-helper.mjs';
import { tempDir } from './helpers.mjs';

let nonceCounter = 0;

function nextNonce() {
  nonceCounter += 1;
  return `nonce-${String(nonceCounter).padStart(20, '0')}`;
}

function signedRequest(secret, now, overrides = {}) {
  const request = {
    version: 1,
    action: 'systemd.restart',
    target: 'caddy.service',
    timestamp: now,
    nonce: nextNonce(),
    ...overrides,
  };
  request.signature = signRequest(secret, request);
  return request;
}

async function makeFixture(t, { configOverrides = {}, executorResult = {}, lstatImpl } = {}) {
  const dir = await tempDir('litepanel-helper-');
  t.after(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  const bins = {};
  for (const name of ['systemctl', 'docker', 'caddy']) {
    bins[name] = path.join(dir, `bin-${name}`);
    await writeFile(bins[name], '#!/bin/sh\nexit 0\n');
  }
  const caddyDir = path.join(dir, 'caddy');
  await mkdir(caddyDir);
  const managed = path.join(caddyDir, 'Caddyfile');
  await writeFile(managed, 'import sites/*.caddy\n');
  const system = path.join(dir, 'system-Caddyfile');
  await writeFile(system, 'import /etc/caddy/sites/*.caddy\n');
  const config = {
    socketPath: path.join(dir, 'helper.sock'),
    secretFile: '',
    windowMs: 30_000,
    units: ['caddy.service', 'demo.service'],
    containers: ['app'],
    bins,
    caddyManagedFile: managed,
    caddySystemFile: system,
    ...configOverrides,
  };
  let current = 1_000_000;
  const calls = [];
  const executor = {
    async run(file, args, opts) {
      calls.push({ file, args: [...args], opts });
      return { ok: true, code: 0, stdout: 'done', stderr: '', ...executorResult };
    },
  };
  const secret = 'a'.repeat(64);
  const helper = createHelper({ secret, config, executor, now: () => current, lstatImpl });
  return {
    dir, bins, managed, system, config, calls, executor, helper, secret,
    now: () => current,
    setNow: (value) => { current = value; },
  };
}

test('助手请求校验：HMAC 签名、时间窗与一次性 nonce 防重放', async (t) => {
  const f = await makeFixture(t);
  const request = signedRequest(f.secret, f.now());
  const first = await f.helper.handle(request);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].file, f.bins.systemctl);
  assert.deepEqual(f.calls[0].args, ['restart', 'caddy.service']);
  assert.deepEqual(f.calls[0].opts, { timeoutMs: 20_000, maxBuffer: 128 * 1024 });

  const replay = await f.helper.handle(request);
  assert.equal(replay.ok, false);
  assert.equal(replay.error.code, 'REPLAY');
  assert.equal(f.calls.length, 1, '重放请求不得再次执行命令');

  const badSignature = signedRequest(f.secret, f.now());
  badSignature.signature = '0'.repeat(64);
  const bad = await f.helper.handle(badSignature);
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'UNAUTHORIZED');

  const stale = await f.helper.handle(signedRequest(f.secret, f.now(), { timestamp: f.now() - 30_001 }));
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, 'STALE_REQUEST');

  const future = await f.helper.handle(signedRequest(f.secret, f.now(), { timestamp: f.now() + 30_001 }));
  assert.equal(future.ok, false);
  assert.equal(future.error.code, 'STALE_REQUEST');

  const boundary = await f.helper.handle(signedRequest(f.secret, f.now(), { timestamp: f.now() - 30_000 }));
  assert.equal(boundary.ok, true, '时间窗边界内的请求应通过');
  assert.equal(f.calls.length, 2);

  const extra = signedRequest(f.secret, f.now());
  extra.extra = 'not-allowed';
  const extraResult = await f.helper.handle(extra);
  assert.equal(extraResult.ok, false);
  assert.equal(extraResult.error.code, 'BAD_REQUEST');

  const wrongVersion = signedRequest(f.secret, f.now(), { version: 2 });
  const versionResult = await f.helper.handle(wrongVersion);
  assert.equal(versionResult.ok, false);
  assert.equal(versionResult.error.code, 'BAD_REQUEST');
  assert.equal(f.calls.length, 2, '无效请求不得执行命令');
});

test('助手独立二次校验白名单：只执行固定动作、固定参数数组', async (t) => {
  const f = await makeFixture(t);
  const denied = [
    ['systemd.restart', 'evil.service', 'WHITELIST_DENIED'],
    ['systemd.restart', 'caddy', 'WHITELIST_DENIED'],
    ['docker.start', 'other', 'WHITELIST_DENIED'],
    ['docker.stop', 'other', 'WHITELIST_DENIED'],
    ['caddy.reload', 'demo.service', 'WHITELIST_DENIED'],
    ['shell.exec', 'app', 'UNKNOWN_ACTION'],
  ];
  for (const [action, target, code] of denied) {
    const result = await f.helper.handle(signedRequest(f.secret, f.now(), { action, target }));
    assert.equal(result.ok, false, `${action}/${target} 应被拒绝`);
    assert.equal(result.error.code, code, `${action}/${target}`);
  }
  assert.equal(f.calls.length, 0, '被拒绝的请求不得执行命令');

  const okCases = [
    {
      action: 'docker.start', target: 'app', file: f.bins.docker, args: ['start', 'app'],
      opts: { timeoutMs: 30_000, maxBuffer: 128 * 1024 },
    },
    {
      action: 'docker.stop', target: 'app', file: f.bins.docker, args: ['stop', 'app'],
      opts: { timeoutMs: 30_000, maxBuffer: 128 * 1024 },
    },
    {
      action: 'docker.restart', target: 'app', file: f.bins.docker, args: ['restart', 'app'],
      opts: { timeoutMs: 30_000, maxBuffer: 128 * 1024 },
    },
    {
      action: 'caddy.validate', target: 'managed', file: f.bins.caddy,
      args: ['validate', '--config', f.managed, '--adapter', 'caddyfile'],
      opts: { timeoutMs: 15_000, maxBuffer: 256 * 1024 },
    },
    {
      action: 'caddy.validate', target: 'system', file: f.bins.caddy,
      args: ['validate', '--config', f.system, '--adapter', 'caddyfile'],
      opts: { timeoutMs: 15_000, maxBuffer: 256 * 1024 },
    },
    {
      action: 'caddy.reload', target: 'caddy.service', file: f.bins.systemctl, args: ['reload', 'caddy.service'],
      opts: { timeoutMs: 15_000, maxBuffer: 64 * 1024 },
    },
  ];
  for (const item of okCases) {
    const result = await f.helper.handle(signedRequest(f.secret, f.now(), { action: item.action, target: item.target }));
    assert.equal(result.ok, true, `${item.action}/${item.target}：${JSON.stringify(result)}`);
    assert.equal(result.data.action, item.action);
    assert.equal(result.data.target, item.target);
  }
  assert.deepEqual(
    f.calls,
    okCases.map((item) => ({ file: item.file, args: item.args, opts: item.opts })),
    '命令文件与参数必须完全来自白名单映射，不得拼接调用方输入',
  );
});

test('助手路径白名单与符号链接拒绝：Caddy 配置来自配置，任意路径与链接均不可执行', async (t) => {
  const f = await makeFixture(t);

  const badTarget = await f.helper.handle(signedRequest(f.secret, f.now(), { action: 'caddy.validate', target: '../../etc/passwd' }));
  assert.equal(badTarget.ok, false);
  assert.equal(badTarget.error.code, 'PATH_NOT_ALLOWED');

  const noSystem = createHelper({
    secret: f.secret,
    config: { ...f.config, caddySystemFile: '' },
    executor: f.executor,
    now: f.now,
  });
  const missingSystem = await noSystem.handle(signedRequest(f.secret, f.now(), { action: 'caddy.validate', target: 'system' }));
  assert.equal(missingSystem.ok, false);
  assert.equal(missingSystem.error.code, 'PATH_NOT_ALLOWED');
  assert.equal(f.calls.length, 0);

  const linked = new Set();
  const fakeLstat = async (file) => {
    if (linked.has(path.resolve(file))) {
      return { isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false, mode: 0o120777 };
    }
    return await lstat(file);
  };
  const calls = [];
  const helper = createHelper({
    secret: f.secret,
    config: f.config,
    now: f.now,
    lstatImpl: fakeLstat,
    executor: {
      async run(file, args, opts) {
        calls.push({ file, args, opts });
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    },
  });

  linked.add(path.resolve(f.managed));
  const fileLink = await helper.handle(signedRequest(f.secret, f.now(), { action: 'caddy.validate', target: 'managed' }));
  assert.equal(fileLink.ok, false);
  assert.equal(fileLink.error.code, 'SYMLINK_REJECTED');
  assert.match(fileLink.error.message, /符号链接/);

  linked.clear();
  linked.add(path.resolve(path.dirname(f.managed)));
  const parentLink = await helper.handle(signedRequest(f.secret, f.now(), { action: 'caddy.validate', target: 'managed' }));
  assert.equal(parentLink.ok, false);
  assert.equal(parentLink.error.code, 'SYMLINK_REJECTED');
  assert.match(parentLink.error.message, /符号链接/);

  linked.clear();
  linked.add(path.resolve(f.bins.systemctl));
  const binLink = await helper.handle(signedRequest(f.secret, f.now()));
  assert.equal(binLink.ok, false);
  assert.equal(binLink.error.code, 'SYMLINK_REJECTED');
  assert.equal(calls.length, 0, '符号链接被拒绝后不得执行命令');
});

test('固定命令执行器：shell:false、最小环境、超时/输出上限与脱敏截断', async (t) => {
  let seen = null;
  const fake = createFixedExecutor({
    execFileImpl(file, args, opts, callback) {
      seen = { file, args, opts };
      callback(null, 'ok', '');
      return { on() {} };
    },
  });
  const success = await fake.run('/usr/bin/systemctl', ['restart', 'caddy.service'], { timeoutMs: 1234, maxBuffer: 4096 });
  assert.equal(success.ok, true);
  assert.equal(seen.file, '/usr/bin/systemctl');
  assert.deepEqual(seen.args, ['restart', 'caddy.service']);
  assert.equal(seen.opts.shell, false);
  assert.equal(seen.opts.timeout, 1234);
  assert.equal(seen.opts.maxBuffer, 4096);
  assert.equal(seen.opts.windowsHide, true);
  assert.equal(seen.opts.killSignal, 'SIGKILL');
  assert.deepEqual(Object.keys(seen.opts.env).sort(), ['LANG', 'LC_ALL', 'PATH']);

  const errors = {
    missing: { code: 'ENOENT' },
    timeout: { killed: true },
    large: { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' },
    failed: { code: 7 },
  };
  const failing = createFixedExecutor({
    execFileImpl(file, args, opts, callback) {
      callback(errors[args[0]], '', 'password=topsecret');
      return { on() {} };
    },
  });
  const missing = await failing.run('/usr/bin/x', ['missing']);
  assert.equal(missing.ok, false);
  assert.equal(missing.missing, true);
  assert.match(missing.message, /未找到固定命令/);
  assert.equal(missing.stderr.includes('topsecret'), false);

  const timedOut = await failing.run('/usr/bin/x', ['timeout'], { timeoutMs: 1000 });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.timedOut, true);
  assert.match(timedOut.message, /超时/);

  const tooLarge = await failing.run('/usr/bin/x', ['large']);
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.tooLarge, true);
  assert.match(tooLarge.message, /大小限制/);

  const failed = await failing.run('/usr/bin/x', ['failed']);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 7);
  assert.match(failed.message, /退出码 7/);

  const real = createFixedExecutor();
  const realTimeout = await real.run(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 100, maxBuffer: 4096 });
  assert.equal(realTimeout.ok, false);
  assert.equal(realTimeout.timedOut, true, JSON.stringify(realTimeout));

  const realTooLarge = await real.run(process.execPath, ['-e', 'process.stdout.write("x".repeat(300000))'], { timeoutMs: 5000, maxBuffer: 1024 });
  assert.equal(realTooLarge.ok, false);
  assert.equal(realTooLarge.tooLarge, true, JSON.stringify(realTooLarge));

  const outputs = await makeFixture(t, {
    executorResult: {
      stdout: `Authorization: Bearer abc.def password=hunter2 token=zzz ${'x'.repeat(9000)}`,
      stderr: `secret=topsecret ${'y'.repeat(5000)}`,
    },
  });
  const result = await outputs.helper.handle(signedRequest(outputs.secret, outputs.now()));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.stdout.includes('abc.def'), false);
  assert.equal(result.data.stdout.includes('hunter2'), false);
  assert.equal(result.data.stdout.includes('zzz'), false);
  assert.equal(result.data.stderr.includes('topsecret'), false);
  assert.ok(result.data.stdout.length < 4200, `stdout 应截断，实际 ${result.data.stdout.length}`);
  assert.ok(result.data.stderr.length < 4200, `stderr 应截断，实际 ${result.data.stderr.length}`);

  const failureFixture = await makeFixture(t, {
    executorResult: { ok: false, message: '命令执行失败（退出码 1）', stderr: 'password=leakme' },
  });
  const failure = await failureFixture.helper.handle(signedRequest(failureFixture.secret, failureFixture.now()));
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, 'COMMAND_FAILED');
  assert.match(failure.error.message, /退出码 1/);
  assert.equal(JSON.stringify(failure).includes('leakme'), false);
});

test('助手配置与密钥文件：白名单解析、绝对路径与密钥权限约束', async (t) => {
  const dir = await tempDir('litepanel-helper-cfg-');
  t.after(async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  const parsed = loadHelperConfig({
    PANEL_SYSTEMD_SERVICES: 'caddy.service, demo',
    PANEL_DOCKER_CONTAINERS: 'app, worker-1',
    PANEL_CADDY_DIR: dir,
    PANEL_CADDY_SYSTEM_FILE: path.join(dir, 'system-Caddyfile'),
    PANEL_HELPER_SOCKET: path.join(dir, 'helper.sock'),
    PANEL_HELPER_WINDOW_SECONDS: '20',
  });
  assert.deepEqual(parsed.units, ['caddy.service', 'demo.service']);
  assert.deepEqual(parsed.containers, ['app', 'worker-1']);
  assert.equal(parsed.caddyManagedFile, path.join(dir, 'Caddyfile'));
  assert.equal(parsed.caddySystemFile, path.join(dir, 'system-Caddyfile'));
  assert.equal(parsed.windowMs, 20_000);

  assert.throws(() => loadHelperConfig({ PANEL_SYSTEMD_SERVICES: 'bad unit' }), /单元名无效/);
  assert.throws(() => loadHelperConfig({ PANEL_SYSTEMD_SERVICES: 'a.service,a.service' }), /单元重复/);
  assert.throws(() => loadHelperConfig({ PANEL_DOCKER_CONTAINERS: 'bad/name' }), /容器名无效/);
  assert.throws(() => loadHelperConfig({ PANEL_CADDY_DIR: 'relative/caddy' }), /绝对路径/);
  assert.throws(() => loadHelperConfig({ PANEL_HELPER_SOCKET: 'relative.sock' }), /绝对路径/);
  assert.throws(() => loadHelperConfig({ PANEL_HELPER_WINDOW_SECONDS: '1' }), /5–120/);

  const secretFile = path.join(dir, 'secret');
  await writeFile(secretFile, `${'b'.repeat(64)}\n`);
  const secret = await readSecretFile(secretFile);
  assert.equal(secret.length, 64);

  const fakeMode = (mode) => async (file) => {
    if (file === secretFile) return { isSymbolicLink: () => false, isFile: () => true, mode, size: 65 };
    return await lstat(file);
  };
  await assert.rejects(readSecretFile(secretFile, { lstatImpl: fakeMode(0o100644), platform: 'linux' }), /其他用户可读/);
  await assert.rejects(readSecretFile(secretFile, { lstatImpl: fakeMode(0o100664), platform: 'linux' }), /不得对组或其他用户可写/);
  assert.deepEqual(await readSecretFile(secretFile, { lstatImpl: fakeMode(0o100640), platform: 'linux' }), secret);

  const symlinkLstat = async (file) => {
    if (file === secretFile) return { isSymbolicLink: () => true, isFile: () => true, mode: 0o100600, size: 65 };
    return await lstat(file);
  };
  await assert.rejects(readSecretFile(secretFile, { lstatImpl: symlinkLstat, platform: 'linux' }), /符号链接/);
  await assert.rejects(readSecretFile(path.join(dir, 'missing-secret'), { platform: 'linux' }), /不存在/);

  await writeFile(secretFile, 'too-short');
  await assert.rejects(readSecretFile(secretFile), /长度/);

  assert.throws(() => createHelper({
    secret: 'short',
    config: { units: [], containers: [] },
  }), /至少需要 32 字节/);
});
