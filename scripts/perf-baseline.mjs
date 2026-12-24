#!/usr/bin/env node
// LitePanel 性能基线测量（Node 22+，零第三方依赖，Linux 上可读 /proc 统计主进程及子进程树）：
// 预热后测量 RSS、CPU 均值、/api/stats P95；报告目标 RSS<80MiB、空闲 CPU 均值<单核 1%、监控 API P95<200ms。
// 示例：
//   node scripts/perf-baseline.mjs --url http://127.0.0.1:8765 --token-file /var/lib/litepanel/token --pid "$(systemctl show -p MainPID --value litepanel)" --mode page --warmup 60 --duration 1800 --poll-ms 5000 --out perf-page.json
//   node scripts/perf-baseline.mjs --mode idle --warmup 60 --duration 1800 --poll-ms 5000 --out perf-idle.json
// 说明：目标阈值是本项目自定门禁，不代表竞品数据；进程树统计依赖 Linux /proc，Windows 上自动跳过资源项。
import path from 'node:path';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

function parseArgs(argv) {
  const args = { url: 'http://127.0.0.1:8765', mode: 'page', warmup: 60, duration: 1800, 'poll-ms': 5000, 'probe-ms': 30000, pid: 0, out: '' };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args[key] = true;
    else { args[key] = next; i += 1; }
  }
  return args;
}

const args = parseArgs(process.argv);
const url = String(args.url).replace(/\/+$/, '');
const mode = String(args.mode);
const warmupMs = Math.max(0, Number(args.warmup) || 0) * 1000;
const durationMs = Math.max(1, Number(args.duration) || 1800) * 1000;
const pollMs = Math.max(200, Number(args['poll-ms']) || 5000);
const probeMs = Math.max(pollMs, Number(args['probe-ms']) || 30000);
const pid = Number(args.pid) > 0 ? Math.trunc(Number(args.pid)) : 0;
if (!['idle', 'page'].includes(mode)) {
  console.error('参数错误：--mode 只能是 idle 或 page');
  process.exit(2);
}

const token = String(args.token || '').trim() || (args['token-file'] ? (await readFile(String(args['token-file']), 'utf8')).trim() : '');
if (!token) {
  console.error('缺少访问令牌：请使用 --token-file 或 --token（令牌不回显、不写入报告）。');
  process.exit(2);
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))); }
function round(value, digits = 2) { const factor = 10 ** digits; return Math.round(value * factor) / factor; }
function percentile(sorted, p) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}
function metrics(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    avg: round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)),
    max: round(sorted[sorted.length - 1]),
  };
}

let procSupported = true;
function parseStat(text) {
  const end = text.lastIndexOf(')');
  if (end < 0) return null;
  const rest = text.slice(end + 2).trim().split(/\s+/);
  const ppid = Number(rest[1]);
  const utime = Number(rest[11]);
  const stime = Number(rest[12]);
  const rssPages = Number(rest[21]);
  if (![ppid, utime, stime, rssPages].every(Number.isFinite)) return null;
  return { ppid, jiffies: utime + stime, rssBytes: rssPages * 4096 };
}

// 读取主进程及其全部子孙进程（Linux /proc）；返回总 RSS 与累计 CPU jiffies。
async function readProcessTree(rootPid) {
  if (!rootPid || process.platform !== 'linux' || !procSupported) return null;
  try {
    const names = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
    const table = new Map();
    for (const name of names) {
      try {
        const stat = parseStat(await readFile(`/proc/${name}/stat`, 'utf8'));
        if (stat) table.set(Number(name), stat);
      } catch { /* 进程可能已退出 */ }
    }
    if (!table.has(rootPid)) return null;
    const included = new Set([rootPid]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const [id, entry] of table) {
        if (!included.has(id) && included.has(entry.ppid)) { included.add(id); changed = true; }
      }
    }
    let rssBytes = 0;
    let jiffies = 0;
    for (const id of included) {
      const entry = table.get(id);
      rssBytes += entry.rssBytes;
      jiffies += entry.jiffies;
    }
    return { rssBytes, jiffies, processes: included.size };
  } catch {
    procSupported = false;
    return null;
  }
}

async function timedProbe(pathname) {
  const started = performance.now();
  let response;
  let text = '';
  try {
    response = await fetch(`${url}${pathname}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, cache: 'no-store' });
    text = await response.text();
  } catch (error) {
    throw new Error(`请求 ${pathname} 失败：${error.message || error}`);
  }
  const ms = performance.now() - started;
  if (response.status === 401) throw new Error('鉴权失败（401）：令牌无效或已失效');
  if (!response.ok) throw new Error(`请求 ${pathname} 返回 HTTP ${response.status}`);
  try { JSON.parse(text); } catch { throw new Error(`请求 ${pathname} 返回非 JSON`); }
  return ms;
}

const statsLatency = [];
const metaLatency = [];
const samples = [];
const errors = [];
let measureTicks = 0;
let lastStatsAt = 0;
let previousResource = await readProcessTree(pid);
let previousAt = performance.now();
if (pid && process.platform !== 'linux') {
  console.log('提示：非 Linux 平台不读取 /proc，资源项将标记为未测量。');
}
console.log(`开始预热 ${round(warmupMs / 1000, 1)}s，随后测量 ${round(durationMs / 1000, 1)}s（mode=${mode}，poll=${pollMs}ms，url=${url}，pid=${pid || '未指定'}）`);

async function tick(recording) {
  const probeStart = performance.now();
  if (mode === 'page' || probeStart - lastStatsAt >= probeMs || recording && statsLatency.length === 0) {
    statsLatency.push(await timedProbe('/api/stats'));
    lastStatsAt = performance.now();
  } else {
    metaLatency.push(await timedProbe('/api/meta'));
  }
  const resource = await readProcessTree(pid);
  const at = performance.now();
  if (previousResource && resource) {
    const elapsedMs = Math.max(1, at - previousAt);
    const deltaJiffies = Math.max(0, resource.jiffies - previousResource.jiffies);
    const cpuPercent = (deltaJiffies / 100) / (elapsedMs / 1000) * 100;
    if (recording) {
      samples.push({
        t: new Date().toISOString(), rssBytes: resource.rssBytes, processes: resource.processes,
        cpuPercent: round(cpuPercent, 3), apiMs: null,
      });
    }
  }
  previousResource = resource;
  previousAt = at;
}

const warmupEnd = performance.now() + warmupMs;
while (performance.now() < warmupEnd) {
  const started = performance.now();
  try { await tick(false); } catch (error) { errors.push(error.message); }
  await sleep(pollMs - (performance.now() - started));
}
// 预热结束重新采样资源基线，避免把预热 CPU 计入测量。
previousResource = await readProcessTree(pid);
previousAt = performance.now();
const measureStart = performance.now();
const measureEnd = measureStart + durationMs;
while (performance.now() < measureEnd) {
  const started = performance.now();
  try {
    const beforeStats = statsLatency.length;
    await tick(true);
    measureTicks += 1;
    if (samples.length && statsLatency.length > beforeStats) samples[samples.length - 1].apiMs = round(statsLatency[statsLatency.length - 1]);
  } catch (error) {
    errors.push(error.message);
    if (/鉴权失败/.test(error.message)) break;
  }
  const now = performance.now();
  const wait = Math.max(0, Math.min(pollMs - (now - started), measureEnd - now));
  if (wait > 0) await sleep(wait);
}
const finalResource = await readProcessTree(pid);
const elapsedMs = performance.now() - measureStart;

const rssValues = samples.map((sample) => sample.rssBytes);
const cpuValues = samples.map((sample) => sample.cpuPercent);
const rss = rssValues.length ? { avgBytes: Math.round(rssValues.reduce((a, b) => a + b, 0) / rssValues.length), maxBytes: Math.max(...rssValues) } : null;
const cpu = cpuValues.length ? { avgPercent: round(cpuValues.reduce((a, b) => a + b, 0) / cpuValues.length, 3), maxPercent: round(Math.max(...cpuValues), 3) } : null;
const api = { stats: metrics(statsLatency), meta: metrics(metaLatency) };
const checks = {
  rssUnder80MiB: rss ? rss.maxBytes < 80 * 1024 * 1024 : null,
  cpuUnder1Percent: cpu ? cpu.avgPercent < 1 : null,
  statsP95Under200ms: api.stats ? api.stats.p95 < 200 : null,
};
const passed = errors.length === 0 && [checks.rssUnder80MiB, checks.cpuUnder1Percent, checks.statsP95Under200ms].every((value) => value !== false);
const report = {
  schema: 'litepanel-perf-baseline/1', generatedAt: new Date().toISOString(), url, mode, pid: pid || null,
  warmupSeconds: round(warmupMs / 1000, 1), durationSeconds: round(elapsedMs / 1000, 1), pollMs,
  platform: process.platform, node: process.version,
  resourceMeasurement: rss ? 'linux-/proc-process-tree' : 'unavailable (请指定 --pid 并在 Linux 上运行)',
  rss, cpu, api, ticks: measureTicks, samples: samples.length, errors,
  thresholds: { rssMaxMiB: 80, cpuAvgPercent: 1, statsP95Ms: 200 },
  checks, passed,
  notes: [
    'RSS/CPU 为面板主进程及其子进程树合计（Linux /proc），CPU 为单核百分比；未包含内核态缓存估值差异。',
    '本脚本是性能基线门禁，不替代 24 小时持久化趋势与整体 2.4 任务验收。',
  ],
  timeline: samples,
};
if (args.out) {
  const outPath = path.resolve(String(args.out));
  await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`报告已写入：${outPath}`);
}
console.log(JSON.stringify({ passed, rss, cpu, api, errors, checks, elapsedSeconds: report.durationSeconds }, null, 2));
if (errors.length || !passed) process.exit(1);
