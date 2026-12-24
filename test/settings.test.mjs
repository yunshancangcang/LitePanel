import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { appendFile, readFile, rm, writeFile } from 'node:fs/promises';
import { defaultSettings, validateSettingsPatch, createSettings } from '../src/settings.mjs';
import { createAlerts } from '../src/alerts.mjs';
import { createAudit } from '../src/audit.mjs';
import { PanelError } from '../src/errors.mjs';
import { tempDir } from './helpers.mjs';

const isPanel = (status, pattern) => (error) => error instanceof PanelError && error.status === status && (!pattern || pattern.test(error.message));

test('设置校验：合法补丁、默认值合并与未知字段/越界输入拒绝', () => {
  const defaults = defaultSettings();
  assert.deepEqual(defaults, {
    alerts: { enabled: true, cpu: 85, memory: 90, disk: 90, cooldownMinutes: 10, sustainSeconds: 0, resumeNotify: true, muteUntil: '' },
    backupSchedule: { enabled: false, intervalHours: 24, kind: 'files', path: '', retention: 7, encrypt: false, remote: false, remoteRetention: 7 },
    audit: { retentionDays: 30, maxBytes: 5 * 1024 * 1024 },
    notifications: {
      enabled: false, channel: 'webhook', webhookUrl: '', telegramToken: '', telegramChatId: '',
      smtpHost: '', smtpPort: 587, smtpSecure: false, smtpUser: '', smtpPass: '', smtpFrom: '', smtpTo: '', retryBaseSeconds: 30,
    },
  });
  const next = validateSettingsPatch(defaults, { alerts: { cpu: 85.55, memory: 80, disk: 95, cooldownMinutes: 5, enabled: false } });
  assert.equal(next.alerts.cpu, 85.6);
  assert.equal(next.alerts.memory, 80);
  assert.equal(next.alerts.enabled, false);
  assert.deepEqual(next.backupSchedule, defaults.backupSchedule);

  const scheduled = validateSettingsPatch(defaults, { backupSchedule: { enabled: true, intervalHours: 6, kind: 'files', path: 'apps/web', retention: 10 } });
  assert.equal(scheduled.backupSchedule.path, 'apps/web');
  assert.equal(scheduled.backupSchedule.enabled, true);

  const sqlite = validateSettingsPatch(defaults, { backupSchedule: { kind: 'sqlite', path: 'data/app.sqlite3' } });
  assert.equal(sqlite.backupSchedule.kind, 'sqlite');
  assert.equal(sqlite.backupSchedule.path, 'data/app.sqlite3');

  assert.throws(() => validateSettingsPatch(defaults, {}), isPanel(400, /没有可更新/));
  assert.throws(() => validateSettingsPatch(defaults, null), isPanel(400));
  assert.throws(() => validateSettingsPatch(defaults, { unknown: 1 }), isPanel(400, /未知设置项/));
  assert.throws(() => validateSettingsPatch(defaults, { alerts: { unknown: 1 } }), isPanel(400, /未知设置项/));
  assert.throws(() => validateSettingsPatch(defaults, { backupSchedule: { unknown: 1 } }), isPanel(400, /未知设置项/));
  for (const bad of [
    { alerts: { enabled: 'yes' } },
    { alerts: { enabled: 1 } },
    { alerts: { cpu: 0 } },
    { alerts: { cpu: 100 } },
    { alerts: { memory: -1 } },
    { alerts: { disk: 'abc' } },
    { alerts: { cooldownMinutes: 1.5 } },
    { alerts: { cooldownMinutes: 0 } },
    { alerts: { cooldownMinutes: 1441 } },
    { backupSchedule: { enabled: 1 } },
    { backupSchedule: { intervalHours: 0 } },
    { backupSchedule: { intervalHours: 169 } },
    { backupSchedule: { intervalHours: 1.5 } },
    { backupSchedule: { kind: 'tar' } },
    { backupSchedule: { kind: 'sqlite' } },
    { backupSchedule: { kind: 'sqlite', path: 'data/app.txt' } },
    { backupSchedule: { kind: 'sqlite', path: '../app.db' } },
    { backupSchedule: { kind: 'files', path: '../escape' } },
    { backupSchedule: { path: 123 } },
    { backupSchedule: { retention: 0 } },
    { backupSchedule: { retention: 31 } },
  ]) {
    assert.throws(() => validateSettingsPatch(defaults, bad), PanelError, `应拒绝：${JSON.stringify(bad)}`);
  }
});

test('设置持久化：原子写入、重新加载、部分更新与损坏文件告警', async (t) => {
  const dir = await tempDir('litepanel-settings-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  const settings = await createSettings({ file });
  assert.equal(settings.loadWarning, '');
  const saved = await settings.update({ backupSchedule: { enabled: true, kind: 'files', path: 'data', intervalHours: 12 } });
  assert.equal(saved.backupSchedule.intervalHours, 12);
  assert.equal(saved.backupSchedule.path, 'data');
  assert.equal(saved.alerts.cpu, 85);
  const again = await createSettings({ file });
  assert.deepEqual(again.get().backupSchedule, saved.backupSchedule);
  assert.deepEqual(again.get().alerts, saved.alerts);

  await assert.rejects(settings.update({ alerts: { cpu: 200 } }), PanelError);
  assert.equal(settings.get().alerts.cpu, 85, '失败的更新不应修改内存状态');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).alerts.cpu, 85);

  const second = await settings.update({ alerts: { cpu: 60 } });
  assert.equal(second.alerts.cpu, 60);
  assert.equal(second.backupSchedule.enabled, true, '部分更新不应丢失其他设置');

  await writeFile(file, '{broken json', 'utf8');
  const corrupted = await createSettings({ file });
  assert.match(corrupted.loadWarning, /无法解析/);
  assert.deepEqual(corrupted.get(), defaultSettings());

  // 并发更新按队列串行执行，不丢更新
  const fresh = await createSettings({ file: path.join(dir, 'fresh.json') });
  await Promise.all([
    fresh.update({ alerts: { cpu: 70 } }),
    fresh.update({ alerts: { cpu: 71 } }),
    fresh.update({ alerts: { cpu: 72 } }),
  ]);
  assert.equal(fresh.get().alerts.cpu, 72);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'fresh.json'), 'utf8')).alerts.cpu, 72);
});

test('告警：触发、持续提醒冷却、恢复与关闭规则，并产生事件回调', async () => {
  let clock = Date.parse('2026-01-01T00:00:00.000Z');
  const current = defaultSettings();
  const settings = {
    get: () => structuredClone(current),
    update: async (patch) => Object.assign(current, validateSettingsPatch(current, patch)),
  };
  const events = [];
  const alerts = createAlerts({ settings, now: () => clock, historyLimit: 3, onEvent: (event, meta) => events.push({ event, meta }) });

  assert.equal(alerts.summary().history.length, 0);
  alerts.evaluate({ cpu: { usage: 10 }, memory: { usage: 20 }, disk: { usage: 30 } });
  assert.equal(alerts.summary().active.length, 0);
  assert.equal(alerts.summary().history.length, 0);

  const high = { cpu: { usage: 95 }, memory: { usage: 20 }, disk: { usage: 30 } };
  alerts.evaluate(high);
  let summary = alerts.summary();
  assert.equal(summary.enabled, true);
  assert.equal(summary.active.length, 1);
  assert.equal(summary.active[0].metric, 'cpu');
  assert.equal(summary.active[0].value, 95);
  assert.equal(summary.history[0].level, 'fired');
  assert.equal(summary.history[0].levelLabel, '触发');
  assert.match(summary.history[0].message, /CPU 使用率达到 95%，超过阈值 85%/);
  assert.equal(events.length, 1);
  assert.equal(events[0].meta.transition, true);

  alerts.evaluate({ ...high, cpu: { usage: 96 } });
  assert.equal(alerts.summary().history.length, 1, '冷却期内不重复记录');
  assert.equal(alerts.summary().active[0].value, 96);

  clock += 10 * 60_000 + 1;
  alerts.evaluate({ ...high, cpu: { usage: 97 } });
  summary = alerts.summary();
  assert.equal(summary.history.length, 2);
  assert.equal(summary.history[0].level, 'reminder');
  assert.equal(summary.history[0].levelLabel, '持续');
  assert.equal(events.at(-1).meta.transition, false);

  // 超过 historyLimit=3 后保留最近 3 条
  clock += 10 * 60_000 + 1;
  alerts.evaluate({ ...high, cpu: { usage: 98 }, memory: { usage: 91 } });
  assert.equal(alerts.summary().history.length, 3);
  assert.equal(alerts.summary().active.length, 2);

  alerts.evaluate({ cpu: { usage: 20 }, memory: { usage: 20 }, disk: { usage: 30 } });
  summary = alerts.summary();
  assert.equal(summary.active.length, 0);
  assert.equal(summary.history[0].level, 'resolved');
  assert.equal(summary.history[0].levelLabel, '恢复');
  assert.match(summary.history[0].message, /已恢复/);

  // 关闭告警规则：进行中的告警被解除
  alerts.evaluate({ cpu: { usage: 95 }, memory: { usage: 95 }, disk: { usage: 95 } });
  assert.equal(alerts.summary().active.length, 3);
  current.alerts.enabled = false;
  alerts.evaluate({ cpu: { usage: 95 }, memory: { usage: 95 }, disk: { usage: 95 } });
  summary = alerts.summary();
  assert.equal(summary.enabled, false);
  assert.equal(summary.active.length, 0);
  assert.match(summary.history[0].message, /告警规则已关闭/);
  const before = events.length;
  alerts.evaluate({ cpu: { usage: 95 } });
  assert.equal(events.length, before, '告警关闭后不再产生事件');
});

test('告警：缺失或非数值指标被忽略，阈值调整后按新阈值判断', async () => {
  let clock = 1000;
  const current = defaultSettings();
  const settings = { get: () => structuredClone(current) };
  const alerts = createAlerts({ settings, now: () => clock });
  alerts.evaluate({});
  alerts.evaluate(null);
  alerts.evaluate({ cpu: { usage: 'abc' }, memory: { usage: 95 } });
  assert.deepEqual(alerts.summary().active.map((item) => item.metric), ['memory']);

  current.alerts.memory = 99;
  alerts.evaluate({ memory: { usage: 95 } });
  assert.equal(alerts.summary().active.length, 0, '阈值提高后应解除告警');
  assert.equal(alerts.summary().history[0].threshold, 99, '恢复事件按当前生效阈值记录');
});

test('审计：JSONL 追加、倒序分页、忽略损坏行与按大小轮转', async (t) => {
  const dir = await tempDir('litepanel-audit-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'audit.log');
  let clock = Date.parse('2026-01-01T00:00:00.000Z');
  const audit = createAudit({ file, now: () => clock });

  assert.deepEqual(await audit.list(), []);
  await audit.log({ action: 'files.write', target: 'a.txt', ok: true, status: 200, message: '已保存', remote: '127.0.0.1' });
  clock += 1000;
  await audit.log({ action: 'systemd.restart', target: 'nginx.service', ok: false, status: 502, message: '重启失败', remote: '127.0.0.1' });
  clock += 1000;
  await audit.log({ action: 'unknown', target: 'x', extra: 'ignored' });
  await audit.flush();

  const lines = (await readFile(file, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 3);
  const first = JSON.parse(lines[0]);
  const { prevHash, hash, ...firstBase } = first;
  assert.deepEqual(firstBase, {
    time: '2026-01-01T00:00:00.000Z', action: 'files.write', target: 'a.txt', ok: true, status: 200, message: '已保存', remote: '127.0.0.1',
  });
  assert.match(prevHash, /^[0-9a-f]{64}$/, '审计记录应带哈希链前序哈希');
  assert.match(hash, /^[0-9a-f]{64}$/, '审计记录应带哈希');
  assert.equal((await audit.verify()).ok, true, '正常写入的审计链应校验通过');

  let entries = await audit.list(2);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].action, 'unknown');
  assert.equal(entries[0].ok, false);
  entries = await audit.list(10);
  assert.equal(entries.length, 3);
  assert.equal(entries[1].action, 'systemd.restart');
  assert.equal(entries[1].ok, false);
  assert.equal(entries[2].action, 'files.write');

  // 损坏行被忽略
  await appendFile(file, 'not json\n', 'utf8');
  entries = await audit.list(10);
  assert.equal(entries.length, 3);

  // 超过大小上限后轮转到 .1
  const smallDir = await tempDir('litepanel-audit-small-');
  t.after(() => rm(smallDir, { recursive: true, force: true }));
  const smallFile = path.join(smallDir, 'audit.log');
  const small = createAudit({ file: smallFile, maxBytes: 200, now: () => clock });
  for (let i = 0; i < 5; i += 1) {
    await small.log({ action: 'files.write', target: `file-${i}.txt`, ok: true, status: 200, message: 'x'.repeat(80), remote: '127.0.0.1' });
  }
  await small.flush();
  const rotated = await readFile(`${smallFile}.1`, 'utf8');
  assert.match(rotated, /file-3\.txt/);
  const current = await small.list(100);
  assert.ok(current.length >= 1 && current.length < 5);
  assert.equal(current[0].target, 'file-4.txt');
});
