import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { PanelError } from './errors.mjs';
import { normalizeRel } from './validate.mjs';

// 极简 ustar 读写（仅普通文件），避免引入第三方归档依赖。读取时严格校验名称与类型，拒绝符号链接/硬链接。

function isPlainName(name) {
  try {
    return normalizeRel(name) === name;
  } catch {
    return false;
  }
}

function splitName(name) {
  if (Buffer.byteLength(name, 'utf8') <= 100) return { name, prefix: '' };
  // ustar prefix 最多 155 字节，在斜杠处切分（按 UTF-8 字节长度判断）
  for (let i = 1; i < name.length; i += 1) {
    if (name[i] !== '/') continue;
    const prefix = name.slice(0, i);
    const rest = name.slice(i + 1);
    if (rest && Buffer.byteLength(rest, 'utf8') <= 100 && Buffer.byteLength(prefix, 'utf8') <= 155) return { name: rest, prefix };
  }
  throw new PanelError(400, `归档内文件名过长：${name.slice(0, 60)}…`);
}

function writeOctal(buffer, offset, length, value) {
  const text = Math.max(0, Math.trunc(value)).toString(8).padStart(length - 1, '0');
  if (text.length > length - 1) throw new PanelError(413, '归档条目过大，超出 tar 限制');
  buffer.write(`${text}\0`, offset, length, 'ascii');
}

function buildHeader(name, size, mtime, mode = 0o644) {
  const header = Buffer.alloc(512, 0);
  const { name: shortName, prefix } = splitName(name);
  header.write(shortName, 0, 100, 'utf8');
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, Math.floor(Number(mtime) / 1000) || 0);
  header.fill(0x20, 148, 156); // 计算校验和时校验和字段按空格处理
  header.write('0', 156, 1, 'ascii'); // 普通文件
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefix) header.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

export function createTarGz(entries, { maxBytes = 64 * 1024 * 1024 } = {}) {
  const chunks = [];
  let total = 0;
  const seen = new Set();
  for (const entry of entries) {
    if (typeof entry?.name !== 'string' || !isPlainName(entry.name)) throw new PanelError(400, '归档条目名称非法');
    if (seen.has(entry.name)) throw new PanelError(400, `归档条目重复：${entry.name}`);
    seen.add(entry.name);
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
    total += data.length;
    if (total > maxBytes) throw new PanelError(413, '归档内容超过大小上限');
    chunks.push(buildHeader(entry.name, data.length, entry.mtime ?? Date.now(), entry.mode ?? 0o644));
    chunks.push(data);
    const padding = (512 - (data.length % 512)) % 512;
    if (padding) chunks.push(Buffer.alloc(padding, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks), { level: 6 });
}

export function extractTarGz(archive, { maxBytes = 64 * 1024 * 1024, maxEntries = 5000, allowDirectories = false } = {}) {
  let raw;
  try {
    raw = gunzipSync(archive, { maxOutputLength: maxBytes + maxEntries * 1024 + 4096 });
  } catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE' || /larger than/.test(error.message || '')) {
      throw new PanelError(413, '备份归档解压后超过大小上限');
    }
    throw new PanelError(400, '备份归档已损坏或不是 gzip 格式');
  }
  const entries = [];
  const seen = new Set();
  let offset = 0;
  let total = 0;
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break; // 归档结束块
    // 校验和
    const expected = parseInt(header.subarray(148, 156).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8);
    if (!Number.isFinite(expected)) throw new PanelError(400, '归档头部校验和无效');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += (i >= 148 && i < 156) ? 0x20 : header[i];
    if (sum !== expected) throw new PanelError(400, '归档头部校验和不匹配');
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const fullName = prefix ? `${prefix}/${rawName}` : rawName;
    const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8);
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    // git archive 会写入 pax 全局头（仅提交注释）；受控静态站点解包时跳过，不参与文件还原。
    if (allowDirectories && type === 'g' && fullName === 'pax_global_header') {
      if (!Number.isFinite(size) || size < 0) throw new PanelError(400, '归档元数据大小无效');
      offset += 512;
      if (offset + size > raw.length) throw new PanelError(400, '归档内容不完整');
      offset += Math.ceil(size / 512) * 512;
      continue;
    }
    if (allowDirectories && type === '5') {
      const dirName = fullName.replace(/\/+$/, '');
      if (!dirName || dirName.includes('\\') || dirName.split('/').includes('..') || dirName.startsWith('/')) {
        throw new PanelError(400, '归档包含不安全路径');
      }
      try {
        normalizeRel(dirName);
      } catch {
        throw new PanelError(400, '归档包含不安全路径');
      }
      offset += 512 + Math.ceil(size / 512) * 512;
      continue;
    }
    if (type !== '0') throw new PanelError(400, '归档包含非普通文件条目（如目录/链接），已拒绝');
    if (!Number.isFinite(size) || size < 0) throw new PanelError(400, '归档条目大小无效');
    if (!isPlainName(fullName)) throw new PanelError(400, '归档包含不安全路径');
    if (seen.has(fullName)) throw new PanelError(400, '归档包含重复条目');
    seen.add(fullName);
    if (entries.length >= maxEntries) throw new PanelError(413, '归档条目数量超过上限');
    offset += 512;
    if (offset + size > raw.length) throw new PanelError(400, '归档内容不完整');
    total += size;
    if (total > maxBytes) throw new PanelError(413, '归档解压后超过大小上限');
    const seconds = parseInt(header.subarray(136, 148).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8);
    entries.push({
      name: fullName,
      data: Buffer.from(raw.subarray(offset, offset + size)),
      mtime: (Number.isFinite(seconds) ? seconds : 0) * 1000,
    });
    offset += Math.ceil(size / 512) * 512;
  }
  return entries;
}

// 供流式归档（backup.mjs 写临时文件）复用的 ustar 头与结束块。
export const TAR_HEADER_BYTES = 512;
export const TAR_END_BLOCKS = Buffer.alloc(1024, 0);
export function buildTarHeader(name, size, mtime, mode = 0o644) {
  try {
    return buildHeader(name, size, mtime, mode);
  } catch (error) {
    if (error instanceof PanelError) throw error;
    throw new PanelError(400, `归档条目名称非法：${String(name).slice(0, 60)}`);
  }
}

export function archiveNameFor(rel) {
  return rel.split('/').join('/');
}

export function baseName(rel) {
  return path.posix.basename(rel);
}
