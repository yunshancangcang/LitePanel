import { createHash, randomBytes } from 'node:crypto';
import { appendFile, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { PanelError } from './errors.mjs';

// 追加式 JSONL 审计日志：每条记录带 prevHash/hash 形成防篡改哈希链；按大小轮转并保留时间戳归档；
// 读取按块从文件尾部倒序进行（支持分页、筛选、导出），避免大文件整读。
export const AUDIT_GENESIS = '0'.repeat(64);
const CHUNK_BYTES = 64 * 1024;
const EXPORT_LIMIT = 100_000;
const VERIFY_BYTES_LIMIT = 64 * 1024 * 1024;
const DAY_MS = 86_400_000;

function utcStamp(ms) {
  const d = new Date(ms);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

// 纵深防御：写审计前对常见凭据形态做脱敏（不改变正常目标/消息）。
export function redactAuditText(value, max) {
  const text = String(value ?? '').replace(/(token|password|passwd|secret|authorization)(\s*[=:]\s*)[^\s&;,"']+/gi, '$1$2[已脱敏]');
  return max ? text.slice(0, max) : text;
}

function hashRecord(record) {
  const base = {
    time: record.time,
    action: record.action,
    target: record.target,
    ok: record.ok,
    status: record.status,
    message: record.message,
    remote: record.remote,
    prevHash: record.prevHash,
  };
  return createHash('sha256').update(`${record.prevHash}\n${JSON.stringify(base)}`).digest('hex');
}

function parseTime(value, label) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d{10,16}$/.test(text)) return Number(text);
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw new PanelError(400, `${label}不是有效的时间`);
  return ms;
}

function parseOk(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  if (['true', '1', 'ok', '成功'].includes(text)) return true;
  if (['false', '0', 'fail', 'failed', '失败'].includes(text)) return false;
  throw new PanelError(400, 'ok 筛选只能是 true 或 false');
}

function normalizeFilter(input = {}) {
  return {
    from: parseTime(input.from, '起始时间'),
    to: parseTime(input.to, '截止时间'),
    action: String(input.action ?? '').trim().slice(0, 80),
    ok: parseOk(input.ok),
  };
}

function matchEntry(entry, filter) {
  if (filter.ok !== null && Boolean(entry.ok) !== filter.ok) return false;
  if (filter.action) {
    const action = String(entry.action || '');
    // 精确匹配，或以「动作前缀.」匹配子动作；以点结尾的筛选值直接作为前缀（如 files.）。
    const prefix = filter.action.endsWith('.') ? filter.action : `${filter.action}.`;
    if (action !== filter.action && !action.startsWith(prefix)) return false;
  }
  if (filter.from !== null || filter.to !== null) {
    const ms = Date.parse(entry.time);
    if (!Number.isFinite(ms)) return false;
    if (filter.from !== null && ms < filter.from) return false;
    if (filter.to !== null && ms > filter.to) return false;
  }
  return true;
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvLine(entry) {
  return ['time', 'action', 'target', 'ok', 'status', 'message', 'remote', 'prevHash', 'hash'].map((key) => csvCell(entry[key])).join(',');
}

export function createAudit({ file, maxBytes = 5 * 1024 * 1024, now = Date.now, maxEntries = 5000, retentionDays = 30, logger } = {}) {
  if (!file) throw new Error('审计日志缺少文件路径');
  const dir = path.dirname(file);
  const baseName = path.basename(file);
  let queue = Promise.resolve();
  let loaded = false;
  let lastHash = AUDIT_GENESIS;
  let config = { maxBytes, retentionDays };
  let lastVerify = null;

  function configError(message) {
    return new PanelError(400, message);
  }

  async function fileExists(abs) {
    try { await stat(abs); return true; } catch { return false; }
  }

  // 归档按名称升序（时间戳），接着是最近一次轮转的 .1，最后是当前文件。
  async function orderedFiles() {
    const names = await readdir(dir).catch(() => []);
    const archives = [];
    const rotated = [];
    let current = null;
    for (const name of names) {
      if (name === baseName) {
        current = { abs: path.join(dir, name), name };
      } else if (name === `${baseName}.1`) {
        rotated.push({ abs: path.join(dir, name), name });
      } else if (name.startsWith(`${baseName}.`) && !name.includes('.tmp-') && /^\d{8}-\d{6}/.test(name.slice(baseName.length + 1))) {
        archives.push({ abs: path.join(dir, name), name });
      }
    }
    archives.sort((a, b) => a.name.localeCompare(b.name));
    const ordered = [...archives, ...rotated];
    if (current) ordered.push(current);
    return ordered;
  }

  async function readLastHashFrom(abs) {
    try {
      const text = await readFile(abs, 'utf8');
      const lines = text.split('\n');
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const raw = lines[i].trim();
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') return typeof parsed.hash === 'string' ? parsed.hash : AUDIT_GENESIS;
        } catch { /* 损坏行忽略 */ }
      }
    } catch { /* 文件不存在 */ }
    return null;
  }

  // 启动恢复链头：优先当前文件，其次 .1，再其次最新归档；旧日志（无 hash）之后从创世哈希续链。
  async function recoverHead() {
    const files = await orderedFiles();
    for (let i = files.length - 1; i >= 0; i -= 1) {
      const hash = await readLastHashFrom(files[i].abs);
      if (hash !== null) return hash;
    }
    return AUDIT_GENESIS;
  }

  async function pruneArchives() {
    const cutoff = now() - Math.max(1, Number(config.retentionDays) || 30) * DAY_MS;
    const names = await readdir(dir).catch(() => []);
    let removed = 0;
    for (const name of names) {
      if (!name.startsWith(`${baseName}.`) || name === `${baseName}.1` || name.includes('.tmp-')) continue;
      if (!/^\d{8}-\d{6}/.test(name.slice(baseName.length + 1))) continue;
      const abs = path.join(dir, name);
      try {
        const info = await stat(abs);
        if (info.mtimeMs < cutoff) {
          await unlink(abs);
          removed += 1;
        }
      } catch { /* 忽略并发删除 */ }
    }
    return removed;
  }

  async function rotate() {
    const one = `${file}.1`;
    const oneInfo = await stat(one).catch(() => null);
    if (oneInfo) {
      const stamp = utcStamp(oneInfo.mtimeMs);
      let target = `${file}.${stamp}`;
      if (await fileExists(target)) {
        // 同一秒内多次轮转：使用零填充递增后缀，保证归档名按字典序仍与链的时间顺序一致。
        for (let seq = 1; seq < 10_000; seq += 1) {
          const candidate = `${file}.${stamp}-${String(seq).padStart(4, '0')}`;
          if (!(await fileExists(candidate))) { target = candidate; break; }
        }
      }
      await rename(one, target).catch(() => {});
    }
    await rename(file, one).catch(() => {});
  }

  async function writeEntry(entry) {
    const base = {
      time: new Date(now()).toISOString(),
      action: redactAuditText(String(entry.action || 'unknown'), 80),
      target: redactAuditText(String(entry.target ?? ''), 300),
      ok: Boolean(entry.ok),
      status: Number(entry.status) || 0,
      message: redactAuditText(String(entry.message ?? ''), 300),
      remote: redactAuditText(String(entry.remote || ''), 60),
      prevHash: lastHash,
    };
    const record = { ...base, hash: hashRecord(base) };
    try {
      const info = await stat(file).catch(() => null);
      if (info && info.size > config.maxBytes) await rotate();
      await appendFile(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
      lastHash = record.hash;
    } catch (error) {
      console.error('[audit] 写入审计日志失败：', error.code || error.message);
    }
  }

  function log(entry) {
    queue = queue.then(() => writeEntry(entry));
    return queue;
  }

  async function* readLinesReverse(abs) {
    let handle;
    try {
      handle = await open(abs, 'r');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    try {
      const { size } = await handle.stat();
      let pos = size;
      let carry = Buffer.alloc(0);
      while (pos > 0) {
        const len = Math.min(CHUNK_BYTES, pos);
        pos -= len;
        const chunk = Buffer.alloc(len);
        await handle.read(chunk, 0, len, pos);
        const data = Buffer.concat([chunk, carry]);
        let end = data.length;
        for (let i = data.length - 1; i >= 0; i -= 1) {
          if (data[i] === 0x0a) {
            const line = data.subarray(i + 1, end).toString('utf8').trim();
            end = i;
            if (line) yield line;
          }
        }
        carry = data.subarray(0, end);
      }
      const line = carry.toString('utf8').trim();
      if (line) yield line;
    } finally {
      await handle.close();
    }
  }

  // 倒序读取并解析：先当前文件，再 .1，再较旧的归档；每行独立解析，损坏行忽略。
  async function* iterateDesc() {
    const files = await orderedFiles();
    files.reverse();
    for (const item of files) {
      for await (const line of readLinesReverse(item.abs)) {
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) yield parsed;
        } catch { /* 忽略损坏行 */ }
      }
    }
  }

  async function query(input = {}) {
    if (typeof input === 'number') input = { limit: input };
    const limit = Math.min(500, Math.max(1, Math.trunc(Number(input.limit) || 100)));
    const offset = Math.max(0, Math.trunc(Number(input.offset) || 0));
    const filter = normalizeFilter(input);
    const entries = [];
    let matched = 0;
    let hasMore = false;
    for await (const entry of iterateDesc()) {
      if (!matchEntry(entry, filter)) continue;
      if (matched < offset) {
        matched += 1;
        continue;
      }
      if (entries.length >= limit) {
        hasMore = true;
        break;
      }
      entries.push(entry);
      matched += 1;
    }
    return { entries, limit, offset, hasMore };
  }

  // 兼容旧行为：list() 仅读取当前日志文件（供周报等旧调用与既有测试使用）；
  // 分页/筛选/导出请使用 query()/exportData()（跨轮转归档）。
  async function list(input = 100) {
    if (typeof input === 'number') input = { limit: input };
    const limit = Math.min(500, Math.max(1, Math.trunc(Number(input.limit) || 100)));
    const entries = [];
    for await (const line of readLinesReverse(file)) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          entries.push(parsed);
          if (entries.length >= limit) break;
        }
      } catch { /* 忽略损坏行 */ }
    }
    return entries;
  }

  async function collect(filter, limit = EXPORT_LIMIT) {
    const entries = [];
    for await (const entry of iterateDesc()) {
      if (!matchEntry(entry, filter)) continue;
      entries.push(entry);
      if (entries.length >= limit) break;
    }
    return entries;
  }

  async function exportData(formatInput = 'json', input = {}) {
    const format = String(formatInput || 'json').toLowerCase();
    if (format !== 'json' && format !== 'csv') throw new PanelError(400, '导出格式只能是 csv 或 json');
    const filter = normalizeFilter(input);
    const entries = await collect(filter);
    if (format === 'csv') {
      const lines = ['\uFEFFtime,action,target,ok,status,message,remote,prevHash,hash', ...entries.map(csvLine)];
      return { format, contentType: 'text/csv; charset=utf-8', filename: 'litepanel-audit.csv', count: entries.length, body: `${lines.join('\r\n')}\r\n` };
    }
    const payload = {
      schema: 'litepanel-audit-export/1',
      exportedAt: new Date(now()).toISOString(),
      filter: { from: filter.from, to: filter.to, action: filter.action, ok: filter.ok },
      count: entries.length,
      entries,
    };
    return { format, contentType: 'application/json; charset=utf-8', filename: 'litepanel-audit.json', count: entries.length, body: `${JSON.stringify(payload, null, 2)}\n` };
  }

  // 校验哈希链：按时间顺序逐文件逐行重算；旧日志（无 hash 字段）兼容；中间记录被改写/删除/乱序均可定位。
  async function verify() {
    const files = await orderedFiles();
    const errors = [];
    let total = 0;
    let chain = 0;
    let legacy = 0;
    let expectedPrev = null;
    let anchor = '';
    let brokenAt = null;
    let scannedBytes = 0;
    const addError = (file, line, index, entry, reason) => {
      const item = { file, line, index, action: entry?.action || '', time: entry?.time || '', reason };
      if (brokenAt === null) brokenAt = item;
      if (errors.length < 20) errors.push(item);
    };
    for (const item of files) {
      let text;
      try {
        const info = await stat(item.abs);
        scannedBytes += info.size;
        if (scannedBytes > VERIFY_BYTES_LIMIT) {
          addError(item.name, 0, total, null, '审计日志总大小超过校验上限，已截断校验');
          break;
        }
        text = await readFile(item.abs, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        addError(item.name, 0, total, null, `读取失败（${error.code || error.message}）`);
        continue;
      }
      const lines = text.split('\n');
      for (let li = 0; li < lines.length; li += 1) {
        const raw = lines[li].trim();
        if (!raw) continue;
        const index = total;
        total += 1;
        let rec;
        try {
          rec = JSON.parse(raw);
        } catch {
          addError(item.name, li + 1, index, null, 'JSON 行损坏，无法解析');
          continue;
        }
        if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
          addError(item.name, li + 1, index, null, '记录不是有效对象');
          continue;
        }
        if (typeof rec.hash !== 'string' || typeof rec.prevHash !== 'string') {
          if (chain > 0) addError(item.name, li + 1, index, rec, '哈希链中出现缺少 hash/prevHash 的记录');
          else legacy += 1;
          continue;
        }
        if (expectedPrev === null) {
          anchor = rec.prevHash;
          expectedPrev = rec.prevHash;
        }
        if (rec.prevHash !== expectedPrev) {
          addError(item.name, li + 1, index, rec, `prevHash 与上一条记录哈希不一致（断链）：期望 ${expectedPrev.slice(0, 12)}…，实际 ${rec.prevHash.slice(0, 12)}…`);
        } else if (rec.hash !== hashRecord(rec)) {
          addError(item.name, li + 1, index, rec, '记录内容与 hash 不一致（疑似被篡改）');
        }
        expectedPrev = rec.hash;
        chain += 1;
      }
    }
    const result = {
      ok: brokenAt === null,
      total,
      chain,
      legacy,
      anchor,
      head: chain > 0 ? expectedPrev : '',
      brokenAt,
      errors,
      files: files.map((item) => item.name),
      checkedAt: new Date(now()).toISOString(),
    };
    lastVerify = result;
    return result;
  }

  async function configure(options = {}) {
    if (options.maxBytes !== undefined) {
      const value = Number(options.maxBytes);
      if (!Number.isFinite(value) || value < 64 * 1024 || value > 100 * 1024 * 1024) throw configError('审计单文件最大体积必须在 64 KB 到 100 MB 之间');
      config.maxBytes = Math.trunc(value);
    }
    if (options.retentionDays !== undefined) {
      const days = Number(options.retentionDays);
      if (!Number.isInteger(days) || days < 1 || days > 3650) throw configError('审计保留天数必须是 1-3650 的整数');
      config.retentionDays = days;
    }
    return { ...config };
  }

  async function init(options = {}) {
    await configure(options);
    lastHash = await recoverHead();
    loaded = true;
    const pruned = await pruneArchives();
    const result = await verify();
    lastHash = result.head || AUDIT_GENESIS;
    if (!result.ok) {
      const target = logger || console;
      target.error?.(`[audit] 审计哈希链校验失败：共 ${result.total} 条，断链/异常 ${result.errors.length} 处；首个异常：${result.brokenAt?.file}:${result.brokenAt?.line} ${result.brokenAt?.reason}`);
    }
    return { ...result, pruned };
  }

  function chainStatus() {
    if (lastVerify) return { ...lastVerify, errors: lastVerify.errors.slice(0, 5) };
    return null;
  }

  async function ensureLoaded() {
    if (loaded) return;
    lastHash = await recoverHead();
    loaded = true;
  }

  const api = {
    log: (entry) => {
      if (!loaded) {
        queue = queue.then(async () => { if (!loaded) { await ensureLoaded(); } });
      }
      return log(entry);
    },
    list,
    query,
    exportData,
    verify,
    configure,
    init,
    chainStatus,
    maxEntries,
    flush: () => { if (!loaded) queue = queue.then(async () => { if (!loaded) { await ensureLoaded(); } }); return queue; },
  };
  return api;
}
