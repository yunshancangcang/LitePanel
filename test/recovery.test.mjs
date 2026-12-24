import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createFiles } from '../src/files.mjs';
import { createBackup } from '../src/backup.mjs';
import { createTarGz, extractTarGz } from '../src/tar.mjs';
import { PanelError } from '../src/errors.mjs';
import { makeFakeRunner, tempDir } from './helpers.mjs';

const isPanel = (status, pattern) => (error) => error instanceof PanelError && error.status === status && (!pattern || pattern.test(error.message));

async function setup(t, { hooks, statfsImpl, now } = {}) {
  const base = await tempDir('litepanel-recovery-');
  const filesRoot = path.join(base, 'files');
  const backupDir = path.join(base, 'backups');
  await mkdir(filesRoot, { recursive: true });
  await mkdir(backupDir, { recursive: true });
  const files = await createFiles({ root: filesRoot, maxUploadBytes: 1024 * 1024, maxReadBytes: 1024 * 1024, maxEditBytes: 1024 * 1024 });
  const backup = createBackup({
    backupDir, files, runner: makeFakeRunner().runner, maxBytes: 4 * 1024 * 1024, now, hooks, statfsImpl,
  });
  t.after(() => import('node:fs/promises').then(({ rm }) => rm(base, { recursive: true, force: true })));
  return { base, filesRoot, backupDir, files, backup };
}

test('恢复完整性：format 2 清单 SHA-256、dry-run 预览、恢复前快照与一键回退', async (t) => {
  const { files, backup, backupDir } = await setup(t);
  await files.mkdir('docs');
  await files.writeText('docs/a.txt', 'v1');
  await files.writeText('docs/b.txt', 'b1');
  const meta = await backup.create({ kind: 'files', path: 'docs' });
  assert.equal(meta.files, 2);
  const archive = await readFile(path.join(backupDir, `${meta.id}.tar.gz`));
  const entries = extractTarGz(archive);
  const manifest = JSON.parse(entries.find((entry) => entry.name === 'manifest.json').data.toString('utf8'));
  assert.equal(manifest.format, 2);
  assert.equal(manifest.entries.length, 2);
  assert.match(manifest.contentSha256, /^[0-9a-f]{64}$/);
  for (const item of manifest.entries) assert.match(item.sha256, /^[0-9a-f]{64}$/);

  // 恢复前状态：a 被修改，b 被删除，c 为备份外文件
  await files.writeText('docs/a.txt', 'v2');
  await files.remove('docs/b.txt');
  await files.writeText('docs/c.txt', 'keep');
  const preview = await backup.previewRestore(meta.id);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.format, 2);
  assert.equal(preview.verified, true);
  assert.deepEqual(preview.summary, { create: 1, overwrite: 1, unchanged: 0, conflict: 0, total: 2 });
  const byPath = Object.fromEntries(preview.files.map((item) => [item.path, item]));
  assert.equal(byPath['docs/a.txt'].action, 'overwrite');
  assert.notEqual(byPath['docs/a.txt'].current.sha256, byPath['docs/a.txt'].incoming.sha256);
  assert.equal(byPath['docs/b.txt'].action, 'create');
  assert.equal(preview.space.requiredBytes, 2 + 2);
  assert.equal(preview.space.sufficient, true);

  const restored = await backup.restore(meta.id);
  assert.equal(restored.ok, true);
  assert.equal(restored.filesRestored, 2);
  assert.equal(restored.rewritten, 2);
  assert.equal(restored.verified, true);
  assert.match(restored.snapshotId, /^rs-/);
  assert.equal((await files.readText('docs/a.txt')).content, 'v1');
  assert.equal((await files.readText('docs/b.txt')).content, 'b1');
  assert.equal((await files.readText('docs/c.txt')).content, 'keep');
  const snapshots = await backup.listSnapshots();
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].id, restored.snapshotId);
  assert.equal(snapshots[0].reason, 'pre-restore');
  assert.equal(snapshots[0].backupId, meta.id);

  // 一键回退到恢复前快照：a 回到 v2，b 被移除，备份外文件 c 不受影响
  const undone = await backup.rollbackSnapshot(restored.snapshotId);
  assert.equal(undone.ok, true);
  assert.equal(undone.restored, 1);
  assert.equal(undone.removed, 1);
  assert.match(undone.safetySnapshotId, /^rs-/);
  assert.equal((await files.readText('docs/a.txt')).content, 'v2');
  await assert.rejects(files.readText('docs/b.txt'), isPanel(404));
  assert.equal((await files.readText('docs/c.txt')).content, 'keep');
  assert.equal((await backup.listSnapshots()).length, 2);
  await assert.rejects(backup.rollbackSnapshot('../escape'), isPanel(400));
});

test('备份完整性：归档内文件被篡改时预览与恢复都被拒绝，不写入任何文件', async (t) => {
  const { files, backup, backupDir } = await setup(t);
  await files.writeText('a.txt', 'original');
  const meta = await backup.create({ kind: 'files', path: '' });
  const archive = await readFile(path.join(backupDir, `${meta.id}.tar.gz`));
  const entries = extractTarGz(archive);
  const payload = entries.find((entry) => entry.name === 'payload/a.txt');
  payload.data = Buffer.from('tampered');
  await writeFile(path.join(backupDir, `${meta.id}.tar.gz`), createTarGz(entries));
  await files.writeText('a.txt', 'current');
  await assert.rejects(backup.previewRestore(meta.id), isPanel(400, /完整性校验失败/));
  await assert.rejects(backup.restore(meta.id), isPanel(400, /完整性校验失败/));
  assert.equal((await files.readText('a.txt')).content, 'current');

  // 归档文件损坏（非 gzip）
  await writeFile(path.join(backupDir, `${meta.id}.tar.gz`), Buffer.from('not a gzip archive'));
  await assert.rejects(backup.restore(meta.id), isPanel(400, /损坏|gzip/));
  assert.equal((await files.readText('a.txt')).content, 'current');
});

test('旧版备份兼容：format 1 无逐文件摘要仍可预览并恢复', async (t) => {
  const { files, backup, backupDir } = await setup(t);
  const id = 'bk-20260101-120000-abcd';
  const createdAt = new Date().toISOString();
  const data = Buffer.from('legacy-content');
  const manifest = { format: 1, id, kind: 'files', source: '', createdAt, files: 1, totalBytes: data.length };
  const archive = createTarGz([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) },
    { name: 'payload/legacy.txt', data },
  ]);
  await writeFile(path.join(backupDir, `${id}.tar.gz`), archive);
  await writeFile(path.join(backupDir, `${id}.json`), JSON.stringify({ id, kind: 'files', source: '', createdAt, bytes: archive.length, files: 1, totalBytes: data.length }));
  const preview = await backup.previewRestore(id);
  assert.equal(preview.legacy, true);
  assert.equal(preview.format, 1);
  assert.deepEqual(preview.summary, { create: 1, overwrite: 0, unchanged: 0, conflict: 0, total: 1 });
  const restored = await backup.restore(id);
  assert.equal(restored.ok, true);
  assert.equal(restored.legacy, true);
  assert.equal(restored.verified, false);
  assert.equal((await files.readText('legacy.txt')).content, 'legacy-content');
  assert.match(restored.snapshotId, /^rs-/);
});

test('恢复中途失败自动回退：已覆盖文件恢复原状、原文件不变且保留恢复前快照', async (t) => {
  let failAt = 0;
  const { files, backup } = await setup(t, {
    hooks: {
      beforeCommitFile({ index }) {
        if (failAt && index === failAt) throw new Error('injected failure');
      },
    },
  });
  await files.writeText('a.txt', 'old-a');
  await files.writeText('b.txt', 'old-b');
  const meta = await backup.create({ kind: 'files', path: '' });
  await files.writeText('a.txt', 'new-a');
  await files.writeText('b.txt', 'new-b');
  failAt = 2;
  await assert.rejects(backup.restore(meta.id), (error) => error instanceof PanelError && /恢复文件失败/.test(error.message) && /已自动回退到操作前状态/.test(error.message));
  assert.equal((await files.readText('a.txt')).content, 'new-a');
  assert.equal((await files.readText('b.txt')).content, 'new-b');
  const snapshots = await backup.listSnapshots();
  assert.equal(snapshots.length, 1);

  // 冲突（目标变成文件夹）在写入前被拒绝，不产生任何更改
  await files.remove('b.txt');
  await files.mkdir('b.txt');
  const preview = await backup.previewRestore(meta.id);
  assert.equal(preview.summary.conflict, 1);
  failAt = 0;
  await assert.rejects(backup.restore(meta.id), isPanel(409, /冲突/));
  assert.equal((await files.inspect('b.txt')).type, 'dir');
  assert.equal((await files.readText('a.txt')).content, 'new-a');
});

test('恢复空间不足：预览提示不足，恢复以 507 拒绝且原文件不变', async (t) => {
  const { files, backup } = await setup(t, { statfsImpl: async () => ({ bsize: 4096, bavail: 0, bfree: 0 }) });
  await files.writeText('a.txt', 'original');
  const meta = await backup.create({ kind: 'files', path: '' });
  await files.writeText('a.txt', 'changed');
  const preview = await backup.previewRestore(meta.id);
  assert.equal(preview.space.freeBytes, 0);
  assert.equal(preview.space.sufficient, false);
  await assert.rejects(backup.restore(meta.id), isPanel(507, /磁盘空间不足/));
  assert.equal((await files.readText('a.txt')).content, 'changed');
  const names = await readdir(path.dirname(files.root));
  assert.equal(names.some((name) => name === 'snapshots'), false);
});
