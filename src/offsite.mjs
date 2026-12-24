import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { PanelError } from './errors.mjs';
import { normalizeBackupId } from './validate.mjs';

export function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function sha256File(file) {
  return await new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

// 异地备份：管理员预挂载的独立目录（由 PANEL_BACKUP_REMOTE_DIR 指定）。
// 上传只追加不覆盖，写入后回读校验大小与 SHA-256；本地与远端分别执行保留策略。
export function createOffsite({ remoteDir, now = Date.now, maxBytes = 256 * 1024 * 1024 } = {}) {
  if (!remoteDir) throw new Error('异地备份模块缺少目录');

  async function ensureDir() {
    try {
      const info = await lstat(remoteDir);
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('not-dir');
      await readdir(remoteDir);
    } catch (error) {
      throw new PanelError(503, `异地备份目录不可用（${error.code || error.message}），请检查挂载与权限`);
    }
  }

  async function writeAtomic(abs, data) {
    const temp = path.join(path.dirname(abs), `.tmp-${randomBytes(4).toString('hex')}`);
    try {
      await writeFile(temp, data, { mode: 0o600 });
      await rename(temp, abs);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  function archivePath(id) {
    return path.join(remoteDir, `${id}.tar.gz`);
  }

  function metaPath(id) {
    return path.join(remoteDir, `${id}.json`);
  }

  async function upload(metaInput, archive) {
    if (!metaInput || typeof metaInput.id !== 'string') throw new PanelError(400, '备份元数据无效');
    const id = normalizeBackupId(metaInput.id);
    if (!Buffer.isBuffer(archive) || !archive.length) throw new PanelError(400, '备份归档内容无效');
    if (archive.length > maxBytes) throw new PanelError(413, '备份归档超过异地上传大小上限');
    await ensureDir();
    const sha256 = sha256Buffer(archive);
    const archiveAbs = archivePath(id);
    const metaAbs = metaPath(id);
    const tempAbs = path.join(remoteDir, `.upload-${id}-${randomBytes(4).toString('hex')}.tmp`);
    try {
      await writeFile(tempAbs, archive, { mode: 0o600 });
      const info = await lstat(tempAbs);
      if (!info.isFile() || info.size !== archive.length) throw new Error('size-mismatch');
      if ((await sha256File(tempAbs)) !== sha256) throw new Error('hash-mismatch');
      await rename(tempAbs, archiveAbs);
      const remoteMeta = {
        ...metaInput,
        id,
        sha256,
        bytes: archive.length,
        remote: true,
        remoteSyncedAt: new Date(now()).toISOString(),
      };
      await writeAtomic(metaAbs, `${JSON.stringify(remoteMeta, null, 2)}\n`);
      return remoteMeta;
    } catch (error) {
      await unlink(tempAbs).catch(() => {});
      await unlink(archiveAbs).catch(() => {});
      await unlink(metaAbs).catch(() => {});
      if (error instanceof PanelError) throw error;
      throw new PanelError(502, `异地备份上传或校验失败（${error.code || error.message}），本地备份已保留`);
    }
  }

  async function verify(idInput) {
    const id = normalizeBackupId(idInput);
    await ensureDir();
    let meta;
    try {
      meta = JSON.parse(await readFile(metaPath(id), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') throw new PanelError(404, '异地副本不存在');
      throw new PanelError(500, '异地副本元数据损坏');
    }
    if (!meta || meta.id !== id || typeof meta.sha256 !== 'string') throw new PanelError(400, '异地副本元数据无效');
    let info;
    try {
      info = await lstat(archivePath(id));
    } catch (error) {
      if (error.code === 'ENOENT') throw new PanelError(404, '异地副本归档缺失');
      throw new PanelError(500, '异地副本归档不可读');
    }
    if (!info.isFile() || info.isSymbolicLink()) throw new PanelError(409, '异地副本归档不是普通文件');
    const actual = await sha256File(archivePath(id));
    if (info.size !== meta.bytes || actual !== meta.sha256) {
      throw new PanelError(502, '异地副本校验失败：大小或 SHA-256 不一致');
    }
    return { ok: true, id, bytes: info.size, sha256: actual };
  }

  async function list() {
    await ensureDir();
    let names;
    try {
      names = await readdir(remoteDir);
    } catch (error) {
      throw new PanelError(503, `无法读取异地备份目录（${error.code || error.message}）`);
    }
    const backups = [];
    for (const name of names) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      try {
        const parsed = JSON.parse(await readFile(path.join(remoteDir, name), 'utf8'));
        if (parsed && typeof parsed.id === 'string' && parsed.id === name.slice(0, -5) && parsed.remote === true) {
          normalizeBackupId(parsed.id);
          backups.push(parsed);
        }
      } catch {
        // 忽略不完整或损坏的远端元数据
      }
    }
    backups.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.id.localeCompare(a.id));
    return backups;
  }

  async function prune({ kind, source, retention }) {
    const keep = Math.max(1, Math.trunc(Number(retention) || 1));
    const all = await list();
    const matching = all.filter((item) => item.kind === kind && String(item.source ?? '') === String(source ?? ''));
    const removed = [];
    for (const item of matching.slice(keep)) {
      await unlink(archivePath(item.id)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      await unlink(metaPath(item.id)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      removed.push(item.id);
    }
    return { removed };
  }

  return { upload, verify, list, prune, ensureDir };
}
