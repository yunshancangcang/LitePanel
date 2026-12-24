import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { PanelError } from './errors.mjs';
import { failureSummary, redactSecrets, tailText } from './runner.mjs';
import { composeProjectAllowed, isInside, normalizeLines } from './validate.mjs';

const COMPOSE_NAMES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
const ACTIONS = {
  up: { args: ['up', '-d', '--no-build'], timeout: 60_000, label: '启动' },
  pull: { args: ['pull'], timeout: 120_000, label: '拉取镜像' },
  stop: { args: ['stop'], timeout: 60_000, label: '停止' },
  restart: { args: ['restart'], timeout: 60_000, label: '重启' },
};
const SNAPSHOT_RE = /^cs-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;

function clip(value, max = 200) {
  return String(value ?? '').slice(0, max);
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function mapError(result, label) {
  if (result.missing) return new PanelError(503, `${label}失败：未找到 docker 命令`);
  if (result.timedOut) return new PanelError(504, `${label}超时，请稍后查看 Compose 状态`);
  return new PanelError(502, `${label}失败`, { detail: failureSummary(result) });
}

function extractComposeServices(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return [];
  let rows;
  try {
    const parsed = JSON.parse(text);
    rows = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    rows = [];
    for (const line of text.split('\n')) {
      const token = line.trim();
      if (!token) continue;
      try {
        rows.push(JSON.parse(token));
      } catch {
        // 保留原始文本由调用方展示
        return null;
      }
    }
  }
  return rows.slice(0, 50).map((row) => ({
    name: clip(row.Name ?? row.name ?? '', 100),
    service: clip(row.Service ?? row.service ?? '', 100),
    state: clip(row.State ?? row.state ?? '', 40),
    health: clip(row.Health ?? row.health ?? '', 40),
    exitCode: Number.isFinite(Number(row.ExitCode ?? row.exitCode)) ? Number(row.ExitCode ?? row.exitCode) : null,
    image: clip(row.Image ?? row.image ?? '', 160),
  }));
}

// 受控 Compose 项目级管理：只操作 PANEL_COMPOSE_PROJECTS 预配目录，固定子命令、显式 -f、拒绝符号链接与 build/include/extends。
export function createCompose({
  projects = [], runner, snapshotDir, platform = process.platform, now = Date.now, keepSnapshots = 5,
} = {}) {
  if (!runner) throw new Error('Compose 模块缺少命令执行器');
  if (!snapshotDir) throw new Error('Compose 模块缺少快照目录');
  const byName = new Map(projects.map((project) => [project.name, project]));

  function projectOf(nameInput) {
    const name = composeProjectAllowed(nameInput, projects);
    const project = byName.get(name);
    if (!project) throw new PanelError(400, 'Compose 项目不在白名单中');
    return project;
  }

  async function safeLstat(abs) {
    try {
      return await lstat(abs);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function inspectProject(nameInput) {
    const project = projectOf(nameInput);
    let rootInfo;
    try {
      rootInfo = await lstat(project.dir);
    } catch (error) {
      if (error.code === 'ENOENT') return { project, valid: false, error: '项目目录不存在' };
      return { project, valid: false, error: `无法读取项目目录（${error.code || error.message}）` };
    }
    if (rootInfo.isSymbolicLink()) return { project, valid: false, error: '项目目录不能是符号链接' };
    if (!rootInfo.isDirectory()) return { project, valid: false, error: '项目路径不是目录' };
    let rootReal;
    try {
      rootReal = await realpath(project.dir);
    } catch (error) {
      return { project, valid: false, error: `无法解析项目目录（${error.code || error.message}）` };
    }
    const dirResolved = path.resolve(project.dir);
    const samePath = (left, right) => (left === right) || (process.platform === 'win32' && left.toLowerCase() === right.toLowerCase());
    if (!samePath(rootReal, dirResolved)) {
      return { project, valid: false, error: '项目目录包含符号链接或路径不一致' };
    }
    let chosen = null;
    for (const fileName of COMPOSE_NAMES) {
      const abs = path.join(rootReal, fileName);
      if (!isInside(rootReal, abs)) return { project, valid: false, error: 'Compose 文件超出允许目录' };
      const info = await safeLstat(abs);
      if (!info) continue;
      if (info.isSymbolicLink()) return { project, valid: false, error: `Compose 文件不能是符号链接：${fileName}` };
      if (!info.isFile()) return { project, valid: false, error: `Compose 文件不是普通文件：${fileName}` };
      const real = await realpath(abs);
      if (!samePath(real, abs)) {
        return { project, valid: false, error: `Compose 文件路径含符号链接：${fileName}` };
      }
      chosen = { abs, fileName };
      break;
    }
    if (!chosen) return { project, valid: false, error: '未找到 compose.yaml/docker-compose.yml' };
    let text;
    try {
      text = await readFile(chosen.abs, 'utf8');
    } catch (error) {
      return { project, valid: false, error: `读取 Compose 文件失败（${error.code || error.message}）` };
    }
    if (text.length > 512 * 1024) return { project, valid: false, error: 'Compose 文件超过 512KB 上限' };
    if (/^\s*(build|include|extends)\s*:/m.test(text)) {
      return { project, valid: false, error: '受控 Compose 拒绝 build/include/extends，仅支持预构建镜像与服务级固定操作' };
    }
    return { project, valid: true, dir: rootReal, composeFile: chosen.abs, composeName: chosen.fileName, text };
  }

  async function requireProject(nameInput) {
    const inspected = await inspectProject(nameInput);
    if (!inspected.valid) throw new PanelError(422, `Compose 项目不可用：${inspected.error}`);
    return inspected;
  }

  function baseArgs(inspected) {
    return ['compose', '--project-name', inspected.project.name, '--project-directory', inspected.dir, '-f', inspected.composeFile];
  }

  async function run(inspected, args, { timeout = 30_000, maxBuffer = 512 * 1024, label = 'Compose 操作' } = {}) {
    const result = await runner.run('docker', [...baseArgs(inspected), ...args], { timeout, maxBuffer });
    if (!result.ok) throw mapError(result, label);
    return result;
  }

  async function ps(nameInput) {
    if (platform !== 'linux') throw new PanelError(501, '当前系统不支持 Compose 管理');
    const inspected = await requireProject(nameInput);
    const result = await run(inspected, ['ps', '--format', 'json'], { timeout: 15_000, maxBuffer: 256 * 1024, label: '读取 Compose 服务状态' });
    const services = extractComposeServices(result.stdout);
    if (!services) {
      return { ok: true, name: inspected.project.name, services: [], text: tailText(redactSecrets(result.stdout).trimEnd(), 16 * 1024) };
    }
    return { ok: true, name: inspected.project.name, services };
  }

  async function logs(nameInput, linesInput) {
    if (platform !== 'linux') throw new PanelError(501, '当前系统不支持 Compose 管理');
    const inspected = await requireProject(nameInput);
    const lines = normalizeLines(linesInput, { min: 10, max: 500, fallback: 100 });
    const result = await run(inspected, ['logs', '--no-color', '--tail', String(lines)], {
      timeout: 10_000, maxBuffer: 1024 * 1024, label: '读取 Compose 日志',
    });
    const combined = [result.stdout, result.stderr].filter((part) => part && part.trim()).join('\n');
    return { name: inspected.project.name, lines, text: tailText(redactSecrets(combined).trimEnd(), 64 * 1024) };
  }

  async function action(nameInput, act) {
    if (platform !== 'linux') throw new PanelError(501, '当前系统不支持 Compose 管理');
    const spec = ACTIONS[act];
    if (!spec) throw new PanelError(400, '仅支持 up、pull、stop、restart');
    const inspected = await requireProject(nameInput);
    const result = await run(inspected, spec.args, { timeout: spec.timeout, maxBuffer: 512 * 1024, label: `${spec.label} Compose 项目` });
    const output = [result.stdout, result.stderr].map((part) => redactSecrets(String(part || '')).trim()).filter(Boolean).join(' ').slice(0, 180);
    return { ok: true, name: inspected.project.name, action: act, message: `${spec.label}命令已完成${output ? `：${output}` : ''}` };
  }

  function snapshotRoot(name) {
    return path.join(snapshotDir, name);
  }

  async function listSnapshots(name) {
    const root = snapshotRoot(name);
    let files;
    try {
      files = await readdir(root);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const items = [];
    for (const fileName of files.filter((item) => item.endsWith('.json') && SNAPSHOT_RE.test(item.slice(0, -'.json'.length))).sort().reverse().slice(0, keepSnapshots)) {
      try {
        const data = JSON.parse(await readFile(path.join(root, fileName), 'utf8'));
        items.push({ id: data.id, at: data.at, composeSha256: data.composeSha256, images: data.images || [], source: data.source || '' });
      } catch {
        // 忽略损坏的快照记录，不阻止新操作
      }
    }
    return items;
  }

  async function pruneSnapshots(name) {
    const root = snapshotRoot(name);
    const files = await readdir(root).catch(() => []);
    const archives = files.filter((item) => /^cs-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}\.(json|compose)$/.test(item)).sort();
    const ids = [...new Set(archives.map((item) => item.replace(/\.(json|compose)$/, '')))];
    for (const id of ids.slice(0, Math.max(0, ids.length - keepSnapshots))) {
      await unlink(path.join(root, `${id}.json`)).catch(() => {});
      await unlink(path.join(root, `${id}.compose`)).catch(() => {});
    }
  }

  async function readCurrentImages(inspected) {
    const idsResult = await runner.run('docker', [...baseArgs(inspected), 'ps', '-q'], { timeout: 15_000, maxBuffer: 64 * 1024 });
    if (!idsResult.ok) return [];
    const ids = String(idsResult.stdout || '').split('\n').map((item) => item.trim()).filter((item) => /^[A-Za-z0-9]{6,64}$/.test(item)).slice(0, 50);
    if (!ids.length) return [];
    const inspectResult = await runner.run('docker', ['inspect', '--format', '{{.Id}}|{{.Image}}|{{.Config.Image}}|{{.Name}}', ...ids], { timeout: 15_000, maxBuffer: 256 * 1024 });
    if (!inspectResult.ok) return [];
    const images = [];
    for (const line of String(inspectResult.stdout || '').split('\n')) {
      const text = line.trim();
      if (!text) continue;
      const [containerId = '', imageDigest = '', imageRef = '', name = ''] = text.split('|');
      images.push({ containerId: clip(containerId, 80), imageDigest: clip(imageDigest, 120), imageRef: clip(imageRef, 200), name: clip(name, 100) });
      if (images.length >= 50) break;
    }
    return images;
  }

  async function createSnapshot(inspected, source) {
    // cs-YYYYMMDD-HHMMSS-xxxxxx
    let normalizedId;
    let date;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      date = new Date(now());
      const pad = (value) => String(value).padStart(2, '0');
      normalizedId = `cs-${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}-${randomBytes(3).toString('hex')}`;
      if (!(await safeLstat(path.join(snapshotRoot(inspected.project.name), `${normalizedId}.json`)))) break;
    }
    const root = snapshotRoot(inspected.project.name);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const composeBuffer = Buffer.from(inspected.text, 'utf8');
    const images = await readCurrentImages(inspected);
    const meta = {
      id: normalizedId,
      project: inspected.project.name,
      at: new Date(now()).toISOString(),
      source,
      composeName: inspected.composeName,
      composeSha256: sha256(composeBuffer),
      images,
    };
    await writeFile(path.join(root, `${normalizedId}.compose`), composeBuffer, { mode: 0o600 });
    await writeFile(path.join(root, `${normalizedId}.json`), `${JSON.stringify(meta)}\n`, { encoding: 'utf8', mode: 0o600 });
    await pruneSnapshots(inspected.project.name);
    return meta;
  }

  async function latestSnapshot(inspected, snapshotIdInput = '') {
    const root = snapshotRoot(inspected.project.name);
    let id = snapshotIdInput;
    if (id) {
      if (typeof id !== 'string' || !SNAPSHOT_RE.test(id)) throw new PanelError(400, 'Compose 快照编号无效');
    } else {
      const snapshots = await listSnapshots(inspected.project.name);
      if (!snapshots.length) throw new PanelError(404, '没有可回滚的 Compose 快照');
      id = snapshots[0].id;
    }
    let meta;
    try {
      meta = JSON.parse(await readFile(path.join(root, `${id}.json`), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') throw new PanelError(404, 'Compose 快照不存在');
      throw new PanelError(500, 'Compose 快照损坏');
    }
    if (meta.project !== inspected.project.name || !Array.isArray(meta.images)) throw new PanelError(422, 'Compose 快照与项目不匹配');
    return meta;
  }

  async function applySnapshotImages(images) {
    const notes = [];
    for (const item of images) {
      if (!item.imageDigest || !item.imageRef) continue;
      if (!/^sha256:[0-9a-f]{64}$/.test(item.imageDigest) || !/^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,199}$/.test(item.imageRef)) continue;
      const tagged = await runner.run('docker', ['tag', item.imageDigest, item.imageRef], { timeout: 10_000, maxBuffer: 64 * 1024 });
      if (!tagged.ok) notes.push(`还原镜像标签失败：${item.imageRef}`);
    }
    return notes;
  }

  async function rollbackWithSnapshot(inspected, meta) {
    const notes = await applySnapshotImages(meta.images);
    // 配置快照恢复：仅在校验后的同一 compose 文件路径上原子写回，且拒绝符号链接
    const root = snapshotRoot(inspected.project.name);
    const composeSnapshot = await readFile(path.join(root, `${meta.id}.compose`));
    const currentInfo = await safeLstat(inspected.composeFile);
    if (!currentInfo || currentInfo.isSymbolicLink() || !currentInfo.isFile()) {
      return { ok: false, notes: [...notes, 'Compose 文件已变化或不可写，未覆盖配置'], snapshotId: meta.id };
    }
    const temp = `${inspected.composeFile}.lp-rollback-${randomBytes(4).toString('hex')}`;
    await writeFile(temp, composeSnapshot, { mode: 0o644 });
    await rename(temp, inspected.composeFile).catch(async (error) => {
      await unlink(temp).catch(() => {});
      throw new PanelError(500, `恢复 Compose 配置快照失败（${error.code || error.message}）`);
    });
    const refreshed = await requireProject(inspected.project.name);
    const up = await runner.run('docker', [...baseArgs(refreshed), 'up', '-d', '--no-build', '--force-recreate'], { timeout: 60_000, maxBuffer: 512 * 1024 });
    if (!up.ok) return { ok: false, notes: [...notes, failureSummary(up, 200)], snapshotId: meta.id };
    return { ok: true, notes, snapshotId: meta.id };
  }

  async function update(nameInput) {
    if (platform !== 'linux') throw new PanelError(501, '当前系统不支持 Compose 管理');
    const inspected = await requireProject(nameInput);
    const snapshot = await createSnapshot(inspected, 'update');
    let pulled = false;
    let upAttempted = false;
    try {
      const pull = await runner.run('docker', [...baseArgs(inspected), 'pull'], { timeout: 120_000, maxBuffer: 512 * 1024 });
      if (!pull.ok) throw mapError(pull, '拉取 Compose 镜像');
      pulled = true;
      upAttempted = true;
      const up = await runner.run('docker', [...baseArgs(inspected), 'up', '-d', '--no-build'], { timeout: 60_000, maxBuffer: 512 * 1024 });
      if (!up.ok) throw mapError(up, '重建 Compose 项目');
      const status = await runner.run('docker', [...baseArgs(inspected), 'ps', '--format', 'json'], { timeout: 15_000, maxBuffer: 256 * 1024 });
      const services = status.ok ? extractComposeServices(status.stdout) : null;
      if (!status.ok || !services || (services.length && services.some((item) => {
        const state = String(item.state || '').toLowerCase();
        const health = String(item.health || '').toLowerCase();
        return (state && !['running', 'up'].includes(state)) || health === 'unhealthy' || (item.exitCode !== null && item.exitCode !== 0);
      }))) {
        throw new PanelError(502, 'Compose 更新后健康检查未通过');
      }
      return {
        ok: true, name: inspected.project.name, action: 'update', snapshotId: snapshot.id, services,
        message: `Compose 项目 ${inspected.project.name} 已拉取并更新（快照 ${snapshot.id}，服务 ${services.length} 个通过检查）`,
      };
    } catch (error) {
      const rolled = await rollbackWithSnapshot(inspected, snapshot).catch((rollbackError) => ({ ok: false, notes: [rollbackError.message] }));
      const suffix = rolled.ok
        ? `已自动回滚到更新前镜像与配置（快照 ${snapshot.id}）`
        : `自动回滚未完全成功：${rolled.notes.join('；') || '未知错误'}`;
      const status = error instanceof PanelError ? error.status : 502;
      throw new PanelError(status, `${error.message || 'Compose 更新失败'}；${suffix}`, { code: 'COMPOSE_ROLLED_BACK', detail: error.detail });
    }
  }

  async function rollback(nameInput) {
    if (platform !== 'linux') throw new PanelError(501, '当前系统不支持 Compose 管理');
    const inspected = await requireProject(nameInput);
    const meta = await latestSnapshot(inspected);
    const rolled = await rollbackWithSnapshot(inspected, meta);
    if (!rolled.ok) throw new PanelError(502, 'Compose 回滚失败', { detail: rolled.notes.join('；').slice(0, 500), code: 'COMPOSE_ROLLBACK_FAILED' });
    return { ok: true, name: inspected.project.name, action: 'rollback', snapshotId: meta.id, message: `Compose 项目 ${inspected.project.name} 已回滚到快照 ${meta.id} 的配置与镜像标签` };
  }

  async function list() {
    const items = [];
    for (const project of projects) {
      let inspected;
      try {
        inspected = await inspectProject(project.name);
      } catch (error) {
        items.push({ name: project.name, dir: project.dir, valid: false, error: error.message, snapshots: [] });
        continue;
      }
      const snapshots = await listSnapshots(project.name).catch(() => []);
      items.push({
        name: project.name,
        dir: project.dir,
        valid: inspected.valid,
        error: inspected.valid ? '' : inspected.error,
        composeFile: inspected.valid ? inspected.composeName : '',
        snapshots,
      });
    }
    return { supported: platform === 'linux', configured: projects.length > 0, projects: items };
  }

  return { list, ps, logs, action, update, rollback, inspectProject, listSnapshots };
}
