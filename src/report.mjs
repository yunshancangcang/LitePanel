import { randomBytes } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';

const DAY_MS = 86_400_000;

function dayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

// 每周可用性/安全报表：按天持久化监控采样统计（健康=指标可读且无活动告警），汇总最近 7 天告警、审计、备份/演练、证书与当前安全态势。
export function createReport({
  stateFile = '', now = Date.now, audit, alerts, backup, settings, caddy, config, logger,
} = {}) {
  let state = { days: {} };
  let saveQueue = Promise.resolve();

  function serialize() {
    return `${JSON.stringify({ version: 1, days: state.days }, null, 2)}\n`;
  }

  function scheduleSave() {
    if (!stateFile) return;
    const text = serialize();
    saveQueue = saveQueue.then(async () => {
      const temp = `${stateFile}.tmp-${randomBytes(4).toString('hex')}`;
      try {
        await writeFile(temp, text, { encoding: 'utf8', mode: 0o600 });
        await rename(temp, stateFile);
      } catch (error) {
        await unlink(temp).catch(() => {});
        logger?.error?.('[report] 保存周报统计失败：', error.code || error.message);
      }
    });
  }

  function trimDays(nowMs) {
    const cutoff = dayKey(nowMs - 14 * DAY_MS);
    for (const key of Object.keys(state.days)) {
      if (key < cutoff) delete state.days[key];
    }
  }

  async function init() {
    if (!stateFile) return api;
    try {
      const loaded = JSON.parse(await readFile(stateFile, 'utf8'));
      if (loaded && typeof loaded === 'object' && loaded.days && typeof loaded.days === 'object') {
        const days = {};
        for (const [key, bucket] of Object.entries(loaded.days)) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !bucket || typeof bucket !== 'object') continue;
          const samples = Number(bucket.samples);
          if (!Number.isFinite(samples) || samples < 0) continue;
          days[key] = {
            samples: Math.trunc(samples),
            healthy: Math.min(Math.trunc(samples), Math.max(0, Math.trunc(Number(bucket.healthy) || 0))),
            alertSamples: Math.min(Math.trunc(samples), Math.max(0, Math.trunc(Number(bucket.alertSamples) || 0))),
          };
        }
        state = { days };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') logger?.error?.('[report] 周报统计文件损坏，已重置：', error.message);
    }
    trimDays(now());
    return api;
  }

  function record(stats) {
    const at = now();
    const key = dayKey(at);
    const bucket = state.days[key] || (state.days[key] = { samples: 0, healthy: 0, alertSamples: 0 });
    const activeCount = alerts?.summary ? alerts.summary().active.length : 0;
    const healthy = Boolean(stats?.cpu?.ready) && stats?.disk !== null && stats?.disk !== undefined && activeCount === 0;
    bucket.samples += 1;
    if (healthy) bucket.healthy += 1;
    if (activeCount > 0) bucket.alertSamples += 1;
    trimDays(at);
    scheduleSave();
    return { day: key, healthy };
  }

  async function weekly({ offset = 0 } = {}) {
    const off = Math.max(0, Math.min(4, Math.trunc(Number(offset) || 0)));
    // 以 UTC 自然日对齐：最近 7 个完整日桶（今天 + 前 6 天），offset 每增加 1 回溯 7 天。
    const anchor = new Date(now() - off * 7 * DAY_MS);
    const todayStart = Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate());
    const start = todayStart - 6 * DAY_MS;
    const end = todayStart + DAY_MS - 1;

    const days = [];
    let samples = 0;
    let healthySamples = 0;
    let alertSamples = 0;
    for (let i = 0; i < 7; i += 1) {
      const dayStart = start + i * DAY_MS;
      const key = dayKey(dayStart);
      const bucket = state.days[key];
      if (!bucket || !bucket.samples) continue;
      days.push({
        date: key,
        samples: bucket.samples,
        healthy: bucket.healthy,
        alertSamples: bucket.alertSamples,
        availabilityPercent: round((bucket.healthy / bucket.samples) * 100),
      });
      samples += bucket.samples;
      healthySamples += bucket.healthy;
      alertSamples += bucket.alertSamples;
    }
    const availability = {
      samples,
      healthySamples,
      degradedSamples: Math.max(0, samples - healthySamples),
      alertSamples,
      availabilityPercent: samples ? round((healthySamples / samples) * 100) : null,
      observedDays: days.length,
      coveragePercent: round((days.length / 7) * 100, 1),
      days,
      note: '基于面板每 5 秒监控采样：指标可读且无活动告警视为可用；并非外部探针可用性。',
    };

    const alertEvents = { fired: 0, reminder: 0, resolved: 0, activeNow: 0 };
    let alertHistoryLimited = true;
    if (alerts?.summary) {
      const summary = alerts.summary();
      if (off === 0) alertEvents.activeNow = summary.active.length;
      for (const item of summary.history || []) {
        const at = Date.parse(item.time);
        if (Number.isFinite(at) && at >= start && at <= end && alertEvents[item.level] !== undefined) alertEvents[item.level] += 1;
      }
    }

    const auditSummary = {
      scanned: 0, inWindow: 0, failed: 0, authFailures: 0, backupFailures: 0, alertEvents: 0, recentFailures: [],
    };
    if (audit?.list) {
      const entries = await audit.list(500);
      auditSummary.scanned = entries.length;
      for (const entry of entries) {
        const at = Date.parse(entry.time);
        if (!Number.isFinite(at) || at < start || at > end) continue;
        auditSummary.inWindow += 1;
        const action = String(entry.action || '');
        if (action.startsWith('alert.')) auditSummary.alertEvents += 1;
        if (entry.ok === false) {
          auditSummary.failed += 1;
          if (action === 'auth.login') auditSummary.authFailures += 1;
          if (action.startsWith('backup.')) auditSummary.backupFailures += 1;
          if (auditSummary.recentFailures.length < 5) {
            auditSummary.recentFailures.push({
              time: entry.time, action, target: entry.target || '', status: entry.status || 0, message: entry.message || '',
            });
          }
        }
      }
    }

    const backupSummary = {
      total: 0, latestId: '', latestAt: '', latestAgeHours: null, rpoOk: false,
      encrypted: 0, remoteSynced: 0, lastDrill: null, remoteConfigured: false, encryptionConfigured: false,
    };
    if (backup) {
      // 只统计窗口结束时间之前已存在的备份/演练，避免回溯周看到“未来”数据。
      const allBackups = await backup.list();
      const list = allBackups.filter((item) => {
        const at = Date.parse(item.createdAt);
        return !Number.isFinite(at) || at <= end;
      });
      backupSummary.total = list.length;
      backupSummary.encrypted = list.filter((item) => item.encrypted === true).length;
      backupSummary.remoteSynced = list.filter((item) => typeof item.remoteSyncedAt === 'string' && item.remoteSyncedAt).length;
      if (list.length) {
        const latest = list[0];
        backupSummary.latestId = latest.id;
        backupSummary.latestAt = latest.createdAt;
        const age = (end - Date.parse(latest.createdAt)) / 3_600_000;
        if (Number.isFinite(age)) {
          backupSummary.latestAgeHours = round(Math.max(0, age), 1);
          backupSummary.rpoOk = age <= 24;
        }
      }
      if (typeof backup.listDrills === 'function') {
        const drills = (await backup.listDrills()).filter((item) => {
          const at = Date.parse(item.at);
          return !Number.isFinite(at) || at <= end;
        });
        if (drills[0]) {
          backupSummary.lastDrill = {
            id: drills[0].id, at: drills[0].at, ok: drills[0].ok === true, error: drills[0].error || '',
          };
        }
      }
      backupSummary.remoteConfigured = Boolean(backup.remoteConfigured);
      backupSummary.encryptionConfigured = Boolean(backup.encryptionConfigured);
    }

    const certificates = { enabled: false, total: 0, expired: 0, expiringSoon: 0, items: [] };
    if (caddy?.certificates) {
      try {
        const result = await caddy.certificates();
        certificates.enabled = Boolean(result.enabled);
        const items = Array.isArray(result.certificates) ? result.certificates : [];
        certificates.total = items.length;
        for (const item of items) {
          if (item.expired) certificates.expired += 1;
          else if (Number.isFinite(item.daysLeft) && item.daysLeft <= 14) certificates.expiringSoon += 1;
        }
        certificates.items = items
          .filter((item) => item.expired || (Number.isFinite(item.daysLeft) && item.daysLeft <= 30))
          .slice(0, 10)
          .map((item) => ({ name: item.name || item.file || '', daysLeft: Number.isFinite(item.daysLeft) ? item.daysLeft : null, expired: Boolean(item.expired) }));
      } catch {
        // 证书扫描失败不阻塞周报
      }
    }

    const settingsValue = settings?.get ? settings.get() : {};
    const postures = {
      writeEnabled: config ? Boolean(config.writeEnabled) : null,
      authMode: config?.authMode || 'token',
      allowedOrigins: Array.isArray(config?.allowedOrigins) ? config.allowedOrigins.length : 0,
      notificationsEnabled: Boolean(settingsValue.notifications?.enabled),
      alertMuted: Boolean(settingsValue.alerts?.muteUntil && Date.parse(settingsValue.alerts.muteUntil) > end),
    };

    const findings = [];
    if (!backupSummary.total) findings.push({ level: 'warn', text: '尚无可用备份，无法满足 24 小时 RPO' });
    else if (!backupSummary.rpoOk) findings.push({ level: 'warn', text: `最近备份已超过 24 小时（${backupSummary.latestAgeHours} 小时前），RPO 不达标` });
    else findings.push({ level: 'ok', text: `最近备份在 ${backupSummary.latestAgeHours} 小时内（${backupSummary.latestId}）` });
    if (backupSummary.total && !backupSummary.encrypted) findings.push({ level: 'warn', text: '尚无加密备份（配置 PANEL_BACKUP_KEY_FILE 并在备份时启用 AES-256-GCM）' });
    else if (backupSummary.encrypted) findings.push({ level: 'ok', text: `已有 ${backupSummary.encrypted} 份 AES-256-GCM 加密备份` });
    if (!backupSummary.remoteConfigured) findings.push({ level: 'warn', text: '未配置异地备份目录（PANEL_BACKUP_REMOTE_DIR），同盘故障可能同时丢失备份' });
    else findings.push({ level: 'ok', text: '已配置异地备份目录（请确认定时计划已开启异地上传）' });
    if (!backupSummary.lastDrill) findings.push({ level: 'warn', text: '尚未执行恢复演练（建议每周至少演练一份备份）' });
    else if (!backupSummary.lastDrill.ok) findings.push({ level: 'risk', text: `最近恢复演练失败（${backupSummary.lastDrill.at}）：${backupSummary.lastDrill.error || '未知错误'}` });
    else findings.push({ level: 'ok', text: `最近恢复演练成功：${backupSummary.lastDrill.at}` });
    if (certificates.expired) findings.push({ level: 'risk', text: `有 ${certificates.expired} 张证书已过期` });
    if (certificates.expiringSoon) findings.push({ level: 'warn', text: `有 ${certificates.expiringSoon} 张证书将在 14 天内到期` });
    if (auditSummary.authFailures) findings.push({ level: 'warn', text: `统计窗口内有 ${auditSummary.authFailures} 次登录失败` });
    if (auditSummary.failed) findings.push({ level: 'warn', text: `统计窗口内有 ${auditSummary.failed} 次失败操作（详情见审计页签）` });
    if (alertEvents.activeNow) findings.push({ level: 'warn', text: `当前有 ${alertEvents.activeNow} 项活动告警` });
    if (postures.writeEnabled === false) findings.push({ level: 'ok', text: '写入操作关闭（只读模式）' });

    return {
      generatedAt: new Date(now()).toISOString(),
      period: {
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        offset: off,
        days: 7,
        label: `${new Date(start).toISOString().slice(0, 10)} 至 ${new Date(end).toISOString().slice(0, 10)}`,
      },
      availability,
      alerts: { events: alertEvents, historyLimited: alertHistoryLimited },
      security: { audit: auditSummary, certificates, postures },
      backups: backupSummary,
      findings,
    };
  }

  function flush() {
    return saveQueue;
  }

  const api = { init, record, weekly, flush };
  return api;
}
