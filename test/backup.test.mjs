import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createFiles } from '../src/files.mjs';
import { createBackup, createBackupScheduler } from '../src/backup.mjs';
import { createSettings } from '../src/settings.mjs';
import { createTarGz } from '../src/tar.mjs';
import { PanelError } from '../src/errors.mjs';
import { makeFakeRunner, tempDir } from './helpers.mjs';

const isPanel = (status, pattern) => (error) => error instanceof PanelError && error.status === status && (!pattern || pattern.test(error.message));
const SQLITE = Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(200, 1)]);

async function setup(t, { runner = makeFakeRunner().runner, now } = {}) {
  const base = await tempDir('litepanel-backup-');
  const filesRoot = path.join(base, 'files');
  const backupDir = path.join(base, 'backups');
  const dataDir = path.join(base, 'data');
  await mkdir(filesRoot, { recursive: true });
  await mkdir(backupDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const files = await createFiles({ root: filesRoot, maxUploadBytes: 1024 * 1024, maxReadBytes: 1024 * 1024, maxEditBytes: 1024 * 1024 });
  const backup = createBackup({ backupDir, files, runner, maxBytes: 4 * 1024 * 1024, now });
  t.after(() => rm(base, { recursive: true, force: true }));
  return { base, filesRoot, backupDir, dataDir, files, backup, runner };
}

test('文件备份：创建、列表、恢复与删除', async (t) => {
  const { files, backup, backupDir } = await setup(t);
  await files.writeText('index.html', '<h1>hi</h1>');
  await files.mkdir('docs');
  await files.writeText('docs/readme.txt', 'readme');
  await files.writeUpload('docs', 'bin.dat', Buffer.from([0, 1, 2, 3, 4]));

  const meta = await backup.create({ kind: 'files', path: '' });
  assert.match(meta.id, /^bk-[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/);
  assert.equal(meta.kind, 'files');
  assert.equal(meta.source, '');
  assert.equal(meta.files, 3);
  const listed = await backup.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, meta.id);
  const names = await readdir(backupDir);
  assert.ok(names.includes(`${meta.id}.tar.gz`));
  assert.ok(names.includes(`${meta.id}.json`));

  await files.writeText('index.html', 'changed');
  await files.remove('docs/readme.txt');
  const restored = await backup.restore(meta.id);
  assert.equal(restored.ok, true);
  assert.equal(restored.filesRestored, 3);
  assert.equal((await files.readText('index.html')).content, '<h1>hi</h1>');
  assert.equal((await files.readText('docs/readme.txt')).content, 'readme');
  assert.deepEqual([...(await readFile(path.join(files.root, 'docs', 'bin.dat')))].length, 5);

  const removed = await backup.remove(meta.id);
  assert.equal(removed.ok, true);
  assert.equal((await backup.list()).length, 0);
  await assert.rejects(backup.restore(meta.id), isPanel(404));
  await assert.rejects(backup.remove(meta.id), isPanel(404));
  await assert.rejects(backup.create({ kind: 'files', path: '../escape' }), isPanel(400));
  await assert.rejects(backup.create({ kind: 'unknown', path: '' }), isPanel(400));
  await assert.rejects(backup.create({ kind: 'files', path: 'missing-dir' }), isPanel(404));
});

test('文件备份：子目录备份只恢复该子目录，归档元数据异常会被拒绝', async (t) => {
  const { files, backup, backupDir } = await setup(t);
  await files.mkdir('app');
  await files.mkdir('other');
  await files.writeText('app/a.txt', 'A');
  await files.writeText('other/b.txt', 'B');
  const meta = await backup.create({ kind: 'files', path: 'app' });
  assert.equal(meta.source, 'app');
  assert.equal(meta.files, 1);
  await files.writeText('app/a.txt', 'modified');
  const restored = await backup.restore(meta.id);
  assert.equal(restored.filesRestored, 1);
  assert.equal(restored.source, 'app');
  assert.equal((await files.readText('app/a.txt')).content, 'A');
  assert.equal((await files.readText('other/b.txt')).content, 'B');

  // 篡改归档：缺少 manifest.json
  const tampered = createTarGz([{ name: 'payload/x.txt', data: Buffer.from('x') }]);
  await writeFile(path.join(backupDir, `${meta.id}.tar.gz`), tampered);
  await assert.rejects(backup.restore(meta.id), isPanel(400, /manifest/));

  await assert.rejects(backup.restore('../bad'), isPanel(400, /备份编号无效/));
  await assert.rejects(backup.restore('bk-20260101-120000-abcd'), isPanel(404));
});

test('SQLite 备份：sqlite3 .backup 成功、失败与恢复', async (t) => {
  let sqliteCalls = [];
  const fake = makeFakeRunner({
    sqlite3: async (args, options, calls) => {
      const dump = /^\.backup '(.*)'$/.exec(args[1]);
      if (!dump) return { ok: false, code: 1, stderr: 'bad arguments' };
      const dumpPath = dump[1];
      sqliteCalls.push({ args: [...args], dumpPath, timeout: options.timeout });
      await writeFile(dumpPath, SQLITE);
      return {};
    },
  });
  const { files, backup } = await setup(t, { runner: fake.runner });
  await files.restoreFile('data/app.db', SQLITE);
  const meta = await backup.create({ kind: 'sqlite', path: 'data/app.db' });
  assert.equal(meta.kind, 'sqlite');
  assert.equal(meta.source, 'data/app.db');
  assert.equal(meta.files, 1);
  assert.equal(sqliteCalls.length, 1);
  assert.equal(sqliteCalls[0].args[0], path.join(files.root, 'data', 'app.db'));
  assert.match(sqliteCalls[0].args[1], /^\.backup '/);
  assert.equal(sqliteCalls[0].timeout >= 1000 && sqliteCalls[0].timeout <= 120000, true);
  assert.equal(fake.calls.every((call) => call.file === 'sqlite3'), true);

  await files.restoreFile('data/app.db', Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(300, 9)]));
  const restored = await backup.restore(meta.id);
  assert.equal(restored.kind, 'sqlite');
  assert.equal(restored.filesRestored, 1);
  assert.deepEqual(await readFile(path.join(files.root, 'data', 'app.db')), SQLITE);

  await assert.rejects(backup.create({ kind: 'sqlite', path: 'data/app.txt' }), isPanel(400, /扩展名/));
  await assert.rejects(backup.create({ kind: 'sqlite', path: '' }), isPanel(400));
  await assert.rejects(backup.create({ kind: 'sqlite', path: 'data/missing.db' }), isPanel(404));
});

test('SQLite 备份：缺少 sqlite3、超时、退出码失败与无效输出均明确报错', async (t) => {
  const missing = await setup(t);
  await missing.files.restoreFile('app.db', SQLITE);
  await assert.rejects(missing.backup.create({ kind: 'sqlite', path: 'app.db' }), isPanel(503, /未找到 sqlite3/));

  const timeout = await setup(t, { runner: makeFakeRunner({ sqlite3: () => ({ ok: false, code: null, timedOut: true, message: '命令执行超时（60000 ms）' }) }).runner });
  await timeout.files.restoreFile('app.db', SQLITE);
  await assert.rejects(timeout.backup.create({ kind: 'sqlite', path: 'app.db' }), isPanel(504, /超时/));

  const failed = await setup(t, { runner: makeFakeRunner({ sqlite3: () => ({ ok: false, code: 1, stderr: 'Error: unable to open database file', stdout: '', message: '命令执行失败（退出码 1）' }) }).runner });
  await failed.files.restoreFile('app.db', SQLITE);
  await assert.rejects(failed.backup.create({ kind: 'sqlite', path: 'app.db' }), isPanel(502, /在线备份失败/));

  const noFile = await setup(t, { runner: makeFakeRunner({ sqlite3: () => ({}) }).runner });
  await noFile.files.restoreFile('app.db', SQLITE);
  await assert.rejects(noFile.backup.create({ kind: 'sqlite', path: 'app.db' }), isPanel(502, /未生成备份文件/));

  const badContent = await setup(t, {
    runner: makeFakeRunner({
      sqlite3: async (args) => {
        const dumpPath = /^\.backup '(.*)'$/.exec(args[1])[1];
        await writeFile(dumpPath, 'not a sqlite database');
        return {};
      },
    }).runner,
  });
  await badContent.files.restoreFile('app.db', SQLITE);
  await assert.rejects(badContent.backup.create({ kind: 'sqlite', path: 'app.db' }), isPanel(502, /不是有效 SQLite/));

  // 失败的备份不应留下临时目录或元数据
  const leftovers = (await readdir(timeout.backupDir)).filter((name) => name.startsWith('.tmp-') || name.endsWith('.json'));
  assert.deepEqual(leftovers, []);
});

test('定时备份调度器：未到时间不执行、到点执行、保留最近 N 份并保存状态', async (t) => {
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const { dataDir, files, backup, backupDir } = await setup(t, { now });
  const settings = await createSettings({ file: path.join(dataDir, 'settings.json'), now });
  await settings.update({ backupSchedule: { enabled: true, intervalHours: 1, kind: 'files', path: '', retention: 2 } });
  await files.writeText('a.txt', 'v1');
  const events = [];
  const scheduler = createBackupScheduler({
    backup, settings, stateFile: path.join(backupDir, 'schedule-state.json'), now, onEvent: (result) => events.push(result),
    log: { error() {} },
  });
  await scheduler.init();
  scheduler.start();
  t.after(() => scheduler.stop());

  const early = await scheduler.runIfDue(clock + 1000);
  assert.equal(early.ran, false);
  assert.equal(early.reason, 'not-due');

  const ids = [];
  for (let i = 1; i <= 3; i += 1) {
    clock = 1_700_000_000_000 + i * 3600_000;
    if (i > 1) await files.writeText('a.txt', `v${i}`);
    const result = await scheduler.runIfDue(clock);
    assert.equal(result.ran, true);
    assert.equal(result.ok, true, `第 ${i} 次定时备份应成功`);
    ids.push(result.backup.id);
  }
  const remaining = await backup.list();
  assert.equal(remaining.length, 2);
  assert.deepEqual(remaining.map((item) => item.id).sort(), ids.slice(1).sort());
  assert.equal(events.filter((item) => item.ran).length, 3);

  const state = JSON.parse(await readFile(path.join(backupDir, 'schedule-state.json'), 'utf8'));
  assert.equal(state.lastStatus, 'ok');
  assert.equal(state.lastId, ids[2]);
  assert.equal(state.lastRunAt, clock);
  const described = scheduler.describe();
  assert.equal(described.running, false);
  assert.equal(described.nextRunAt, new Date(clock + 3600_000).toISOString());
});

test('定时备份调度器：失败记录状态但不抛出，关闭时不执行', async (t) => {
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const { dataDir, files, backup, backupDir } = await setup(t, { now }); // 默认假 runner 无 sqlite3
  const settings = await createSettings({ file: path.join(dataDir, 'settings.json'), now });
  const disabled = await schedulerFor({ backup, settings, backupDir, now });
  assert.equal((await disabled.runIfDue(clock + 10 * 3600_000)).reason, 'disabled');
  disabled.stop();

  await settings.update({ backupSchedule: { enabled: true, intervalHours: 1, kind: 'sqlite', path: 'app.db', retention: 3 } });
  await files.restoreFile('app.db', SQLITE);
  const events = [];
  const scheduler = await schedulerFor({ backup, settings, backupDir, now, onEvent: (result) => events.push(result) });
  clock += 3600_000;
  const failed = await scheduler.runIfDue(clock);
  assert.equal(failed.ran, true);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /未找到 sqlite3/);
  const described = scheduler.describe();
  assert.equal(described.lastStatus, 'error');
  assert.match(described.lastError, /未找到 sqlite3/);
  assert.equal(events.length, 1);
  scheduler.stop();

  const calls = [];
  const runner = makeFakeRunner({ sqlite3: async (args) => { calls.push(args); return { ok: false, code: 1 }; } }).runner;
  const backupForCalls = createBackup({ backupDir, files, runner, now });
  const failing = await schedulerFor({ backup: backupForCalls, settings, backupDir, now });
  clock += 3600_000;
  const second = await failing.runIfDue(clock);
  assert.equal(second.ok, false);
  assert.equal(calls.length, 1);
  failing.stop();
});

async function schedulerFor({ backup, settings, backupDir, now, onEvent }) {
  const scheduler = createBackupScheduler({
    backup, settings, stateFile: path.join(backupDir, 'schedule-state.json'), now, onEvent,
    log: { error() {} },
  });
  await scheduler.init();
  return scheduler;
}
