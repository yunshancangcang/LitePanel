import { PanelError } from './errors.mjs';
import { helperPanelError } from './helper-client.mjs';
import { failureSummary, redactSecrets, tailText } from './runner.mjs';
import { normalizeLines, unitAllowed } from './validate.mjs';

// systemd 白名单：只读状态（复用旧仪表盘行为）、journalctl 日志、固定重启；不接受任意 unit。
export function createSystemd({ units = [], runner, platform = process.platform, cacheTtlMs = 10_000, now = Date.now, helper = null } = {}) {
  if (!runner) throw new Error('systemd 模块缺少命令执行器');
  let cache = { at: 0, value: null };

  function supported() {
    return platform === 'linux';
  }

  function failure(code, message, detail) {
    if (code === 'missing') return new PanelError(503, message);
    if (code === 'timeout') return new PanelError(504, message);
    return new PanelError(502, message, { detail });
  }

  function classify(result, action) {
    if (result.missing) return failure('missing', `${action}失败：未找到所需命令`);
    if (result.timedOut) return failure('timeout', `${action}超时，请稍后重试`);
    return failure('failed', `${action}失败`, failureSummary(result));
  }

  async function readService(unit) {
    const result = await runner.run('systemctl', [
      'show', '--no-pager', '--property=ActiveState,SubState,UnitFileState,Description', unit,
    ], { timeout: 3000, maxBuffer: 64 * 1024 });
    if (!result.ok) {
      return {
        unit, name: unit.replace(/\.service$/, ''), ok: false, active: 'unknown', sub: '', enabled: '', description: '',
        error: result.missing ? '未找到 systemctl 命令' : result.message,
      };
    }
    const properties = {};
    for (const line of result.stdout.split('\n')) {
      const index = line.indexOf('=');
      if (index > 0) properties[line.slice(0, index)] = line.slice(index + 1);
    }
    return {
      unit,
      name: unit.replace(/\.service$/, ''),
      ok: true,
      active: properties.ActiveState || 'unknown',
      sub: properties.SubState || '',
      enabled: properties.UnitFileState || '',
      description: (properties.Description || '').slice(0, 240),
    };
  }

  async function list() {
    if (!supported()) return { supported: false, configured: false, services: [] };
    if (!units.length) return { supported: true, configured: false, services: [] };
    if (cache.value && now() - cache.at < cacheTtlMs) return cache.value;
    const services = await Promise.all(units.map(readService));
    const value = { supported: true, configured: true, services };
    cache = { at: now(), value };
    return value;
  }

  async function logs(unitInput, linesInput) {
    if (!supported()) throw new PanelError(501, '当前系统不支持 systemd');
    const unit = unitAllowed(unitInput, units);
    const lines = normalizeLines(linesInput, { min: 10, max: 500, fallback: 100 });
    const result = await runner.run('journalctl', [
      '-u', unit, '-n', String(lines), '--no-pager', '-o', 'short-iso',
    ], { timeout: 6000, maxBuffer: 1024 * 1024 });
    if (!result.ok) throw classify(result, '读取 systemd 日志');
    return { unit, lines, text: tailText(redactSecrets(result.stdout).trimEnd(), 64 * 1024) };
  }

  async function restart(unitInput) {
    if (!supported()) throw new PanelError(501, '当前系统不支持 systemd');
    const unit = unitAllowed(unitInput, units);
    if (helper) {
      const result = await helper.execute('systemd.restart', unit);
      if (!result.ok) throw helperPanelError(result.error, '重启服务');
    } else {
      const result = await runner.run('systemctl', ['restart', unit], { timeout: 25_000, maxBuffer: 128 * 1024 });
      if (!result.ok) {
        if (result.missing) throw new PanelError(503, '重启失败：未找到 systemctl 命令');
        if (result.timedOut) throw new PanelError(504, '重启命令超时，服务可能仍在启动，请查看状态');
        throw new PanelError(502, '重启服务失败', { detail: failureSummary(result) });
      }
    }
    cache = { at: 0, value: null };
    const status = await readService(unit);
    const activeText = status.ok ? `当前状态 ${status.active}` : '状态读取失败';
    return { ok: true, unit, message: `重启命令已完成（${activeText}）`, status };
  }

  return { supported, list, logs, restart, invalidate: () => { cache = { at: 0, value: null }; } };
}
