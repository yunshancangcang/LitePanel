import { createReadStream } from 'node:fs';
import { PanelError } from './errors.mjs';

// 纯 Node 流式 ZIP 写入（store 不压缩 + 数据描述符），无需第三方依赖，边读边写不把全部文件载入内存。
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32Update(state, buffer) {
  let crc = state >>> 0;
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return crc >>> 0;
}

function dosDateTime(ms) {
  const d = new Date(Number.isFinite(Number(ms)) && Number(ms) > 315532800000 ? Number(ms) : Date.now());
  const year = Math.max(1980, d.getFullYear());
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time: time & 0xffff, date: date & 0xffff };
}

const FLAGS = 0x0808; // 数据描述符 + UTF-8 文件名

function localHeader(nameBuf, time, date) {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(FLAGS, 6);
  header.writeUInt16LE(0, 8);
  header.writeUInt16LE(time, 10);
  header.writeUInt16LE(date, 12);
  header.writeUInt32LE(0, 14);
  header.writeUInt32LE(0, 18);
  header.writeUInt32LE(0, 22);
  header.writeUInt16LE(nameBuf.length, 26);
  header.writeUInt16LE(0, 28);
  return Buffer.concat([header, nameBuf]);
}

function dataDescriptor(crc, size) {
  const buf = Buffer.alloc(16);
  buf.writeUInt32LE(0x08074b50, 0);
  buf.writeUInt32LE(crc >>> 0, 4);
  buf.writeUInt32LE(size >>> 0, 8);
  buf.writeUInt32LE(size >>> 0, 12);
  return buf;
}

function centralHeader(nameBuf, time, date, crc, size, offset) {
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(FLAGS, 8);
  header.writeUInt16LE(0, 10);
  header.writeUInt16LE(time, 12);
  header.writeUInt16LE(date, 14);
  header.writeUInt32LE(crc >>> 0, 16);
  header.writeUInt32LE(size >>> 0, 20);
  header.writeUInt32LE(size >>> 0, 24);
  header.writeUInt16LE(nameBuf.length, 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);
  header.writeUInt16LE(0, 36);
  header.writeUInt32LE(0, 38);
  header.writeUInt32LE(offset >>> 0, 42);
  return Buffer.concat([header, nameBuf]);
}

function endRecord(count, cdSize, cdOffset) {
  const buf = Buffer.alloc(22);
  buf.writeUInt32LE(0x06054b50, 0);
  buf.writeUInt16LE(0, 4);
  buf.writeUInt16LE(0, 6);
  buf.writeUInt16LE(count & 0xffff, 8);
  buf.writeUInt16LE(count & 0xffff, 10);
  buf.writeUInt32LE(cdSize >>> 0, 12);
  buf.writeUInt32LE(cdOffset >>> 0, 16);
  buf.writeUInt16LE(0, 20);
  return buf;
}

// 把 files（[{rel, abs, size, mtime}]）流式写入响应 res。调用前应已设置响应头；
// 出错时销毁响应并抛出 PanelError。
export async function streamZipToResponse(res, files, { closed = () => false } = {}) {
  if (files.length > 0xffff) throw new PanelError(413, 'ZIP 条目数量超过上限（65535）');
  let offset = 0;
  let ended = false;
  const write = async (buf) => {
    if (ended || closed() || res.destroyed || res.writableEnded) throw new PanelError(499, '客户端已断开，下载中止');
    if (!res.write(buf)) {
      await new Promise((resolve) => {
        const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
        res.once('drain', done);
        res.once('close', done);
      });
    }
  };
  const central = [];
  try {
    for (const file of files) {
      if (ended || closed() || res.destroyed || res.writableEnded) throw new PanelError(499, '客户端已断开，下载中止');
      const nameBuf = Buffer.from(file.rel, 'utf8');
      const { time, date } = dosDateTime(file.mtime);
      const headerOffset = offset;
      const header = localHeader(nameBuf, time, date);
      await write(header);
      offset += header.length;
      let crc = 0;
      let size = 0;
      for await (const chunk of createReadStream(file.abs, { highWaterMark: 64 * 1024 })) {
        crc = crc32Update(crc, chunk);
        size += chunk.length;
        if (size > file.size) throw new PanelError(409, `文件在打包期间发生变化：${file.rel}`);
        await write(chunk);
        offset += chunk.length;
      }
      if (size !== file.size) throw new PanelError(409, `文件在打包期间发生变化：${file.rel}`);
      const desc = dataDescriptor(crc, size);
      await write(desc);
      offset += desc.length;
      central.push(centralHeader(nameBuf, time, date, crc, size, headerOffset));
    }
    const cdStart = offset;
    let cdSize = 0;
    for (const entry of central) {
      await write(entry);
      cdSize += entry.length;
    }
    const end = endRecord(central.length, cdSize, cdStart);
    await write(end);
    ended = true;
    res.end();
    return { files: central.length, bytes: offset + end.length };
  } catch (error) {
    if (!res.destroyed) res.destroy();
    if (error instanceof PanelError) throw error;
    throw new PanelError(500, `打包下载失败（${error.code || error.message}）`);
  }
}
