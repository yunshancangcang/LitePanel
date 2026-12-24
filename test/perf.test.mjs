import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, rm } from 'node:fs/promises';
import { ROOT, startPanel, tempDir } from './helpers.mjs';

const execFileAsync = promisify(execFile);

async function runPerf(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [path.join(ROOT, 'scripts', 'perf-baseline.mjs'), ...args], { cwd: ROOT, timeout: 20000 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout || '', stderr: error.stderr || '' };
  }
}

test('性能基线脚本：短时测量输出 JSON 报告、探测 /api/stats；缺少令牌/非法模式给出明确错误', async (t) => {
  const panel = await startPanel();
  t.after(() => panel.close());
  const outDir = await tempDir('litepanel-perf-');
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const out = path.join(outDir, 'report.json');

  const badMode = await runPerf(['--url', panel.base, '--token', panel.token, '--mode', 'nope']);
  assert.equal(badMode.code, 2);
  assert.match(badMode.stderr, /--mode/);
  const noToken = await runPerf(['--url', panel.base, '--mode', 'idle']);
  assert.equal(noToken.code, 2);
  assert.match(noToken.stderr, /令牌/);
  const badToken = await runPerf(['--url', panel.base, '--token', 'wrong-token-0123456789abcdef', '--mode', 'idle', '--warmup', '0', '--duration', '1', '--poll-ms', '500']);
  assert.equal(badToken.code, 1);
  assert.match(badToken.stdout, /401/);

  const ok = await runPerf([
    '--url', panel.base, '--token', panel.token, '--mode', 'page', '--warmup', '0', '--duration', '1', '--poll-ms', '500', '--out', out,
  ]);
  assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`);
  const report = JSON.parse(await readFile(out, 'utf8'));
  assert.equal(report.schema, 'litepanel-perf-baseline/1');
  assert.equal(report.mode, 'page');
  assert.ok(report.api.stats && report.api.stats.count >= 1, '应至少完成一次 /api/stats 探测');
  assert.deepEqual(report.errors, []);
  assert.deepEqual(Object.keys(report.thresholds), ['rssMaxMiB', 'cpuAvgPercent', 'statsP95Ms']);
  assert.equal(report.thresholds.rssMaxMiB, 80);
  assert.equal(report.thresholds.cpuAvgPercent, 1);
  assert.equal(report.thresholds.statsP95Ms, 200);
  assert.equal(typeof report.passed, 'boolean');
  assert.ok(report.ticks >= 1);
  assert.ok(Array.isArray(report.timeline));
  assert.ok(!JSON.stringify(report).includes(panel.token), '报告中不得包含访问令牌');
});
