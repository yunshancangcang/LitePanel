import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { access, readFile, rm } from 'node:fs/promises';
import { createCaddy } from '../src/caddy.mjs';
import { createSystemd } from '../src/systemd.mjs';
import { createDocker } from '../src/docker.mjs';
import { PanelError } from '../src/errors.mjs';
import { makeFakeRunner, tempDir } from './helpers.mjs';

const isPanel = (status, pattern, code) => (error) => error instanceof PanelError
  && error.status === status
  && (!pattern || pattern.test(error.message))
  && (code === undefined || error.code === code);

const exists = (file) => access(file).then(() => true, () => false);

// ---------------- Caddy ----------------

async function caddySetup(t, handlers = {}) {
  const dir = await tempDir('litepanel-caddy-');
  const fake = makeFakeRunner({ caddy: () => ({}), ...handlers });
  const fixed = new Date('2026-01-02T03:04:05.000Z');
  const caddy = createCaddy({ dir, runner: fake.runner, now: () => fixed });
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, fake, caddy };
}

test('Caddy：预览配置，支持 auto/internal/off 三种 TLS 模式', async (t) => {
  const { caddy, fake } = await caddySetup(t);
  const auto = caddy.preview({ domain: 'App.Example.com', port: '3000', tls: 'auto' });
  assert.equal(auto.site.domain, 'app.example.com');
  assert.equal(auto.site.port, 3000);
  assert.equal(auto.site.tls, 'auto');
  assert.match(auto.config, /^app\.example\.com \{/m);
  assert.match(auto.config, /reverse_proxy 127\.0\.0\.1:3000/);
  assert.doesNotMatch(auto.config, /tls internal/);
  assert.match(caddy.preview({ domain: 'a.example.com', port: 80, tls: 'internal' }).config, /tls internal/);
  assert.match(caddy.preview({ domain: 'a.example.com', port: 80, tls: 'off' }).config, /^http:\/\/a\.example\.com \{/m);
  assert.equal(fake.calls.length, 0, '预览不应调用 caddy 命令');
  assert.throws(() => caddy.preview({ domain: 'not a domain', port: 3000, tls: 'auto' }), PanelError);
  assert.throws(() => caddy.preview({ domain: 'a.example.com', port: 70000, tls: 'auto' }), PanelError);
  assert.throws(() => caddy.preview({ domain: 'a.example.com', port: 3000, tls: 'bad' }), PanelError);
});

test('Caddy：写入站点后校验成功、更新站点与列表解析', async (t) => {
  const { dir, fake, caddy } = await caddySetup(t);
  assert.deepEqual((await caddy.list()).sites, []);
  assert.equal(await exists(path.join(dir, 'Caddyfile')), true);

  const result = await caddy.apply({ domain: 'app.example.com', port: 3000, tls: 'auto' });
  assert.equal(result.ok, true);
  assert.equal(result.created, true);
  assert.equal(result.validated, true);
  const siteFile = path.join(dir, 'sites', 'app.example.com.caddy');
  const text = await readFile(siteFile, 'utf8');
  assert.match(text, /reverse_proxy 127\.0\.0\.1:3000/);
  const call = fake.calls.at(-1);
  assert.equal(call.file, 'caddy');
  assert.deepEqual(call.args, ['validate', '--config', path.join(dir, 'Caddyfile'), '--adapter', 'caddyfile']);

  let sites = (await caddy.list()).sites;
  assert.equal(sites.length, 1);
  assert.deepEqual({ ...sites[0], updatedAt: undefined }, { domain: 'app.example.com', port: 3000, tls: 'auto', updatedAt: undefined });
  assert.ok(!Number.isNaN(Date.parse(sites[0].updatedAt)));

  const updated = await caddy.apply({ domain: 'app.example.com', port: 4000, tls: 'internal' });
  assert.equal(updated.created, false);
  assert.match(await readFile(siteFile, 'utf8'), /tls internal\n\s+reverse_proxy 127\.0\.0\.1:4000/);
  sites = (await caddy.list()).sites;
  assert.equal(sites[0].port, 4000);
  assert.equal(sites[0].tls, 'internal');

  await caddy.apply({ domain: 'plain.example.com', port: 8080, tls: 'off' });
  assert.match(await readFile(path.join(dir, 'sites', 'plain.example.com.caddy'), 'utf8'), /^http:\/\/plain\.example\.com \{/m);
  assert.equal((await caddy.list()).sites.length, 2);
});

test('Caddy：校验失败、命令缺失、超时均自动回滚新文件与已有文件', async (t) => {
  // 新站点校验失败：不留下文件
  let mode = 'fail';
  const { dir, fake, caddy } = await caddySetup(t, {
    caddy: () => {
      if (mode === 'fail') return { ok: false, code: 1, stderr: 'Caddyfile: unrecognized directive' };
      if (mode === 'missing') return { ok: false, missing: true, message: '未找到命令：caddy' };
      if (mode === 'timeout') return { ok: false, timedOut: true };
      return {};
    },
  });
  await assert.rejects(caddy.apply({ domain: 'new.example.com', port: 3000, tls: 'auto' }), isPanel(422, /校验失败/, 'CADDY_ROLLED_BACK'));
  const newFile = path.join(dir, 'sites', 'new.example.com.caddy');
  assert.equal(await exists(newFile), false);

  mode = 'missing';
  await assert.rejects(caddy.apply({ domain: 'new.example.com', port: 3000, tls: 'auto' }), isPanel(503, /未找到 caddy/, 'CADDY_ROLLED_BACK'));
  assert.equal(await exists(newFile), false);

  mode = 'timeout';
  await assert.rejects(caddy.apply({ domain: 'new.example.com', port: 3000, tls: 'auto' }), isPanel(504, /超时/, 'CADDY_ROLLED_BACK'));
  assert.equal(await exists(newFile), false);

  // 先成功写入一个站点，再让后续校验失败：更新与删除都必须回滚到旧内容
  mode = 'ok';
  await caddy.apply({ domain: 'keep.example.com', port: 3000, tls: 'auto' });
  const keepFile = path.join(dir, 'sites', 'keep.example.com.caddy');
  const original = await readFile(keepFile, 'utf8');
  mode = 'fail';
  await assert.rejects(caddy.apply({ domain: 'keep.example.com', port: 5000, tls: 'auto' }), isPanel(422, /校验失败/, 'CADDY_ROLLED_BACK'));
  assert.equal(await readFile(keepFile, 'utf8'), original);
  await assert.rejects(caddy.remove('keep.example.com'), isPanel(422, /校验失败/, 'CADDY_ROLLED_BACK'));
  assert.equal(await readFile(keepFile, 'utf8'), original);

  mode = 'ok';
  const removed = await caddy.remove('keep.example.com');
  assert.equal(removed.ok, true);
  assert.equal(await exists(keepFile), false);
  await assert.rejects(caddy.remove('keep.example.com'), isPanel(404, /不存在/));
  await assert.rejects(caddy.apply({ domain: '../bad', port: 3000, tls: 'auto' }), PanelError);
  assert.equal(fake.calls.some((call) => call.args[0] === 'reload'), false, '不应直接 reload 系统 Caddy');
});

// ---------------- systemd ----------------

function systemdRunner(overrides = {}) {
  const state = { active: 'active', sub: 'running', unitFile: 'enabled', description: 'Nginx web server', calls: [] };
  const fake = makeFakeRunner({
    systemctl: async (args, options) => {
      state.calls.push([...args]);
      if (args[0] === 'restart') return overrides.restart ? overrides.restart(args) : {};
      if (overrides.show) return overrides.show(args);
      return {
        stdout: `ActiveState=${state.active}\nSubState=${state.sub}\nUnitFileState=${state.unitFile}\nDescription=${state.description}\n`,
      };
    },
    journalctl: async (args) => (overrides.logs ? overrides.logs(args) : { stdout: '2026-01-01 line1\ntoken=supersecret password=hunter2\n' }),
  });
  return { fake, state };
}

test('systemd：白名单状态读取、缓存与失败降级', async (t) => {
  let clock = 1000;
  const { fake, state } = systemdRunner();
  const systemd = createSystemd({ units: ['nginx.service'], runner: fake.runner, platform: 'linux', now: () => clock, cacheTtlMs: 10_000 });
  assert.equal(systemd.supported(), true);

  const first = await systemd.list();
  assert.equal(first.supported, true);
  assert.equal(first.configured, true);
  assert.equal(first.services.length, 1);
  assert.equal(first.services[0].unit, 'nginx.service');
  assert.equal(first.services[0].name, 'nginx');
  assert.equal(first.services[0].active, 'active');
  assert.equal(first.services[0].sub, 'running');
  assert.equal(first.services[0].enabled, 'enabled');
  assert.equal(first.services[0].description, 'Nginx web server');
  assert.deepEqual(state.calls[0], ['show', '--no-pager', '--property=ActiveState,SubState,UnitFileState,Description', 'nginx.service']);
  const countAfterFirst = fake.calls.length;
  await systemd.list();
  assert.equal(fake.calls.length, countAfterFirst, '缓存期内不应重复调用 systemctl');
  clock += 10_001;
  await systemd.list();
  assert.equal(fake.calls.length, countAfterFirst + 1, '缓存过期后应重新读取');

  const empty = createSystemd({ units: [], runner: fake.runner, platform: 'linux' });
  assert.deepEqual(await empty.list(), { supported: true, configured: false, services: [] });
  await assert.rejects(empty.logs('nginx', 50), isPanel(400, /白名单/));
  await assert.rejects(empty.restart('nginx'), isPanel(400, /白名单/));

  const windows = createSystemd({ units: ['nginx.service'], runner: fake.runner, platform: 'win32' });
  assert.equal(windows.supported(), false);
  assert.deepEqual(await windows.list(), { supported: false, configured: false, services: [] });
  await assert.rejects(windows.logs('nginx', 50), isPanel(501, /不支持 systemd/));
  await assert.rejects(windows.restart('nginx'), isPanel(501, /不支持 systemd/));

  const missing = systemdRunner({ show: () => ({ ok: false, missing: true, message: '未找到命令：systemctl' }) });
  const degraded = createSystemd({ units: ['nginx.service'], runner: missing.fake.runner, platform: 'linux' });
  const listed = await degraded.list();
  assert.equal(listed.services[0].ok, false);
  assert.equal(listed.services[0].active, 'unknown');
  assert.match(listed.services[0].error, /未找到 systemctl/);
});

test('systemd：日志脱敏与限制、重启成功与失败分类、拒绝非白名单与注入', async (t) => {
  const { fake, state } = systemdRunner();
  const systemd = createSystemd({ units: ['nginx.service'], runner: fake.runner, platform: 'linux' });

  const logs = await systemd.logs('nginx', 9999);
  assert.equal(logs.lines, 500);
  assert.equal(logs.unit, 'nginx.service');
  assert.equal(fake.calls.at(-1).file, 'journalctl');
  assert.deepEqual(fake.calls.at(-1).args, ['-u', 'nginx.service', '-n', '500', '--no-pager', '-o', 'short-iso']);
  assert.match(logs.text, /token=\*\*\*/);
  assert.match(logs.text, /password=\*\*\*/);
  assert.equal(logs.text.includes('supersecret'), false);
  assert.equal(logs.text.includes('hunter2'), false);
  for (const bad of ['ssh', 'nginx; rm -rf /', 'nginx.service --now', '']) {
    await assert.rejects(systemd.logs(bad, 50), isPanel(400, /白名单/));
    await assert.rejects(systemd.restart(bad), isPanel(400, /白名单/));
  }

  state.active = 'inactive';
  state.sub = 'dead';
  const restarted = await systemd.restart('nginx');
  assert.equal(restarted.ok, true);
  assert.deepEqual(fake.calls.find((call) => call.file === 'systemctl' && call.args[0] === 'restart').args, ['restart', 'nginx.service']);
  assert.deepEqual(state.calls.at(-1), ['show', '--no-pager', '--property=ActiveState,SubState,UnitFileState,Description', 'nginx.service']);
  assert.match(restarted.message, /inactive/);

  const failures = [
    [{ restart: () => ({ ok: false, missing: true, message: '未找到命令：systemctl' }) }, 503, /未找到 systemctl/],
    [{ restart: () => ({ ok: false, timedOut: true, message: '命令执行超时（25000 ms）' }) }, 504, /超时/],
    [{ restart: () => ({ ok: false, code: 1, stderr: 'Access denied' }) }, 502, /重启服务失败/],
  ];
  for (const [override, status, pattern] of failures) {
    const f = systemdRunner(override);
    const s = createSystemd({ units: ['nginx.service'], runner: f.fake.runner, platform: 'linux' });
    await assert.rejects(s.restart('nginx'), isPanel(status, pattern));
    assert.equal(f.fake.calls.some((call) => call.file === 'systemctl' && call.args[0] === 'restart' && call.args[1] !== 'nginx.service'), false);
  }
});

// ---------------- Docker ----------------

test('Docker：仅列出白名单容器，解析 ps 输出并排序', async (t) => {
  const fake = makeFakeRunner({
    docker: () => ({
      stdout: [
        'abcdef1234567890\tdb\tpostgres:16\trunning\tUp 2 hours\t127.0.0.1:5432->5432/tcp',
        'deadbeef00001111\tother\tnginx:alpine\trunning\tUp 1 hour\t',
        'feedface12345678\tweb\tnginx:1.27\texited\tExited (0) 5 minutes ago\t',
      ].join('\n'),
    }),
  });
  const docker = createDocker({ containers: ['web', 'db'], runner: fake.runner, platform: 'linux' });
  const listed = await docker.list();
  assert.equal(listed.supported, true);
  assert.equal(listed.configured, true);
  assert.equal(listed.error, undefined);
  assert.deepEqual(listed.containers.map((item) => item.name), ['web', 'db']);
  assert.equal(listed.containers[0].image, 'nginx:1.27');
  assert.equal(listed.containers[0].state, 'exited');
  assert.equal(listed.containers[0].id, 'feedface1234');
  assert.equal(listed.containers[1].ports, '127.0.0.1:5432->5432/tcp');
  assert.deepEqual(fake.calls[0].args.slice(0, 2), ['ps', '-a']);
  assert.equal(listed.containers.some((item) => item.name === 'other'), false);

  const missing = createDocker({ containers: ['web'], runner: makeFakeRunner().runner, platform: 'linux' });
  const missingResult = await missing.list();
  assert.match(missingResult.error, /未找到 docker/);
  assert.deepEqual(missingResult.containers, []);

  const timeout = createDocker({ containers: ['web'], runner: makeFakeRunner({ docker: () => ({ ok: false, timedOut: true }) }).runner, platform: 'linux' });
  assert.match((await timeout.list()).error, /超时/);
  const failed = createDocker({ containers: ['web'], runner: makeFakeRunner({ docker: () => ({ ok: false, code: 1, stderr: 'permission denied' }) }).runner, platform: 'linux' });
  assert.match((await failed.list()).error, /permission denied/);

  const unconfigured = createDocker({ containers: [], runner: fake.runner, platform: 'linux' });
  assert.equal((await unconfigured.list()).configured, false);
  assert.match((await unconfigured.list()).error, /未配置容器白名单/);
  const windows = createDocker({ containers: ['web'], runner: fake.runner, platform: 'win32' });
  assert.equal((await windows.list()).supported, false);
  await assert.rejects(windows.action('web', 'start'), isPanel(501, /不支持 Docker/));
  await assert.rejects(windows.logs('web', 50), isPanel(501, /不支持 Docker/));
  await assert.rejects(unconfigured.action('web', 'start'), isPanel(501, /未配置/));
  await assert.rejects(unconfigured.logs('web', 50), isPanel(501, /未配置/));
});

test('Docker：日志脱敏、启停重启固定参数与失败、白名单拒绝', async (t) => {
  const fake = makeFakeRunner({
    docker: (args) => {
      if (args[0] === 'logs') return { stdout: 'access token=abcd1234\n', stderr: 'warn password=pw123\n' };
      return { stdout: `${args[0]} ok\n` };
    },
  });
  const docker = createDocker({ containers: ['web'], runner: fake.runner, platform: 'linux' });

  const logs = await docker.logs('web', '999');
  assert.equal(logs.lines, 500);
  assert.deepEqual(fake.calls.at(-1).args, ['logs', '--tail', '500', '--timestamps', 'web']);
  assert.match(logs.text, /token=\*\*\*/);
  assert.match(logs.text, /password=\*\*\*/);
  assert.equal(logs.text.includes('abcd1234'), false);
  assert.equal(logs.text.includes('pw123'), false);

  for (const act of ['start', 'stop', 'restart']) {
    const result = await docker.action('web', act);
    assert.equal(result.ok, true);
    assert.equal(result.action, act);
    const call = fake.calls.at(-1);
    assert.deepEqual(call.file, 'docker');
    assert.deepEqual(call.args, [act, 'web']);
  }
  await assert.rejects(docker.action('web', 'rm'), isPanel(400, /仅支持/));
  await assert.rejects(docker.action('other', 'start'), isPanel(400, /白名单/));
  await assert.rejects(docker.logs('other', 50), isPanel(400, /白名单/));
  await assert.rejects(docker.action('web;id', 'start'), isPanel(400, /白名单/));

  const failures = [
    [{ ok: false, missing: true }, 503, /未找到 docker/],
    [{ ok: false, timedOut: true }, 504, /超时/],
    [{ ok: false, code: 1, stderr: 'No such container' }, 502, /失败/],
  ];
  for (const [result, status, pattern] of failures) {
    const d = createDocker({ containers: ['web'], runner: makeFakeRunner({ docker: () => result }).runner, platform: 'linux' });
    await assert.rejects(d.action('web', 'restart'), isPanel(status, pattern));
    await assert.rejects(d.logs('web', 50), isPanel(status, pattern));
  }
});
