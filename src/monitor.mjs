import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { appendFile, mkdir, readdir, readFile, statfs, unlink } from 'node:fs/promises';

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function readCpuTimes() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const times = cpu.times;
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

function dayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

// 监控采样：每秒采样 CPU/内存/磁盘，保留最近 60 点用于实时曲线；可选按天 JSONL 持久化（保留 7 天）供 24h 历史曲线查询。
// 同时采集事件循环延迟（perf_hooks）与面板请求耗时统计（recordRequest），供 /api/stats 与性能基线使用。
export function createMonitor({
  platform = process.platform,
  sampleMs = 1000,
  historyLimit = 60,
  diskTtlMs = 30_000,
  diskPath,
  now = Date.now,
  metricsDir = '',
  persist = Boolean(metricsDir),
  retentionDays = 7,
  persistEvery = 5,
  maxHistoryPoints = 600,
} = {}) {
  const systemDrive = (process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '');
  const resolvedDiskPath = diskPath || (platform === 'win32' ? `${systemDrive}\\` : '/');
  const history = [];
  const persistDir = persist && metricsDir ? path.resolve(metricsDir) : '';
  const keepDays = Math.min(31, Math.max(1, Math.trunc(Number(retentionDays) || 7)));
  const persistEveryN = Math.max(1, Math.trunc(Number(persistEvery) || 5));
  let lastCpu = readCpuTimes();
  let cpuUsage = 0;
  let timer = null;
  let diskCache = { at: 0, value: null };
  let sincePersist = 0;
  let lastPersistDay = '';
  let writeQueue = Promise.resolve();
  let writeFailed = false;

  // 事件循环延迟直方图（纳秒）；每次采样读取后重置。
  let loopHistogram = null;
  let loopEnabled = false;
  try {
    loopHistogram = monitorEventLoopDelay({ resolution: 20 });
    loopHistogram.enable();
    loopEnabled = true;
  } catch { loopHistogram = null; }

  // 请求耗时：保留最近 200 个样本，统计计数/均值/最大/P95。
  const requestSamples = [];
  let requestCount = 0;
  let requestTotalMs = 0;
  let requestMaxMs = 0;
  let windowCount = 0;
  let windowTotalMs = 0;

  function recordRequest(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value) || value < 0) return;
    requestCount += 1;
    requestTotalMs += value;
    if (value > requestMaxMs) requestMaxMs = value;
    windowCount += 1;
    windowTotalMs += value;
    requestSamples.push(round(value, 2));
    if (requestSamples.length > 200) requestSamples.shift();
  }

  function requestStats() {
    const sorted = [...requestSamples].sort((a, b) => a - b);
    const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
    return {
      count: requestCount,
      avgMs: requestCount ? round(requestTotalMs / requestCount, 2) : 0,
      maxMs: round(requestMaxMs, 2),
      p95Ms: round(p95, 2),
      recentCount: sorted.length,
    };
  }

  function loopStats() {
    if (!loopHistogram) return { available: false, meanMs: 0, p99Ms: 0, maxMs: 0 };
    const mean = Number(loopHistogram.mean);
    const p99 = Number(loopHistogram.percentile(99));
    const max = Number(loopHistogram.max);
    return {
      available: true,
      meanMs: Number.isFinite(mean) ? round(mean / 1e6, 2) : 0,
      p99Ms: Number.isFinite(p99) ? round(p99 / 1e6, 2) : 0,
      maxMs: Number.isFinite(max) ? round(max / 1e6, 2) : 0,
    };
  }

  function samplePoint() {
    const next = readCpuTimes();
    const deltaTotal = next.total - lastCpu.total;
    const deltaIdle = next.idle - lastCpu.idle;
    lastCpu = next;
    if (deltaTotal > 0) {
      cpuUsage = Math.min(100, Math.max(0, (1 - deltaIdle / deltaTotal) * 100));
    }
    const total = os.totalmem();
    const free = os.freemem();
    const memoryUsage = total > 0 ? ((total - free) / total) * 100 : 0;
    const loopMs = loopStats().meanMs;
    if (loopHistogram) {
      try { loopHistogram.reset(); } catch { /* 忽略 */ }
    }
    const point = { t: now(), cpu: round(cpuUsage), mem: round(memoryUsage), loop: loopMs };
    return point;
  }

  function pruneOldMetrics() {
    if (!persistDir) return Promise.resolve(0);
    const cutoff = dayKey(now() - (keepDays - 1) * 86_400_000);
    return readdir(persistDir).then(async (names) => {
      let removed = 0;
      for (const name of names) {
        if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue;
        if (name.slice(0, 10) < cutoff) {
          await unlink(path.join(persistDir, name)).catch(() => {});
          removed += 1;
        }
      }
      return removed;
    }).catch(() => 0);
  }

  function persistPoint(point, extra = {}) {
    if (!persistDir) return;
    const line = `${JSON.stringify({ t: point.t, cpu: point.cpu, mem: point.mem, loop: point.loop, ...extra })}\n`;
    const day = dayKey(point.t);
    const target = path.join(persistDir, `${day}.jsonl`);
    writeQueue = writeQueue.then(async () => {
      try {
        await mkdir(persistDir, { recursive: true, mode: 0o700 });
        if (day !== lastPersistDay) {
          lastPersistDay = day;
          await pruneOldMetrics();
        }
        await appendFile(target, line, { encoding: 'utf8', mode: 0o600 });
        writeFailed = false;
      } catch (error) {
        if (!writeFailed) {
          writeFailed = true;
          console.error('[monitor] 指标持久化写入失败：', error.code || error.message);
        }
      }
    });
  }

  function sample() {
    const point = samplePoint();
    history.push(point);
    if (history.length > historyLimit) history.shift();
    // 窗口请求平均耗时（毫秒）随采样点落盘
    const reqAvg = windowCount ? round(windowTotalMs / windowCount, 2) : 0;
    windowCount = 0;
    windowTotalMs = 0;
    sincePersist += 1;
    if (persistDir && (sincePersist >= persistEveryN || history.length === 1)) {
      sincePersist = 0;
      persistPoint(point, { req: reqAvg });
    }
    return point;
  }

  function start() {
    if (timer) return;
    lastCpu = readCpuTimes();
    sample();
    if (persistDir) pruneOldMetrics().catch(() => {});
    timer = setInterval(sample, sampleMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    if (loopHistogram) {
      try { loopHistogram.disable(); } catch { /* 忽略 */ }
      loopEnabled = false;
    }
  }

  async function diskStats() {
    const at = now();
    if (diskCache.value && at - diskCache.at < diskTtlMs) return diskCache.value;
    try {
      const stats = await statfs(resolvedDiskPath);
      const blockSize = Number(stats.bsize) || 0;
      const totalBlocks = Number(stats.blocks) || 0;
      const freeBlocks = Number(stats.bfree ?? stats.bavail) || 0;
      const availableBlocks = Number(stats.bavail ?? stats.bfree) || 0;
      const total = totalBlocks * blockSize;
      const used = Math.max(0, (totalBlocks - freeBlocks) * blockSize);
      const free = availableBlocks * blockSize;
      if (!Number.isFinite(total) || total <= 0) throw new Error('磁盘统计不可用');
      const value = { path: resolvedDiskPath, total, used, free, usage: round((used / total) * 100) };
      diskCache = { at, value };
    } catch {
      // 读取失败时清空缓存，让页面明确显示不可用
      diskCache = { at, value: null };
    }
    return diskCache.value;
  }

  async function stats() {
    const totalMemory = os.totalmem();
    const freeMemory = os.freemem();
    const cpus = os.cpus();
    const load = os.loadavg();
    const disk = await diskStats();
    return {
      now: now(),
      host: os.hostname(),
      platform,
      arch: process.arch,
      node: process.version,
      cpu: {
        usage: round(cpuUsage),
        cores: cpus.length,
        model: cpus[0]?.model?.trim() || '未知处理器',
        ready: history.length > 0,
      },
      memory: {
        total: totalMemory,
        free: freeMemory,
        used: totalMemory - freeMemory,
        usage: round(totalMemory > 0 ? ((totalMemory - freeMemory) / totalMemory) * 100 : 0),
      },
      disk,
      uptime: os.uptime(),
      processUptime: process.uptime(),
      load: {
        one: load[0],
        five: load[1],
        fifteen: load[2],
        available: platform !== 'win32',
      },
      perf: {
        eventLoop: loopStats(),
        requests: requestStats(),
        metricsPersist: { enabled: Boolean(persistDir), dir: persistDir, retentionDays: keepDays },
      },
      history: history.slice(),
    };
  }

  function downsample(points, maxPoints) {
    if (points.length <= maxPoints) return points;
    const bucket = Math.ceil(points.length / maxPoints);
    const out = [];
    for (let i = 0; i < points.length; i += bucket) {
      const slice = points.slice(i, i + bucket);
      if (!slice.length) continue;
      const sum = { cpu: 0, mem: 0, loop: 0, req: 0, reqN: 0 };
      for (const item of slice) {
        sum.cpu += Number(item.cpu) || 0;
        sum.mem += Number(item.mem) || 0;
        sum.loop += Number(item.loop) || 0;
        if (Number.isFinite(Number(item.req))) { sum.req += Number(item.req); sum.reqN += 1; }
      }
      const n = slice.length;
      out.push({
        t: Math.round(slice.reduce((acc, item) => acc + (Number(item.t) || 0), 0) / n),
        cpu: round(sum.cpu / n, 2),
        mem: round(sum.mem / n, 2),
        loop: round(sum.loop / n, 2),
        req: sum.reqN ? round(sum.req / sum.reqN, 2) : null,
        samples: n,
      });
    }
    return out;
  }

  // 查询最近 N 小时曲线：合并持久化 JSONL（按天文件）与内存中的每秒采样，按时间升序并降采样到 maxPoints。
  async function readHistory(hoursInput = 24) {
    const hours = Math.min(168, Math.max(1, Math.trunc(Number(hoursInput) || 24)));
    const end = now();
    const start = end - hours * 3600_000;
    const points = [];
    let files = 0;
    if (persistDir) {
      const startDay = dayKey(start);
      const endDay = dayKey(end);
      const names = await readdir(persistDir).catch(() => []);
      const selected = names
        .filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
        .filter((name) => name.slice(0, 10) >= startDay && name.slice(0, 10) <= endDay)
        .sort();
      for (const name of selected) {
        let text = '';
        try {
          text = await readFile(path.join(persistDir, name), 'utf8');
        } catch { continue; }
        files += 1;
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          try {
            const item = JSON.parse(line);
            const t = Number(item.t);
            if (!Number.isFinite(t) || t < start || t > end) continue;
            points.push({
              t,
              cpu: round(Number(item.cpu) || 0),
              mem: round(Number(item.mem) || 0),
              loop: round(Number(item.loop) || 0),
              req: Number.isFinite(Number(item.req)) ? round(Number(item.req), 2) : null,
            });
          } catch { /* 忽略损坏行 */ }
        }
      }
    }
    // 合并内存点：若内存点的秒级时间戳未出现在已落盘数据中则补入（更细粒度，保持去重）。
    const seen = new Set(points.map((item) => Math.floor(item.t / 1000)));
    for (const item of history) {
      if (item.t < start || item.t > end) continue;
      const bucketKey = Math.floor(item.t / 1000);
      if (seen.has(bucketKey)) continue;
      seen.add(bucketKey);
      points.push({ t: item.t, cpu: item.cpu, mem: item.mem, loop: item.loop ?? 0, req: null });
    }
    points.sort((a, b) => a.t - b.t);
    const sampled = downsample(points, Math.max(60, Math.min(2000, Math.trunc(Number(maxHistoryPoints) || 600))));
    return {
      hours,
      from: new Date(start).toISOString(),
      to: new Date(end).toISOString(),
      persisted: Boolean(persistDir),
      persistDir: persistDir || '',
      retentionDays: keepDays,
      files,
      rawPoints: points.length,
      points: sampled,
    };
  }

  function flush() {
    return writeQueue.then(() => pruneOldMetrics().catch(() => 0));
  }

  return {
    start, stop, stats, sample, history, recordRequest, readHistory, flush,
    persisting: Boolean(persistDir),
    loopDelayAvailable: loopEnabled,
  };
}
