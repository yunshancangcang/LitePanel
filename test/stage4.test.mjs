import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, readdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { createFleet, parseFleetBootstrap } from '../src/fleet.mjs';
import { createMonitor } from '../src/monitor.mjs';
import { createAudit } from '../src/audit.mjs';
import { createFiles } from '../src/files.mjs';
import { createTrash } from '../src/trash.mjs';
import { startPanel, tempDir } from './helpers.mjs';

const exists = (file) => access(file).then(() => true, () => false);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- 任务 10：多机健康聚合 ----------
test('Fleet：节点令牌加密封存、单节点离线隔离、版本/告警/备份/证书异常聚合', async (t) => {
  const dir = await tempDir('litepanel-fleet-');
  t.after(() => import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true })));

  const origin = (url) => { const u = new URL(url); return u.origin; };
  const payloads = {
    'http://node-a.test': {
      meta: { version: '3.1.0-rc.2', hostname: 'a', writeEnabled: false },
      stats: { cpu: { usage: 12.5 }, memory: { usage: 34.5 }, disk: { usage: 56.5 } },
      alerts: { enabled: true, active: [] },
      caddy: { enabled: true, certificates: [{ file: '/etc/caddy/a.pem', daysLeft: 60, expired: false }] },
      backups: { state: { lastStatus: 'success', lastRunAt: '2026-12-17T00:00:00.000Z' }, backups: [{ id: 'bk-1' }] },
    },
    'http://node-c.test': {
      meta: { version: '2.9.0', hostname: 'c', writeEnabled: true },
      stats: { cpu: { usage: 55 }, memory: { usage: 66 }, disk: { usage: 77 } },
      alerts: { enabled: true, active: [{ metric: 'cpu', value: 95, threshold: 90, message: 'CPU 持续过高' }] },
      caddy: { enabled: true, certificates: [{ file: '/etc/caddy/c.pem', daysLeft: 5, expired: false }] },
      backups: { state: { lastStatus: 'failed', lastError: '磁盘空间不足' }, backups: [] },
    },
  };
  const keys = { '/api/meta': 'meta', '/api/stats': 'stats', '/api/alerts': 'alerts', '/api/caddy': 'caddy', '/api/backups': 'backups' };
  const seenAuth = [];
  const fetchImpl = async (url, opts) => {
    const base = origin(url);
    const apiPath = new URL(url).pathname;
    seenAuth.push(opts.headers.Authorization);
    if (base === 'http://node-b.test') throw new Error('connect ECONNREFUSED 127.0.0.1:9');
    const data = payloads[base];
    if (!data || !keys[apiPath]) throw new Error(`unexpected ${url}`);
    return { status: 200, ok: true, headers: { get: () => 'application/json' }, json: async () => data[keys[apiPath]] };
  };

  const fleet = createFleet({
    file: path.join(dir, 'fleet.json'), keyFile: path.join(dir, 'fleet.key'),
    intervalSec: 60, timeoutMs: 2000, centerVersion: '3.1.0-rc.2', fetchImpl,
  });
  await fleet.init();
  assert.equal(fleet.status().enabled, false);

  const secretA = 'fleet-token-secret-A-0001';
  const secretB = 'fleet-token-secret-B-0002';
  const secretC = 'fleet-token-secret-C-0003';
  const a = await fleet.addNode({ name: '节点A', url: 'http://node-a.test', token: secretA });
  const b = await fleet.addNode({ name: '节点B', url: 'http://node-b.test/', token: secretB });
  const c = await fleet.addNode({ name: '节点C', url: 'http://node-c.test', token: secretC });

  await assert.rejects(() => fleet.addNode({ name: '节点A', url: 'http://other.test', token: secretA }), (error) => error.status === 409);
  await assert.rejects(() => fleet.addNode({ name: '重复地址', url: 'http://node-a.test', token: secretA }), (error) => error.status === 409);
  await assert.rejects(() => fleet.addNode({ name: '非法地址', url: 'ftp://x.test', token: secretA }), (error) => error.status === 400);

  // 令牌仅以 AES-256-GCM 密文落盘，状态接口不含明文或密文
  const storeText = await readFile(path.join(dir, 'fleet.json'), 'utf8');
  for (const secret of [secretA, secretB, secretC]) assert.equal(storeText.includes(secret), false);
  assert.equal(await exists(path.join(dir, 'fleet.key')), true);
  const statusSnapshot = fleet.status();
  for (const secret of [secretA, secretB, secretC]) assert.equal(JSON.stringify(statusSnapshot).includes(secret), false);

  await fleet.refresh();
  const status = fleet.status();
  assert.deepEqual(
    { total: status.summary.total, online: status.summary.online, offline: status.summary.offline, warning: status.summary.warningNodes },
    { total: 3, online: 2, offline: 1, warning: 1 },
  );
  const nodeA = status.nodes.find((node) => node.id === a.node.id);
  const nodeB = status.nodes.find((node) => node.id === b.node.id);
  const nodeC = status.nodes.find((node) => node.id === c.node.id);
  assert.equal(nodeA.online, true);
  assert.equal(nodeA.warnings.length, 0);
  assert.equal(nodeA.stats.cpu, 12.5);
  assert.equal(nodeA.versionMismatch, false);
  assert.equal(nodeA.sourceUrl, 'http://node-a.test');
  assert.equal(nodeA.stats.disk, 56.5);

  assert.equal(nodeB.online, false);
  assert.match(nodeB.error, /ECONNREFUSED/);
  assert.ok(nodeB.issues.some((item) => item.includes('节点离线')));

  assert.equal(nodeC.online, true);
  assert.equal(nodeC.versionMismatch, true);
  const warnings = nodeC.warnings.join(' | ');
  assert.match(warnings, /版本偏差/);
  assert.match(warnings, /活动告警/);
  assert.match(warnings, /备份失败/);
  assert.match(warnings, /证书即将到期/);
  assert.equal(nodeC.stats.cpu, 55);
  assert.equal(nodeC.writeEnabled, true);
  assert.ok(seenAuth.every((value) => /^Bearer fleet-token-secret-/.test(value)));

  // 轮换令牌后密文变化，仍不泄露明文；移除节点后不再出现在聚合中
  const beforeEnc = JSON.parse(storeText).nodes.find((node) => node.id === b.node.id).tokenEnc;
  const rotated = 'fleet-token-secret-B-rotated-9999';
  await fleet.updateNode({ id: b.node.id, token: rotated });
  const afterStore = await readFile(path.join(dir, 'fleet.json'), 'utf8');
  assert.equal(afterStore.includes(rotated), false);
  const afterEnc = JSON.parse(afterStore).nodes.find((node) => node.id === b.node.id).tokenEnc;
  assert.notDeepEqual(afterEnc, beforeEnc);
  assert.equal(afterStore.includes(secretB), false);

  await fleet.removeNode(a.node.id);
  assert.equal(fleet.status().nodes.length, 2);
  assert.equal(fleet.status().nodes.some((node) => node.id === a.node.id), false);
  await assert.rejects(() => fleet.removeNode(a.node.id), (error) => error.status === 404);
  await fleet.flush();
  fleet.close();

  // 环境变量引导：仅补充新节点并加密保存
  assert.deepEqual(parseFleetBootstrap('引导节点=http://127.0.0.1:18766|bootstrap-token-123'), [{ name: '引导节点', url: 'http://127.0.0.1:18766', token: 'bootstrap-token-123' }]);
  const boot = createFleet({
    file: path.join(dir, 'boot-fleet.json'), keyFile: path.join(dir, 'boot-fleet.key'),
    bootstrapRaw: '引导节点=http://127.0.0.1:18766|bootstrap-token-123', fetchImpl,
  });
  await boot.init();
  assert.equal(boot.status().nodes.length, 1);
  assert.equal((await readFile(path.join(dir, 'boot-fleet.json'), 'utf8')).includes('bootstrap-token-123'), false);
  boot.close();
});

test('Fleet API：写模式下的接入/更新/移除需确认并写入审计，只读模式拒绝写操作', async (t) => {
  const panel = await startPanel({ env: { PANEL_ENABLE_WRITES: '1' } });
  t.after(() => panel.close());

  const initial = await panel.request('/api/fleet');
  assert.equal(initial.status, 200);
  assert.equal(initial.data.enabled, false);
  assert.equal(initial.data.centerVersion, '3.1.0-rc.2');

  const token = 'fleet-node-token-abcdefgh';
  const payload = { op: 'add', name: '东京节点', url: 'http://127.0.0.1:9', token };
  const { issued, response } = await panel.confirmAnd('/api/fleet/node', 'fleet.add', payload, { method: 'POST', body: payload });
  assert.equal(issued.status, 200, 'fleet.add 应可签发确认令牌');
  assert.equal(response.status, 200);
  assert.equal(response.data.ok, true);
  const id = response.data.node.id;
  assert.equal(response.data.node.hasToken, true);
  assert.equal(JSON.stringify(response.data).includes(token), false);
  assert.equal(response.data.fleet.summary.total, 1);

  const dup = await panel.confirmAnd('/api/fleet/node', 'fleet.add', payload, { method: 'POST', body: payload });
  assert.equal(dup.response.status, 409);

  const bad = await panel.request('/api/fleet/node', { method: 'POST', body: { op: 'drop', id } });
  assert.equal(bad.status, 400);

  const rotated = 'fleet-node-token-rotated-1';
  const updatePayload = { op: 'update', id, token: rotated };
  const updated = await panel.confirmAnd('/api/fleet/node', 'fleet.update', updatePayload, { method: 'POST', body: updatePayload });
  assert.equal(updated.response.status, 200);
  assert.match(updated.response.data.message, /轮换/);

  const fleetJson = await readFile(path.join(panel.dataDir, 'fleet.json'), 'utf8');
  assert.equal(fleetJson.includes(token), false);
  assert.equal(fleetJson.includes(rotated), false);
  assert.equal(await exists(path.join(panel.dataDir, 'fleet.key')), true);

  // 审计中出现 fleet.add / fleet.update，且记录带哈希链字段
  let entries = [];
  for (let i = 0; i < 20; i += 1) {
    const audit = await panel.request('/api/audit?action=fleet.&limit=20');
    entries = audit.data.entries.filter((entry) => entry.action.startsWith('fleet.'));
    if (entries.length >= 2) break;
    await sleep(20);
  }
  assert.ok(entries.some((entry) => entry.action === 'fleet.add' && entry.ok === true));
  assert.ok(entries.some((entry) => entry.action === 'fleet.update' && entry.ok === true));
  for (const entry of entries) {
    assert.match(entry.prevHash, /^[0-9a-f]{64}$/);
    assert.match(entry.hash, /^[0-9a-f]{64}$/);
  }

  const removePayload = { op: 'remove', id };
  const removed = await panel.confirmAnd('/api/fleet/node', 'fleet.remove', removePayload, { method: 'POST', body: removePayload });
  assert.equal(removed.response.status, 200);
  assert.equal((await panel.request('/api/fleet')).data.summary.total, 0);

  // 未携带确认令牌不能接入节点
  const noConfirm = await panel.request('/api/fleet/node', { method: 'POST', body: payload });
  assert.equal(noConfirm.status, 403);

  const readonly = await startPanel({ env: {} });
  t.after(() => readonly.close());
  const denied = await readonly.issueConfirm('fleet.add', payload);
  assert.equal(denied.status, 403);
});

// ---------- 任务 11：指标持久化、历史与 SSE ----------
test('指标持久化与历史：按天 JSONL 落盘、重启后可读、可关闭持久化并统计请求耗时', async (t) => {
  const dir = await tempDir('litepanel-metrics-');
  t.after(() => import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true })));

  const first = createMonitor({ metricsDir: dir, persist: true, persistEvery: 1, retentionDays: 7, sampleMs: 50 });
  first.start();
  first.recordRequest(12.5);
  first.recordRequest(30);
  await sleep(80);
  first.stop();
  await first.flush();
  const dayFiles = (await readdir(dir)).filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name));
  assert.equal(dayFiles.length, 1, '应生成按天 JSONL 指标文件');

  const stats = await first.stats();
  assert.equal(stats.perf.requests.count >= 2, true);
  assert.equal(stats.perf.requests.maxMs >= 30, true);
  assert.equal(typeof stats.perf.eventLoop.available, 'boolean');
  assert.equal(stats.perf.metricsPersist.enabled, true);

  const second = createMonitor({ metricsDir: dir, persist: true, persistEvery: 1 });
  const history = await second.readHistory(24);
  assert.equal(history.persisted, true);
  assert.equal(history.files, 1);
  assert.ok(history.rawPoints >= 1);
  assert.ok(history.points.length >= 1);
  for (const point of history.points) {
    assert.equal(typeof point.t, 'number');
    assert.equal(typeof point.cpu, 'number');
    assert.equal(typeof point.mem, 'number');
  }
  second.stop();

  const disabledDir = await tempDir('litepanel-metrics-off-');
  t.after(() => import('node:fs/promises').then((fs) => fs.rm(disabledDir, { recursive: true, force: true })));
  const off = createMonitor({ metricsDir: disabledDir, persist: false });
  off.start();
  await sleep(30);
  off.stop();
  await off.flush();
  assert.deepEqual(await readdir(disabledDir), []);
  assert.equal((await off.readHistory(1)).persisted, false);
});

test('指标 API 与 SSE：历史查询、text/event-stream 首帧包含 stats 事件、断开后服务正常关闭', async (t) => {
  const panel = await startPanel({ env: {} });
  t.after(() => panel.close());

  const history = await panel.request('/api/stats/history?hours=1');
  assert.equal(history.status, 200);
  assert.equal(history.data.hours, 1);
  assert.equal(history.data.persisted, true);
  assert.ok(Array.isArray(history.data.points));

  const meta = await panel.request('/api/meta');
  assert.equal(meta.data.metrics.persist, true);
  assert.equal(Boolean(meta.data.auditChain.ok), true);
  assert.match(meta.data.paths.trashDir, /trash/);

  const controller = new AbortController();
  const response = await fetch(`${panel.base}/api/stats/stream`, {
    headers: { Authorization: `Bearer ${panel.token}`, Accept: 'text/event-stream' }, signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  assert.equal(response.headers.get('cache-control'), 'no-cache, no-transform');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const deadline = Date.now() + 4000;
  while (!buffer.includes('event: stats') && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
  }
  assert.match(buffer, /event: stats\ndata: \{/);
  const dataLine = buffer.split('\n').find((line) => line.startsWith('data: '));
  const payload = JSON.parse(dataLine.slice(6));
  assert.equal(typeof payload.cpu.usage, 'number');
  assert.ok(Array.isArray(payload.history));
  controller.abort();
  await reader.cancel().catch(() => {});
  await sleep(30);
  // 仍有 HTTP API 可用，且随后 close() 不会因 SSE 连接挂起
  assert.equal((await panel.request('/api/stats')).status, 200);
  const unauthenticated = await fetch(`${panel.base}/api/stats/stream`);
  assert.equal(unauthenticated.status, 401);
  await unauthenticated.body?.cancel().catch(() => {});
});

// ---------- 任务 12：文件管理与回收站、流式 ZIP ----------
test('文件管理 API：重命名/复制/移动冲突 409、删除到回收站与恢复/永久删除、清空、流式 ZIP', async (t) => {
  const panel = await startPanel({ env: { PANEL_ENABLE_WRITES: '1' } });
  t.after(() => panel.close());
  const root = path.join(panel.dataDir, 'files');
  await mkdir(path.join(root, 'dir'), { recursive: true });
  await writeFile(path.join(root, 'a.txt'), 'hello litepanel');
  await writeFile(path.join(root, 'dir', 'b.txt'), 'nested b');
  await writeFile(path.join(root, 'empty.txt'), '');

  const call = async (route, action, body) => {
    const { issued, response } = await panel.confirmAnd(route, action, body, { method: 'POST', body });
    assert.equal(issued.status, 200, `${action} 应可签发确认`);
    return response;
  };

  // 重命名
  const renamed = await call('/api/files/rename', 'files.rename', { path: 'a.txt', name: 'c.txt' });
  assert.equal(renamed.status, 200);
  assert.equal(await exists(path.join(root, 'c.txt')), true);
  assert.equal(await exists(path.join(root, 'a.txt')), false);
  const renameConflict = await panel.confirmAnd('/api/files/rename', 'files.rename', { path: 'c.txt', name: 'empty.txt' }, { method: 'POST', body: { path: 'c.txt', name: 'empty.txt' } });
  assert.equal(renameConflict.response.status, 409);

  // 复制到目录、再次复制冲突
  const copied = await call('/api/files/copy', 'files.copy', { path: 'c.txt', to: 'dir' });
  assert.equal(copied.status, 200);
  assert.equal(await readFile(path.join(root, 'dir', 'c.txt'), 'utf8'), 'hello litepanel');
  const copyAgain = await panel.confirmAnd('/api/files/copy', 'files.copy', { path: 'c.txt', to: 'dir' }, { method: 'POST', body: { path: 'c.txt', to: 'dir' } });
  assert.equal(copyAgain.response.status, 409);

  // 移动（先移动到不存在目录 → 404；移动 dir/b.txt 到根目录 → 成功）
  const moveMissing = await panel.confirmAnd('/api/files/move', 'files.move', { path: 'c.txt', to: 'missing' }, { method: 'POST', body: { path: 'c.txt', to: 'missing' } });
  assert.equal(moveMissing.response.status, 404);
  const moved = await call('/api/files/move', 'files.move', { path: 'dir/b.txt', to: '' });
  assert.equal(moved.status, 200);
  assert.equal(await readFile(path.join(root, 'b.txt'), 'utf8'), 'nested b');
  // 不能移动到自身内部
  const moveSelf = await panel.confirmAnd('/api/files/move', 'files.move', { path: 'dir', to: 'dir' }, { method: 'POST', body: { path: 'dir', to: 'dir' } });
  assert.equal(moveSelf.response.status, 400);

  // 旧 delete 路由：非空目录仍返回 409；空文件/空目录移入回收站
  const nonEmpty = await panel.confirmAnd('/api/files/delete', 'files.delete', { path: 'dir' }, { method: 'POST', body: { path: 'dir' } });
  assert.equal(nonEmpty.response.status, 409);
  const emptyFile = await call('/api/files/delete', 'files.delete', { path: 'empty.txt' });
  assert.equal(emptyFile.status, 200);
  assert.match(emptyFile.data.trashId, /^tr-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/);
  assert.equal(await exists(path.join(root, 'empty.txt')), false);

  // 递归删除目录到回收站
  const trashed = await call('/api/files/trash', 'files.trash', { path: 'dir' });
  assert.equal(trashed.status, 200);
  assert.equal(await exists(path.join(root, 'dir')), false);
  let trash = (await panel.request('/api/trash')).data;
  assert.equal(trash.count, 2);
  assert.ok(trash.items.some((item) => item.path === 'dir' && item.type === 'dir' && item.entries >= 2));

  // 恢复被删除的目录（含其中文件）
  const restored = await call('/api/trash/restore', 'files.restore', { id: trashed.data.id });
  assert.equal(restored.status, 200);
  assert.equal(await readFile(path.join(root, 'dir', 'c.txt'), 'utf8'), 'hello litepanel');
  // 原路径已存在时恢复冲突 409
  await call('/api/files/trash', 'files.trash', { path: 'c.txt' });
  trash = (await panel.request('/api/trash')).data;
  const cItem = trash.items.find((item) => item.path === 'c.txt');
  await writeFile(path.join(root, 'c.txt'), 'recreated');
  const restoreConflict = await panel.confirmAnd('/api/trash/restore', 'files.restore', { id: cItem.id }, { method: 'POST', body: { id: cItem.id } });
  assert.equal(restoreConflict.response.status, 409);
  assert.equal(await readFile(path.join(root, 'c.txt'), 'utf8'), 'recreated');

  // 非法编号 400；永久删除与清空
  const invalidId = await panel.confirmAnd('/api/trash/purge', 'files.purge', { id: '../x' }, { method: 'POST', body: { id: '../x' } });
  assert.equal(invalidId.issued.status, 400);
  const purged = await call('/api/trash/purge', 'files.purge', { id: cItem.id });
  assert.equal(purged.status, 200);
  const emptied = await call('/api/trash/empty', 'files.trash.empty', {});
  assert.equal(emptied.status, 200);
  assert.equal((await panel.request('/api/trash')).data.count, 0);
  const pruned = await call('/api/trash/prune', 'files.trash.prune', {});
  assert.equal(pruned.status, 200);

  // 路径越界与符号链接（如系统允许创建）
  const escape = await panel.confirmAnd('/api/files/trash', 'files.trash', { path: '../fleet.json' }, { method: 'POST', body: { path: '../fleet.json' } });
  assert.equal(escape.issued.status, 400);
  let linkCreated = false;
  try {
    await symlink(path.join(root, 'c.txt'), path.join(root, 'link.txt'), 'file');
    linkCreated = true;
  } catch { /* Windows 无符号链接权限时跳过该断言 */ }
  if (linkCreated) {
    const linkTrash = await panel.confirmAnd('/api/files/trash', 'files.trash', { path: 'link.txt' }, { method: 'POST', body: { path: 'link.txt' } });
    assert.equal(linkTrash.response.status, 403);
    const linkList = await panel.request('/api/files?path=');
    const linkEntry = linkList.data.entries.find((entry) => entry.name === 'link.txt');
    assert.equal(linkEntry.type, 'link');
    const zipLink = await panel.request('/api/files/zip?path=link.txt');
    assert.equal(zipLink.status, 403);
  }

  // 流式 ZIP：store 模式标准结构，可定位文件名与内容
  const zip = await panel.request('/api/files/zip?path=c.txt&path=dir');
  assert.equal(zip.status, 200);
  assert.match(zip.headers.get('content-type'), /application\/zip/);
  const buf = zip.data;
  assert.equal(buf.subarray(0, 4).toString('latin1'), 'PK\x03\x04');
  assert.ok(buf.includes(Buffer.from('c.txt')));
  assert.ok(buf.includes(Buffer.from('dir/c.txt')));
  assert.ok(buf.includes(Buffer.from('hello litepanel')));
  const eocd = buf.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  assert.ok(eocd >= 0 && eocd >= buf.length - 22, 'EOCD 应位于文件末尾');
  assert.equal(buf.readUInt16LE(eocd + 10), 2, '中央目录条目数应为 2（c.txt、dir/c.txt）');
  assert.equal(buf.readUInt16LE(eocd + 8), 2, '本磁盘条目数应为 2');
  assert.ok(buf.readUInt32LE(eocd + 16) < buf.length, '中央目录偏移应位于文件内');

  const emptyZip = await panel.request('/api/files/zip');
  assert.equal(emptyZip.status, 400);

  // 审计：文件动作已记录并带哈希链
  const audit = await panel.request('/api/audit?action=files.&limit=50');
  assert.equal(audit.status, 200);
  const actions = new Set(audit.data.entries.map((entry) => entry.action));
  for (const expected of ['files.rename', 'files.copy', 'files.move', 'files.delete', 'files.trash', 'files.restore', 'files.purge']) {
    assert.ok(actions.has(expected), `审计应包含 ${expected}`);
  }
  const verify = await panel.request('/api/audit/verify');
  assert.equal(verify.data.ok, true);
  assert.ok(verify.data.total >= 8);

  const csv = await panel.request('/api/audit/export?format=csv&action=files.rename');
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.headers.get('content-disposition'), /attachment; filename="litepanel-audit\.csv"/);
  const csvText = csv.data.toString('utf8');
  assert.match(csvText, /\uFEFF?time,action,target,ok,status,message,remote,prevHash,hash/);
  assert.match(csvText, /files\.rename/);
  const jsonExport = await panel.request('/api/audit/export?format=json&ok=true');
  assert.equal(jsonExport.status, 200);
  const exported = typeof jsonExport.data === 'string' ? JSON.parse(jsonExport.data) : jsonExport.data;
  assert.equal(exported.schema, 'litepanel-audit-export/1');
  assert.ok(exported.entries.length >= 1);
  assert.equal(exported.entries.every((entry) => entry.ok === true), true);
  assert.equal((await panel.request('/api/audit/export?format=xml')).status, 400);
});

test('回收站模块：保留期过期清理、上限与越界拒绝、跨条目恢复冲突', async (t) => {
  const dir = await tempDir('litepanel-trash-');
  t.after(() => import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true })));
  const root = path.join(dir, 'files');
  await mkdir(path.join(root, 'sub'), { recursive: true });
  await writeFile(path.join(root, 'one.txt'), '1');
  await writeFile(path.join(root, 'sub', 'two.txt'), '22');
  const files = await createFiles({ root, maxUploadBytes: 1024 * 1024 });
  let clock = Date.parse('2026-12-01T00:00:00.000Z');
  const trash = createTrash({ dir: path.join(dir, 'trash'), files, retentionDays: 2, maxEntries: 3, now: () => clock });
  await trash.init();

  const moved = await trash.moveToTrash('one.txt');
  assert.equal(moved.ok, true);
  clock += 3 * 86_400_000;
  let listing = await trash.list();
  assert.equal(listing.count, 1);
  assert.equal(listing.items[0].expired, true);
  const pruned = await trash.prune();
  assert.equal(pruned.removed, 1);
  assert.equal((await trash.list()).count, 0);
  assert.equal(await exists(path.join(root, 'one.txt')), false, '过期清理不会把内容放回原处');

  // 过期条目在下次删除时自动清理
  const second = await trash.moveToTrash('sub');
  assert.equal(second.type, 'dir');
  clock += 3 * 86_400_000;
  await writeFile(path.join(root, 'three.txt'), '3');
  const third = await trash.moveToTrash('three.txt');
  listing = await trash.list();
  assert.equal(listing.count, 1);
  assert.equal(listing.items[0].id, third.id);
  assert.equal(await exists(path.join(root, 'three.txt')), false);
  assert.equal((await trash.list()).items.some((item) => item.id === second.id), false);

  // 恢复冲突：原路径被重新创建时拒绝覆盖
  await writeFile(path.join(root, 'three.txt'), 'new content');
  await assert.rejects(() => trash.restore(third.id), (error) => error.status === 409);
  assert.equal(await readFile(path.join(root, 'three.txt'), 'utf8'), 'new content');
  await assert.rejects(() => trash.restore('../bad'), (error) => error.status === 400);
  await assert.rejects(() => trash.purge('tr-20260101-000000-zzzzzz'), (error) => error.status === 400);

  // 条目数上限
  await writeFile(path.join(root, 'x1.txt'), 'a');
  await writeFile(path.join(root, 'x2.txt'), 'b');
  await writeFile(path.join(root, 'x3.txt'), 'c');
  await trash.purge(third.id);
  for (const name of ['x1.txt', 'x2.txt', 'x3.txt']) await trash.moveToTrash(name); // x3 为第 3 项
  await writeFile(path.join(root, 'x4.txt'), 'd');
  await assert.rejects(() => trash.moveToTrash('x4.txt'), (error) => error.status === 413);
  assert.equal(await exists(path.join(root, 'x4.txt')), true);
  const emptied = await trash.empty();
  assert.equal(emptied.removed, 3);
  await trash.flush();
});

// ---------- 任务 13：审计哈希链、导出、轮转与保留策略 ----------
test('审计哈希链：篡改/删行可定位，轮转跨文件链延续，导出 CSV/JSON，保留策略清理过期归档', async (t) => {
  const dir = await tempDir('litepanel-audit-');
  t.after(() => import('node:fs/promises').then((fs) => fs.rm(dir, { recursive: true, force: true })));
  const file = path.join(dir, 'audit.log');
  let clock = Date.parse('2026-12-10T00:00:00.000Z');
  const audit = createAudit({ file, now: () => clock });
  await audit.init({ retentionDays: 30, maxBytes: 5 * 1024 * 1024 });
  for (let i = 0; i < 3; i += 1) {
    clock += 1000;
    await audit.log({ action: 'files.write', target: `f${i}.txt`, ok: true, status: 200, message: '写入文件', remote: '127.0.0.1' });
  }
  await audit.flush();

  const lines = (await readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].prevHash, '0'.repeat(64), '第一条记录 prevHash 应为创世哈希');
  assert.equal(lines[1].prevHash, lines[0].hash);
  assert.equal(lines[2].prevHash, lines[1].hash);
  for (const line of lines) assert.match(line.hash, /^[0-9a-f]{64}$/);
  const recomputed = createHash('sha256').update(`${lines[0].prevHash}\n${JSON.stringify({ time: lines[0].time, action: lines[0].action, target: lines[0].target, ok: lines[0].ok, status: lines[0].status, message: lines[0].message, remote: lines[0].remote, prevHash: lines[0].prevHash })}`).digest('hex');
  assert.equal(lines[0].hash, recomputed);

  const fresh = await audit.verify();
  assert.equal(fresh.ok, true);
  assert.equal(fresh.total, 3);
  assert.equal(fresh.chain, 3);
  assert.equal(fresh.brokenAt, null);

  // 分页与筛选
  const page = await audit.query({ limit: 2, offset: 0, action: 'files.write' });
  assert.equal(page.entries.length, 2);
  assert.equal(page.hasMore, true);
  assert.equal(page.entries[0].target, 'f2.txt');
  const filtered = await audit.query({ action: 'backup.', limit: 10 });
  assert.equal(filtered.entries.length, 0);

  // 导出
  const csv = await audit.exportData('csv', { action: 'files.write' });
  assert.match(csv.contentType, /text\/csv/);
  assert.equal(csv.filename, 'litepanel-audit.csv');
  assert.equal(csv.count, 3);
  assert.match(csv.body, /^\uFEFF?time,action,target,ok,status,message,remote,prevHash,hash/);
  const json = await audit.exportData('json', {});
  const parsedJson = JSON.parse(json.body);
  assert.equal(parsedJson.count, 3);
  assert.equal(parsedJson.entries[0].target, 'f2.txt');
  await assert.rejects(() => audit.exportData('xml', {}), (error) => error.status === 400);

  // 篡改第 2 条记录内容 → 定位到第 2 行
  const rawText = await readFile(file, 'utf8');
  const rawLines = rawText.trim().split('\n');
  const tampered = JSON.parse(rawLines[1]);
  tampered.message = '被篡改';
  rawLines[1] = JSON.stringify(tampered);
  await writeFile(file, `${rawLines.join('\n')}\n`);
  const afterTamper = await audit.verify();
  assert.equal(afterTamper.ok, false);
  assert.equal(afterTamper.brokenAt.line, 2);
  assert.match(afterTamper.brokenAt.reason, /篡改/);

  // 删除中间记录 → prevHash 断链定位到第 2 行
  await writeFile(file, `${[rawLines[0], rawLines[2]].join('\n')}\n`);
  const afterDelete = await audit.verify();
  assert.equal(afterDelete.ok, false);
  assert.equal(afterDelete.brokenAt.line, 2);
  assert.match(afterDelete.brokenAt.reason, /prevHash|断链/);
  await writeFile(file, rawText);
  assert.equal((await audit.verify()).ok, true);

  // 轮转：小阈值触发多次轮转，跨文件链保持连续
  const rotDir = await tempDir('litepanel-audit-rot-');
  t.after(() => import('node:fs/promises').then((fs) => fs.rm(rotDir, { recursive: true, force: true })));
  const rotFile = path.join(rotDir, 'audit.log');
  let rotClock = Date.parse('2026-12-11T00:00:00.000Z');
  const rotAudit = createAudit({ file: rotFile, maxBytes: 200, now: () => rotClock });
  await rotAudit.init();
  for (let i = 0; i < 6; i += 1) {
    rotClock += 1000;
    await rotAudit.log({ action: 'backup.create', target: `bk-${i}`, ok: true, status: 200, message: 'x'.repeat(80), remote: '127.0.0.1' });
  }
  await rotAudit.flush();
  const names = (await readdir(rotDir)).sort();
  assert.ok(names.some((name) => /^audit\.log\.\d{8}-\d{6}/.test(name)), `应产生轮转归档：${names.join(',')}`);
  assert.ok(names.some((name) => /^audit\.log\.\d{8}-\d{6}/.test(name.replace('-', '-'))));
  const rotVerify = await rotAudit.verify();
  assert.equal(rotVerify.ok, true, JSON.stringify(rotVerify.brokenAt));
  assert.ok(rotVerify.files.length >= 2);
  assert.equal(rotVerify.total, 6);
  const all = await rotAudit.query({ limit: 50, offset: 0 });
  assert.equal(all.entries.length, 6, '筛选/分页应覆盖轮转归档');
  assert.equal(all.entries[0].target, 'bk-5');

  // 重启（新实例）后继续在同一链上追加
  const rotAudit2 = createAudit({ file: rotFile, maxBytes: 200, now: () => rotClock });
  rotClock += 1000;
  await rotAudit2.log({ action: 'backup.create', target: 'bk-after-restart', ok: true, status: 200, message: 'y'.repeat(80), remote: '127.0.0.1' });
  await rotAudit2.flush();
  const afterRestart = await rotAudit2.verify();
  assert.equal(afterRestart.ok, true, JSON.stringify(afterRestart.brokenAt));
  assert.equal(afterRestart.total, 7);

  // 保留策略：只清理超过保留天数的已轮转归档，当前日志保留
  const retDir = await tempDir('litepanel-audit-ret-');
  t.after(() => import('node:fs/promises').then((fs) => fs.rm(retDir, { recursive: true, force: true })));
  const retFile = path.join(retDir, 'audit.log');
  const oldArchive = path.join(retDir, 'audit.log.20200101-000000');
  const legacyLine = `${JSON.stringify({ time: '2020-01-01T00:00:00.000Z', action: 'files.write', target: 'legacy.txt', ok: true, status: 200, message: '旧版日志', remote: '127.0.0.1' })}\n`;
  await writeFile(oldArchive, legacyLine);
  const oldDate = new Date('2020-01-02T00:00:00.000Z');
  await utimes(oldArchive, oldDate, oldDate);
  await writeFile(retFile, legacyLine);
  const retAudit = createAudit({ file: retFile, now: () => Date.parse('2026-12-12T00:00:00.000Z') });
  const startup = await retAudit.init({ retentionDays: 30, maxBytes: 5 * 1024 * 1024 });
  assert.equal(startup.pruned, 1, '应清理过期归档');
  assert.equal(await exists(oldArchive), false);
  assert.equal(await exists(retFile), true, '当前日志不应被清理');
  assert.equal(startup.ok, true, '旧日志（无 hash）应兼容');
  assert.equal(startup.legacy, 1);
  assert.equal(startup.chain, 0);

  // 旧日志之后继续追加带哈希的新记录，链从创世哈希重新开始且校验通过
  await retAudit.log({ action: 'files.write', target: 'new.txt', ok: true, status: 200, message: '新记录', remote: '127.0.0.1' });
  await retAudit.flush();
  const mixed = await retAudit.verify();
  assert.equal(mixed.ok, true, JSON.stringify(mixed.brokenAt));
  assert.equal(mixed.legacy, 1);
  assert.equal(mixed.chain, 1);
  const firstNew = JSON.parse((await readFile(retFile, 'utf8')).trim().split('\n').pop());
  assert.equal(firstNew.prevHash, '0'.repeat(64));
});

test('设置扩展：审计保留设置可校验、保存到设置文件并在 /api/settings 读取', async (t) => {
  const panel = await startPanel({ env: { PANEL_ENABLE_WRITES: '1' } });
  t.after(() => panel.close());
  const current = await panel.request('/api/settings');
  assert.equal(current.data.settings.audit.retentionDays, 30);
  assert.equal(current.data.settings.audit.maxBytes, 5 * 1024 * 1024);

  const bad = await panel.issueConfirm('settings.update', {});
  assert.equal(bad.status, 200);
  const invalid = await panel.request('/api/settings', { method: 'PUT', confirm: bad.data.token, body: { settings: { audit: { retentionDays: 0 } } } });
  assert.equal(invalid.status, 400);

  const issued = await panel.issueConfirm('settings.update', {});
  const saved = await panel.request('/api/settings', {
    method: 'PUT', confirm: issued.data.token,
    body: { settings: { audit: { retentionDays: 14, maxBytes: 2 * 1024 * 1024 } } },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.settings.audit.retentionDays, 14);
  assert.equal(saved.data.settings.audit.maxBytes, 2 * 1024 * 1024);
  const reloaded = await panel.request('/api/settings');
  assert.equal(reloaded.data.settings.audit.retentionDays, 14);
  const meta = await panel.request('/api/meta');
  assert.equal(meta.data.auditChain.ok, true);
});
