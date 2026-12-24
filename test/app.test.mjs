import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { access, readFile, rm } from 'node:fs/promises';
import { startPanel, tempDir } from './helpers.mjs';

const SQLITE = Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(240, 3)]);

function makeServiceRunner({ caddyMode = 'ok', onSqlite } = {}) {
  const calls = [];
  const runner = {
    async run(file, args, opts = {}) {
      calls.push({ file, args: [...args], opts });
      if (file === 'systemctl') {
        if (args[0] === 'restart') return { ok: true, file, code: 0, stdout: '', stderr: '', missing: false, timedOut: false, tooLarge: false };
        return {
          ok: true, file, code: 0, stdout: 'ActiveState=active\nSubState=running\nUnitFileState=enabled\nDescription=Nginx Web Server\n',
          stderr: '', missing: false, timedOut: false, tooLarge: false,
        };
      }
      if (file === 'journalctl') {
        return { ok: true, file, code: 0, stdout: 'Jan 01 nginx started\ntoken=journalsecret password=pw123\n', stderr: '', missing: false, timedOut: false, tooLarge: false };
      }
      if (file === 'docker') {
        if (args[0] === 'ps') {
          return {
            ok: true, file, code: 0,
            stdout: [
              '1111222233334444\tweb\tnginx:1.27\trunning\tUp 1 hour\t127.0.0.1:8080->80/tcp',
              '5555666677778888\tother\tredis:7\trunning\tUp 1 hour\t',
              '9999000011112222\tdb\tpostgres:16\texited\tExited (0) 2 minutes ago\t',
            ].join('\n'),
            stderr: '', missing: false, timedOut: false, tooLarge: false,
          };
        }
        if (args[0] === 'logs') {
          return { ok: true, file, code: 0, stdout: 'container log line api_key=secretkey\n', stderr: 'warning password=hunter2\n', missing: false, timedOut: false, tooLarge: false };
        }
        return { ok: true, file, code: 0, stdout: `${args[0]} done`, stderr: '', missing: false, timedOut: false, tooLarge: false };
      }
      if (file === 'caddy') {
        if (caddyMode === 'ok') return { ok: true, file, code: 0, stdout: '', stderr: '', missing: false, timedOut: false, tooLarge: false };
        if (caddyMode === 'invalid') return { ok: false, file, code: 1, stdout: '', stderr: 'Caddyfile: invalid config', missing: false, timedOut: false, tooLarge: false, message: '命令执行失败（退出码 1）' };
        if (caddyMode === 'missing') return { ok: false, file, code: 'ENOENT', stdout: '', stderr: '', missing: true, timedOut: false, tooLarge: false, message: '未找到命令：caddy' };
        if (caddyMode === 'timeout') return { ok: false, file, code: null, stdout: '', stderr: '', missing: false, timedOut: true, tooLarge: false, message: '命令执行超时（15000 ms）' };
      }
      if (file === 'sqlite3') {
        if (onSqlite) return await onSqlite(args);
        const dump = /^\.backup '(.*)'$/.exec(args[1]);
        await import('node:fs/promises').then((fs) => fs.writeFile(dump[1], SQLITE));
        return { ok: true, file, code: 0, stdout: '', stderr: '', missing: false, timedOut: false, tooLarge: false };
      }
      return { ok: false, file, code: 'ENOENT', stdout: '', stderr: '', missing: true, timedOut: false, tooLarge: false, message: `未找到命令：${file}` };
    },
  };
  return { runner, calls };
}

test('API 基础：静态资源、鉴权、只读模式、方法/内容类型限制与错误形状', async (t) => {
  const { runner } = makeServiceRunner();
  const panel = await startPanel({ env: { PANEL_SYSTEMD_SERVICES: 'nginx', PANEL_DOCKER_CONTAINERS: 'web' }, runner });
  t.after(() => panel.close());

  const index = await panel.request('/', { auth: false });
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /text\/html/);
  assert.match(index.data.toString('utf8'), /\/app\.js/);
  assert.match(index.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(index.headers.get('x-frame-options'), 'DENY');
  assert.equal((await panel.request('/app.js', { auth: false })).status, 200);
  assert.match((await panel.request('/styles.css', { auth: false })).headers.get('content-type'), /text\/css/);
  assert.equal((await panel.request('/favicon.ico', { auth: false })).status, 204);
  assert.equal((await panel.request('/server.mjs', { auth: false })).status, 404);
  assert.equal((await panel.request('/src/app.mjs', { auth: false })).status, 404);

  const noAuth = await panel.request('/api/meta', { auth: false });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.headers.get('www-authenticate'), 'Bearer');
  assert.equal(typeof noAuth.data.error, 'string');
  const badAuth = await fetch(`${panel.base}/api/meta`, { headers: { Authorization: 'Bearer wrong-token-abcdefghijklmnop' } });
  assert.equal(badAuth.status, 401);
  const lower = await fetch(`${panel.base}/api/meta`, { headers: { Authorization: `bearer ${panel.token}` } });
  assert.equal(lower.status, 200, 'Bearer 方案名应大小写不敏感');

  const meta = await panel.request('/api/meta');
  assert.equal(meta.status, 200);
  assert.equal(meta.data.version, '3.1.0-rc.1');
  assert.equal(meta.data.writeEnabled, false);
  assert.equal(meta.data.readonly, true);
  assert.deepEqual(meta.data.systemd, { supported: process.platform === 'linux', configured: true, units: ['nginx.service'] });
  assert.deepEqual(meta.data.docker, { supported: process.platform === 'linux', configured: true, containers: ['web'] });
  assert.equal(meta.data.paths.filesRoot.endsWith(path.join('files')), true);
  assert.equal(meta.data.paths.dataDir, panel.dataDir);

  const stats = await panel.request('/api/stats');
  assert.equal(stats.status, 200);
  assert.equal(typeof stats.data.cpu.usage, 'number');
  assert.equal(typeof stats.data.memory.usage, 'number');
  assert.equal(Array.isArray(stats.data.history), true);
  assert.ok(stats.data.history.length >= 1, '监控应至少已采样一次');

  // 只读模式下所有敏感操作与设置更新均被拒绝
  const confirm = await panel.request('/api/confirm', { method: 'POST', body: { action: 'files.mkdir', payload: { path: 'docs' } } });
  assert.equal(confirm.status, 403);
  assert.equal(confirm.data.code, 'READ_ONLY');
  const mkdir = await panel.request('/api/files/mkdir', { method: 'POST', body: { path: 'docs' } });
  assert.equal(mkdir.status, 403);
  assert.equal(mkdir.data.code, 'READ_ONLY');
  const put = await panel.request('/api/settings', { method: 'PUT', body: { settings: { alerts: { cpu: 50 } } } });
  assert.equal(put.status, 403);
  assert.equal(put.data.code, 'READ_ONLY');
  const mkdirFs = await panel.request('/api/files', {});
  assert.equal(mkdirFs.status, 200);
  assert.deepEqual(mkdirFs.data.entries, []);

  // 方法、Content-Type、请求体校验
  const wrongMethod = await panel.request('/api/meta', { method: 'POST', body: {} });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
  assert.equal((await panel.request('/api/stats', { method: 'DELETE' })).status, 405);
  assert.equal((await panel.request('/api/files/write', { method: 'GET' })).status, 405);
  assert.equal((await panel.request('/api/files/mkdir', { method: 'GET' })).status, 405);
  assert.equal((await panel.request('/api/settings', { method: 'DELETE' })).status, 405);
  const badType = await panel.request('/api/files/mkdir', { method: 'POST', body: '{"path":"x"}', contentType: 'text/plain' });
  assert.equal(badType.status, 415);
  assert.equal((await panel.request('/api/files/mkdir', { method: 'POST', rawBody: '{bad json', contentType: 'application/json' })).status, 400);
  assert.equal((await panel.request('/api/files/mkdir', { method: 'POST', rawBody: '[1,2]', contentType: 'application/json' })).status, 400);
  assert.equal((await panel.request('/api/unknown')).status, 404);
  assert.equal((await panel.request('/api/unknown', { method: 'POST', body: {} })).status, 404);

  // 非法载荷（即使只读也应先命中只读，不会创建目录）
  const badPath = await panel.request('/api/files/mkdir', { method: 'POST', body: { path: '../escape' } });
  assert.equal(badPath.status, 403);
  assert.equal(badPath.data.code, 'READ_ONLY');
});

test('跨域与来源校验：默认同源、白名单 CORS、预检与跨站拒绝', async (t) => {
  const { runner } = makeServiceRunner();
  const panel = await startPanel({ env: { PANEL_ALLOWED_ORIGINS: 'http://127.0.0.1:19999, https://panel.example.test' }, runner });
  t.after(() => panel.close());

  const same = await panel.request('/api/meta', { origin: panel.base });
  assert.equal(same.status, 200);
  assert.equal(same.headers.get('access-control-allow-origin'), null);

  for (const origin of ['http://evil.example', 'http://127.0.0.1:19998', 'null', 'file://', 'not-a-url']) {
    const res = await panel.request('/api/meta', { origin });
    assert.equal(res.status, 403, `应拒绝来源：${origin}`);
    assert.equal(typeof res.data.error, 'string');
  }
  const sameButCrossSite = await panel.request('/api/meta', { origin: panel.base, headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(sameButCrossSite.status, 403, '同源地址但声明 cross-site 仍拒绝');

  const allowed = await panel.request('/api/meta', { origin: 'http://127.0.0.1:19999' });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://127.0.0.1:19999');
  assert.match(allowed.headers.get('vary'), /Origin/);
  assert.match(allowed.headers.get('access-control-allow-headers'), /X-Panel-Confirm/);
  const preflight = await fetch(`${panel.base}/api/files/write`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://panel.example.test', 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'authorization,content-type,x-panel-confirm' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://panel.example.test');
  assert.match(preflight.headers.get('access-control-allow-methods'), /PUT/);
  const deniedPreflight = await fetch(`${panel.base}/api/files/write`, { method: 'OPTIONS', headers: { Origin: 'http://evil.example' } });
  assert.equal(deniedPreflight.status, 403);
  const allowedCrossSite = await panel.request('/api/meta', { origin: 'http://127.0.0.1:19999', headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(allowedCrossSite.status, 200);

  // 配置非法来源时启动失败
  await assert.rejects(startPanel({ env: { PANEL_ALLOWED_ORIGINS: 'not a url' }, runner }), /PANEL_ALLOWED_ORIGINS/);
  await assert.rejects(startPanel({ env: { PANEL_ALLOWED_ORIGINS: 'http://127.0.0.1:19999/path' }, runner }), /PANEL_ALLOWED_ORIGINS/);
  await assert.rejects(startPanel({ env: { PANEL_PORT: 'abc' }, runner }), /PANEL_PORT/);
  await assert.rejects(startPanel({ env: { PANEL_MAX_UPLOAD_MB: '99' }, runner }), /PANEL_MAX_UPLOAD_MB/);
});

test('写入模式：文件、备份、设置、告警、模板、Caddy、服务、Docker 完整工作流与审计', async (t) => {
  const tokenDir = await tempDir('litepanel-token-');
  const tokenFile = path.join(tokenDir, 'token');
  let caddyMode = 'ok';
  const service = makeServiceRunner({ get caddyMode() { return caddyMode; } });
  const baseRunner = service.runner;
  // 允许测试过程中动态切换 caddy 校验结果
  const runner = {
    async run(file, args, opts) {
      if (file === 'caddy') {
        const mode = caddyMode;
        service.calls.push({ file, args: [...args], opts });
        if (mode === 'ok') return { ok: true, file, code: 0, stdout: '', stderr: '', missing: false, timedOut: false, tooLarge: false };
        if (mode === 'invalid') return { ok: false, file, code: 1, stdout: '', stderr: 'Caddyfile: invalid config', missing: false, timedOut: false, tooLarge: false };
        if (mode === 'missing') return { ok: false, file, code: 'ENOENT', stdout: '', stderr: '', missing: true, timedOut: false, tooLarge: false };
      }
      return await baseRunner.run(file, args, opts);
    },
  };
  // 在非 Linux 开发机上也可验证 systemd/Docker 白名单链路：仅在创建模块时临时声明 linux。
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  let panel;
  try {
    panel = await startPanel({
      env: {
        PANEL_ENABLE_WRITES: '1', PANEL_SYSTEMD_SERVICES: 'nginx,ssh', PANEL_DOCKER_CONTAINERS: 'web,db',
        PANEL_MAX_UPLOAD_MB: '1', PANEL_TOKEN_FILE: tokenFile,
      },
      runner,
    });
  } finally {
    if (platformDescriptor) Object.defineProperty(process, 'platform', platformDescriptor);
  }
  t.after(async () => {
    await panel.close();
    await rm(tokenDir, { recursive: true, force: true });
  });
  const api = panel;

  const meta = await api.request('/api/meta');
  assert.equal(meta.data.writeEnabled, true);
  assert.equal(meta.data.readonly, false);
  assert.equal((await readFile(tokenFile, 'utf8')).trim(), panel.token, 'PANEL_TOKEN_FILE 应写入当前令牌');

  // ---- 确认令牌：缺失、一次性、错误绑定 ----
  const noConfirm = await api.request('/api/files/mkdir', { method: 'POST', body: { path: 'docs' } });
  assert.equal(noConfirm.status, 403);
  assert.equal(noConfirm.data.code, 'CONFIRM_REQUIRED');

  const issued = await api.issueConfirm('files.mkdir', { path: 'docs' });
  assert.equal(issued.status, 200);
  assert.match(issued.data.token, /^[A-Za-z0-9_-]{16,}$/);
  assert.match(issued.data.summary, /创建文件夹：docs/);
  const wrongTarget = await api.request('/api/files/mkdir', { method: 'POST', body: { path: 'other' }, confirm: issued.data.token });
  assert.equal(wrongTarget.status, 403, '目标不一致应拒绝');
  assert.equal(wrongTarget.data.code, 'CONFIRM_REQUIRED');
  const reused = await api.request('/api/files/mkdir', { method: 'POST', body: { path: 'docs' }, confirm: issued.data.token });
  assert.equal(reused.status, 403, '不匹配或已使用的令牌必须作废');
  assert.equal((await api.issueConfirm('files.mkdir', { path: '../escape' })).status, 400);
  assert.equal((await api.issueConfirm('files.read', { path: 'x' })).status, 400);
  assert.equal((await api.issueConfirm('systemd.restart', { unit: 'mysql' })).status, 400, '确认阶段就应拒绝非白名单目标');

  // ---- 文件：mkdir / write / conflict / createOnly / read / list ----
  const mk = await api.confirmAnd('/api/files/mkdir', 'files.mkdir', { path: 'docs' }, { method: 'POST', body: { path: 'docs' } });
  assert.equal(mk.response.status, 200);
  assert.equal(mk.response.data.path, 'docs');
  assert.equal((await api.request('/api/files/mkdir', { method: 'POST', body: { path: 'docs' }, confirm: mk.issued.data.token })).status, 403, '成功使用后令牌不能重放');

  const writeNew = await api.confirmAnd('/api/files/write', 'files.write', { path: 'docs/a.txt' }, {
    method: 'PUT', body: { path: 'docs/a.txt', content: 'hello 面板', createOnly: true },
  });
  assert.equal(writeNew.response.status, 200);
  assert.equal(writeNew.response.data.created, true);
  const sha = writeNew.response.data.sha256;
  const read1 = await api.request('/api/files/read?path=docs/a.txt');
  assert.equal(read1.status, 200);
  assert.equal(read1.data.content, 'hello 面板');
  assert.equal(read1.data.sha256, sha);

  const createAgain = await api.confirmAnd('/api/files/write', 'files.write', { path: 'docs/a.txt' }, {
    method: 'PUT', body: { path: 'docs/a.txt', content: 'overwrite?', createOnly: true },
  });
  assert.equal(createAgain.response.status, 409);
  const conflict = await api.confirmAnd('/api/files/write', 'files.write', { path: 'docs/a.txt' }, {
    method: 'PUT', body: { path: 'docs/a.txt', content: 'Stale edit', sha256: '0'.repeat(64) },
  });
  assert.equal(conflict.response.status, 409);
  assert.equal(conflict.response.data.code, 'CONFLICT');
  const updated = await api.confirmAnd('/api/files/write', 'files.write', { path: 'docs/a.txt' }, {
    method: 'PUT', body: { path: 'docs/a.txt', content: 'hello again', sha256: sha },
  });
  assert.equal(updated.response.status, 200);
  assert.equal(updated.response.data.created, false);
  const newSha = updated.response.data.sha256;

  const traversalRead = await api.request('/api/files/read?path=../server.mjs');
  assert.equal(traversalRead.status, 400);
  assert.equal((await api.request('/api/files/read?path=..%2F..%2Fserver.mjs')).status, 400);
  assert.equal((await api.request('/api/files?path=%2Fetc')).status, 400);

  // ---- 上传与下载 ----
  const uploadBody = Buffer.from([0, 1, 2, 3, 4, 255]);
  const upload = await api.confirmAnd('/api/files/upload?path=docs&name=up.bin', 'files.upload', { path: 'docs', name: 'up.bin' }, {
    method: 'POST', rawBody: uploadBody, contentType: 'application/octet-stream',
  });
  assert.equal(upload.response.status, 200);
  assert.equal(upload.response.data.path, 'docs/up.bin');
  const uploadDup = await api.confirmAnd('/api/files/upload?path=docs&name=up.bin', 'files.upload', { path: 'docs', name: 'up.bin' }, {
    method: 'POST', rawBody: uploadBody, contentType: 'application/octet-stream',
  });
  assert.equal(uploadDup.response.status, 409);
  const wrongUploadType = await api.confirmAnd('/api/files/upload?path=docs&name=x.bin', 'files.upload', { path: 'docs', name: 'x.bin' }, {
    method: 'POST', rawBody: uploadBody, contentType: 'image/png',
  });
  assert.equal(wrongUploadType.response.status, 415);
  const tooBig = Buffer.alloc(1024 * 1024 + 10, 1);
  const uploadTooBig = await api.confirmAnd('/api/files/upload?path=docs&name=big.bin', 'files.upload', { path: 'docs', name: 'big.bin' }, {
    method: 'POST', rawBody: tooBig, contentType: 'application/octet-stream',
  });
  assert.equal(uploadTooBig.response.status, 413);
  const badUploadName = await api.confirmAnd('/api/files/upload?path=docs&name=..', 'files.upload', { path: 'docs', name: '..' }, {
    method: 'POST', rawBody: uploadBody, contentType: 'application/octet-stream',
  });
  assert.equal(badUploadName.issued.status, 400, '非法文件名在签发确认时就应拒绝');

  const download = await api.request('/api/files/download?path=docs/a.txt');
  assert.equal(download.status, 200);
  assert.equal(download.data.toString('utf8'), 'hello again');
  assert.match(download.headers.get('content-disposition'), /^attachment; filename="download"; filename\*=UTF-8''/);
  const downloadBin = await api.request('/api/files/download?path=docs/up.bin');
  assert.deepEqual([...downloadBin.data], [...uploadBody]);
  assert.equal((await api.request('/api/files/download?path=docs')).status, 400);
  assert.equal((await api.request('/api/files/download?path=missing.txt')).status, 404);
  assert.equal((await api.request('/api/files/read?path=docs/up.bin')).data.binary, true);

  // ---- 模板 ----
  const templates = await api.request('/api/templates');
  assert.equal(templates.status, 200);
  assert.equal(templates.data.templates.length, 3);
  const preview = await api.request('/api/templates/preview', { method: 'POST', body: { id: 'node-systemd' } });
  assert.equal(preview.status, 200);
  assert.match(preview.data.files[0].content, /\[Unit\]/);
  assert.equal((await api.request('/api/templates/preview', { method: 'POST', body: { id: 'unknown' } })).status, 404);
  const applied = await api.confirmAnd('/api/templates/apply', 'templates.apply', { id: 'static-landing', path: 'site' }, {
    method: 'POST', body: { id: 'static-landing', path: 'site' },
  });
  assert.equal(applied.response.status, 200);
  assert.deepEqual(applied.response.data.created, ['site/index.html']);
  assert.match((await api.request('/api/files/read?path=site/index.html')).data.content, /站点已就绪/);
  const appliedAgain = await api.confirmAnd('/api/templates/apply', 'templates.apply', { id: 'static-landing', path: 'site' }, {
    method: 'POST', body: { id: 'static-landing', path: 'site' },
  });
  assert.equal(appliedAgain.response.status, 409, '已有文件不应被模板覆盖');
  const unknownApply = await api.confirmAnd('/api/templates/apply', 'templates.apply', { id: 'nope', path: 'x' }, {
    method: 'POST', body: { id: 'nope', path: 'x' },
  });
  assert.equal(unknownApply.response.status, 404);

  // ---- 备份：文件、SQLite、恢复、删除 ----
  const created = await api.confirmAnd('/api/backups/create', 'backup.create', { kind: 'files', path: 'docs' }, {
    method: 'POST', body: { kind: 'files', path: 'docs' },
  });
  assert.equal(created.response.status, 200);
  const backupId = created.response.data.backup.id;
  assert.match(backupId, /^bk-/);
  let backupList = await api.request('/api/backups');
  assert.equal(backupList.status, 200);
  assert.equal(backupList.data.writeEnabled, true);
  assert.equal(backupList.data.backups.some((item) => item.id === backupId), true);
  assert.equal(backupList.data.schedule.enabled, false);
  assert.equal((await api.request('/api/backups/create', { method: 'POST', body: { kind: 'files', path: 'docs' } })).status, 403);

  // 修改并删除原文件后恢复
  await api.confirmAnd('/api/files/write', 'files.write', { path: 'docs/a.txt' }, { method: 'PUT', body: { path: 'docs/a.txt', content: 'broken', sha256: newSha } });
  await api.confirmAnd('/api/files/delete', 'files.delete', { path: 'docs/up.bin' }, { method: 'POST', body: { path: 'docs/up.bin' } });
  const restore = await api.confirmAnd('/api/backups/restore', 'backup.restore', { id: backupId }, { method: 'POST', body: { id: backupId } });
  assert.equal(restore.response.status, 200);
  assert.equal(restore.response.data.filesRestored, 2);
  assert.equal((await api.request('/api/files/read?path=docs/a.txt')).data.content, 'hello again');
  assert.equal((await api.request('/api/files/read?path=docs/up.bin')).data.binary, true);

  // SQLite 备份
  await api.confirmAnd('/api/files/mkdir', 'files.mkdir', { path: 'data' }, { method: 'POST', body: { path: 'data' } });
  const dbUpload = await api.confirmAnd('/api/files/upload?path=data&name=app.db', 'files.upload', { path: 'data', name: 'app.db' }, {
    method: 'POST', rawBody: SQLITE, contentType: 'application/octet-stream',
  });
  assert.equal(dbUpload.response.status, 200);
  const dbBackup = await api.confirmAnd('/api/backups/create', 'backup.create', { kind: 'sqlite', path: 'data/app.db' }, {
    method: 'POST', body: { kind: 'sqlite', path: 'data/app.db' },
  });
  assert.equal(dbBackup.response.status, 200);
  assert.equal(dbBackup.response.data.backup.kind, 'sqlite');
  const sqliteCall = service.calls.find((call) => call.file === 'sqlite3');
  assert.ok(sqliteCall, '应调用 sqlite3 .backup');
  assert.match(sqliteCall.args[1], /^\.backup '/);
  const dbRestore = await api.confirmAnd('/api/backups/restore', 'backup.restore', { id: dbBackup.response.data.backup.id }, {
    method: 'POST', body: { id: dbBackup.response.data.backup.id },
  });
  assert.equal(dbRestore.response.status, 200);
  assert.equal(dbRestore.response.data.kind, 'sqlite');

  const deletedBackup = await api.confirmAnd('/api/backups/delete', 'backup.delete', { id: backupId }, { method: 'POST', body: { id: backupId } });
  assert.equal(deletedBackup.response.status, 200);
  backupList = await api.request('/api/backups');
  assert.equal(backupList.data.backups.some((item) => item.id === backupId), false);

  // ---- 文件删除 ----
  const deleteNonEmpty = await api.confirmAnd('/api/files/delete', 'files.delete', { path: 'docs' }, { method: 'POST', body: { path: 'docs' } });
  assert.equal(deleteNonEmpty.response.status, 409, '非空目录不可删除');
  for (const rel of ['docs/a.txt', 'docs/up.bin', 'docs']) {
    const removed = await api.confirmAnd('/api/files/delete', 'files.delete', { path: rel }, { method: 'POST', body: { path: rel } });
    assert.equal(removed.response.status, 200);
  }
  assert.equal((await api.request('/api/files')).data.entries.some((entry) => entry.name === 'docs'), false);

  // ---- 设置与告警 ----
  const settings0 = await api.request('/api/settings');
  assert.equal(settings0.status, 200);
  assert.equal(settings0.data.settings.alerts.enabled, true);
  const savedSettings = await api.confirmAnd('/api/settings', 'settings.update', {}, {
    method: 'PUT', body: { settings: { alerts: { cpu: 50, memory: 60, disk: 70, cooldownMinutes: 3 } } },
  });
  assert.equal(savedSettings.response.status, 200);
  assert.equal(savedSettings.response.data.settings.alerts.cpu, 50);
  const badSettings = await api.confirmAnd('/api/settings', 'settings.update', {}, {
    method: 'PUT', body: { settings: { alerts: { cpu: 500 } } },
  });
  assert.equal(badSettings.response.status, 400);

  await api.confirmAnd('/api/settings', 'settings.update', {}, {
    method: 'PUT', body: { settings: { alerts: { memory: 1 } } },
  });
  const stats = await api.request('/api/stats');
  assert.equal(stats.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const alerts = await api.request('/api/alerts');
  assert.equal(alerts.status, 200);
  assert.equal(alerts.data.enabled, true);
  assert.equal(alerts.data.active.some((item) => item.metric === 'memory'), true, '内存阈值设为 1% 后应触发本地告警');
  assert.equal(alerts.data.history.some((item) => item.level === 'fired' && item.metric === 'memory'), true);
  await api.confirmAnd('/api/settings', 'settings.update', {}, { method: 'PUT', body: { settings: { alerts: { enabled: false } } } });
  await api.request('/api/stats');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const alertsOff = await api.request('/api/alerts');
  assert.equal(alertsOff.data.enabled, false);
  assert.equal(alertsOff.data.active.length, 0);

  // 定时备份计划
  const scheduleSave = await api.confirmAnd('/api/settings', 'settings.update', {}, {
    method: 'PUT', body: { settings: { backupSchedule: { enabled: true, intervalHours: 6, kind: 'files', path: 'site', retention: 3 } } },
  });
  assert.equal(scheduleSave.response.status, 200);
  const afterSchedule = await api.request('/api/backups');
  assert.equal(afterSchedule.data.schedule.enabled, true);
  assert.equal(afterSchedule.data.schedule.intervalHours, 6);
  assert.equal(afterSchedule.data.schedule.path, 'site');

  // ---- systemd ----
  const services = await api.request('/api/services');
  assert.equal(services.status, 200);
  assert.equal(services.data.configured, true);
  assert.deepEqual(services.data.services.map((svc) => svc.unit), ['nginx.service', 'ssh.service']);
  assert.equal(services.data.services[0].active, 'active');
  const journal = await api.request('/api/systemd/logs?unit=nginx&lines=200');
  assert.equal(journal.status, 200);
  assert.equal(journal.data.lines, 200);
  assert.equal(journal.data.text.includes('journalsecret'), false);
  assert.match(journal.data.text, /token=\*\*\*/);
  const journalCall = service.calls.filter((call) => call.file === 'journalctl').at(-1);
  assert.deepEqual(journalCall.args, ['-u', 'nginx.service', '-n', '200', '--no-pager', '-o', 'short-iso']);
  assert.equal((await api.request('/api/systemd/logs?unit=mysql')).status, 400);
  const restart = await api.confirmAnd('/api/systemd/restart', 'systemd.restart', { unit: 'nginx' }, { method: 'POST', body: { unit: 'nginx' } });
  assert.equal(restart.response.status, 200);
  assert.equal(restart.response.data.unit, 'nginx.service');
  const restartCall = service.calls.filter((call) => call.file === 'systemctl' && call.args[0] === 'restart').at(-1);
  assert.deepEqual(restartCall.args, ['restart', 'nginx.service']);
  assert.equal((await api.confirmAnd('/api/systemd/restart', 'systemd.restart', { unit: 'mysql' }, { method: 'POST', body: { unit: 'mysql' } })).issued.status, 400);

  // ---- Docker ----
  const docker = await api.request('/api/docker');
  assert.equal(docker.status, 200);
  assert.equal(docker.data.configured, true);
  assert.deepEqual(docker.data.containers.map((item) => item.name), ['web', 'db']);
  const dockerLogs = await api.request('/api/docker/logs?name=web&lines=100');
  assert.equal(dockerLogs.status, 200);
  assert.equal(dockerLogs.data.text.includes('secretkey'), false);
  assert.match(dockerLogs.data.text, /api_key=\*\*\*/);
  assert.equal(dockerLogs.data.text.includes('hunter2'), false);
  const dockerLogCall = service.calls.filter((call) => call.file === 'docker' && call.args[0] === 'logs').at(-1);
  assert.deepEqual(dockerLogCall.args, ['logs', '--tail', '100', '--timestamps', 'web']);
  assert.equal((await api.request('/api/docker/logs?name=other')).status, 400);
  const dockerStop = await api.confirmAnd('/api/docker/action', 'docker.stop', { name: 'web' }, { method: 'POST', body: { name: 'web', action: 'stop' } });
  assert.equal(dockerStop.response.status, 200);
  assert.deepEqual(service.calls.filter((call) => call.file === 'docker' && call.args[0] === 'stop').at(-1).args, ['stop', 'web']);
  assert.equal((await api.confirmAnd('/api/docker/action', 'docker.start', { name: 'web' }, { method: 'POST', body: { name: 'web', action: 'rm' } })).response.status, 400);
  assert.equal((await api.confirmAnd('/api/docker/action', 'docker.restart', { name: 'other' }, { method: 'POST', body: { name: 'other', action: 'restart' } })).issued.status, 400);

  // ---- Caddy ----
  assert.deepEqual((await api.request('/api/caddy')).data.sites, []);
  const caddyPreview = await api.request('/api/caddy/preview', { method: 'POST', body: { domain: 'App.Example.com', port: 3000, tls: 'auto' } });
  assert.equal(caddyPreview.status, 200);
  assert.equal(caddyPreview.data.site.domain, 'app.example.com');
  assert.match(caddyPreview.data.config, /reverse_proxy 127\.0\.0\.1:3000/);
  assert.equal((await api.request('/api/caddy/preview', { method: 'POST', body: { domain: 'bad domain', port: 3000 } })).status, 400);

  const caddyApply = await api.confirmAnd('/api/caddy/apply', 'caddy.apply', { domain: 'app.example.com', port: 3000, tls: 'auto' }, {
    method: 'POST', body: { domain: 'app.example.com', port: 3000, tls: 'auto' },
  });
  assert.equal(caddyApply.response.status, 200);
  assert.equal(caddyApply.response.data.created, true);
  let caddyList = await api.request('/api/caddy');
  assert.equal(caddyList.data.sites.length, 1);
  assert.equal(caddyList.data.sites[0].port, 3000);
  assert.equal(caddyList.data.sites[0].tls, 'auto');
  const caddyCall = service.calls.filter((call) => call.file === 'caddy').at(-1);
  assert.deepEqual(caddyCall.args.slice(0, 2), ['validate', '--config']);

  caddyMode = 'invalid';
  const failedCaddy = await api.confirmAnd('/api/caddy/apply', 'caddy.apply', { domain: 'app.example.com', port: 4000, tls: 'internal' }, {
    method: 'POST', body: { domain: 'app.example.com', port: 4000, tls: 'internal' },
  });
  assert.equal(failedCaddy.response.status, 422);
  assert.equal(failedCaddy.response.data.code, 'CADDY_ROLLED_BACK');
  caddyList = await api.request('/api/caddy');
  assert.equal(caddyList.data.sites[0].port, 3000, '校验失败后应回滚为旧配置');
  caddyMode = 'missing';
  const missingCaddy = await api.confirmAnd('/api/caddy/apply', 'caddy.apply', { domain: 'new.example.com', port: 4000, tls: 'off' }, {
    method: 'POST', body: { domain: 'new.example.com', port: 4000, tls: 'off' },
  });
  assert.equal(missingCaddy.response.status, 503);
  assert.equal(missingCaddy.response.data.code, 'CADDY_ROLLED_BACK');
  assert.equal((await api.request('/api/caddy')).data.sites.length, 1);
  caddyMode = 'ok';
  const caddyDelete = await api.confirmAnd('/api/caddy/delete', 'caddy.delete', { domain: 'app.example.com' }, {
    method: 'POST', body: { domain: 'app.example.com' },
  });
  assert.equal(caddyDelete.response.status, 200);
  assert.equal((await api.request('/api/caddy')).data.sites.length, 0);

  // ---- 审计 ----
  const audit = await api.request('/api/audit?limit=12');
  assert.equal(audit.status, 200);
  assert.equal(audit.data.limit, 12);
  assert.equal(audit.data.entries.length, 12);
  const allAudit = await api.request('/api/audit?limit=500');
  assert.equal(allAudit.status, 200);
  const entries = allAudit.data.entries;
  assert.ok(entries.length > 20);
  const times = entries.map((entry) => Date.parse(entry.time));
  assert.deepEqual(times, [...times].sort((a, b) => b - a), '审计应按时间倒序');
  const find = (action, ok, pattern) => entries.find((entry) => entry.action === action && entry.ok === ok && (!pattern || pattern.test(`${entry.target} ${entry.message}`)));
  assert.ok(find('files.mkdir', false, /CONFIRM|确认/), '缺少确认令牌的失败应入审计');
  assert.ok(find('files.mkdir', true, /docs/));
  assert.ok(find('files.delete', false, /非空/));
  assert.ok(find('caddy.apply', false, /app\.example\.com/));
  assert.ok(find('systemd.restart', true, /nginx/));
  assert.ok(find('docker.stop', true, /web/));
  assert.ok(find('templates.apply', false, /nope/));
  assert.ok(find('settings.update', true, /settings/));
  assert.ok(find('alert.fired', true, /memory/) || entries.some((entry) => entry.action.startsWith('alert.')), '告警事件应写入审计');
  assert.ok(entries.every((entry) => typeof entry.time === 'string' && typeof entry.action === 'string' && typeof entry.ok === 'boolean'));
});
