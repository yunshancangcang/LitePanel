import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { PanelError } from './errors.mjs';
import { isInside, isTrashId, normalizeTrashId } from './validate.mjs';

// 可恢复删除（回收站）：同文件系统目录内按条目保存被删除的文件/目录，保留 N 天可恢复；
// 拒绝符号链接、越界与超限内容；条目元数据包含原始路径、类型、大小、删除时间与到期时间。
const DAY_MS = 86_400_000;

function utcStamp(ms) {
  const d = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function mb(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function createTrash({
  dir, files, retentionDays = 7, maxBytes = 512 * 1024 * 1024, maxEntries = 200, now = Date.now, logger,
} = {}) {
  if (!dir) throw new Error('回收站缺少目录');
  if (!files) throw new Error('回收站缺少文件模块');
  const trashDir = path.resolve(dir);
  if (path.parse(trashDir).root === trashDir) throw new Error('回收站目录不能是磁盘根目录');
  const keepDays = Math.min(365, Math.max(1, Math.trunc(Number(retentionDays) || 7)));
  const capacityBytes = Math.max(1024 * 1024, Math.trunc(Number(maxBytes) || 512 * 1024 * 1024));
  const capacityEntries = Math.max(1, Math.trunc(Number(maxEntries) || 200));
  let queue = Promise.resolve();

  function serial(fn) {
    const task = queue.then(fn);
    queue = task.catch(() => {});
    return task;
  }

  function entryDirOf(id) {
    const abs = path.join(trashDir, id);
    if (!isInside(trashDir, abs) || abs === trashDir) throw new PanelError(400, '回收站条目路径无效');
    return abs;
  }

  async function ensureDir() {
    await mkdir(trashDir, { recursive: true, mode: 0o700 });
  }

  async function newId() {
    for (let i = 0; i < 5; i += 1) {
      const id = `tr-${utcStamp(now())}-${randomBytes(3).toString('hex')}`;
      const exists = await lstat(entryDirOf(id)).then(() => true, () => false);
      if (!exists) return id;
    }
    throw new PanelError(500, '无法生成唯一回收站条目编号');
  }

  async function readEntry(id) {
    const abs = entryDirOf(id);
    let meta;
    try {
      meta = JSON.parse(await readFile(path.join(abs, 'meta.json'), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) throw new PanelError(404, '回收站条目不存在或元数据损坏');
      throw error;
    }
    if (!meta || meta.id !== id || typeof meta.path !== 'string' || !meta.path) throw new PanelError(404, '回收站条目元数据无效');
    const dataDir = path.join(abs, 'data');
    const base = path.posix.basename(meta.path);
    return {
      id,
      abs,
      dataDir,
      base,
      dataAbs: path.join(dataDir, base),
      meta: {
        id: meta.id,
        path: meta.path,
        type: meta.type === 'dir' ? 'dir' : 'file',
        size: Number(meta.size) || 0,
        entries: Number(meta.entries) || 0,
        deletedAt: typeof meta.deletedAt === 'string' ? meta.deletedAt : '',
        expiresAt: typeof meta.expiresAt === 'string' ? meta.expiresAt : '',
      },
    };
  }

  async function listInner() {
    let names = [];
    try {
      names = await readdir(trashDir);
    } catch (error) {
      if (error.code === 'ENOENT') names = [];
      else throw error;
    }
    const items = [];
    let usedBytes = 0;
    for (const name of names) {
      if (!isTrashId(name)) continue;
      try {
        const entry = await readEntry(name);
        const contentAbs = entry.dataAbs;
        const info = await lstat(contentAbs).catch(() => null);
        if (!info) continue;
        const expiresMs = Date.parse(entry.meta.expiresAt);
        const current = now();
        const expired = Number.isFinite(expiresMs) ? current > expiresMs : false;
        const daysLeft = Number.isFinite(expiresMs) ? Math.max(0, Math.ceil((expiresMs - current) / DAY_MS)) : 0;
        const meta = entry.meta;
        if (meta.deletedAt && expiresMs) {
          // 兼容旧元数据缺失大小：以当前近似值展示
          if (!meta.size && info.isFile()) meta.size = Number(info.size) || 0;
        }
        items.push({ ...meta, expired, daysLeft });
        usedBytes += entry.meta.size;
      } catch { /* 损坏/不完整条目跳过 */ }
    }
    items.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)) || b.id.localeCompare(a.id));
    return {
      items,
      count: items.length,
      usedBytes,
      maxBytes: capacityBytes,
      maxEntries: capacityEntries,
      retentionDays: keepDays,
      dir: trashDir,
    };
  }

  async function pruneExpiredInner() {
    let names = [];
    try {
      names = await readdir(trashDir);
    } catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }
    let removed = 0;
    for (const name of names) {
      if (!isTrashId(name)) continue;
      try {
        const entry = await readEntry(name);
        const expiresMs = Date.parse(entry.meta.expiresAt);
        if (Number.isFinite(expiresMs) && now() > expiresMs) {
          await rm(entry.abs, { recursive: true, force: true });
          removed += 1;
        }
      } catch { /* 忽略损坏条目，不自动删除未知文件 */ }
    }
    return removed;
  }

  // 递归检查待删除内容：拒绝符号链接/特殊文件，并统计条目数与总大小。
  async function measure(abs, rel, counter) {
    const info = await lstat(abs);
    if (info.isSymbolicLink()) throw new PanelError(403, `目录内含符号链接，已拒绝移入回收站：${rel}`);
    if (info.isDirectory()) {
      counter.entries += 1;
      if (counter.entries > capacityEntries) throw new PanelError(413, `待删除内容条目数量超过回收站上限（${capacityEntries}）`);
      const dirents = await readdir(abs);
      for (const name of dirents) {
        await measure(path.join(abs, name), rel ? `${rel}/${name}` : name, counter);
      }
    } else if (info.isFile()) {
      counter.entries += 1;
      counter.bytes += Number(info.size) || 0;
      if (counter.entries > capacityEntries) throw new PanelError(413, `待删除内容条目数量超过回收站上限（${capacityEntries}）`);
      if (counter.bytes > capacityBytes) throw new PanelError(413, `待删除内容大小超过回收站上限（${mb(capacityBytes)}）`);
    } else {
      throw new PanelError(400, `不支持删除该类型文件：${rel}`);
    }
  }

  function moveToTrash(rel) {
    return serial(async () => {
      try {
        await ensureDir();
        await pruneExpiredInner();
        const source = await files.resolveExisting(rel);
        const counter = { entries: 0, bytes: 0 };
        if (source.type === 'dir') await measure(source.abs, source.rel, counter);
        else {
          counter.entries = 1;
          counter.bytes = source.size;
          if (counter.bytes > capacityBytes) throw new PanelError(413, `待删除内容大小超过回收站上限（${mb(capacityBytes)}）`);
        }
        const current = await listInner();
        if (current.count >= capacityEntries) {
          throw new PanelError(413, `回收站条目数量已达上限（${capacityEntries}），请先清空或永久删除部分条目`);
        }
        if (current.usedBytes + counter.bytes > capacityBytes) {
          throw new PanelError(413, `回收站容量不足（已用 ${mb(current.usedBytes)}，上限 ${mb(capacityBytes)}），请先清空或永久删除部分条目`);
        }
        const id = await newId();
        const entryAbs = entryDirOf(id);
        const dataDir = path.join(entryAbs, 'data');
        const base = path.posix.basename(source.rel);
        const dataAbs = path.join(dataDir, base);
        await mkdir(dataDir, { recursive: true, mode: 0o700 });
        let moved = false;
        try {
          try {
            await rename(source.abs, dataAbs);
          } catch (error) {
            if (error.code === 'EXDEV') {
              throw new PanelError(409, '回收站目录与受限文件目录不在同一文件系统，请把 PANEL_TRASH_DIR 配置为同一磁盘上的目录', { code: 'TRASH_CROSS_DEVICE' });
            }
            throw error;
          }
          moved = true;
          const deletedAt = now();
          const meta = {
            version: 1, id, path: source.rel, type: source.type,
            size: counter.bytes, entries: counter.entries,
            deletedAt: new Date(deletedAt).toISOString(),
            expiresAt: new Date(deletedAt + keepDays * DAY_MS).toISOString(),
          };
          await writeFile(path.join(entryAbs, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
          return {
            ok: true, id, path: source.rel, type: source.type, size: counter.bytes, entries: counter.entries,
            deletedAt: meta.deletedAt, expiresAt: meta.expiresAt,
            message: `已移入回收站：${source.rel}（保留 ${keepDays} 天，可恢复）`,
          };
        } catch (error) {
          if (moved) {
            // 尽力把源内容放回原处，避免元数据写入失败导致数据丢失
            try { await rename(dataAbs, source.abs); moved = false; } catch (rollbackError) {
              logger?.error?.('[trash] 回滚移动失败，内容保留在回收站条目中：', rollbackError.code || rollbackError.message);
            }
          }
          if (!moved) await rm(entryAbs, { recursive: true, force: true }).catch(() => {});
          throw error;
        }
      } catch (error) {
        if (error instanceof PanelError) throw error;
        if (error.code === 'EACCES' || error.code === 'EPERM') throw new PanelError(403, '没有权限移入回收站');
        throw new PanelError(500, `移入回收站失败（${error.code || error.message}）`);
      }
    });
  }

  function restore(idInput) {
    return serial(async () => {
      try {
        const id = normalizeTrashId(idInput);
        const entry = await readEntry(id);
        const info = await lstat(entry.dataAbs).catch(() => null);
        if (!info) throw new PanelError(404, '回收站条目内容缺失，无法恢复');
        if (info.isSymbolicLink()) throw new PanelError(403, '回收站条目为符号链接，已拒绝恢复');
        const target = await files.prepareNewTarget(entry.meta.path, '恢复');
        try {
          await rename(entry.dataAbs, target.abs);
        } catch (error) {
          if (error.code === 'EXDEV') throw new PanelError(409, '回收站目录与受限文件目录不在同一文件系统，无法恢复', { code: 'TRASH_CROSS_DEVICE' });
          throw error;
        }
        await rm(entry.abs, { recursive: true, force: true }).catch(() => {});
        return { ok: true, id, path: entry.meta.path, type: entry.meta.type, message: `已从回收站恢复：${entry.meta.path}` };
      } catch (error) {
        if (error instanceof PanelError) throw error;
        throw new PanelError(500, `恢复回收站条目失败（${error.code || error.message}）`);
      }
    });
  }

  function purge(idInput) {
    return serial(async () => {
      const id = normalizeTrashId(idInput);
      const entry = await readEntry(id);
      await rm(entry.abs, { recursive: true, force: true });
      return { ok: true, id, path: entry.meta.path, message: `已永久删除回收站条目：${entry.meta.path}` };
    });
  }

  function empty() {
    return serial(async () => {
      let names = [];
      try {
        names = await readdir(trashDir);
      } catch (error) {
        if (error.code === 'ENOENT') names = [];
        else throw error;
      }
      let removed = 0;
      for (const name of names) {
        if (!isTrashId(name)) continue;
        await rm(entryDirOf(name), { recursive: true, force: true });
        removed += 1;
      }
      return { ok: true, removed, message: removed ? `已清空回收站（永久删除 ${removed} 项）` : '回收站已经是空的' };
    });
  }

  function prune() {
    return serial(async () => {
      const removed = await pruneExpiredInner();
      return { ok: true, removed, message: removed ? `已清理 ${removed} 个过期回收站条目` : '没有过期的回收站条目' };
    });
  }

  async function init() {
    await ensureDir();
    return { dir: trashDir, retentionDays: keepDays, maxBytes: capacityBytes, maxEntries: capacityEntries };
  }

  return {
    init,
    list: () => serial(listInner),
    moveToTrash,
    restore,
    purge,
    empty,
    prune,
    flush: () => queue,
    info: () => ({ dir: trashDir, retentionDays: keepDays, maxBytes: capacityBytes, maxEntries: capacityEntries }),
  };
}
