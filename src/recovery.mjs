import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, statfs as fsStatfs, unlink, writeFile } from 'node:fs/promises';
import { PanelError } from './errors.mjs';
import { createTarGz, extractTarGz } from './tar.mjs';
import { isInside, normalizeRel, normalizeSnapshotId } from './validate.mjs';

// 恢复事务独立模块：恢复前快照、暂存校验、失败自动回退、快照一键回退；快照存放于备份目录 snapshots/ 下。
const SNAPSHOT_FORMAT = 1;

function stamp(date) {
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

// 总校验：按路径字典序拼接 "sha256  path\n" 后取 SHA-256，兼容旧归档（旧归档没有该字段）。
export function computeContentSha256(entries) {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const text = sorted.map((entry) => `${entry.sha256}  ${entry.path}\n`).join('');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function fsPanelError(error, action, { rolledBack = false } = {}) {
  if (error instanceof PanelError) {
    if (!rolledBack) return error;
    return new PanelError(error.status, `${error.message}；已自动回退到操作前状态`, { code: error.code, detail: error.detail });
  }
  const suffix = rolledBack ? '；已自动回退到操作前状态' : '';
  if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') return new PanelError(507, `${action}失败：磁盘空间不足${suffix}`);
  if (error?.code === 'EACCES' || error?.code === 'EPERM') return new PanelError(403, `${action}失败：没有权限${suffix}`);
  return new PanelError(500, `${action}失败（${error?.code || error?.message || '未知错误'}）${suffix}`);
}

export function createRecovery({ files, backupDir, maxBytes = 64 * 1024 * 1024, maxEntries = 5000, now = Date.now, statfsImpl = fsStatfs, hooks = {}, logger = console } = {}) {
  if (!files || !backupDir) throw new Error('恢复模块缺少依赖');
  const snapshotsDir = path.join(backupDir, 'snapshots');

  async function availableBytes(dir) {
    try {
      const info = await statfsImpl(dir);
      const blockSize = Number(info.bsize ?? info.frsize) || 0;
      const blocks = Number(info.bavail ?? info.bfree) || 0;
      const value = blockSize * blocks;
      return Number.isFinite(value) && value >= 0 ? value : null;
    } catch {
      return null;
    }
  }

  async function writeAtomic(abs, data) {
    const temp = `${abs}.tmp-${randomBytes(5).toString('hex')}`;
    try {
      await writeFile(temp, data, { mode: 0o600 });
      await rename(temp, abs);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  function snapshotDir(id) {
    return path.join(snapshotsDir, id);
  }

  async function newSnapshotId(date) {
    for (let i = 0; i < 6; i += 1) {
      const id = `rs-${stamp(date)}-${randomBytes(2).toString('hex')}`;
      const exists = await readFile(path.join(snapshotDir(id), 'snapshot.json'), 'utf8').then(() => true, () => false);
      if (!exists) return id;
    }
    throw new PanelError(500, '无法生成唯一快照编号');
  }

  async function saveSnapshotMeta(meta) {
    await mkdir(snapshotDir(meta.id), { recursive: true, mode: 0o700 });
    await writeAtomic(path.join(snapshotDir(meta.id), 'snapshot.json'), `${JSON.stringify(meta, null, 2)}\n`);
  }

  async function readSnapshotMeta(idInput) {
    const id = normalizeSnapshotId(idInput);
    try {
      const meta = JSON.parse(await readFile(path.join(snapshotDir(id), 'snapshot.json'), 'utf8'));
      if (!meta || meta.format !== SNAPSHOT_FORMAT || meta.id !== id || !Array.isArray(meta.entries)) throw new Error('bad');
      return meta;
    } catch (error) {
      if (error.code === 'ENOENT' || error.message === 'bad') throw new PanelError(404, '恢复前快照不存在或元数据损坏');
      throw new PanelError(500, '读取恢复前快照失败');
    }
  }

  async function createSnapshot({ reason = 'pre-restore', backupId = '', source = '', paths = [] } = {}) {
    const unique = [];
    for (const item of paths) {
      const norm = normalizeRel(item);
      if (!unique.includes(norm)) unique.push(norm);
    }
    if (!unique.length) throw new PanelError(400, '快照缺少目标文件');
    if (unique.length > maxEntries) throw new PanelError(413, `快照文件数量超过上限（${maxEntries}）`);
    const entries = [];
    const archiveEntries = [];
    let existingBytes = 0;
    for (const rel of unique) {
      const info = await files.inspect(rel);
      if (info.type === 'missing') {
        entries.push({ path: rel, existed: false, size: 0, sha256: '' });
      } else if (info.type === 'file') {
        const data = await readFile(info.abs);
        const digest = sha256Hex(data);
        existingBytes += data.length;
        if (existingBytes > maxBytes) throw new PanelError(413, '恢复前快照超过大小上限');
        entries.push({ path: rel, existed: true, size: data.length, sha256: digest });
        archiveEntries.push({ name: rel, data, mtime: info.mtime || now() });
      } else {
        throw new PanelError(409, `目标路径存在冲突，无法创建恢复前快照：${rel}`);
      }
    }
    if (archiveEntries.length) {
      const free = await availableBytes(backupDir);
      if (free !== null && free < existingBytes) throw new PanelError(507, '备份目录磁盘空间不足，无法创建恢复前快照');
    }
    const date = new Date(now());
    const id = await newSnapshotId(date);
    const meta = {
      format: SNAPSHOT_FORMAT, id, reason, backupId, source, createdAt: date.toISOString(),
      entries, files: archiveEntries.length, totalBytes: existingBytes,
      contentSha256: computeContentSha256(entries.filter((entry) => entry.existed)), createdDirs: [],
    };
    let archive;
    try {
      archive = createTarGz(archiveEntries, { maxBytes });
    } catch (error) {
      throw fsPanelError(error, '创建恢复前快照');
    }
    const dir = snapshotDir(id);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeAtomic(path.join(dir, 'files.tar.gz'), archive);
      await saveSnapshotMeta(meta);
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw error instanceof PanelError ? error : fsPanelError(error, '写入恢复前快照');
    }
    return meta;
  }

  async function loadVerifiedSnapshot(idInput) {
    const meta = await readSnapshotMeta(idInput);
    let archive;
    try {
      archive = await readFile(path.join(snapshotDir(meta.id), 'files.tar.gz'));
    } catch (error) {
      if (error.code === 'ENOENT') throw new PanelError(404, '恢复前快照归档缺失');
      throw new PanelError(500, '读取恢复前快照归档失败');
    }
    if (archive.length > maxBytes * 2 + 1024 * 1024) throw new PanelError(413, '恢复前快照归档超过大小上限');
    let extracted;
    try {
      extracted = extractTarGz(archive, { maxBytes, maxEntries });
    } catch (error) {
      if (error instanceof PanelError) throw new PanelError(400, `恢复前快照校验失败：${error.message}`);
      throw error;
    }
    const expected = meta.entries.filter((entry) => entry.existed);
    if (extracted.length !== expected.length) throw new PanelError(400, '恢复前快照校验失败：文件数量不一致');
    const filesMap = new Map();
    for (const entry of extracted) {
      if (filesMap.has(entry.name)) throw new PanelError(400, '恢复前快照校验失败：存在重复条目');
      filesMap.set(entry.name, entry.data);
    }
    let total = 0;
    for (const item of expected) {
      const data = filesMap.get(item.path);
      if (!data || data.length !== item.size || sha256Hex(data) !== item.sha256) {
        throw new PanelError(400, `恢复前快照校验失败：${item.path} 内容不匹配`);
      }
      total += data.length;
    }
    if (total !== meta.totalBytes || computeContentSha256(expected) !== meta.contentSha256) {
      throw new PanelError(400, '恢复前快照校验失败：总校验不一致');
    }
    return { meta, contents: filesMap };
  }

  async function cleanCreatedDirs(dirs) {
    const list = [...new Set((dirs || []).filter(Boolean))].sort((a, b) => b.length - a.length);
    for (const rel of list) {
      try {
        const info = await files.inspect(rel);
        if (info.type === 'dir') await files.remove(rel);
      } catch {
        // 目录中已有其他文件或已不存在时保持现状
      }
    }
  }

  async function applyCore({ actions, snapshotId = '', rollbackOnFailure = true, internal = false } = {}) {
    const activeHooks = internal ? {} : (hooks || {});
    const writes = [];
    const deletes = [];
    const seen = new Set();
    for (const action of actions) {
      const rel = normalizeRel(action.path);
      if (seen.has(rel)) throw new PanelError(400, `恢复计划包含重复目标：${rel}`);
      seen.add(rel);
      if (action.type === 'write') {
        if (!Buffer.isBuffer(action.data)) throw new PanelError(400, '恢复内容无效');
        const digest = action.sha256 || sha256Hex(action.data);
        writes.push({ path: rel, data: action.data, sha256: digest });
      } else if (action.type === 'delete') {
        deletes.push({ path: rel });
      } else {
        throw new PanelError(400, '恢复动作无效');
      }
    }
    const ordered = [...seen].sort();
    for (let i = 0; i + 1 < ordered.length; i += 1) {
      if (ordered[i + 1].startsWith(`${ordered[i]}/`)) throw new PanelError(409, `恢复目标互为父子路径，无法同时恢复为文件：${ordered[i]} 与 ${ordered[i + 1]}`);
    }

    for (const item of writes) {
      const info = await files.inspect(item.path);
      if (info.type !== 'file' && info.type !== 'missing') throw new PanelError(409, `恢复目标存在冲突（${info.type}）：${item.path}`);
    }
    const activeDeletes = [];
    for (const item of deletes) {
      const info = await files.inspect(item.path);
      if (info.type === 'missing') continue;
      if (info.type !== 'file') throw new PanelError(409, `回退目标不是普通文件，无法删除：${item.path}`);
      activeDeletes.push(item);
    }
    const writeBytes = writes.reduce((sum, item) => sum + item.data.length, 0);
    const free = await availableBytes(files.root);
    if (free !== null && free < writeBytes) throw new PanelError(507, '磁盘空间不足，恢复已取消，原文件未改动');

    const stageDir = path.join(files.root, `.litepanel-restore-${randomBytes(8).toString('hex')}`);
    let rolledBack = false;
    let failure = null;
    const createdDirs = [];
    try {
      if (writes.length) {
        await mkdir(stageDir, { mode: 0o700 });
        for (let i = 0; i < writes.length; i += 1) {
          const staged = path.join(stageDir, `${i}.staged`);
          await writeFile(staged, writes[i].data, { mode: 0o600 });
          const check = await readFile(staged);
          if (sha256Hex(check) !== writes[i].sha256) throw new PanelError(500, `暂存校验失败：${writes[i].path}`);
        }
        if (typeof activeHooks.afterStage === 'function') await activeHooks.afterStage({ stageDir, count: writes.length });
      }

      let totalActions = writes.length + activeDeletes.length;
      let step = 0;
      const committed = [];
      for (const item of writes) {
        step += 1;
        if (typeof activeHooks.beforeCommitFile === 'function') await activeHooks.beforeCommitFile({ index: step, total: totalActions, path: item.path, action: 'write' });
        const parts = item.path.split('/');
        parts.pop();
        let prefix = '';
        for (const part of parts) {
          prefix = prefix ? `${prefix}/${part}` : part;
          const info = await files.inspect(prefix);
          if (info.type !== 'missing' && info.type !== 'dir') throw new PanelError(409, `恢复目标的上级路径存在冲突：${prefix}`);
          if (info.type === 'missing' && !createdDirs.includes(prefix)) createdDirs.push(prefix);
        }
        const target = await files.prepareRestore(item.path);
        await rename(path.join(stageDir, `${writes.indexOf(item)}.staged`), target.abs);
        committed.push({ ...target, sha256: item.sha256 });
      }
      for (const item of activeDeletes) {
        step += 1;
        if (typeof activeHooks.beforeCommitFile === 'function') await activeHooks.beforeCommitFile({ index: step, total: totalActions, path: item.path, action: 'delete' });
        const info = await files.inspect(item.path);
        if (info.type === 'missing') continue;
        if (info.type !== 'file') throw new PanelError(409, `回退目标不是普通文件，无法删除：${item.path}`);
        await files.remove(item.path);
      }
      if (typeof activeHooks.afterCommit === 'function') await activeHooks.afterCommit({ count: committed.length + activeDeletes.length });

      for (const item of committed) {
        const data = await readFile(item.abs);
        if (sha256Hex(data) !== item.sha256) throw new PanelError(500, `恢复后校验失败：${item.path}`);
      }
      for (const item of activeDeletes) {
        const info = await files.inspect(item.path);
        if (info.type !== 'missing') throw new PanelError(500, `回退后目标仍存在：${item.path}`);
      }

      if (snapshotId && createdDirs.length) {
        try {
          const meta = await readSnapshotMeta(snapshotId);
          const merged = [...new Set([...(meta.createdDirs || []), ...createdDirs])];
          await saveSnapshotMeta({ ...meta, createdDirs: merged });
        } catch {
          // 记录失败不影响已完成的恢复；仅可能残留空目录
        }
      }
      return { writes: committed.length, deletes: activeDeletes.length, bytes: writeBytes, createdDirs };
    } catch (error) {
      failure = error;
      if (rollbackOnFailure && snapshotId) {
        try {
          const snapshot = await loadVerifiedSnapshot(snapshotId);
          const actionsBack = snapshot.meta.entries.map((entry) => (entry.existed
            ? { type: 'write', path: entry.path, data: snapshot.contents.get(entry.path), sha256: entry.sha256 }
            : { type: 'delete', path: entry.path }));
          await applyCore({ actions: actionsBack, snapshotId: '', rollbackOnFailure: false, internal: true });
          rolledBack = true;
        } catch (rollbackError) {
          logger.error?.('[recovery] 自动回退失败：', rollbackError.message);
        }
      }
      await cleanCreatedDirs(createdDirs);
    } finally {
      if (writes.length) await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    }
    throw fsPanelError(failure || new Error('恢复失败'), '恢复文件', { rolledBack });
  }

  async function rollbackSnapshot(idInput) {
    const original = await loadVerifiedSnapshot(idInput);
    const paths = original.meta.entries.map((entry) => entry.path);
    const safety = await createSnapshot({
      reason: 'pre-rollback', backupId: original.meta.backupId || '', source: original.meta.source || '', paths,
    });
    const actions = original.meta.entries.map((entry) => (entry.existed
      ? { type: 'write', path: entry.path, data: original.contents.get(entry.path), sha256: entry.sha256 }
      : { type: 'delete', path: entry.path }));
    await applyCore({ actions, snapshotId: safety.id, rollbackOnFailure: true });
    await cleanCreatedDirs(original.meta.createdDirs);
    const restored = original.meta.entries.filter((entry) => entry.existed).length;
    const removed = original.meta.entries.filter((entry) => !entry.existed).length;
    return {
      ok: true, snapshotId: original.meta.id, restored, removed, safetySnapshotId: safety.id,
      message: `已回退到快照 ${original.meta.id}（恢复 ${restored} 个文件，移除 ${removed} 个新增文件；当前状态已保存为安全快照 ${safety.id}）`,
    };
  }

  async function listSnapshots() {
    let names;
    try {
      names = await readdir(snapshotsDir);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const snapshots = [];
    for (const name of names) {
      if (!/^rs-[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/.test(name)) continue;
      try {
        const meta = await readSnapshotMeta(name);
        snapshots.push(meta);
      } catch {
        // 忽略不完整快照
      }
    }
    snapshots.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.id.localeCompare(a.id));
    return snapshots;
  }

  return { createSnapshot, listSnapshots, getSnapshot: readSnapshotMeta, loadVerifiedSnapshot, rollbackSnapshot, applyCore, freeBytes: () => availableBytes(files.root) };
}
