import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { Transform } from 'node:stream';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { PanelError } from './errors.mjs';
import { failureSummary } from './runner.mjs';
import { createTarGz, extractTarGz, buildTarHeader, TAR_HEADER_BYTES, TAR_END_BLOCKS } from './tar.mjs';
import { computeContentSha256, createRecovery, sha256Hex } from './recovery.mjs';
import { decryptBackup, encryptBackup, isEncryptedArchive, keyFingerprint, loadBackupKey } from './backupcrypto.mjs';
import {
  normalizeBackupId, normalizeBackupKind, normalizeBackupSource, normalizeRel, DB_EXT_RE,
} from './validate.mjs';

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

function stamp(date) {
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

function sqlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function isSqlite(buffer) {
  return buffer.length > 100 && buffer.subarray(0, 16).equals(SQLITE_MAGIC);
}

// 备份/恢复：受限文件目录的 tar.gz 归档 + SQLite 在线备份（sqlite3 .backup）；恢复前完整解包校验，拒绝越界与链接条目。
// 可选 AES-256-GCM 加密（密钥只从独立文件读取）与异地副本上传/校验；支持隔离恢复演练。
export function createBackup({
  backupDir, files, runner, maxBytes = 64 * 1024 * 1024, now = Date.now, statfsImpl, hooks, logger, keyFile = '', offsite = null,
  rateBytesPerSec = 0, concurrency = 1, maxQueue = 20,
} = {}) {
  if (!backupDir || !files || !runner) throw new Error('备份模块缺少依赖');
  const maxEntries = 5000;
  const recovery = createRecovery({ files, backupDir, maxBytes, maxEntries, now, statfsImpl, hooks, logger });
  const drillLimit = 20;
  const rateLimit = Math.max(0, Number(rateBytesPerSec) || 0);
  const concurrencyLimit = Math.min(8, Math.max(1, Math.trunc(Number(concurrency) || 1)));
  const queueLimit = Math.min(100, Math.max(1, Math.trunc(Number(maxQueue) || 20)));
  let runningTasks = 0;
  const waitingTasks = [];

  // 备份任务队列：限制同时执行的备份数量与等待队列长度，避免大备份并发导致内存/磁盘抖动。
  function drainQueue() {
    while (runningTasks < concurrencyLimit && waitingTasks.length) {
      const item = waitingTasks.shift();
      runningTasks += 1;
      item.task().then(item.resolve, item.reject).finally(() => {
        runningTasks -= 1;
        drainQueue();
      });
    }
  }
  function schedule(task) {
    if (runningTasks < concurrencyLimit && waitingTasks.length === 0) {
      runningTasks += 1;
      return task().finally(() => {
        runningTasks -= 1;
        drainQueue();
      });
    }
    if (waitingTasks.length >= queueLimit) {
      return Promise.reject(new PanelError(429, `备份任务队列已满（并发 ${concurrencyLimit}，等待上限 ${queueLimit}），请稍后再试`, { code: 'BACKUP_QUEUE_FULL' }));
    }
    return new Promise((resolve, reject) => {
      waitingTasks.push({ task, resolve, reject });
    });
  }
  function queueStatus() {
    return { running: runningTasks, queued: waitingTasks.length, concurrency: concurrencyLimit, maxQueue: queueLimit, rateLimitBytesPerSec: rateLimit };
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function hashFile(abs, expectedSize, budget) {
    const hash = createHash('sha256');
    let size = 0;
    try {
      for await (const chunk of createReadStream(abs, { highWaterMark: 64 * 1024 })) {
        size += chunk.length;
        budget.bytes += chunk.length;
        if (budget.bytes > maxBytes) throw new PanelError(413, `待备份文件总大小超过上限（${Math.floor(maxBytes / 1024 / 1024)} MB）`);
        hash.update(chunk);
      }
    } catch (error) {
      if (error instanceof PanelError) throw error;
      throw new PanelError(500, `读取待备份文件失败（${error.code || error.message}）`);
    }
    if (size !== expectedSize) throw new PanelError(409, '备份期间文件发生变化，请重试');
    return { size, sha256: hash.digest('hex') };
  }

  async function* tarStream(manifestBuffer, items, budget) {
    const manifestMtime = Number(manifestBuffer.mtime) || Date.now();
    yield buildTarHeader('manifest.json', manifestBuffer.data.length, manifestMtime);
    yield manifestBuffer.data;
    const manifestPad = (512 - (manifestBuffer.data.length % 512)) % 512;
    if (manifestPad) yield Buffer.alloc(manifestPad, 0);
    let bytesWritten = 0;
    for (const item of items) {
      yield buildTarHeader(item.name, item.size, item.mtime);
      let written = 0;
      for await (const chunk of createReadStream(item.abs, { highWaterMark: 64 * 1024 })) {
        written += chunk.length;
        bytesWritten += chunk.length;
        if (written > item.size || bytesWritten > budget.limit) {
          throw new PanelError(409, '备份期间文件发生变化，请重试');
        }
        yield chunk;
      }
      if (written !== item.size) throw new PanelError(409, '备份期间文件发生变化，请重试');
      const pad = (512 - (item.size % 512)) % 512;
      if (pad) yield Buffer.alloc(pad, 0);
    }
    yield TAR_END_BLOCKS;
  }

  // 流式备份（未加密的文件备份）：先流式哈希所有文件生成 manifest，再流式写入临时归档并限速，
  // 边写边计算 SHA-256，最后原子重命名，避免把整个归档与所有文件同时读入内存。
  async function packStream(kind, sourceRel, items, extraMeta = {}) {
    const date = new Date(now());
    const id = await newId(date);
    const budget = { bytes: 0, limit: maxBytes };
    const integrity = [];
    for (const item of items) {
      const digest = await hashFile(item.abs, item.size, budget);
      integrity.push({ path: item.name, size: digest.size, sha256: digest.sha256 });
    }
    const manifest = {
      format: 2, id, kind, source: sourceRel, createdAt: date.toISOString(),
      files: items.length, totalBytes: integrity.reduce((sum, entry) => sum + entry.size, 0),
      entries: integrity, contentSha256: computeContentSha256(integrity), ...extraMeta,
    };
    const manifestBuffer = { data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), mtime: date.getTime() };
    const tarAbs = path.join(backupDir, `${id}.tar.gz`);
    const tempTar = `${tarAbs}.tmp-${randomBytes(4).toString('hex')}`;
    const hash = createHash('sha256');
    let bytes = 0;
    const tap = new Transform({
      transform(chunk, encoding, callback) {
        hash.update(chunk);
        bytes += chunk.length;
        this.push(chunk);
        callback();
      },
    });
    const chunks = [Readable.from(tarStream(manifestBuffer, items, budget))];
    if (rateLimit > 0) {
      chunks.push(new Transform({
        transform(chunk, encoding, callback) {
          const delay = Math.ceil((chunk.length / rateLimit) * 1000);
          if (delay <= 0) callback(null, chunk);
          else setTimeout(() => callback(null, chunk), delay);
        },
      }));
    }
    chunks.push(createGzip({ level: 6 }), tap, createWriteStream(tempTar, { mode: 0o600 }));
    try {
      await pipeline(...chunks);
      await rename(tempTar, tarAbs);
    } catch (error) {
      await unlink(tempTar).catch(() => {});
      await unlink(tarAbs).catch(() => {});
      if (error instanceof PanelError) throw error;
      throw new PanelError(500, `写入备份文件失败（${error.code || error.message}）`);
    }
    const meta = {
      id, kind, source: sourceRel, createdAt: manifest.createdAt, bytes,
      files: manifest.files, totalBytes: manifest.totalBytes,
      encrypted: false, sha256: hash.digest('hex'),
    };
    const metaAbs = path.join(backupDir, `${id}.json`);
    try {
      await writeAtomic(metaAbs, `${JSON.stringify(meta, null, 2)}\n`);
    } catch (error) {
      await unlink(tarAbs).catch(() => {});
      await unlink(metaAbs).catch(() => {});
      throw new PanelError(500, `写入备份元数据失败（${error.code || error.message}）`);
    }
    return meta;
  }

  async function writeAtomic(abs, data) {
    const temp = `${abs}.tmp-${randomBytes(4).toString('hex')}`;
    try {
      await writeFile(temp, data, { mode: 0o600 });
      await rename(temp, abs);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  async function newId(date) {
    for (let i = 0; i < 5; i += 1) {
      const id = `bk-${stamp(date)}-${randomBytes(2).toString('hex')}`;
      const exists = await readFile(path.join(backupDir, `${id}.json`), 'utf8').then(() => true, () => false);
      if (!exists) return id;
    }
    throw new PanelError(500, '无法生成唯一备份编号');
  }

  async function collectFiles(sourceRel) {
    const collected = [];
    let total = 0;
    async function walk(rel) {
      const listing = await files.list(rel);
      if (listing.truncated) throw new PanelError(413, `目录条目过多（超过 ${maxEntries} 个），请选择更小的子目录备份`);
      for (const entry of listing.entries) {
        if (entry.type === 'dir') {
          await walk(entry.path);
        } else if (entry.type === 'file') {
          total += entry.size;
          if (total > maxBytes) throw new PanelError(413, `待备份文件总大小超过上限（${Math.floor(maxBytes / 1024 / 1024)} MB）`);
          collected.push(entry.path);
          if (collected.length > maxEntries) throw new PanelError(413, `待备份文件数量超过上限（${maxEntries}）`);
        } else {
          // 符号链接与特殊文件不进入归档，避免恢复时写入受限目录之外
        }
      }
    }
    await walk(sourceRel);
    return collected;
  }

  async function pack(kind, sourceRel, payloadEntries, extraMeta = {}, { encrypt = false } = {}) {
    const date = new Date(now());
    const id = await newId(date);
    const integrity = payloadEntries.map((item) => ({
      path: item.name, size: item.data.length, sha256: sha256Hex(item.data),
    }));
    const manifest = {
      format: 2, id, kind, source: sourceRel, createdAt: date.toISOString(),
      files: payloadEntries.length, totalBytes: integrity.reduce((sum, item) => sum + item.size, 0),
      entries: integrity, contentSha256: computeContentSha256(integrity), ...extraMeta,
    };
    let stored = createTarGz([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), mtime: date.getTime() },
      ...payloadEntries,
    ], { maxBytes: maxBytes + 64 * 1024 });
    let encryption = null;
    if (encrypt) {
      if (!keyFile) throw new PanelError(409, '未配置备份加密密钥文件（PANEL_BACKUP_KEY_FILE），无法创建加密备份', { code: 'BACKUP_KEY_REQUIRED' });
      let key;
      try {
        key = await loadBackupKey(keyFile);
      } catch (error) {
        throw new PanelError(409, `备份加密密钥不可用：${error.message}`, { code: 'BACKUP_KEY_UNAVAILABLE' });
      }
      try {
        stored = encryptBackup(id, stored, key).data;
      } catch (error) {
        throw new PanelError(500, `备份加密失败：${error.message}`);
      }
      encryption = { alg: 'aes-256-gcm', keyFingerprint: keyFingerprint(key) };
    }
    const meta = {
      id, kind, source: sourceRel, createdAt: manifest.createdAt, bytes: stored.length,
      files: manifest.files, totalBytes: manifest.totalBytes,
      encrypted: Boolean(encrypt), sha256: sha256Hex(stored),
      ...(encryption ? { encryption } : {}),
    };
    const tarAbs = path.join(backupDir, `${id}.tar.gz`);
    const metaAbs = path.join(backupDir, `${id}.json`);
    try {
      await writeAtomic(tarAbs, stored);
      await writeAtomic(metaAbs, `${JSON.stringify(meta, null, 2)}\n`);
    } catch (error) {
      await unlink(tarAbs).catch(() => {});
      await unlink(metaAbs).catch(() => {});
      throw new PanelError(500, `写入备份文件失败（${error.code || error.message}）`);
    }
    return meta;
  }

  async function createNow({ kind: kindInput, path: pathInput, encrypt = false, remote = false }) {
    const kind = normalizeBackupKind(kindInput);
    const source = normalizeBackupSource(kind, pathInput);
    if (typeof encrypt !== 'boolean') throw new PanelError(400, 'encrypt 必须是布尔值');
    if (typeof remote !== 'boolean') throw new PanelError(400, 'remote 必须是布尔值');
    let meta;
    if (kind === 'files' && !encrypt) {
      const fileList = await collectFiles(source);
      const items = [];
      for (const rel of fileList) {
        const info = await files.fileForDownload(rel);
        const relative = source ? rel.slice(source.length + 1) : rel;
        items.push({ name: `payload/${relative}`, abs: info.abs, size: Number(info.size), mtime: info.mtime });
      }
      meta = await packStream('files', source, items, {});
    } else if (kind === 'files') {
      const fileList = await collectFiles(source);
      const payloadEntries = [];
      for (const rel of fileList) {
        const info = await files.fileForDownload(rel);
        const data = await readFile(info.abs);
        const relative = source ? rel.slice(source.length + 1) : rel;
        payloadEntries.push({ name: `payload/${relative}`, data, mtime: info.mtime });
      }
      meta = await pack('files', source, payloadEntries, {}, { encrypt });
    } else {
      // SQLite：使用 sqlite3 的 .backup 生成一致副本，命令参数固定且不经过 shell。
      if (!DB_EXT_RE.test(source)) throw new PanelError(400, 'SQLite 数据库扩展名无效');
      const info = await files.fileForDownload(source);
      const tempDir = await mkdtemp(path.join(backupDir, '.tmp-'));
      try {
        const dumpPath = path.join(tempDir, path.basename(source));
        const result = await runner.run('sqlite3', [info.abs, `.backup ${sqlQuote(dumpPath)}`], { timeout: 60_000, maxBuffer: 256 * 1024 });
        if (!result.ok) {
          if (result.missing) throw new PanelError(503, '未找到 sqlite3 命令，无法在线备份 SQLite 数据库（请安装 sqlite3 后重试）');
          if (result.timedOut) throw new PanelError(504, 'sqlite3 备份超时');
          throw new PanelError(502, 'SQLite 在线备份失败', { detail: failureSummary(result) });
        }
        let data;
        try {
          data = await readFile(dumpPath);
        } catch {
          throw new PanelError(502, 'sqlite3 未生成备份文件，备份失败');
        }
        if (!isSqlite(data)) throw new PanelError(502, 'sqlite3 生成的备份不是有效 SQLite 数据库');
        if (data.length > maxBytes) throw new PanelError(413, `数据库备份超过大小上限（${Math.floor(maxBytes / 1024 / 1024)} MB）`);
        meta = await pack('sqlite', source, [{ name: `payload/${path.posix.basename(source)}`, data, mtime: now() }], {}, { encrypt });
      } finally {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }
    if (remote) return await syncRemote(meta.id);
    return meta;
  }

  // 备份任务进入并发上限队列：同一时刻最多执行 concurrency 个备份，队列过长时快速失败（429）。
  function scheduleTask(task) {
    if (runningTasks < concurrencyLimit && waitingTasks.length === 0) {
      runningTasks += 1;
      return task().finally(() => {
        runningTasks -= 1;
        drainQueue();
      });
    }
    if (waitingTasks.length >= queueLimit) {
      return Promise.reject(new PanelError(429, `备份任务队列已满（并发 ${concurrencyLimit}，等待上限 ${queueLimit}），请稍后再试`, { code: 'BACKUP_QUEUE_FULL' }));
    }
    return new Promise((resolve, reject) => {
      waitingTasks.push({ task, resolve, reject });
    });
  }

  async function create(options = {}) {
    return await scheduleTask(() => createNow(options));
  }

  // 上传已有备份到管理员预挂载的异地目录，回读校验大小与 SHA-256 后更新本地元数据。
  async function syncRemote(idInput) {
    const meta = await getMeta(idInput);
    if (!offsite) throw new PanelError(409, '未配置异地备份目录（PANEL_BACKUP_REMOTE_DIR）', { code: 'REMOTE_NOT_CONFIGURED' });
    let archive;
    try {
      archive = await readFile(path.join(backupDir, `${meta.id}.tar.gz`));
    } catch (error) {
      if (error.code === 'ENOENT') throw new PanelError(404, '备份归档文件缺失');
      throw new PanelError(500, '读取备份归档失败');
    }
    let remoteMeta;
    try {
      remoteMeta = await offsite.upload(meta, archive);
    } catch (error) {
      const message = error instanceof Error ? error.message : '异地备份失败';
      throw new PanelError(error instanceof PanelError ? error.status : 502, `异地备份失败（本地备份 ${meta.id} 已保留）：${message}`, {
        code: error.code || 'REMOTE_BACKUP_FAILED',
      });
    }
    const updated = {
      ...meta,
      sha256: remoteMeta.sha256,
      bytes: remoteMeta.bytes,
      remoteSyncedAt: remoteMeta.remoteSyncedAt,
      remoteVerified: true,
    };
    try {
      await writeAtomic(path.join(backupDir, `${meta.id}.json`), `${JSON.stringify(updated, null, 2)}\n`);
    } catch (error) {
      throw new PanelError(500, `异地副本已校验，但更新本地元数据失败（${error.code || error.message}）`);
    }
    return updated;
  }

  async function list() {
    let names;
    try {
      names = await readdir(backupDir);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const backups = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      if (name.startsWith('.')) continue;
      try {
        const parsed = JSON.parse(await readFile(path.join(backupDir, name), 'utf8'));
        if (parsed && typeof parsed.id === 'string' && parsed.id === name.slice(0, -5) && normalizeBackupId(parsed.id)) backups.push(parsed);
      } catch {
        // 忽略不完整的元数据文件
      }
    }
    backups.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.id.localeCompare(a.id));
    return backups;
  }

  async function getMeta(idInput) {
    const id = normalizeBackupId(idInput);
    try {
      const meta = JSON.parse(await readFile(path.join(backupDir, `${id}.json`), 'utf8'));
      if (!meta || meta.id !== id) throw new Error('bad');
      return meta;
    } catch (error) {
      if (error.code === 'ENOENT' || error.message === 'bad') throw new PanelError(404, '备份不存在或元数据损坏');
      throw new PanelError(500, '读取备份元数据失败');
    }
  }

  async function remove(idInput) {
    const meta = await getMeta(idInput);
    await unlink(path.join(backupDir, `${meta.id}.tar.gz`)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    await unlink(path.join(backupDir, `${meta.id}.json`)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    return { ok: true, id: meta.id, message: `已删除备份 ${meta.id}` };
  }

  // 读取并校验归档：format 1 旧备份兼容读取（无逐文件摘要）；format 2 必须逐文件 SHA-256 与总校验完全一致。
  async function loadArchive(idInput) {
    const id = normalizeBackupId(idInput);
    const meta = await getMeta(id);
    let archive;
    try {
      archive = await readFile(path.join(backupDir, `${id}.tar.gz`));
    } catch (error) {
      if (error.code === 'ENOENT') throw new PanelError(404, '备份归档文件缺失');
      throw new PanelError(500, '读取备份归档失败');
    }
    if (archive.length > maxBytes * 2) throw new PanelError(413, '备份归档超过可恢复大小上限');
    let encrypted = false;
    const envelope = isEncryptedArchive(archive);
    if (meta.encrypted === true || envelope) {
      if (!envelope) throw new PanelError(400, '备份元数据标记为加密，但归档不是有效的 AES-256-GCM 格式');
      if (meta.encrypted !== true) throw new PanelError(400, '加密备份的元数据缺少加密标记，已拒绝恢复');
      let key = null;
      if (keyFile) {
        try {
          key = await loadBackupKey(keyFile);
        } catch (error) {
          throw new PanelError(409, `备份解密密钥不可用：${error.message}`, { code: 'BACKUP_KEY_UNAVAILABLE' });
        }
      }
      if (key && meta.encryption?.keyFingerprint && keyFingerprint(key) !== meta.encryption.keyFingerprint) {
        throw new PanelError(409, '备份解密失败：当前密钥与创建备份时使用的密钥不匹配', { code: 'BACKUP_KEY_MISMATCH' });
      }
      archive = decryptBackup(id, archive, key);
      encrypted = true;
    }
    const entries = extractTarGz(archive, { maxBytes, maxEntries });
    const manifestEntry = entries.find((entry) => entry.name === 'manifest.json');
    if (!manifestEntry) throw new PanelError(400, '备份缺少 manifest.json');
    let manifest;
    try {
      manifest = JSON.parse(manifestEntry.data.toString('utf8'));
    } catch {
      throw new PanelError(400, '备份 manifest.json 无法解析');
    }
    if (!manifest || (manifest.format !== 1 && manifest.format !== 2) || manifest.id !== id || manifest.kind !== meta.kind) {
      throw new PanelError(400, '备份内容与元数据不一致');
    }
    const payload = entries.filter((entry) => entry.name.startsWith('payload/'));
    const extras = entries.filter((entry) => entry.name !== 'manifest.json' && !entry.name.startsWith('payload/'));
    if (extras.length) throw new PanelError(400, '备份归档包含未知条目');
    if (payload.some((entry) => entry.name === 'payload/')) throw new PanelError(400, '备份归档包含无效条目');
    const legacy = manifest.format === 1;
    const payloadMap = new Map(payload.map((entry) => [entry.name, entry]));
    if (!legacy) {
      if (!Array.isArray(manifest.entries) || manifest.entries.length !== payload.length) {
        throw new PanelError(400, '备份清单条目数量与归档不一致');
      }
      const seen = new Set();
      let total = 0;
      for (const item of manifest.entries) {
        if (!item || typeof item.path !== 'string' || seen.has(item.path) || !payloadMap.has(item.path)) {
          throw new PanelError(400, '备份清单包含无效或未知条目');
        }
        seen.add(item.path);
        const entry = payloadMap.get(item.path);
        if (!Number.isInteger(item.size) || item.size !== entry.data.length
          || typeof item.sha256 !== 'string' || item.sha256 !== sha256Hex(entry.data)) {
          throw new PanelError(400, `备份完整性校验失败：${item.path}`);
        }
        total += item.size;
      }
      if (total !== manifest.totalBytes || manifest.files !== payload.length
        || manifest.contentSha256 !== computeContentSha256(manifest.entries)) {
        throw new PanelError(400, '备份总校验失败，归档可能被篡改或损坏');
      }
    }
    let source;
    let targets;
    if (meta.kind === 'files') {
      source = normalizeBackupSource('files', manifest.source);
      targets = payload.map((entry) => {
        const rel = normalizeRel(entry.name.slice('payload/'.length));
        const target = source ? `${source}/${rel}` : rel;
        return { target, data: entry.data, sha256: sha256Hex(entry.data), size: entry.data.length };
      });
    } else if (meta.kind === 'sqlite') {
      if (payload.length !== 1) throw new PanelError(400, '数据库备份内容异常');
      source = normalizeBackupSource('sqlite', manifest.source);
      const data = payload[0].data;
      if (!isSqlite(data)) throw new PanelError(400, '备份中的数据库文件不是有效 SQLite 数据库');
      targets = [{ target: source, data, sha256: sha256Hex(data), size: data.length }];
    } else {
      throw new PanelError(400, '不支持的备份类型');
    }
    if (String(meta.source ?? '') !== source) throw new PanelError(400, '备份内容与元数据不一致');
    const targetSet = new Set();
    for (const item of targets) {
      if (targetSet.has(item.target)) throw new PanelError(400, '备份内容包含重复目标');
      targetSet.add(item.target);
    }
    return { id, kind: meta.kind, source, legacy, manifest, targets, encrypted };
  }

  async function buildPreview(record) {
    const filesPlan = [];
    const summary = { create: 0, overwrite: 0, unchanged: 0, conflict: 0, total: record.targets.length };
    let requiredBytes = 0;
    let snapshotBytes = 0;
    for (const item of record.targets) {
      const current = await files.inspect(item.target);
      let action = 'create';
      let reason = '';
      if (current.type === 'missing') {
        action = 'create';
        summary.create += 1;
        requiredBytes += item.size;
      } else if (current.type === 'file') {
        snapshotBytes += current.size;
        if (current.sha256 === item.sha256) {
          action = 'unchanged';
          summary.unchanged += 1;
        } else {
          action = 'overwrite';
          summary.overwrite += 1;
          requiredBytes += item.size;
        }
      } else {
        action = 'conflict';
        summary.conflict += 1;
        reason = current.type === 'link' ? `路径包含符号链接（${current.blockedAt || item.target}）`
          : current.type === 'dir' ? '目标是文件夹' : current.type === 'blocked' ? `上级路径不是文件夹（${current.blockedAt}）` : '目标不是普通文件';
      }
      filesPlan.push({
        path: item.target,
        action,
        reason,
        incoming: { size: item.size, sha256: item.sha256 },
        current: current.type === 'file' ? { exists: true, size: current.size, sha256: current.sha256 } : null,
      });
    }
    const freeBytes = await recovery.freeBytes();
    return {
      ok: true,
      dryRun: true,
      id: record.id,
      kind: record.kind,
      source: record.source,
      format: record.legacy ? 1 : 2,
      verified: !record.legacy,
      legacy: record.legacy,
      encrypted: Boolean(record.encrypted),
      files: filesPlan,
      summary,
      space: {
        requiredBytes, snapshotBytes, freeBytes,
        sufficient: freeBytes === null || freeBytes >= requiredBytes,
      },
      snapshotRequired: summary.create + summary.overwrite > 0,
    };
  }

  async function previewRestore(idInput) {
    const record = await loadArchive(idInput);
    return await buildPreview(record);
  }

  async function restore(idInput) {
    const record = await loadArchive(idInput);
    const preview = await buildPreview(record);
    if (preview.summary.conflict > 0) {
      const bad = preview.files.filter((item) => item.action === 'conflict');
      throw new PanelError(409, `恢复目标存在冲突（${bad.length} 项），已拒绝恢复：${bad[0].reason}`, {
        detail: bad.slice(0, 5).map((item) => `${item.path}：${item.reason}`).join('；'),
      });
    }
    if (!preview.space.sufficient) throw new PanelError(507, '磁盘空间不足以暂存恢复文件，恢复已取消，原文件未改动');
    const existingDirs = new Set();
    for (const item of record.targets) {
      let dir = item.target.split('/').slice(0, -1).join('/');
      while (dir) {
        if (!existingDirs.has(dir)) {
          existingDirs.add(dir);
          const info = await files.inspect(dir);
          if (info.type !== 'missing' && info.type !== 'dir') {
            throw new PanelError(409, `恢复目标的上级路径存在冲突：${dir}`);
          }
        }
        dir = dir.split('/').slice(0, -1).join('/');
      }
    }
    const pending = preview.files.filter((item) => item.action === 'create' || item.action === 'overwrite');
    let snapshotId = '';
    if (pending.length) {
      const snapshot = await recovery.createSnapshot({
        reason: 'pre-restore', backupId: record.id, source: record.source,
        paths: record.targets.map((item) => item.target),
      });
      snapshotId = snapshot.id;
      const byPath = new Map(record.targets.map((item) => [item.target, item]));
      await recovery.applyCore({
        actions: pending.map((item) => {
          const target = byPath.get(item.path);
          return { type: 'write', path: target.target, data: target.data, sha256: target.sha256 };
        }),
        snapshotId,
        rollbackOnFailure: true,
      });
    }
    const restored = record.targets.length;
    const verifyNote = record.encrypted ? '（AES-256-GCM 解密，逐文件 SHA-256 校验通过）'
      : record.legacy ? '（旧版格式，已兼容读取）' : '（逐文件 SHA-256 校验通过）';
    const message = record.kind === 'files'
      ? `已从备份恢复 ${restored} 个文件到 ${record.source || '受限文件根目录'}${verifyNote}`
      : `已恢复 SQLite 数据库：${record.source}${record.encrypted ? '（AES-256-GCM 解密，SHA-256 校验通过）' : record.legacy ? '（旧版格式，已兼容读取）' : '（SHA-256 校验通过）'}`;
    return {
      ok: true, id: record.id, kind: record.kind, source: record.source, filesRestored: restored,
      rewritten: pending.length, unchanged: preview.summary.unchanged,
      verified: !record.legacy, legacy: record.legacy, encrypted: Boolean(record.encrypted), snapshotId, message,
    };
  }

  function drillFile() {
    return path.join(backupDir, 'drills.json');
  }

  async function loadDrills() {
    try {
      const parsed = JSON.parse(await readFile(drillFile(), 'utf8'));
      return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item === 'object').slice(0, drillLimit) : [];
    } catch {
      return [];
    }
  }

  async function saveDrills(list) {
    try {
      await writeAtomic(drillFile(), `${JSON.stringify(list.slice(0, drillLimit), null, 2)}\n`);
    } catch (error) {
      throw new PanelError(500, `写入演练记录失败（${error.code || error.message}）`);
    }
  }

  async function listDrills() {
    return await loadDrills();
  }

  // 恢复演练：完整解密/解包校验后，把归档内容写入独立临时沙箱并回读复核每个文件 SHA-256，记录演练时间与结果。
  async function drill(idInput) {
    const id = normalizeBackupId(idInput);
    const startedAt = now();
    let record = null;
    let sandbox = '';
    try {
      record = await loadArchive(id);
      sandbox = await mkdtemp(path.join(backupDir, '.drill-'));
      let verifiedFiles = 0;
      let bytes = 0;
      for (const item of record.targets) {
        const abs = path.join(sandbox, ...item.target.split('/'));
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, item.data, { mode: 0o600 });
        const readBack = await readFile(abs);
        if (readBack.length !== item.size || sha256Hex(readBack) !== item.sha256) {
          throw new PanelError(500, `恢复演练校验失败：${item.target}`);
        }
        verifiedFiles += 1;
        bytes += item.size;
      }
      await rm(sandbox, { recursive: true, force: true }).catch(() => {});
      sandbox = '';
      const entry = {
        id, at: new Date(now()).toISOString(), ok: true, kind: record.kind, source: record.source,
        files: verifiedFiles, bytes, encrypted: Boolean(record.encrypted), legacy: record.legacy,
        verified: !record.legacy, durationMs: Math.max(0, now() - startedAt), error: '',
      };
      const list = await loadDrills();
      list.unshift(entry);
      await saveDrills(list);
      return {
        ok: true, id, kind: record.kind, source: record.source, files: verifiedFiles, bytes,
        encrypted: entry.encrypted, legacy: entry.legacy, verified: entry.verified,
        durationMs: entry.durationMs, at: entry.at,
        message: `恢复演练完成：${id}（隔离写入并逐文件复核 ${verifiedFiles} 个文件）`,
      };
    } catch (error) {
      if (sandbox) await rm(sandbox, { recursive: true, force: true }).catch(() => {});
      const message = String(error?.message || '恢复演练失败').slice(0, 300);
      const entry = {
        id, at: new Date(now()).toISOString(), ok: false, kind: record?.kind || '', source: record?.source || '',
        files: 0, bytes: 0, encrypted: Boolean(record?.encrypted), legacy: Boolean(record?.legacy),
        verified: false, durationMs: Math.max(0, now() - startedAt), error: message,
      };
      try {
        const list = await loadDrills();
        list.unshift(entry);
        await saveDrills(list);
      } catch { /* 记录失败不覆盖原始错误 */ }
      if (error instanceof PanelError) throw error;
      throw new PanelError(500, `恢复演练失败：${message}`);
    }
  }

  return {
    create, list, getMeta, remove, restore, previewRestore, loadArchive, syncRemote, drill, listDrills,
    queueStatus,
    remoteConfigured: Boolean(offsite),
    encryptionConfigured: Boolean(keyFile),
    listSnapshots: () => recovery.listSnapshots(),
    getSnapshot: (id) => recovery.getSnapshot(id),
    rollbackSnapshot: (id) => recovery.rollbackSnapshot(id),
  };
}

// 定时备份调度器（进程内 setInterval，非系统 cron）：按设置的小时间隔执行并保留最近 N 份，状态落盘。
export function createBackupScheduler({ backup, settings, stateFile, now = Date.now, onEvent = () => {}, intervalMs = 60_000, log = console, offsite = null } = {}) {
  if (!backup || !settings || !stateFile) throw new Error('调度器缺少依赖');
  let state = {
    lastRunAt: null, lastId: '', lastStatus: '', lastError: '',
    lastRemoteStatus: '', lastRemoteError: '', lastRemoteAt: null,
  };
  let nextDueAt = null;
  let signature = '';
  let timer = null;
  let running = false;

  async function saveState() {
    const temp = `${stateFile}.tmp-${randomBytes(4).toString('hex')}`;
    try {
      await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      await rename(temp, stateFile);
    } catch (error) {
      await unlink(temp).catch(() => {});
      log.error?.('[backup] 保存调度状态失败：', error.code || error.message);
    }
  }

  async function init() {
    try {
      const loaded = JSON.parse(await readFile(stateFile, 'utf8'));
      if (loaded && typeof loaded === 'object') {
        state = {
          lastRunAt: Number.isFinite(loaded.lastRunAt) ? loaded.lastRunAt : null,
          lastId: typeof loaded.lastId === 'string' ? loaded.lastId : '',
          lastStatus: typeof loaded.lastStatus === 'string' ? loaded.lastStatus : '',
          lastError: typeof loaded.lastError === 'string' ? loaded.lastError : '',
          lastRemoteStatus: typeof loaded.lastRemoteStatus === 'string' ? loaded.lastRemoteStatus : '',
          lastRemoteError: typeof loaded.lastRemoteError === 'string' ? loaded.lastRemoteError : '',
          lastRemoteAt: Number.isFinite(loaded.lastRemoteAt) ? loaded.lastRemoteAt : null,
        };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') log.error?.('[backup] 调度状态文件损坏，已重置：', error.message);
    }
    signature = JSON.stringify(settings.get().backupSchedule);
    const delay = settings.get().backupSchedule.intervalHours * 3600_000;
    nextDueAt = (state.lastRunAt ?? now()) + delay;
    return api;
  }

  function reschedule() {
    const schedule = settings.get().backupSchedule;
    const nextSignature = JSON.stringify(schedule);
    if (nextSignature === signature) return;
    signature = nextSignature;
    nextDueAt = schedule.enabled ? now() + schedule.intervalHours * 3600_000 : null;
  }

  async function prune(schedule) {
    const all = await backup.list();
    const matching = all.filter((item) => item.kind === schedule.kind && String(item.source ?? '') === String(schedule.path ?? ''));
    for (const item of matching.slice(schedule.retention)) {
      await backup.remove(item.id).catch(() => {});
    }
  }

  async function runIfDue(nowMs = now()) {
    const schedule = settings.get().backupSchedule;
    if (!schedule.enabled) return { ran: false, reason: 'disabled' };
    if (running) return { ran: false, reason: 'busy' };
    if (nextDueAt === null) nextDueAt = nowMs + schedule.intervalHours * 3600_000;
    if (nowMs < nextDueAt) return { ran: false, reason: 'not-due', nextRunAt: nextDueAt };
    running = true;
    const startedAt = nowMs;
    let result = { ran: true, ok: false };
    let localId = '';
    let phase = 'local';
    const remoteKeep = {
      lastRemoteStatus: state.lastRemoteStatus || '',
      lastRemoteError: state.lastRemoteError || '',
      lastRemoteAt: Number.isFinite(state.lastRemoteAt) ? state.lastRemoteAt : null,
    };
    let remoteState = { ...remoteKeep };
    try {
      const meta = await backup.create({
        kind: schedule.kind, path: schedule.path, encrypt: schedule.encrypt === true, remote: false,
      });
      localId = meta.id;
      if (schedule.remote === true) {
        phase = 'remote';
        if (!offsite) throw new PanelError(409, '未配置异地备份目录（PANEL_BACKUP_REMOTE_DIR）', { code: 'REMOTE_NOT_CONFIGURED' });
        const synced = await backup.syncRemote(meta.id);
        await offsite.prune({ kind: schedule.kind, source: schedule.path ?? '', retention: schedule.remoteRetention ?? schedule.retention ?? 7 });
        remoteState = { lastRemoteStatus: 'ok', lastRemoteError: '', lastRemoteAt: startedAt };
        phase = 'prune';
        await prune(schedule);
        state = { lastRunAt: startedAt, lastId: meta.id, lastStatus: 'ok', lastError: '', ...remoteState };
        result = { ran: true, ok: true, backup: synced };
      } else {
        phase = 'prune';
        await prune(schedule);
        state = { lastRunAt: startedAt, lastId: meta.id, lastStatus: 'ok', lastError: '', ...remoteState };
        result = { ran: true, ok: true, backup: meta };
      }
    } catch (error) {
      const message = String(error.message || '定时备份失败').slice(0, 300);
      const remoteFailed = phase === 'remote';
      state = {
        lastRunAt: startedAt, lastId: localId, lastStatus: 'error', lastError: message,
        ...remoteState,
        ...(remoteFailed ? { lastRemoteStatus: 'error', lastRemoteError: message, lastRemoteAt: startedAt } : {}),
      };
      result = { ran: true, ok: false, error: message, ...(localId ? { backupId: localId } : {}) };
    } finally {
      running = false;
      nextDueAt = startedAt + schedule.intervalHours * 3600_000;
      await saveState();
      onEvent(result);
    }
    return result;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { runIfDue().catch((error) => log.error?.('[backup] 定时任务异常：', error.message)); }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function describe() {
    const schedule = settings.get().backupSchedule;
    return {
      ...state,
      lastRunAt: state.lastRunAt ? new Date(state.lastRunAt).toISOString() : null,
      lastRemoteAt: state.lastRemoteAt ? new Date(state.lastRemoteAt).toISOString() : null,
      nextRunAt: schedule.enabled && nextDueAt ? new Date(nextDueAt).toISOString() : null,
      running,
    };
  }

  const api = { init, start, stop, runIfDue, reschedule, describe, saveState };
  return api;
}
