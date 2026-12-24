import { randomBytes } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';

// 本地告警：基于监控指标阈值评估；支持持续时长、维护静默、恢复通知与状态落盘（重启不丢活动告警）。
const METRICS = [
  ['cpu', 'CPU 使用率', 'cpu'],
  ['memory', '内存使用率', 'memory'],
  ['disk', '磁盘使用率', 'disk'],
];
const LEVEL_LABEL = { fired: '触发', reminder: '持续', resolved: '恢复' };

export function createAlerts({ settings, now = Date.now, historyLimit = 60, onEvent = () => {}, stateFile = '', logger } = {}) {
  if (!settings) throw new Error('告警模块缺少设置');
  const active = new Map();
  const pending = new Map();
  const history = [];
  let saveQueue = Promise.resolve();

  function push(entry) {
    history.unshift(entry);
    if (history.length > historyLimit) history.length = historyLimit;
  }

  function serialize() {
    return `${JSON.stringify({
      version: 1,
      active: [...active.values()],
      pending: [...pending.values()],
      history,
    }, null, 2)}\n`;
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
        logger?.error?.('[alerts] 保存告警状态失败：', error.code || error.message);
      }
    });
  }

  async function init() {
    if (!stateFile) return api;
    try {
      const loaded = JSON.parse(await readFile(stateFile, 'utf8'));
      if (loaded && typeof loaded === 'object') {
        active.clear();
        pending.clear();
        history.length = 0;
        const known = new Map(METRICS.map(([key, label]) => [key, label]));
        for (const item of Array.isArray(loaded.active) ? loaded.active : []) {
          if (!item || !known.has(item.metric)) continue;
          if (!Number.isFinite(item.value) || !Number.isFinite(item.threshold) || !Number.isFinite(item.since)) continue;
          active.set(item.metric, {
            metric: item.metric,
            label: known.get(item.metric),
            value: item.value,
            threshold: item.threshold,
            since: item.since,
            lastNotifiedAt: Number.isFinite(item.lastNotifiedAt) ? item.lastNotifiedAt : item.since,
          });
        }
        for (const item of Array.isArray(loaded.pending) ? loaded.pending : []) {
          if (!item || !known.has(item.metric) || active.has(item.metric)) continue;
          if (!Number.isFinite(item.value) || !Number.isFinite(item.threshold) || !Number.isFinite(item.since)) continue;
          pending.set(item.metric, {
            metric: item.metric, label: known.get(item.metric), value: item.value, threshold: item.threshold, since: item.since,
          });
        }
        for (const item of Array.isArray(loaded.history) ? loaded.history : []) {
          if (item && typeof item === 'object' && typeof item.level === 'string' && Number.isFinite(item.time)) {
            history.push(item);
            if (history.length >= historyLimit) break;
          }
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') logger?.error?.('[alerts] 告警状态文件损坏，已重置：', error.message);
    }
    return api;
  }

  function muteState(rules) {
    if (typeof rules.muteUntil !== 'string' || !rules.muteUntil) return { muted: false, until: '' };
    const ms = Date.parse(rules.muteUntil);
    if (!Number.isFinite(ms)) return { muted: false, until: '' };
    return now() < ms ? { muted: true, until: new Date(ms).toISOString() } : { muted: false, until: new Date(ms).toISOString() };
  }

  function record(event, meta, changed) {
    push({ ...event, muted: Boolean(meta.muted) });
    onEvent(event, meta);
    if (changed) scheduleSave();
  }

  function evaluate(stats) {
    const rules = settings.get().alerts;
    const nowMs = now();
    const mute = muteState(rules);
    const ctx = { muted: mute.muted };
    let changed = false;

    if (!rules.enabled) {
      for (const item of active.values()) {
        const event = { time: nowMs, level: 'resolved', metric: item.metric, value: item.value, threshold: item.threshold, message: `${item.label}告警已解除（告警规则已关闭）` };
        push({ ...event, muted: Boolean(mute.muted) });
        onEvent(event, { transition: true, muted: mute.muted, resumeNotify: rules.resumeNotify !== false });
        changed = true;
      }
      if (pending.size) {
        pending.clear();
        changed = true;
      }
      active.clear();
      if (changed) scheduleSave();
      return;
    }

    const sustainMs = (Number(rules.sustainSeconds) || 0) * 1000;
    const cooldownMs = (Number(rules.cooldownMinutes) || 10) * 60_000;
    const resumeNotify = rules.resumeNotify !== false;

    const fire = (key, label, value, threshold, since) => {
      active.set(key, { metric: key, label, value, threshold, since: since ?? nowMs, lastNotifiedAt: nowMs });
      const event = { time: nowMs, level: 'fired', metric: key, value, threshold, message: `${label}达到 ${value}%，超过阈值 ${threshold}%` };
      push({ ...event, muted: Boolean(mute.muted) });
      onEvent(event, { transition: true, muted: mute.muted, resumeNotify });
      changed = true;
    };

    for (const [key, label] of METRICS) {
      const value = Number(stats?.[key]?.usage);
      if (!Number.isFinite(value)) continue;
      const threshold = rules[key];
      const current = active.get(key);
      if (value >= threshold) {
        if (!current) {
          if (sustainMs > 0) {
            const waiting = pending.get(key);
            if (!waiting) {
              pending.set(key, { metric: key, label, value, threshold, since: nowMs });
              changed = true;
            } else {
              if (waiting.value !== value || waiting.threshold !== threshold) changed = true;
              waiting.value = value;
              waiting.threshold = threshold;
              if (nowMs - waiting.since >= sustainMs) {
                pending.delete(key);
                fire(key, label, value, threshold, waiting.since);
              }
            }
          } else {
            fire(key, label, value, threshold, nowMs);
          }
        } else {
          if (current.value !== value || current.threshold !== threshold) {
            current.value = value;
            current.threshold = threshold;
            changed = true;
          }
          if (nowMs - current.lastNotifiedAt >= cooldownMs) {
            current.lastNotifiedAt = nowMs;
            const event = { time: nowMs, level: 'reminder', metric: key, value, threshold, message: `${label}仍为 ${value}%，持续高于阈值 ${threshold}%` };
            push({ ...event, muted: Boolean(mute.muted) });
            onEvent(event, { transition: false, muted: mute.muted, resumeNotify });
            changed = true;
          }
        }
      } else {
        if (pending.delete(key)) changed = true;
        if (current) {
          active.delete(key);
          const event = { time: nowMs, level: 'resolved', metric: key, value, threshold, message: `${label}已恢复至 ${value}%（阈值 ${threshold}%）` };
          push({ ...event, muted: Boolean(mute.muted) });
          onEvent(event, { transition: true, muted: mute.muted, resumeNotify });
          changed = true;
        }
      }
    }
    if (changed) scheduleSave();
  }

  function summary() {
    const rules = settings.get().alerts;
    const mute = muteState(rules);
    return {
      enabled: rules.enabled,
      rules: {
        cpu: rules.cpu, memory: rules.memory, disk: rules.disk, cooldownMinutes: rules.cooldownMinutes,
        sustainSeconds: Number(rules.sustainSeconds) || 0,
        resumeNotify: rules.resumeNotify !== false,
        muteUntil: rules.muteUntil || '',
      },
      muted: mute.muted,
      muteUntil: mute.muted ? mute.until : '',
      pending: [...pending.values()].map((item) => ({ ...item, since: new Date(item.since).toISOString() })),
      active: [...active.values()].map((item) => ({
        ...item,
        since: new Date(item.since).toISOString(),
        durationSeconds: Math.max(0, Math.round((now() - item.since) / 1000)),
      })),
      history: history.map((item) => ({
        ...item,
        levelLabel: LEVEL_LABEL[item.level] || item.level,
        time: new Date(item.time).toISOString(),
        muted: Boolean(item.muted),
      })),
    };
  }

  function flush() {
    return saveQueue;
  }

  const api = { evaluate, summary, init, flush };
  return api;
}
