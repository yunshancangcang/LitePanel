import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHelper } from '../scripts/litepanel-helper.mjs';
import { createHelperClient } from '../src/helper-client.mjs';
import { loadConfig } from '../src/config.mjs';
import { makeFakeRunner, startPanel, tempDir, ROOT } from './helpers.mjs';

async function makeWorld(t, { units = ['nginx.service', 'caddy.service'], containers = ['web'], caddyPaths = null } = {}) {
  const dir = await tempDir('litepanel-helper-world-');
  let closed = false;
  const sockets = new Set();
  let server = null;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const socket of sockets) socket.destroy();
    if (server) await new Promise((resolve) => server.close(() => resolve()));
  };
  t.after(async () => {
    await close();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  const bins = {};
  for (const name of ['systemctl', 'docker', 'caddy']) {
    bins[name] = path.join(dir, `bin-${name}`);
    await writeFile(bins[name], '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  const caddyDir = path.join(dir, 'caddy');
  await mkdir(caddyDir, { recursive: true });
  const managed = caddyPaths?.managed || path.join(caddyDir, 'Caddyfile');
  const system = caddyPaths?.system || path.join(dir, 'system-Caddyfile');
  if (!caddyPaths) await writeFile(managed, 'import sites/*.caddy\n');
  if (!caddyPaths?.system) await writeFile(system, 'import /etc/caddy/sites/*.caddy\n');

  const secret = 's'.repeat(64);
  const secretFile = path.join(dir, 'secret');
  await writeFile(secretFile, `${secret}\n`, { mode: 0o600 });
  await chmod(secretFile, 0o600).catch(() => {});
  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\litepanel-helper-${process.pid}-${randomBytes(6).toString('hex')}`
    : path.join(dir, 'helper.sock');
  const config = {
    socketPath,
    secretFile,
    windowMs: 30_000,
    units,
    containers,
    bins,
    caddyManagedFile: managed,
    caddySystemFile: system,
  };

  const calls = [];
  let resultFn = () => ({ ok: true, code: 0, stdout: 'done', stderr: '' });
  const executor = {
    async run(file, args, opts) {
      calls.push({ file, args: [...args], opts });
      return await resultFn(file, args);
    },
  };
  const helper = createHelper({ secret, config, executor });
  const requests = [];
  let behavior = null;
  server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const index = buffer.indexOf('\n');
      if (index === -1) return;
      const line = buffer.slice(0, index);
      let request = null;
      try { request = JSON.parse(line); } catch { request = null; }
      requests.push(request);
      if (behavior?.silent) return;
      if (behavior?.rawResponse !== undefined) {
        socket.end(behavior.rawResponse);
        return;
      }
      if (!request) {
        socket.end(`${JSON.stringify({ ok: false, error: { code: 'BAD_REQUEST', message: 'bad json' } })}\n`);
        return;
      }
      helper.handle(request).then((response) => {
        socket.end(`${JSON.stringify(response)}\n`);
      }).catch(() => {
        socket.end(`${JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: 'internal' } })}\n`);
      });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const client = await createHelperClient({ socketPath, secretFile });
  return {
    dir, bins, config, secret, secretFile, socketPath, helper, client, calls, requests, close,
    setResult(fn) { resultFn = fn; },
    setBehavior(value) { behavior = value; },
  };
}

test('可选助手客户端真实协议：签名、一次性 nonce、独立白名单与密钥不外泄', async (t) => {
  const w = await makeWorld(t);

  const restarted = await w.client.execute('systemd.restart', 'nginx.service');
  assert.equal(restarted.ok, true, JSON.stringify(restarted));
  assert.equal(restarted.data.action, 'systemd.restart');
  assert.equal(w.calls.length, 1);
  assert.equal(w.calls[0].file, w.bins.systemctl);
  assert.deepEqual(w.calls[0].args, ['restart', 'nginx.service']);

  const started = await w.client.execute('docker.start', 'web');
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(w.calls[1].file, w.bins.docker);
  assert.deepEqual(w.calls[1].args, ['start', 'web']);

  assert.equal(w.requests.length, 2);
  assert.notEqual(w.requests[0].nonce, w.requests[1].nonce, '每次请求必须使用新的 nonce');
  assert.deepEqual(
    Object.keys(w.requests[0]).sort(),
    ['action', 'nonce', 'signature', 'target', 'timestamp', 'version'],
    '客户端只发送协议允许字段，不携带密钥',
  );

  const denied = await w.client.execute('systemd.restart', 'evil.service');
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'WHITELIST_DENIED', '助手必须独立再次校验白名单');
  assert.equal(w.calls.length, 2, '助手拒绝后不得执行命令');

  const validated = await w.client.execute('caddy.validate', 'managed');
  assert.equal(validated.ok, true, JSON.stringify(validated));
  assert.deepEqual(w.calls[2].args, ['validate', '--config', w.config.caddyManagedFile, '--adapter', 'caddyfile']);
  const reloaded = await w.client.execute('caddy.reload', 'caddy.service');
  assert.equal(reloaded.ok, true, JSON.stringify(reloaded));
  assert.deepEqual(w.calls[3].args, ['reload', 'caddy.service']);

  const beforeBad = w.requests.length;
  const badAction = await w.client.execute('shell.exec', 'web');
  assert.equal(badAction.ok, false);
  assert.equal(badAction.error.code, 'BAD_REQUEST');
  assert.equal(w.requests.length, beforeBad, '非法动作不得发送到助手');

  const wrongClient = await createHelperClient({ socketPath: w.socketPath, secret: 'z'.repeat(64) });
  const unauthorized = await wrongClient.execute('systemd.restart', 'nginx.service');
  assert.equal(unauthorized.ok, false);
  assert.equal(unauthorized.error.code, 'UNAUTHORIZED');
  assert.equal(w.calls.length, 4, '签名错误不得执行命令');

  for (const value of [w.client, restarted, denied, unauthorized, w.requests]) {
    assert.equal(JSON.stringify(value).includes(w.secret), false, '客户端、响应与请求对象不得泄露密钥');
    assert.equal(JSON.stringify(value).includes(w.secretFile), false, '客户端对象不暴露密钥文件内容');
  }
});

test('助手客户端超时、响应大小上限与异常响应均失败关闭', async (t) => {
  const w = await makeWorld(t);
  w.setBehavior({ silent: true });
  const startedAt = Date.now();
  const timedOut = await w.client.execute('systemd.restart', 'nginx.service', { timeoutMs: 150 });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error.code, 'TIMEOUT');
  assert.ok(Date.now() - startedAt >= 100, '应等待超时后返回');
  assert.equal(w.calls.length, 0, '超时请求不得执行命令');

  const limited = await createHelperClient({ socketPath: w.socketPath, secret: w.secret, maxResponseBytes: 1024 });
  w.setBehavior({ rawResponse: `${'x'.repeat(4096)}\n` });
  const tooLarge = await limited.execute('systemd.restart', 'nginx.service');
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.error.code, 'TOO_LARGE');
  assert.equal(w.calls.length, 0);

  w.setBehavior({ rawResponse: 'not-json\n' });
  const badJson = await limited.execute('systemd.restart', 'nginx.service');
  assert.equal(badJson.ok, false);
  assert.equal(badJson.error.code, 'PROTOCOL');
  assert.equal(w.calls.length, 0);

  await assert.rejects(createHelperClient({ socketPath: w.socketPath, secretFile: path.join(w.dir, 'missing-secret') }), /不存在/);
  await assert.rejects(createHelperClient({ socketPath: 'relative.sock', secret: w.secret }), /绝对路径/);
  await assert.rejects(createHelperClient({ socketPath: w.socketPath, secret: 'short' }), /至少需要 32 字节/);
});

test('助手配置显式启用，密钥文件不得位于文件/数据/备份目录', async (t) => {
  const base = await tempDir('litepanel-helper-config-');
  t.after(() => rm(base, { recursive: true, force: true }).catch(() => {}));
  const dataDir = path.join(base, 'data');
  const secretFile = path.join(base, 'helper-secret');
  const socketPath = path.join(base, 'helper.sock');

  const disabled = await loadConfig({
    rootDir: ROOT,
    env: { PANEL_DATA_DIR: dataDir, PANEL_HELPER_SOCKET: socketPath, PANEL_HELPER_SECRET_FILE: secretFile },
  });
  assert.equal(disabled.helperEnabled, false, '未显式设置 PANEL_HELPER_ENABLE=1 时不得启用');
  assert.equal(disabled.helperSocket, '');
  assert.equal(disabled.helperSecretFile, '');

  const enabled = await loadConfig({
    rootDir: ROOT,
    env: {
      PANEL_DATA_DIR: dataDir,
      PANEL_HELPER_ENABLE: '1',
      PANEL_HELPER_SOCKET: socketPath,
      PANEL_HELPER_SECRET_FILE: secretFile,
      PANEL_HELPER_CLIENT_TIMEOUT_MS: '5000',
    },
  });
  assert.equal(enabled.helperEnabled, true);
  assert.equal(enabled.helperSocket, socketPath);
  assert.equal(enabled.helperSecretFile, secretFile);
  assert.equal(enabled.helperTimeoutMs, 5000);

  const baseEnv = { PANEL_DATA_DIR: dataDir, PANEL_HELPER_ENABLE: '1', PANEL_HELPER_SECRET_FILE: secretFile };
  await assert.rejects(loadConfig({ rootDir: ROOT, env: { PANEL_DATA_DIR: dataDir, PANEL_HELPER_ENABLE: '1', PANEL_HELPER_SOCKET: socketPath } }), /PANEL_HELPER_SECRET_FILE/);
  await assert.rejects(loadConfig({ rootDir: ROOT, env: { ...baseEnv, PANEL_HELPER_SOCKET: 'relative.sock' } }), /绝对路径/);
  await assert.rejects(loadConfig({ rootDir: ROOT, env: { ...baseEnv, PANEL_HELPER_SECRET_FILE: path.join(dataDir, 'secret') } }), /PANEL_DATA_DIR/);
  await assert.rejects(loadConfig({ rootDir: ROOT, env: { ...baseEnv, PANEL_HELPER_SECRET_FILE: path.join(dataDir, 'files', 'secret') } }), /PANEL_FILES_ROOT/);
  const backupDir = path.join(base, 'separate-backups');
  await assert.rejects(loadConfig({
    rootDir: ROOT,
    env: { ...baseEnv, PANEL_BACKUP_DIR: backupDir, PANEL_HELPER_SECRET_FILE: path.join(backupDir, 'secret') },
  }), /PANEL_BACKUP_DIR/);
});

test('Web 接入：显式启用后 systemd/Docker/Caddy 经助手执行，失败绝不回退本机直调', async (t) => {
  const panelData = await tempDir('litepanel-helper-panel-');
  t.after(() => rm(panelData, { recursive: true, force: true }).catch(() => {}));
  const caddyRoot = await tempDir('litepanel-helper-caddy-');
  t.after(() => rm(caddyRoot, { recursive: true, force: true }).catch(() => {}));
  const caddySystemFile = path.join(caddyRoot, 'system-Caddyfile');
  await writeFile(caddySystemFile, '# system caddy\n');
  const w = await makeWorld(t, {
    caddyPaths: {
      managed: path.join(panelData, 'caddy', 'Caddyfile'),
      system: caddySystemFile,
    },
  });

  const fake = makeFakeRunner({
    systemctl: (args) => (args[0] === 'show'
      ? { stdout: 'ActiveState=active\nSubState=running\nUnitFileState=enabled\nDescription=demo\n' }
      : { stdout: 'local-restarted' }),
    docker: () => ({ stdout: 'local-docker' }),
    caddy: () => ({ stdout: 'local-caddy' }),
  });
  const api = await startPanel({
    runner: fake.runner,
    platform: 'linux',
    env: {
      PANEL_DATA_DIR: panelData,
      PANEL_ENABLE_WRITES: '1',
      PANEL_SYSTEMD_SERVICES: 'nginx.service',
      PANEL_DOCKER_CONTAINERS: 'web',
      PANEL_CADDY_SYSTEM_FILE: caddySystemFile,
      PANEL_HELPER_ENABLE: '1',
      PANEL_HELPER_SOCKET: w.socketPath,
      PANEL_HELPER_SECRET_FILE: w.secretFile,
      PANEL_HELPER_CLIENT_TIMEOUT_MS: '1000',
    },
  });
  t.after(() => api.close());

  const meta = await api.request('/api/meta');
  assert.equal(meta.status, 200);
  assert.equal(meta.data.helper.enabled, true);
  assert.equal(JSON.stringify(meta.data).includes(w.secret), false);

  const localRestarts = () => fake.calls.filter((call) => call.file === 'systemctl' && call.args[0] === 'restart').length;
  const localCaddy = () => fake.calls.filter((call) => call.file === 'caddy').length;
  const localReloads = () => fake.calls.filter((call) => call.file === 'systemctl' && call.args[0] === 'reload').length;

  const restart = await api.confirmAnd('/api/systemd/restart', 'systemd.restart', { unit: 'nginx' }, { method: 'POST', body: { unit: 'nginx' } });
  assert.equal(restart.response.status, 200, JSON.stringify(restart.response.data));
  assert.ok(w.calls.some((call) => call.file === w.bins.systemctl && call.args.join(' ') === 'restart nginx.service'));
  assert.equal(localRestarts(), 0, '启用助手后不得本机 systemctl restart');

  const stop = await api.confirmAnd('/api/docker/action', 'docker.stop', { name: 'web' }, { method: 'POST', body: { name: 'web', action: 'stop' } });
  assert.equal(stop.response.status, 200, JSON.stringify(stop.response.data));
  assert.ok(w.calls.some((call) => call.file === w.bins.docker && call.args.join(' ') === 'stop web'));
  assert.equal(fake.calls.some((call) => call.file === 'docker'), false, '启用助手后不得本机 docker 操作');

  const apply = await api.confirmAnd('/api/caddy/apply', 'caddy.apply', { domain: 'app.example.com', port: 3000, tls: 'auto' }, {
    method: 'POST', body: { domain: 'app.example.com', port: 3000, tls: 'auto' },
  });
  assert.equal(apply.response.status, 200, JSON.stringify(apply.response.data));
  const caddyValidations = w.calls.filter((call) => call.file === w.bins.caddy && call.args[0] === 'validate');
  assert.equal(caddyValidations.length, 2, '托管与系统配置校验都应经助手');
  assert.ok(caddyValidations.some((call) => call.args[2] === caddySystemFile));
  assert.ok(caddyValidations.some((call) => path.normalize(call.args[2]).endsWith(path.join('caddy', 'Caddyfile'))));
  assert.ok(w.calls.some((call) => call.file === w.bins.systemctl && call.args.join(' ') === 'reload caddy.service'));
  assert.equal(localCaddy(), 0, '启用助手后不得本机 caddy validate');
  assert.equal(localReloads(), 0, '启用助手后不得本机 systemctl reload');

  // 助手执行失败：直接报错，绝不回退到本机执行器
  w.setResult(() => ({ ok: false, code: 1, stdout: '', stderr: 'permission denied password=leakme', message: '命令执行失败（退出码 1）' }));
  const failed = await api.confirmAnd('/api/systemd/restart', 'systemd.restart', { unit: 'nginx' }, { method: 'POST', body: { unit: 'nginx' } });
  assert.equal(failed.response.status, 502);
  assert.equal(JSON.stringify(failed.response.data).includes('leakme'), false);
  assert.equal(localRestarts(), 0, '助手失败后不得本机回退');

  const dockerFailed = await api.confirmAnd('/api/docker/action', 'docker.stop', { name: 'web' }, { method: 'POST', body: { name: 'web', action: 'stop' } });
  assert.equal(dockerFailed.response.status, 502);
  assert.equal(fake.calls.some((call) => call.file === 'docker'), false, 'Docker 助手失败后不得本机回退');

  // 助手不可用（套接字关闭）：systemd/Docker/Caddy 全部失败关闭，不回退本机
  await w.close();
  const unavailable = await api.confirmAnd('/api/systemd/restart', 'systemd.restart', { unit: 'nginx' }, { method: 'POST', body: { unit: 'nginx' } });
  assert.equal(unavailable.response.status, 503, JSON.stringify(unavailable.response.data));
  assert.equal(localRestarts(), 0);

  const dockerUnavailable = await api.confirmAnd('/api/docker/action', 'docker.stop', { name: 'web' }, { method: 'POST', body: { name: 'web', action: 'stop' } });
  assert.equal(dockerUnavailable.response.status, 503);
  assert.equal(fake.calls.some((call) => call.file === 'docker'), false);

  const caddyUnavailable = await api.confirmAnd('/api/caddy/apply', 'caddy.apply', { domain: 'fail.example.com', port: 3001, tls: 'auto' }, {
    method: 'POST', body: { domain: 'fail.example.com', port: 3001, tls: 'auto' },
  });
  assert.equal(caddyUnavailable.response.status, 503, JSON.stringify(caddyUnavailable.response.data));
  assert.equal(caddyUnavailable.response.data.code, 'CADDY_ROLLED_BACK');
  assert.equal(localCaddy(), 0, 'Caddy 助手不可用时不得本机回退');
  assert.equal(localReloads(), 0);
});

test('Web 显式关闭助手保留本机执行；助手独立白名单拒绝在 Web 层同样失败关闭', async (t) => {
  const makePanel = async (w, dataDir, extra = {}) => {
    const fake = makeFakeRunner({
      systemctl: (args) => (args[0] === 'show'
        ? { stdout: 'ActiveState=active\nSubState=running\nUnitFileState=enabled\nDescription=demo\n' }
        : { stdout: 'local-restarted' }),
      docker: () => ({ stdout: 'local-stopped' }),
    });
    const api = await startPanel({
      platform: 'linux',
      runner: fake.runner,
      env: {
        PANEL_DATA_DIR: dataDir,
        PANEL_ENABLE_WRITES: '1',
        PANEL_SYSTEMD_SERVICES: 'nginx.service',
        PANEL_DOCKER_CONTAINERS: 'web',
        PANEL_HELPER_SOCKET: w.socketPath,
        PANEL_HELPER_SECRET_FILE: w.secretFile,
        ...extra,
      },
    });
    t.after(() => api.close());
    return { api, fake };
  };

  // 未显式启用：即使提供了助手套接字/密钥文件也继续使用本机执行器
  const disabledData = await tempDir('litepanel-helper-disabled-');
  t.after(() => rm(disabledData, { recursive: true, force: true }).catch(() => {}));
  const w1 = await makeWorld(t);
  const { api: disabledApi, fake: disabledFake } = await makePanel(w1, disabledData);
  assert.equal((await disabledApi.request('/api/meta')).data.helper.enabled, false);
  const localRestart = await disabledApi.confirmAnd('/api/systemd/restart', 'systemd.restart', { unit: 'nginx' }, { method: 'POST', body: { unit: 'nginx' } });
  assert.equal(localRestart.response.status, 200, JSON.stringify(localRestart.response.data));
  assert.ok(disabledFake.calls.some((call) => call.file === 'systemctl' && call.args.join(' ') === 'restart nginx.service'));
  assert.equal(w1.calls.length, 0, '未启用助手时不得调用助手');
  const localDocker = await disabledApi.confirmAnd('/api/docker/action', 'docker.stop', { name: 'web' }, { method: 'POST', body: { name: 'web', action: 'stop' } });
  assert.equal(localDocker.response.status, 200, JSON.stringify(localDocker.response.data));
  assert.ok(disabledFake.calls.some((call) => call.file === 'docker' && call.args.join(' ') === 'stop web'));
  assert.equal(w1.calls.length, 0);

  // 面板白名单允许 nginx/web，但助手独立白名单未列入：助手拒绝，Web 返回 403 且不回退本机
  const deniedData = await tempDir('litepanel-helper-denied-');
  t.after(() => rm(deniedData, { recursive: true, force: true }).catch(() => {}));
  const w2 = await makeWorld(t, { units: ['caddy.service'], containers: [] });
  const { api: deniedApi, fake: deniedFake } = await makePanel(w2, deniedData, { PANEL_HELPER_ENABLE: '1' });
  const deniedRestart = await deniedApi.confirmAnd('/api/systemd/restart', 'systemd.restart', { unit: 'nginx' }, { method: 'POST', body: { unit: 'nginx' } });
  assert.equal(deniedRestart.response.status, 403, JSON.stringify(deniedRestart.response.data));
  const deniedDocker = await deniedApi.confirmAnd('/api/docker/action', 'docker.stop', { name: 'web' }, { method: 'POST', body: { name: 'web', action: 'stop' } });
  assert.equal(deniedDocker.response.status, 403, JSON.stringify(deniedDocker.response.data));
  assert.equal(w2.calls.length, 0, '助手白名单拒绝后不得执行命令');
  assert.equal(deniedFake.calls.some((call) => (call.file === 'systemctl' && call.args[0] === 'restart') || call.file === 'docker'), false, '助手拒绝后不得回退本机');
});

test('安装与发布脚本包含助手客户端、服务模板与 example 配置', async () => {
  const install = await readFile(path.join(ROOT, 'scripts', 'install.sh'), 'utf8');
  const release = await readFile(path.join(ROOT, 'scripts', 'release.sh'), 'utf8');
  for (const text of [install, release]) {
    for (const name of [
      'src/helper-client.mjs',
      'scripts/litepanel-helper.mjs',
      'scripts/litepanel-helper.service',
      'scripts/litepanel-helper.settings.example',
      'scripts/litepanel-helper.polkit.rules.example',
    ]) {
      assert.ok(text.includes(name), `缺少 ${name}`);
    }
    assert.match(text, /\*\.example/, '必须复制 scripts/*.example 部署模板');
  }
});
