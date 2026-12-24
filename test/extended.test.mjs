import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, lstat, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createCaddy } from '../src/caddy.mjs';
import { createDocker } from '../src/docker.mjs';
import { createCompose } from '../src/compose.mjs';
import { createWaf } from '../src/waf.mjs';
import { createStaticSites } from '../src/staticsite.mjs';
import { createRunner } from '../src/runner.mjs';
import { createConfirmService } from '../src/confirm.mjs';
import { canonicalTarget, payloadDigest } from '../src/policy.mjs';
import { PanelError } from '../src/errors.mjs';
import { makeFakeRunner, tempDir } from './helpers.mjs';

const execFileAsync = promisify(execFile);
const isPanel = (status, pattern, code) => (error) => error instanceof PanelError
  && error.status === status
  && (!pattern || pattern.test(error.message))
  && (code === undefined || error.code === code);
const exists = (file) => access(file).then(() => true, () => false);

async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
  return stdout.trim();
}

// ---------------- 确认摘要绑定 ----------------

test('确认服务：载荷摘要不一致、重放与过期均拒绝，未带摘要的旧调用保持兼容', () => {
  let current = 1000;
  let counter = 0;
  const service = createConfirmService({ ttlMs: 1000, now: () => current, random: () => `token-${String(++counter).padStart(20, '0')}` });
  const legacy = service.issue({ action: 'files.write', target: 'a.txt', summary: '写入' });
  assert.equal(service.consume(legacy.token, 'files.write', 'a.txt').ok, true, '旧调用未提供摘要仍可消费');

  const digest = payloadDigest({ path: 'a.txt', contentSha256: 'a'.repeat(64) });
  const issued = service.issue({ action: 'files.write', target: 'a.txt', summary: '写入', digest });
  const wrong = service.consume(issued.token, 'files.write', 'a.txt', payloadDigest({ path: 'a.txt', contentSha256: 'b'.repeat(64) }));
  assert.equal(wrong.ok, false);
  assert.match(wrong.reason, /摘要/);
  assert.equal(service.consume(issued.token, 'files.write', 'a.txt', digest).ok, false, '错误摘要尝试也会作废令牌');

  const issued2 = service.issue({ action: 'files.write', target: 'a.txt', summary: '写入', digest });
  assert.equal(service.consume(issued2.token, 'files.write', 'a.txt', digest).ok, true);
  assert.equal(service.consume(issued2.token, 'files.write', 'a.txt', digest).ok, false, '一次性令牌重放必须拒绝');

  const issued3 = service.issue({ action: 'files.write', target: 'a.txt', summary: '写入', digest });
  current += 1001;
  const expired = service.consume(issued3.token, 'files.write', 'a.txt', digest);
  assert.equal(expired.ok, false);
  assert.match(expired.reason, /过期/);

  const config = { systemdUnits: ['nginx.service'], dockerContainers: ['web'], composeProjects: [{ name: 'demo', dir: '/tmp/demo' }], gitProjects: [{ name: 'site', repoDir: '/tmp/repo', deployDir: '/tmp/deploy' }] };
  const one = canonicalTarget('caddy.apply', { domain: 'app.example.com', port: 3000, tls: 'auto' }, config);
  const two = canonicalTarget('caddy.apply', { tls: 'auto', port: 3000, domain: 'app.example.com' }, config);
  assert.equal(one.digest, two.digest, '摘要不应受对象键顺序影响');
  assert.notEqual(one.digest, canonicalTarget('caddy.apply', { domain: 'app.example.com', port: 4000, tls: 'auto' }, config).digest);
  assert.equal(canonicalTarget('compose.update', { name: 'demo' }, config).target, 'demo');
  assert.throws(() => canonicalTarget('compose.update', { name: 'other' }, config), PanelError);
  assert.equal(canonicalTarget('site.preview', { project: 'site', commit: 'a'.repeat(40) }, config).target, `site@${'a'.repeat(40)}`);
  assert.throws(() => canonicalTarget('site.preview', { project: 'site', commit: 'main' }, config), PanelError);
  assert.equal(canonicalTarget('waf.observe', { domain: 'app.example.com', mode: 'observe' }, config).target, 'app.example.com|observe');
  assert.equal(canonicalTarget('site.rollback', { project: 'site' }, config).target, 'site');
});

// ---------------- Caddy 预检 / 系统接入 / 回滚 ----------------

test('Caddy 预检：DNS、80/443 占用与后端端口检查均使用固定命令参数', async (t) => {
  const dir = await tempDir('litepanel-caddy-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = makeFakeRunner({
    getent: () => ({ stdout: '203.0.113.10 STREAM app.example.com\n' }),
    ss: () => ({ stdout: 'LISTEN 0 4096 127.0.0.1:80 0.0.0.0:*\nLISTEN 0 4096 127.0.0.1:3000 0.0.0.0:*\n' }),
  });
  const caddy = createCaddy({ dir, runner: fake.runner });
  const ok = await caddy.preflight({ domain: 'App.Example.com', port: 3000, tls: 'auto' });
  assert.equal(ok.ok, true);
  assert.equal(ok.checks.find((item) => item.id === 'dns').status, 'ok');
  assert.match(ok.checks.find((item) => item.id === 'dns').message, /203\.0\.113\.10/);
  assert.equal(ok.checks.find((item) => item.id === 'ports').status, 'warn');
  assert.equal(ok.checks.find((item) => item.id === 'backend').status, 'ok');
  assert.deepEqual(fake.calls[0].args, ['ahosts', 'app.example.com']);
  assert.deepEqual(fake.calls[1].args, ['-ltnH']);

  const conflict = await caddy.preflight({ domain: 'app.example.com', port: 80, tls: 'auto' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.checks.find((item) => item.id === 'backend').status, 'error');

  const missing = createCaddy({ dir, runner: makeFakeRunner().runner });
  const skipped = await missing.preflight({ domain: 'app.example.com', port: 3001, tls: 'off' });
  assert.equal(skipped.ok, true, '缺少 getent/ss 时预检降级为 unknown，不阻止继续');
  assert.equal(skipped.checks.find((item) => item.id === 'dns').status, 'unknown');
  assert.equal(skipped.checks.find((item) => item.id === 'ports').status, 'unknown');
  assert.equal(skipped.checks.find((item) => item.id === 'backend').status, 'unknown');
});

test('Caddy 系统接入：备份主配置并写入带标记 import、reload 失败回滚站点与主配置', async (t) => {
  const dir = await tempDir('litepanel-caddy-');
  const systemDir = await tempDir('litepanel-system-');
  t.after(async () => { await rm(dir, { recursive: true, force: true }); await rm(systemDir, { recursive: true, force: true }); });
  const systemFile = path.join(systemDir, 'Caddyfile');
  const initial = '# system caddy\nimport /etc/caddy/sites/*.caddy\n';
  await writeFile(systemFile, initial, 'utf8');
  let reloadOk = false;
  const fake = makeFakeRunner({
    caddy: () => ({}),
    systemctl: (args) => {
      assert.deepEqual(args, ['reload', 'caddy.service']);
      return reloadOk ? {} : { ok: false, code: 1, stderr: 'Job for caddy.service failed' };
    },
  });
  const caddy = createCaddy({ dir, runner: fake.runner, systemFile, certDir: systemDir });

  await assert.rejects(caddy.apply({ domain: 'fail.example.com', port: 3000, tls: 'auto' }), isPanel(502, /reload caddy\.service 失败/, 'CADDY_ROLLED_BACK'));
  assert.equal(await exists(path.join(dir, 'sites', 'fail.example.com.caddy')), false, 'reload 失败后新站点应删除');
  assert.equal(await readFile(systemFile, 'utf8'), initial, 'reload 失败后系统主配置应恢复');
  assert.equal(await readFile(`${systemFile}.litepanel.bak`, 'utf8'), initial, '覆盖前应备份系统主配置');
  const failedStatus = (await caddy.list()).system;
  assert.equal(failedStatus.lastReload.ok, false);
  assert.ok(failedStatus.recentErrors.length >= 1);

  reloadOk = true;
  const applied = await caddy.apply({ domain: 'app.example.com', port: 3000, tls: 'auto' });
  assert.equal(applied.ok, true);
  let systemText = await readFile(systemFile, 'utf8');
  assert.match(systemText, /# BEGIN LITEPANEL MANAGED IMPORT/);
  assert.match(systemText, new RegExp(`import ${path.join(dir, 'Caddyfile').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(systemText, /# END LITEPANEL MANAGED IMPORT/);
  assert.equal((systemText.match(/BEGIN LITEPANEL MANAGED IMPORT/g) || []).length, 1);
  assert.equal(applied.system.lastReload.ok, true);
  assert.equal((await caddy.list()).system.enabled, true);

  await caddy.apply({ domain: 'app.example.com', port: 4000, tls: 'internal' });
  systemText = await readFile(systemFile, 'utf8');
  assert.equal((systemText.match(/BEGIN LITEPANEL MANAGED IMPORT/g) || []).length, 1, '重复 apply 不应重复插入 import 块');
  assert.match(await readFile(path.join(dir, 'sites', 'app.example.com.caddy'), 'utf8'), /tls internal/);
  const lastCall = fake.calls.filter((call) => call.file === 'systemctl').at(-1);
  assert.deepEqual(lastCall.args, ['reload', 'caddy.service']);
});

// ---------------- Docker 诊断 ----------------

test('Docker 诊断：inspect / stats / port 使用固定子命令并限制输出字段', async () => {
  const fake = makeFakeRunner({
    docker: (args) => {
      if (args[0] === 'inspect') {
        return {
          stdout: 'running|healthy|0|3|2026-01-01T00:00:00.000Z|2026-01-01T01:00:00.000Z|sha256:abc123|nginx:1.27\n',
        };
      }
      if (args[0] === 'events') {
        return { stdout: '1767225600|health_status: healthy|0\ntoken=supersecret|start|token=abc\n' };
      }
      if (args[0] === 'stats') {
        return { stdout: '{"CPUPerc":"1.25%","MemUsage":"10MiB / 100MiB","MemPerc":"10.00%","NetIO":"1kB / 2kB","BlockIO":"0B / 0B","PIDs":"5"}\n' };
      }
      if (args[0] === 'port') return { stdout: '80/tcp -> 0.0.0.0:8080\n443/tcp -> 0.0.0.0:8443\n' };
      return { stdout: '' };
    },
  });
  const docker = createDocker({ containers: ['web'], runner: fake.runner, platform: 'linux' });
  const inspected = await docker.inspect('web');
  assert.equal(inspected.ok, true);
  assert.equal(inspected.status, 'running');
  assert.equal(inspected.health, 'healthy');
  assert.equal(inspected.exitCode, 0);
  assert.equal(inspected.restartCount, 3);
  assert.equal(inspected.imageDigest, 'sha256:abc123');
  assert.equal(inspected.image, 'nginx:1.27');
  assert.equal(inspected.eventsAvailable, true);
  assert.equal(inspected.events[0].action, 'health_status: healthy');
  assert.equal(inspected.events[1].time, 'token=***');
  assert.equal(inspected.events[1].action, 'start');
  assert.equal(inspected.events[1].exitCode, 'token=***');
  const inspectCall = fake.calls.find((call) => call.args[0] === 'inspect');
  assert.deepEqual(inspectCall.args.slice(0, 2), ['inspect', '--format']);
  assert.equal(inspectCall.args.at(-1), 'web');
  const eventsCall = fake.calls.find((call) => call.args[0] === 'events');
  assert.ok(eventsCall.args.includes('container=web'));

  const stats = await docker.stats('web');
  assert.equal(stats.cpuPercent, '1.25%');
  assert.equal(stats.memoryUsage, '10MiB / 100MiB');
  assert.equal(stats.pids, '5');
  assert.deepEqual(fake.calls.find((call) => call.args[0] === 'stats').args, ['stats', '--no-stream', '--no-trunc', '--format', '{{json .}}', 'web']);

  const port = await docker.port('web');
  assert.equal(port.mappings.length, 2);
  assert.deepEqual(port.mappings[0], { containerPort: '80/tcp', host: '0.0.0.0:8080' });
  assert.deepEqual(fake.calls.find((call) => call.args[0] === 'port').args, ['port', 'web']);
  await assert.rejects(docker.stats('other'), isPanel(400, /白名单/));
  await assert.rejects(docker.port('other'), isPanel(400, /白名单/));
  await assert.rejects(docker.inspect('other'), isPanel(400, /白名单/));
});

test('Docker 权限自检：套接字缺失、非套接字、组权限不足与可访问', async () => {
  const fake = makeFakeRunner({ docker: () => ({}) });
  const socketInfo = async () => ({ isSocket: true, gid: 999, mode: 0o660 });
  const ok = createDocker({ containers: ['web'], runner: fake.runner, platform: 'linux', socketPath: '/var/run/docker.sock', socketInfo, groups: () => [1000, 999], uid: () => 1000 });
  const okResult = await ok.doctor();
  assert.equal(okResult.ok, true);
  assert.match(okResult.message, /可访问/);

  const denied = createDocker({ containers: ['web'], runner: fake.runner, platform: 'linux', socketPath: '/var/run/docker.sock', socketInfo, groups: () => [1000], uid: () => 1000 });
  const deniedResult = await denied.doctor();
  assert.equal(deniedResult.ok, false);
  assert.equal(deniedResult.code, 'PERMISSION_DENIED');
  assert.match(deniedResult.advice, /usermod -aG docker/);

  const unknownGroup = createDocker({ containers: ['web'], runner: fake.runner, platform: 'linux', socketPath: '/var/run/docker.sock', socketInfo, groups: () => [], uid: () => 1000 });
  assert.equal((await unknownGroup.doctor()).code, 'GROUP_UNKNOWN');

  const missing = createDocker({ containers: ['web'], runner: fake.runner, platform: 'linux', socketInfo: async () => { const error = new Error('no'); error.code = 'ENOENT'; throw error; } });
  assert.equal((await missing.doctor()).code, 'SOCKET_MISSING');

  const notSocket = createDocker({ containers: ['web'], runner: fake.runner, platform: 'linux', socketInfo: async () => ({ isSocket: false, gid: 0, mode: 0o600 }) });
  assert.equal((await notSocket.doctor()).code, 'SOCKET_NOT_SOCKET');

  const windows = createDocker({ containers: ['web'], runner: fake.runner, platform: 'win32' });
  assert.equal((await windows.doctor()).ok, false);
});

// ---------------- Compose 受控项目 ----------------

async function composeSetup(t, rawYaml = 'services:\n  web:\n    image: nginx:1.27\n') {
  const root = await tempDir('litepanel-compose-');
  const projectDir = path.join(root, 'demo');
  const snapshotDir = path.join(root, 'snapshots');
  await mkdir(projectDir, { recursive: true });
  await mkdir(snapshotDir, { recursive: true });
  await writeFile(path.join(projectDir, 'compose.yaml'), rawYaml, 'utf8');
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, projectDir, snapshotDir, project: { name: 'demo', dir: projectDir } };
}

test('Compose：白名单项目固定参数、日志脱敏、ps 解析与 build/符号链接拒绝', async (t) => {
  const { projectDir, snapshotDir, project } = await composeSetup(t);
  const fake = makeFakeRunner({
    docker: (args) => {
      if (args.includes('logs')) return { stdout: 'token=secret123\n', stderr: '' };
      if (args.includes('ps')) return { stdout: '{"Name":"demo-web-1","Service":"web","State":"running","Health":"healthy","ExitCode":0,"Image":"nginx:1.27"}\n' };
      return { stdout: 'ok token=abc\n' };
    },
  });
  const compose = createCompose({ projects: [project], runner: fake.runner, snapshotDir, platform: 'linux' });
  const listed = await compose.list();
  assert.equal(listed.configured, true);
  assert.equal(listed.projects[0].valid, true);
  assert.equal(listed.projects[0].composeFile, 'compose.yaml');

  const ps = await compose.ps('demo');
  assert.equal(ps.services.length, 1);
  assert.equal(ps.services[0].service, 'web');
  assert.equal(ps.services[0].state, 'running');
  const base = ['compose', '--project-name', 'demo', '--project-directory', projectDir, '-f', path.join(projectDir, 'compose.yaml')];
  assert.deepEqual(fake.calls.filter((call) => call.args.includes('ps')).at(-1).args, [...base, 'ps', '--format', 'json']);

  const logs = await compose.logs('demo', 999);
  assert.equal(logs.lines, 500);
  assert.equal(logs.text.includes('secret123'), false);
  assert.match(logs.text, /token=\*\*\*/);
  assert.deepEqual(fake.calls.filter((call) => call.args.includes('logs')).at(-1).args, [...base, 'logs', '--no-color', '--tail', '500']);

  const up = await compose.action('demo', 'up');
  assert.equal(up.ok, true);
  assert.deepEqual(fake.calls.at(-1).args, [...base, 'up', '-d', '--no-build']);
  await assert.rejects(compose.action('demo', 'rm'), isPanel(400, /仅支持/));
  await assert.rejects(compose.ps('other'), isPanel(400, /白名单/));

  const bad = await composeSetup(t, 'services:\n  web:\n    build: .\n');
  const builtCompose = createCompose({ projects: [bad.project], runner: fake.runner, snapshotDir: bad.snapshotDir, platform: 'linux' });
  const inspected = await builtCompose.list();
  assert.equal(inspected.projects[0].valid, false);
  assert.match(inspected.projects[0].error, /build/);
  await assert.rejects(builtCompose.ps('demo'), isPanel(422, /build/));
  // 符号链接 compose 文件必须拒绝（Windows 无权限创建符号链接时跳过）
  let linked = false;
  try {
    const realFile = path.join(bad.root, 'real.yaml');
    await writeFile(realFile, 'services:\n  web:\n    image: nginx:1.27\n', 'utf8');
    const linkProjectDir = path.join(bad.root, 'linkdemo');
    await mkdir(linkProjectDir, { recursive: true });
    await symlink(realFile, path.join(linkProjectDir, 'compose.yaml'));
    linked = true;
    const linkCompose = createCompose({ projects: [{ name: 'linkdemo', dir: linkProjectDir }], runner: fake.runner, snapshotDir: bad.snapshotDir, platform: 'linux' });
    assert.equal((await linkCompose.list()).projects[0].valid, false);
    assert.match((await linkCompose.list()).projects[0].error, /符号链接/);
  } catch (error) {
    if (linked) throw error;
  }
});

test('Compose 更新：成功记录镜像 digest 与配置快照；pull 失败自动恢复旧镜像/配置并报错', async (t) => {
  const { projectDir, snapshotDir, project } = await composeSetup(t);
  const oldImageId = `sha256:${'a'.repeat(64)}`;
  let pullOk = true;
  let healthOk = true;
  const calls = [];
  const runner = {
    async run(file, args, opts = {}) {
      calls.push({ file, args: [...args], opts });
      if (file !== 'docker') return { ok: false, missing: true, file, code: 'ENOENT', stdout: '', stderr: '', timedOut: false, tooLarge: false };
      const ok = (stdout = '', stderr = '') => ({ ok: true, file, code: 0, stdout, stderr, missing: false, timedOut: false, tooLarge: false });
      const fail = (stderr) => ({ ok: false, file, code: 1, stdout: '', stderr, missing: false, timedOut: false, tooLarge: false });
      if (args.includes('ps') && args.includes('-q')) return ok('container1\n');
      if (args[0] === 'inspect') return ok(`container1|${oldImageId}|nginx:1.27|/demo-web-1\n`);
      if (args[0] === 'tag') return ok();
      if (args.includes('pull')) return pullOk ? ok('pulled') : fail('registry unavailable');
      if (args.includes('up')) return ok('up ok');
      if (args.includes('ps')) return ok(`{"Name":"demo-web-1","Service":"web","State":"${healthOk ? 'running' : 'exited'}","Health":"healthy","ExitCode":${healthOk ? 0 : 1},"Image":"nginx:1.27"}\n`);
      return ok();
    },
  };
  const compose = createCompose({ projects: [project], runner, snapshotDir, platform: 'linux', now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
  const updated = await compose.update('demo');
  assert.equal(updated.ok, true);
  assert.match(updated.snapshotId, /^cs-20260102-030405-[0-9a-f]{6}$/);
  const snapshots = await compose.listSnapshots('demo');
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].images[0].imageDigest, oldImageId);
  assert.equal(await exists(path.join(snapshotDir, 'demo', `${updated.snapshotId}.compose`)), true);
  assert.equal(calls.some((call) => call.args.includes('tag')), false, '成功更新不需要还原旧镜像');

  pullOk = false;
  await assert.rejects(compose.update('demo'), (error) => error instanceof PanelError && error.code === 'COMPOSE_ROLLED_BACK' && /自动回滚/.test(error.message));
  assert.ok(calls.some((call) => call.args[0] === 'tag' && call.args[1] === oldImageId && call.args[2] === 'nginx:1.27'), '回滚应还原旧镜像标签');
  assert.ok(calls.some((call) => call.args.includes('up') && call.args.includes('--force-recreate')), '回滚应使用旧镜像重建（不执行 build）');
  assert.equal(calls.some((call) => call.args.includes('build')), false);

  const rolled = await compose.rollback('demo');
  assert.equal(rolled.ok, true);
  assert.match(rolled.message, /已回滚/);

  // 拉取成功但更新后健康检查失败：回滚到更新前镜像与配置
  pullOk = true;
  healthOk = false;
  await assert.rejects(compose.update('demo'), (error) => error instanceof PanelError && error.code === 'COMPOSE_ROLLED_BACK' && /健康检查未通过/.test(error.message));
  healthOk = true;
});

// ---------------- WAF（Coraza + CRS） ----------------

test('WAF：observe/protect/revoke 更新站点 import 与 Coraza 配置，校验失败恢复旧配置', async (t) => {
  const root = await tempDir('litepanel-waf-');
  const caddyDir = path.join(root, 'caddy');
  const wafDir = path.join(root, 'waf');
  const crsDir = path.join(root, 'crs');
  await mkdir(path.join(crsDir, 'rules'), { recursive: true });
  await writeFile(path.join(crsDir, 'crs-setup.conf'), 'SecAction "id:900990,phase:1,pass,nolog,setvar:tx.setup=1"\n', 'utf8');
  await writeFile(path.join(crsDir, 'rules', 'REQUEST-900-EXCLUSION-RULES-BEFORE-CRS.conf'), '# test rule\n', 'utf8');
  t.after(() => rm(root, { recursive: true, force: true }));
  let valid = true;
  const fake = makeFakeRunner({
    caddy: () => (valid ? {} : { ok: false, code: 1, stderr: 'invalid WAF snippet' }),
  });
  const caddy = createCaddy({ dir: caddyDir, runner: fake.runner });
  await caddy.apply({ domain: 'app.example.com', port: 3000, tls: 'auto' });
  const waf = await createWaf({ wafDir, caddyDir, caddy, crsDir });
  const siteFile = path.join(caddyDir, 'sites', 'app.example.com.caddy');

  const observe = await waf.apply({ domain: 'app.example.com', mode: 'observe' });
  assert.equal(observe.ok, true);
  assert.equal(observe.engine, 'DetectionOnly');
  const snippetFile = path.join(caddyDir, 'waf', 'app.example.com.waf.caddy');
  let snippet = await readFile(snippetFile, 'utf8');
  assert.match(snippet, /SecRuleEngine DetectionOnly/);
  assert.match(snippet, /Include ".*crs-setup\.conf"/);
  let site = await readFile(siteFile, 'utf8');
  assert.match(site, /# LITEPANEL WAF IMPORT/);
  assert.ok(site.includes(`import ${snippetFile}`));

  const protect = await waf.apply({ domain: 'app.example.com', mode: 'protect' });
  assert.equal(protect.engine, 'On');
  snippet = await readFile(snippetFile, 'utf8');
  assert.match(snippet, /SecRuleEngine On/);
  let listed = await waf.list();
  assert.equal(listed.sites.length, 1);
  assert.equal(listed.sites[0].mode, 'protect');

  valid = false;
  await assert.rejects(waf.apply({ domain: 'app.example.com', mode: 'observe' }), isPanel(422, /校验失败/, 'CADDY_ROLLED_BACK'));
  valid = true;
  snippet = await readFile(snippetFile, 'utf8');
  assert.match(snippet, /SecRuleEngine On/, '校验失败后 WAF 片段应恢复为旧版本');
  site = await readFile(siteFile, 'utf8');
  assert.match(site, /# LITEPANEL WAF IMPORT/);
  listed = await waf.list();
  assert.equal(listed.sites[0].mode, 'protect');

  const revoked = await waf.revoke('app.example.com');
  assert.equal(revoked.ok, true);
  assert.equal(await exists(snippetFile), false);
  site = await readFile(siteFile, 'utf8');
  assert.equal(/# LITEPANEL WAF IMPORT/.test(site), false);
  listed = await waf.list();
  assert.equal(listed.sites.length, 0);

  const wafNoCrs = await createWaf({ wafDir: path.join(root, 'waf-no-crs'), caddyDir, caddy, crsDir: '' });
  await assert.rejects(wafNoCrs.apply({ domain: 'app.example.com', mode: 'observe' }), isPanel(422, /未配置 OWASP CRS/), '缺少 CRS 配置时应拒绝');
});

// ---------------- Git 固定提交静态站点 ----------------

test('静态站点：仅固定提交归档、隔离预览、原子发布与回滚，不执行仓库脚本', async (t) => {
  const root = await tempDir('litepanel-site-');
  const repo = path.join(root, 'repo');
  const previewDir = path.join(root, 'previews');
  const releaseDir = path.join(root, 'releases');
  const deployA = path.join(root, 'deploy', 'site');
  await mkdir(repo, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(repo, ['init', '-q']);
  await git(repo, ['config', 'user.email', 'test@example.com']);
  await git(repo, ['config', 'user.name', 'Test']);
  await git(repo, ['config', 'core.autocrlf', 'false']);
  await writeFile(path.join(repo, 'index.html'), '<h1>v1</h1>\n', 'utf8');
  await mkdir(path.join(repo, 'assets'), { recursive: true });
  await writeFile(path.join(repo, 'assets', 'app.js'), 'console.log("v1");\n', 'utf8');
  await writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'site', scripts: { prebuild: 'node -e "require(\\"fs\\").writeFileSync(\\"pwned\\",\\"1\\")"' } }), 'utf8');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-q', '-m', 'v1']);
  const commit1 = await git(repo, ['rev-parse', 'HEAD']);

  const runner = createRunner();
  const sites = createStaticSites({
    projects: [{ name: 'site', repoDir: repo, deployDir: deployA }], runner, previewDir, releaseDir,
    now: () => Date.UTC(2026, 0, 2, 3, 4, 5),
  });
  assert.equal(await exists(deployA), false);
  await assert.rejects(sites.preview('site', 'main'), isPanel(400, /固定提交/), '分支名必须拒绝');
  await assert.rejects(sites.preview('site', 'f'.repeat(40)), isPanel(404, /不存在/));
  await assert.rejects(sites.preview('other', commit1), isPanel(400, /白名单/));

  const p1 = await sites.preview('site', commit1);
  assert.equal(p1.ok, true);
  assert.match(p1.preview.id, /^pv-20260102-030405-[0-9a-f]{6}$/);
  assert.deepEqual(p1.files.map((item) => item.path), ['assets/app.js', 'index.html', 'package.json']);
  const read = await sites.readPreview('site', p1.preview.id, 'index.html');
  assert.equal(read.text, '<h1>v1</h1>\n');
  assert.equal(await exists(path.join(repo, 'pwned')), false, '预览不得执行仓库脚本');
  assert.equal(await exists(deployA), false, '预览不得写入发布目录');

  const published1 = await sites.publish('site', p1.preview.id);
  assert.equal(published1.ok, true);
  assert.match(published1.releaseId, /^rel-20260102-030405-[0-9a-f]{6}$/);
  assert.equal(await readFile(path.join(deployA, 'index.html'), 'utf8'), '<h1>v1</h1>\n');
  assert.equal(await exists(path.join(deployA, '.git')), false);
  assert.equal(await exists(path.join(root, 'deploy', 'pwned')), false);

  // 第二版提交（时间推进便于生成不同版本号）
  let clock = Date.UTC(2026, 0, 2, 3, 4, 6);
  const sites2 = createStaticSites({
    projects: [{ name: 'site', repoDir: repo, deployDir: deployA }], runner, previewDir, releaseDir, now: () => clock,
  });
  await writeFile(path.join(repo, 'index.html'), '<h1>v2</h1>\n', 'utf8');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-q', '-m', 'v2']);
  const commit2 = await git(repo, ['rev-parse', 'HEAD']);
  const p2 = await sites2.preview('site', commit2);
  const published2 = await sites2.publish('site', p2.preview.id);
  assert.equal(await readFile(path.join(deployA, 'index.html'), 'utf8'), '<h1>v2</h1>\n');
  assert.equal(published2.previous, published1.releaseId);

  // 预览文件被篡改后必须拒绝发布
  const p3 = await sites2.preview('site', commit1);
  const previewFile = path.join(previewDir, 'site', `${p3.preview.id}.files`, 'index.html');
  await writeFile(previewFile, '<h1>vX</h1>\n', 'utf8');
  await assert.rejects(sites2.publish('site', p3.preview.id), isPanel(422, /校验失败/));
  assert.equal(await readFile(path.join(deployA, 'index.html'), 'utf8'), '<h1>v2</h1>\n', '发布失败不应改动当前版本');

  const rolled = await sites2.rollback('site');
  assert.equal(rolled.ok, true);
  assert.equal(rolled.releaseId, published1.releaseId);
  assert.equal(await readFile(path.join(deployA, 'index.html'), 'utf8'), '<h1>v1</h1>\n');
  const rolledAgain = await sites2.rollback('site');
  assert.equal(rolledAgain.releaseId, published2.releaseId, '回滚后保留原版本以支持再次回滚');
  assert.equal(await readFile(path.join(deployA, 'index.html'), 'utf8'), '<h1>v2</h1>\n');

  const listed = await sites2.list();
  assert.equal(listed.projects[0].current, published2.releaseId);
  assert.equal(listed.projects[0].previous, published1.releaseId);
  assert.ok(listed.projects[0].previews.length >= 1);
});
