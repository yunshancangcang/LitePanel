import { stat } from 'node:fs/promises';
import { PanelError } from './errors.mjs';
import { helperPanelError } from './helper-client.mjs';
import { failureSummary, redactSecrets, tailText } from './runner.mjs';
import { containerAllowed, normalizeLines } from './validate.mjs';

const ACTIONS = new Set(['start', 'stop', 'restart']);
const VERB = { start: '启动', stop: '停止', restart: '重启' };
const INSPECT_FORMAT = '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.State.ExitCode}}|{{.RestartCount}}|{{.State.StartedAt}}|{{.State.FinishedAt}}|{{.Image}}|{{.Config.Image}}';

function clip(value, max = 120) {
  return String(value ?? '').slice(0, max);
}

function commandError(result, action, timeoutStatus = 504) {
  if (result.missing) return new PanelError(503, `${action}失败：未找到 docker 命令`);
  if (result.timedOut) return new PanelError(timeoutStatus, `${action}超时，请稍后重试`);
  return new PanelError(502, `${action}失败`, { detail: failureSummary(result) });
}

// Docker 白名单：只通过 docker CLI 的固定子命令操作指定容器，绝不向 HTTP 暴露 Docker 套接字。
export function createDocker({
  containers = [], runner, platform = process.platform, socketPath = '/var/run/docker.sock',
  socketInfo, groups, uid, now = Date.now, helper = null,
} = {}) {
  if (!runner) throw new Error('Docker 模块缺少命令执行器');
  const configured = containers.length > 0;

  function listError(result) {
    if (result.missing) return '未找到 docker 命令';
    if (result.timedOut) return 'docker 命令超时';
    return `无法读取 Docker 容器：${failureSummary(result, 200)}`;
  }

  async function list() {
    const base = { supported: platform === 'linux', configured, containers: [] };
    if (!base.supported) return { ...base, configured: false, error: '仅 Linux 支持 Docker 管理' };
    if (!configured) return { ...base, error: '未配置容器白名单（PANEL_DOCKER_CONTAINERS）' };
    const result = await runner.run('docker', [
      'ps', '-a', '--no-trunc', '--format', '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}\t{{.Ports}}',
    ], { timeout: 6000, maxBuffer: 512 * 1024 });
    if (!result.ok) return { ...base, error: listError(result) };
    const allowed = new Set(containers);
    const listItems = [];
    for (const line of result.stdout.split('\n')) {
      if (!line.trim()) continue;
      const fields = line.split('\t');
      if (fields.length < 5) continue;
      const [id, name, image, state, status, ports = ''] = fields;
      if (!allowed.has(name)) continue;
      listItems.push({ id: id.slice(0, 12), name, image, state, status, ports });
    }
    listItems.sort((a, b) => containers.indexOf(a.name) - containers.indexOf(b.name));
    return { ...base, containers: listItems };
  }

  function ensureAvailable() {
    if (platform !== 'linux') throw new PanelError(501, '当前系统不支持 Docker 管理');
    if (!configured) throw new PanelError(501, '未配置 Docker 容器白名单（PANEL_DOCKER_CONTAINERS）');
  }

  async function logs(nameInput, linesInput) {
    ensureAvailable();
    const name = containerAllowed(nameInput, containers);
    const lines = normalizeLines(linesInput, { min: 10, max: 500, fallback: 100 });
    const result = await runner.run('docker', ['logs', '--tail', String(lines), '--timestamps', name], {
      timeout: 6000, maxBuffer: 1024 * 1024,
    });
    if (!result.ok) {
      if (result.missing) throw new PanelError(503, '读取日志失败：未找到 docker 命令');
      if (result.timedOut) throw new PanelError(504, '读取 Docker 日志超时');
      // docker logs 对已停止容器也会输出历史日志；非零退出码才视为失败
      throw new PanelError(502, '读取 Docker 日志失败', { detail: failureSummary(result) });
    }
    const combined = [result.stdout, result.stderr].filter((part) => part && part.trim()).join('\n');
    return { name, lines, text: tailText(redactSecrets(combined).trimEnd(), 64 * 1024) };
  }

  async function action(nameInput, act) {
    ensureAvailable();
    if (!ACTIONS.has(act)) throw new PanelError(400, '仅支持 start、stop、restart');
    const name = containerAllowed(nameInput, containers);
    let result;
    if (helper) {
      const response = await helper.execute(`docker.${act}`, name);
      if (!response.ok) throw helperPanelError(response.error, `${VERB[act]}容器`);
      result = { ok: true, stdout: response.data.stdout, stderr: response.data.stderr };
    } else {
      result = await runner.run('docker', [act, name], { timeout: 25_000, maxBuffer: 128 * 1024 });
      if (!result.ok) {
        if (result.missing) throw new PanelError(503, `${VERB[act]}失败：未找到 docker 命令`);
        if (result.timedOut) throw new PanelError(504, `${VERB[act]}容器超时，请稍后查看容器状态`);
        throw new PanelError(502, `${VERB[act]}容器失败`, { detail: failureSummary(result) });
      }
    }
    const output = [result.stdout, result.stderr].map((part) => part.trim()).filter(Boolean).join(' ');
    return { ok: true, name, action: act, message: `${VERB[act]}命令已完成${output ? `：${redactSecrets(output).slice(0, 120)}` : ''}` };
  }

  async function inspect(nameInput) {
    ensureAvailable();
    const name = containerAllowed(nameInput, containers);
    const format = INSPECT_FORMAT;
    const result = await runner.run('docker', ['inspect', '--format', format, name], { timeout: 6000, maxBuffer: 128 * 1024 });
    if (!result.ok) throw commandError(result, '读取容器诊断');
    const line = String(result.stdout || '').split('\n').find((item) => item.trim());
    if (!line) throw new PanelError(502, '读取容器诊断失败：inspect 输出为空');
    const [status = 'unknown', health = 'none', exitCodeRaw = '', restartRaw = '', startedAt = '', finishedAt = '', imageDigest = '', image = ''] = line.split('|');
    const exitCode = Number.parseInt(exitCodeRaw, 10);
    const restartCount = Number.parseInt(restartRaw, 10);
    const since = new Date(now() - 3_600_000).toISOString();
    const until = new Date(now()).toISOString();
    const eventsResult = await runner.run('docker', [
      'events', '--since', since, '--until', until, '--filter', `container=${name}`,
      '--format', '{{.Time}}|{{.Action}}|{{.Actor.Attributes.exitCode}}',
    ], { timeout: 6000, maxBuffer: 256 * 1024 });
    const events = [];
    if (eventsResult.ok) {
      for (const raw of String(eventsResult.stdout || '').split('\n')) {
        const text = raw.trim();
        if (!text) continue;
        const [timeRaw, action = '', code = ''] = text.split('|');
        const seconds = Number(timeRaw);
        events.push({
          time: Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : clip(redactSecrets(timeRaw), 40),
          action: clip(redactSecrets(action), 80),
          exitCode: code === '' ? null : clip(redactSecrets(code), 12),
        });
      }
    }
    return {
      ok: true,
      name,
      status: clip(status, 40),
      health: clip(health, 40),
      exitCode: Number.isFinite(exitCode) ? exitCode : null,
      restartCount: Number.isFinite(restartCount) ? restartCount : null,
      startedAt: clip(startedAt, 60),
      finishedAt: clip(finishedAt, 60),
      image: clip(image, 200),
      imageDigest: clip(imageDigest, 200),
      events: events.slice(-10),
      eventsAvailable: eventsResult.ok,
    };
  }

  async function stats(nameInput) {
    ensureAvailable();
    const name = containerAllowed(nameInput, containers);
    const result = await runner.run('docker', ['stats', '--no-stream', '--no-trunc', '--format', '{{json .}}', name], {
      timeout: 8000, maxBuffer: 128 * 1024,
    });
    if (!result.ok) throw commandError(result, '读取容器资源');
    const line = String(result.stdout || '').split('\n').find((item) => item.trim());
    if (!line) throw new PanelError(502, '读取容器资源失败：stats 输出为空');
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new PanelError(502, '读取容器资源失败：stats 输出无法解析');
    }
    return {
      ok: true,
      name,
      cpuPercent: clip(parsed.CPUPerc ?? '', 40),
      memoryUsage: clip(parsed.MemUsage ?? '', 80),
      memoryPercent: clip(parsed.MemPerc ?? '', 40),
      netIO: clip(parsed.NetIO ?? '', 80),
      blockIO: clip(parsed.BlockIO ?? '', 80),
      pids: clip(parsed.PIDs ?? '', 40),
    };
  }

  async function port(nameInput) {
    ensureAvailable();
    const name = containerAllowed(nameInput, containers);
    const result = await runner.run('docker', ['port', name], { timeout: 5000, maxBuffer: 64 * 1024 });
    if (!result.ok) throw commandError(result, '读取容器端口映射');
    const mappings = [];
    for (const line of String(result.stdout || '').split('\n')) {
      const text = line.trim();
      if (!text) continue;
      const match = /^([^\s]+)\s+->\s+(.+)$/.exec(text);
      if (match) mappings.push({ containerPort: clip(redactSecrets(match[1]), 40), host: clip(redactSecrets(match[2]), 120) });
      else mappings.push({ containerPort: '', host: clip(redactSecrets(text), 120) });
      if (mappings.length >= 20) break;
    }
    return { ok: true, name, mappings };
  }

  // 权限自检：只读取套接字元数据与当前进程 gid，不打开 Docker 套接字、不执行修复命令。
  async function doctor() {
    const base = { supported: platform === 'linux', configured, socketPath };
    if (platform !== 'linux') return { ...base, supported: false, checked: false, ok: false, code: 'UNSUPPORTED', message: '仅 Linux 支持 Docker 权限自检' };
    let info;
    try {
      if (socketInfo) info = await socketInfo(socketPath);
      else {
        const statInfo = await stat(socketPath);
        info = { isSocket: typeof statInfo.isSocket === 'function' ? statInfo.isSocket() : false, gid: statInfo.gid, mode: statInfo.mode & 0o777 };
      }
    } catch (error) {
      return {
        ...base, checked: true, ok: false, code: 'SOCKET_MISSING',
        message: `未找到 Docker 套接字 ${socketPath}（${error.code || error.message}）`,
        advice: '请确认已安装并启动 Docker（systemctl status docker），或检查 PANEL_DOCKER_SOCK 配置。',
      };
    }
    const gid = Number(info?.gid) || 0;
    const mode = Number(info?.mode) || 0;
    const currentUid = typeof uid === 'function' ? uid() : (uid ?? (typeof process.getuid === 'function' ? process.getuid() : null));
    const currentGroups = typeof groups === 'function' ? groups() : (Array.isArray(groups) ? groups : (typeof process.getgroups === 'function' ? process.getgroups() : []));
    if (!info?.isSocket) {
      return { ...base, checked: true, ok: false, code: 'SOCKET_NOT_SOCKET', message: `${socketPath} 不是 Unix 套接字`, advice: '请检查 Docker 是否正常运行，或 PANEL_DOCKER_SOCK 是否指向正确套接字。' };
    }
    if (currentUid === 0 || currentGroups.includes(gid) || ((mode & 0o006) !== 0)) {
      return { ...base, checked: true, ok: true, message: `当前进程可访问 ${socketPath}（gid ${gid}，模式 ${mode.toString(8).padStart(3, '0')}）` };
    }
    if (info && currentGroups.length === 0) {
      return {
        ...base, checked: true, ok: false, code: 'GROUP_UNKNOWN',
        message: `无法确认当前进程的用户组，Docker 套接字 gid=${gid} 模式 ${mode.toString(8).padStart(3, '0')}`,
        advice: '请确认运行用户已加入 docker 组并重新登录/重启面板，或由管理员配置最小权限助手。',
      };
    }
    return {
      ...base, checked: true, ok: false, code: 'PERMISSION_DENIED',
      message: `当前进程无权访问 Docker 套接字 ${socketPath}（gid ${gid}，模式 ${mode.toString(8).padStart(3, '0')}，当前用户组 ${currentGroups.join(',') || '无'}）`,
      advice: `请由管理员执行 sudo usermod -aG docker <运行用户> 后重新登录并重启服务（属主/权限请按最小权限评估），或改用独立最小权限助手。面板不会自动执行 sudo。`,
    };
  }

  return { list, logs, action, inspect, stats, port, doctor };
}
