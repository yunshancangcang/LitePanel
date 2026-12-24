import path from 'node:path';
import { constants as fsConstants } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { copyFile, lstat, mkdir as mkdirFs, open, readdir, readFile, realpath, rename, rm, rmdir, unlink } from 'node:fs/promises';
import { PanelError } from './errors.mjs';
import { isInside, normalizeName, normalizeRel } from './validate.mjs';

function fsError(error, action) {
  if (error instanceof PanelError) return error;
  if (error.code === 'EACCES' || error.code === 'EPERM') return new PanelError(403, `没有权限${action}（请检查运行用户对目录的权限）`);
  if (error.code === 'ENOENT') return new PanelError(404, `目标不存在，无法${action}`);
  if (error.code === 'ENOSPC') return new PanelError(507, `磁盘空间不足，无法${action}`);
  if (error.code === 'EROFS') return new PanelError(403, `只读文件系统，无法${action}`);
  if (error.code === 'EEXIST') return new PanelError(409, '目标已存在');
  if (error.code === 'ENOTEMPTY') return new PanelError(409, '目录非空，仅支持删除空目录');
  return new PanelError(500, `${action}失败（${error.code || error.message}）`);
}

function isBinaryBuffer(buffer) {
  if (buffer.includes(0)) return true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return false;
  } catch {
    return true;
  }
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

// 受限目录文件模块：所有操作先规范化相对路径，再逐级 lstat 拒绝符号链接，写入使用同目录临时文件原子替换。
export async function createFiles({
  root, maxUploadBytes, maxReadBytes = 512 * 1024, maxEditBytes = 1024 * 1024, maxListEntries = 2000,
  maxCopyBytes = 256 * 1024 * 1024, maxCopyEntries = 2000, maxZipBytes = 512 * 1024 * 1024, maxZipEntries = 2000,
} = {}) {
  if (!root) throw new Error('文件模块缺少根目录');
  const rootReal = await realpath(root);

  async function lstatOrNull(abs) {
    try {
      return await lstat(abs);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  // 逐级检查 root 到 rel 的每个路径片段：任何符号链接立即拒绝。
  async function checkChain(rel) {
    const norm = normalizeRel(rel, { allowEmpty: true });
    if (!norm) {
      const stat = await lstat(rootReal);
      return { rel: '', abs: rootReal, exists: true, stat };
    }
    const segments = norm.split('/');
    let current = rootReal;
    for (let i = 0; i < segments.length; i += 1) {
      current = path.join(current, segments[i]);
      if (!isInside(rootReal, current) || current === rootReal) throw new PanelError(400, '路径超出受限目录');
      const stat = await lstatOrNull(current);
      if (!stat) return { rel: norm, abs: path.join(rootReal, ...segments), exists: false, stat: null };
      if (stat.isSymbolicLink()) throw new PanelError(403, '不允许访问符号链接');
      if (i < segments.length - 1 && !stat.isDirectory()) throw new PanelError(404, '路径中的上级不是目录');
      if (i === segments.length - 1) return { rel: norm, abs: current, exists: true, stat };
    }
    return { rel: norm, abs: current, exists: true, stat: await lstat(current) };
  }

  // 解析待写入目标：上级目录必须存在且不是符号链接；目标若存在不能是符号链接或特殊文件。
  async function resolveTarget(rel) {
    const norm = normalizeRel(rel);
    const parts = norm.split('/');
    const name = parts.pop();
    const parentRel = parts.join('/');
    const parent = await checkChain(parentRel);
    if (!parent.exists) throw new PanelError(404, '上级目录不存在');
    if (parent.stat.isSymbolicLink() || !parent.stat.isDirectory()) throw new PanelError(400, '上级路径不是目录');
    const abs = path.join(parent.abs, name);
    if (!isInside(parent.abs, abs) || abs === rootReal) throw new PanelError(400, '路径超出受限目录');
    const existing = await lstatOrNull(abs);
    if (existing?.isSymbolicLink()) throw new PanelError(403, '目标为符号链接，已拒绝操作');
    return { norm, abs, name, parent, existing };
  }

  function entryFromStat(rel, name, stat) {
    let type = 'other';
    if (stat.isSymbolicLink()) type = 'link';
    else if (stat.isDirectory()) type = 'dir';
    else if (stat.isFile()) type = 'file';
    return {
      name,
      path: rel ? `${rel}/${name}` : name,
      type,
      size: stat.isFile() ? Number(stat.size) : 0,
      mtime: Math.round(stat.mtimeMs),
    };
  }

  async function list(rel = '') {
    try {
      const target = await checkChain(rel);
      if (!target.exists) throw new PanelError(404, '目录不存在');
      if (!target.stat.isDirectory()) throw new PanelError(400, '目标不是目录');
      const dirents = await readdir(target.abs, { withFileTypes: true });
      const sorted = dirents.slice().sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
      const truncated = sorted.length > maxListEntries;
      const entries = [];
      for (const dirent of sorted.slice(0, maxListEntries)) {
        const abs = path.join(target.abs, dirent.name);
        let stat;
        try {
          stat = await lstat(abs);
        } catch (error) {
          if (error.code === 'ENOENT') continue; // 列表读取期间被删除
          throw error;
        }
        entries.push(entryFromStat(target.rel, dirent.name, stat));
      }
      const order = { dir: 0, file: 1, link: 2, other: 3 };
      entries.sort((a, b) => (order[a.type] - order[b.type]) || a.name.localeCompare(b.name, 'zh-CN'));
      const parent = target.rel ? target.rel.split('/').slice(0, -1).join('/') : null;
      return { path: target.rel, parent, entries, truncated, total: sorted.length };
    } catch (error) {
      throw fsError(error, '读取目录');
    }
  }

  async function readText(rel) {
    try {
      const target = await checkChain(rel);
      if (!target.rel) throw new PanelError(400, '不能读取根目录');
      if (!target.exists) throw new PanelError(404, '文件不存在');
      if (!target.stat.isFile()) throw new PanelError(400, '只能读取普通文件');
      const size = Number(target.stat.size);
      const base = { path: target.rel, size, mtime: Math.round(target.stat.mtimeMs) };
      if (size > maxReadBytes) {
        return { ...base, tooLarge: true, binary: false, sha256: null, content: '' };
      }
      const buffer = await readFile(target.abs);
      const binary = isBinaryBuffer(buffer);
      return {
        ...base,
        tooLarge: false,
        binary,
        sha256: sha256(buffer),
        content: binary ? '' : buffer.toString('utf8'),
      };
    } catch (error) {
      throw fsError(error, '读取文件');
    }
  }

  async function fileForDownload(rel) {
    try {
      const target = await checkChain(rel);
      if (!target.rel) throw new PanelError(400, '不能下载目录');
      if (!target.exists) throw new PanelError(404, '文件不存在');
      if (!target.stat.isFile()) throw new PanelError(400, '只能下载普通文件');
      return { abs: target.abs, name: path.basename(target.abs), size: Number(target.stat.size), mtime: Math.round(target.stat.mtimeMs) };
    } catch (error) {
      throw fsError(error, '下载文件');
    }
  }

  async function writeAtomic(abs, name, buffer, mode = 0o644) {
    const temp = path.join(path.dirname(abs), `.${name}.tmp-${randomBytes(6).toString('hex')}`);
    let handle;
    try {
      handle = await open(temp, 'wx', mode);
      await handle.writeFile(buffer);
      await handle.close();
      handle = null;
      await rename(temp, abs);
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  async function mkdir(rel) {
    try {
      const { norm, abs, existing } = await resolveTarget(rel);
      if (existing) throw new PanelError(409, '目标已存在');
      await mkdirFs(abs, { mode: 0o755 });
      return { path: norm, type: 'dir' };
    } catch (error) {
      throw fsError(error, '创建文件夹');
    }
  }

  async function writeText(rel, content, { expectedSha256, mustNotExist = false } = {}) {
    try {
      if (typeof content !== 'string') throw new PanelError(400, '文件内容必须是文本');
      const buffer = Buffer.from(content, 'utf8');
      if (buffer.length > maxEditBytes) throw new PanelError(413, `文件内容超过在线编辑上限（${Math.floor(maxEditBytes / 1024)} KB），请使用上传或下载`);
      const { norm, abs, name, existing } = await resolveTarget(rel);
      if (existing && mustNotExist) throw new PanelError(409, `目标已存在，未覆盖：${norm}`);
      if (existing) {
        if (!existing.isFile()) throw new PanelError(409, '目标已存在且不是普通文件');
        if (expectedSha256 !== undefined && expectedSha256 !== null) {
          const current = await readFile(abs);
          if (sha256(current) !== String(expectedSha256)) {
            throw new PanelError(409, '文件内容已被修改，请重新加载后再保存', { code: 'CONFLICT' });
          }
        }
      }
      const mode = existing ? (existing.mode & 0o777) || 0o644 : 0o644;
      await writeAtomic(abs, name, buffer, mode);
      return { path: norm, created: !existing, size: buffer.length, sha256: sha256(buffer) };
    } catch (error) {
      throw fsError(error, '保存文件');
    }
  }

  // 仅新建文件：目标已存在时返回 409，不覆盖已有内容（模板应用使用）。
  async function writeNew(rel, content) {
    try {
      if (typeof content !== 'string') throw new PanelError(400, '文件内容必须是文本');
      const buffer = Buffer.from(content, 'utf8');
      if (buffer.length > maxEditBytes) throw new PanelError(413, '模板生成内容超过大小上限');
      const { norm, abs, name, existing } = await resolveTarget(rel);
      if (existing) throw new PanelError(409, `目标已存在，未覆盖：${norm}`);
      await writeAtomic(abs, name, buffer, 0o644);
      return { path: norm, size: buffer.length, sha256: sha256(buffer) };
    } catch (error) {
      throw fsError(error, '创建文件');
    }
  }

  async function writeUpload(dirRel, fileName, buffer) {
    try {
      if (!Buffer.isBuffer(buffer)) throw new PanelError(400, '上传内容无效');
      if (buffer.length > maxUploadBytes) throw new PanelError(413, `文件超过上传上限（${Math.floor(maxUploadBytes / 1024 / 1024)} MB）`);
      const dirNorm = normalizeRel(dirRel ?? '', { allowEmpty: true });
      const dirInfo = await checkChain(dirNorm);
      if (!dirInfo.exists) throw new PanelError(404, '上传目录不存在');
      if (!dirInfo.stat.isDirectory()) throw new PanelError(400, '上传目标不是目录');
      const name = normalizeName(fileName);
      const abs = path.join(dirInfo.abs, name);
      if (!isInside(dirInfo.abs, abs) || abs === dirInfo.abs) throw new PanelError(400, '文件名无效');
      const existing = await lstatOrNull(abs);
      if (existing?.isSymbolicLink()) throw new PanelError(403, '目标为符号链接，已拒绝覆盖');
      if (existing) throw new PanelError(409, '同名文件已存在，请先删除或重命名后再上传');
      await writeAtomic(abs, name, buffer, 0o644);
      return { path: dirNorm ? `${dirNorm}/${name}` : name, size: buffer.length, sha256: sha256(buffer) };
    } catch (error) {
      throw fsError(error, '上传文件');
    }
  }

  async function remove(rel) {
    try {
      const norm = normalizeRel(rel);
      if (!norm) throw new PanelError(400, '不能删除根目录');
      const target = await checkChain(norm);
      if (!target.exists) throw new PanelError(404, '目标不存在');
      if (target.stat.isSymbolicLink()) throw new PanelError(403, '不允许删除符号链接');
      if (target.stat.isDirectory()) {
        const children = await readdir(target.abs);
        if (children.length) throw new PanelError(409, '目录非空，仅支持删除空目录');
        await rmdir(target.abs);
        return { path: norm, type: 'dir' };
      }
      if (target.stat.isFile()) {
        await unlink(target.abs);
        return { path: norm, type: 'file' };
      }
      throw new PanelError(400, '不支持删除该类型文件');
    } catch (error) {
      throw fsError(error, '删除目标');
    }
  }

  // 逐级创建目录（仅模板应用使用），任何一级是符号链接或不是目录时拒绝。
  async function ensureDir(rel) {
    try {
      const norm = normalizeRel(rel, { allowEmpty: true });
      if (!norm) {
        const stat = await lstat(rootReal);
        if (!stat.isDirectory()) throw new PanelError(500, '受限文件根目录不可用');
        return '';
      }
      let current = rootReal;
      for (const segment of norm.split('/')) {
        current = path.join(current, segment);
        if (!isInside(rootReal, current)) throw new PanelError(400, '路径超出受限目录');
        const stat = await lstatOrNull(current);
        if (!stat) {
          await mkdirFs(current, { mode: 0o755 });
        } else if (stat.isSymbolicLink()) {
          throw new PanelError(403, '不允许访问符号链接');
        } else if (!stat.isDirectory()) {
          throw new PanelError(409, `路径中的 ${segment} 不是目录`);
        }
      }
      return norm;
    } catch (error) {
      throw fsError(error, '创建目录');
    }
  }

  // 只读探测目标当前状态（供恢复预览/快照使用）：不跟随符号链接、不创建任何内容。
  async function inspect(rel) {
    const norm = normalizeRel(rel);
    const segments = norm.split('/');
    let current = rootReal;
    for (let i = 0; i < segments.length; i += 1) {
      current = path.join(current, segments[i]);
      if (!isInside(rootReal, current) || current === rootReal) throw new PanelError(400, '路径超出受限目录');
      const stat = await lstatOrNull(current);
      const prefix = segments.slice(0, i + 1).join('/');
      if (!stat) return { path: norm, type: 'missing', abs: null, size: 0, blockedAt: '' };
      if (stat.isSymbolicLink()) return { path: norm, type: 'link', abs: null, size: 0, blockedAt: prefix };
      if (i < segments.length - 1) {
        if (!stat.isDirectory()) return { path: norm, type: 'blocked', abs: null, size: 0, blockedAt: prefix };
        continue;
      }
      if (stat.isDirectory()) return { path: norm, type: 'dir', abs: current, size: 0, blockedAt: '' };
      if (stat.isFile()) {
        const buffer = await readFile(current);
        return { path: norm, type: 'file', abs: current, size: buffer.length, sha256: sha256(buffer), mtime: Math.round(stat.mtimeMs), blockedAt: '' };
      }
      return { path: norm, type: 'other', abs: current, size: 0, blockedAt: '' };
    }
    throw new PanelError(400, '路径无效');
  }

  // 恢复提交前准备目标：逐级创建父目录并拒绝符号链接/非普通文件覆盖，返回最终绝对路径。
  async function prepareRestore(rel) {
    try {
      const norm = normalizeRel(rel);
      const parts = norm.split('/');
      const name = parts.pop();
      const parentRel = parts.join('/');
      if (parentRel) await ensureDir(parentRel);
      const parent = await checkChain(parentRel);
      if (!parent.exists || !parent.stat.isDirectory()) throw new PanelError(404, '目标上级目录不存在');
      const abs = path.join(parent.abs, name);
      if (!isInside(parent.abs, abs) || abs === rootReal) throw new PanelError(400, '路径超出受限目录');
      const existing = await lstatOrNull(abs);
      if (existing?.isSymbolicLink()) throw new PanelError(403, '目标为符号链接，已拒绝操作');
      if (existing && !existing.isFile()) throw new PanelError(409, '目标已存在且不是普通文件');
      return { path: norm, abs, existed: Boolean(existing) };
    } catch (error) {
      throw fsError(error, '准备恢复文件');
    }
  }

  // 恢复备份时写入二进制文件：必要时逐级创建父目录，目标存在时必须是普通文件（可为只读目录权限继承）。
  async function restoreFile(rel, buffer, { createDirs = true } = {}) {
    try {
      if (!Buffer.isBuffer(buffer)) throw new PanelError(400, '恢复内容无效');
      const norm = normalizeRel(rel);
      const parts = norm.split('/');
      const name = parts.pop();
      const parentRel = parts.join('/');
      if (parentRel) {
        if (createDirs) await ensureDir(parentRel);
        const parent = await checkChain(parentRel);
        if (!parent.exists || !parent.stat.isDirectory()) throw new PanelError(404, '恢复目标的上级目录不存在');
      }
      const { abs, existing } = await resolveTarget(norm);
      if (existing && !existing.isFile()) throw new PanelError(409, '恢复目标已存在且不是普通文件');
      const mode = existing ? (existing.mode & 0o777) || 0o644 : 0o644;
      await writeAtomic(abs, name, buffer, mode);
      return { path: norm, overwritten: Boolean(existing), size: buffer.length };
    } catch (error) {
      throw fsError(error, '恢复文件');
    }
  }

  // 公开的安全解析方法（供回收站模块复用）：逐级拒绝符号链接，要求目标存在且为普通文件/文件夹。
  async function resolveExisting(rel) {
    try {
      const target = await checkChain(rel);
      if (!target.rel) throw new PanelError(400, '不能对根目录执行该操作');
      if (!target.exists) throw new PanelError(404, '目标不存在');
      if (!target.stat.isDirectory() && !target.stat.isFile()) throw new PanelError(400, '仅支持普通文件或文件夹');
      return {
        rel: target.rel,
        abs: target.abs,
        type: target.stat.isDirectory() ? 'dir' : 'file',
        size: target.stat.isFile() ? Number(target.stat.size) : 0,
        mtime: Math.round(target.stat.mtimeMs),
      };
    } catch (error) {
      throw fsError(error, '解析目标');
    }
  }

  // 为恢复/复制准备一个不存在的新目标：逐级创建父目录，拒绝覆盖任何已存在目标与符号链接。
  async function prepareNewTarget(rel, actionLabel = '写入目标') {
    const norm = normalizeRel(rel);
    const parts = norm.split('/');
    const name = parts.pop();
    const parentRel = parts.join('/');
    if (parentRel) await ensureDir(parentRel);
    const parent = await checkChain(parentRel || '');
    if (!parent.exists || !parent.stat.isDirectory()) throw new PanelError(404, '目标上级目录不存在');
    const abs = path.join(parent.abs, name);
    if (!isInside(parent.abs, abs) || abs === rootReal) throw new PanelError(400, '路径超出受限目录');
    const existing = await lstatOrNull(abs);
    if (existing?.isSymbolicLink()) throw new PanelError(403, '目标为符号链接，已拒绝操作');
    if (existing) throw new PanelError(409, `目标已存在，未覆盖：${norm}`);
    return { path: norm, abs, parentRel, name };
  }

  // 把已存在的目标解析到指定目录下：目录必须存在且为普通目录，拒绝覆盖、符号链接与移动到自身内部。
  async function destinationInDir(fromRel, toDirRel, actionLabel) {
    const source = await resolveExisting(fromRel);
    const dirNorm = normalizeRel(toDirRel ?? '', { allowEmpty: true });
    const dirInfo = await checkChain(dirNorm);
    if (!dirInfo.exists) throw new PanelError(404, `${actionLabel}目标目录不存在`);
    if (!dirInfo.stat.isDirectory()) throw new PanelError(400, `${actionLabel}目标不是目录`);
    const base = path.posix.basename(source.rel);
    const dstRel = dirNorm ? `${dirNorm}/${base}` : base;
    const dstAbs = path.join(dirInfo.abs, base);
    if (!isInside(rootReal, dstAbs) || dstAbs === rootReal) throw new PanelError(400, '路径超出受限目录');
    if (dstRel === source.rel) throw new PanelError(400, '源路径与目标路径相同');
    if (source.type === 'dir' && (dstAbs === source.abs || isInside(source.abs, dstAbs))) {
      throw new PanelError(400, '不能把目录移动或复制到其自身内部');
    }
    const existing = await lstatOrNull(dstAbs);
    if (existing?.isSymbolicLink()) throw new PanelError(403, '目标为符号链接，已拒绝操作');
    if (existing) throw new PanelError(409, `目标已存在，未覆盖：${dstRel}`);
    return { source, dstRel, dstAbs };
  }

  async function renameEntry(rel, newNameInput) {
    try {
      const source = await resolveExisting(rel);
      const name = normalizeName(newNameInput);
      const parentRel = source.rel.split('/').slice(0, -1).join('/');
      const dstRel = parentRel ? `${parentRel}/${name}` : name;
      if (dstRel === source.rel) return { path: source.rel, from: source.rel, type: source.type, unchanged: true, message: `名称未变化：${source.rel}` };
      const parent = await checkChain(parentRel || '');
      if (!parent.exists || !parent.stat.isDirectory()) throw new PanelError(404, '上级目录不存在');
      const dstAbs = path.join(parent.abs, name);
      if (!isInside(parent.abs, dstAbs) || dstAbs === rootReal) throw new PanelError(400, '路径超出受限目录');
      const existing = await lstatOrNull(dstAbs);
      if (existing?.isSymbolicLink()) throw new PanelError(403, '目标为符号链接，已拒绝操作');
      if (existing) throw new PanelError(409, `目标已存在，未覆盖：${dstRel}`);
      await rename(source.abs, dstAbs);
      return { path: dstRel, from: source.rel, type: source.type, message: `已重命名：${source.rel} → ${dstRel}` };
    } catch (error) {
      throw fsError(error, '重命名');
    }
  }

  async function moveEntry(fromRel, toDirRel) {
    try {
      const { source, dstRel, dstAbs } = await destinationInDir(fromRel, toDirRel, '移动');
      await rename(source.abs, dstAbs);
      return { path: dstRel, from: source.rel, type: source.type, message: `已移动：${source.rel} → ${dstRel}` };
    } catch (error) {
      throw fsError(error, '移动');
    }
  }

  async function collectTree(absRoot, relRoot, { maxEntries, maxBytes, counter }) {
    const items = [];
    async function walk(abs, rel) {
      const stat = await lstatOrNull(abs);
      if (!stat) throw new PanelError(404, `复制源缺失：${rel}`);
      if (stat.isSymbolicLink()) throw new PanelError(403, `拒绝复制符号链接：${rel}`);
      if (stat.isDirectory()) {
        items.push({ rel, abs, type: 'dir', size: 0, mode: stat.mode & 0o777 });
        const dirents = await readdir(abs, { withFileTypes: true });
        for (const dirent of dirents) {
          counter.entries += 1;
          if (counter.entries > maxEntries) throw new PanelError(413, `复制/打包条目数量超过上限（${maxEntries}）`);
          await walk(path.join(abs, dirent.name), rel ? `${rel}/${dirent.name}` : dirent.name);
        }
      } else if (stat.isFile()) {
        const size = Number(stat.size);
        counter.bytes += size;
        if (counter.bytes > maxBytes) throw new PanelError(413, `复制/打包内容总大小超过上限（${Math.floor(maxBytes / 1024 / 1024)} MB）`);
        items.push({ rel, abs, type: 'file', size, mode: stat.mode & 0o777, mtime: Math.round(stat.mtimeMs) });
      } else {
        throw new PanelError(400, `仅支持普通文件或文件夹：${rel}`);
      }
    }
    await walk(absRoot, relRoot);
    return items;
  }

  async function copyEntry(fromRel, toDirRel) {
    let created = false;
    let dstAbs = '';
    try {
      const resolved = await destinationInDir(fromRel, toDirRel, '复制');
      const { source, dstRel } = resolved;
      dstAbs = resolved.dstAbs;
      const counter = { entries: 0, bytes: 0 };
      const items = await collectTree(source.abs, '', { maxEntries: maxCopyEntries, maxBytes: maxCopyBytes, counter });
      let filesCopied = 0;
      let bytesCopied = 0;
      if (source.type === 'file') {
        // 单个文件：直接以排他方式复制到目标文件路径（不创建目录）。
        const top = items[0];
        await copyFile(source.abs, dstAbs, fsConstants.COPYFILE_EXCL);
        created = true;
        filesCopied = 1;
        bytesCopied = Number(top?.size) || 0;
        return {
          path: dstRel, from: source.rel, type: source.type, files: filesCopied, bytes: bytesCopied,
          message: `已复制：${source.rel} → ${dstRel}（${filesCopied} 个文件）`,
        };
      }
      await mkdirFs(dstAbs, { mode: 0o755 });
      created = true;
      for (const item of items) {
        if (!item.rel) continue; // 顶层目录已创建
        const target = path.join(dstAbs, ...item.rel.split('/').filter(Boolean));
        if (!isInside(dstAbs, target)) throw new PanelError(400, '路径超出受限目录');
        if (item.type === 'dir') {
          await mkdirFs(target, { mode: item.mode || 0o755 });
        } else {
          // 中间目录在 items 中先序出现；再保险创建一次
          await mkdirFs(path.dirname(target), { recursive: true, mode: 0o755 });
          await copyFile(item.abs, target, fsConstants.COPYFILE_EXCL);
          filesCopied += 1;
          bytesCopied += item.size;
        }
      }
      return {
        path: dstRel, from: source.rel, type: source.type, files: filesCopied, bytes: bytesCopied,
        message: `已复制：${source.rel} → ${dstRel}（${filesCopied} 个文件）`,
      };
    } catch (error) {
      if (created && dstAbs) await rm(dstAbs, { recursive: true, force: true }).catch(() => {});
      throw fsError(error, '复制');
    }
  }

  // 批量下载准备：校验选中路径（拒绝符号链接/越界），递归展开目录并限制条目数与总大小。
  async function collectForZip(inputPaths) {
    try {
      if (!Array.isArray(inputPaths) || !inputPaths.length) throw new PanelError(400, '请选择要下载的文件或文件夹');
      if (inputPaths.length > 200) throw new PanelError(400, '批量下载最多选择 200 项');
      const seenTop = new Set();
      const seenFiles = new Set();
      const files = [];
      const counter = { entries: 0, bytes: 0 };
      for (const raw of inputPaths) {
        const norm = normalizeRel(raw);
        if (seenTop.has(norm)) continue;
        seenTop.add(norm);
        const target = await checkChain(norm);
        if (!target.rel) throw new PanelError(400, '不能下载根目录');
        if (!target.exists) throw new PanelError(404, `目标不存在：${norm}`);
        if (target.stat.isSymbolicLink()) throw new PanelError(403, `不允许下载符号链接：${norm}`);
        if (target.stat.isDirectory()) {
          const items = await collectTree(target.abs, target.rel, { maxEntries: maxZipEntries, maxBytes: maxZipBytes, counter });
          for (const item of items) {
            if (item.type !== 'file') continue;
            if (seenFiles.has(item.rel)) continue;
            seenFiles.add(item.rel);
            files.push({ rel: item.rel, abs: item.abs, size: item.size, mtime: item.mtime });
          }
        } else if (target.stat.isFile()) {
          if (seenFiles.has(norm)) continue;
          counter.bytes += Number(target.stat.size);
          counter.entries += 1;
          if (counter.entries > maxZipEntries) throw new PanelError(413, `批量下载条目数量超过上限（${maxZipEntries}）`);
          if (counter.bytes > maxZipBytes) throw new PanelError(413, `批量下载内容总大小超过上限（${Math.floor(maxZipBytes / 1024 / 1024)} MB）`);
          seenFiles.add(norm);
          files.push({ rel: norm, abs: target.abs, size: Number(target.stat.size), mtime: Math.round(target.stat.mtimeMs) });
        } else {
          throw new PanelError(400, `不支持下载该类型：${norm}`);
        }
      }
      if (!files.length) throw new PanelError(400, '所选文件夹为空，没有可下载的文件');
      const totalBytes = files.reduce((sum, item) => sum + item.size, 0);
      return { files, totalBytes };
    } catch (error) {
      throw fsError(error, '准备批量下载');
    }
  }

  return {
    root: rootReal,
    list,
    readText,
    fileForDownload,
    inspect,
    prepareRestore,
    prepareNewTarget,
    resolveExisting,
    mkdir,
    writeText,
    writeNew,
    writeUpload,
    restoreFile,
    remove,
    ensureDir,
    normalizeRel,
    rename: renameEntry,
    move: moveEntry,
    copy: copyEntry,
    collectForZip,
  };
}
