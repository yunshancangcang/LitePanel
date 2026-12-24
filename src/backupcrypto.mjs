import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { PanelError } from './errors.mjs';

// 备份加密：AES-256-GCM 认证加密，密钥只从独立密钥文件读取，不写入设置、元数据或备份归档。
// 归档文件布局：magic "LPBK1\0" (6) | iv (12) | authTag (16) | ciphertext；AAD 绑定备份编号，防止密文跨备份调包。
export const BACKUP_KEY_BYTES = 32;
const MAGIC = Buffer.from('LPBK1\0', 'latin1');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const ALG = 'aes-256-gcm';

function aadFor(id) {
  return Buffer.from(`litepanel-backup-v1:${id}`, 'utf8');
}

export function keyFingerprint(key) {
  if (!Buffer.isBuffer(key) || key.length !== BACKUP_KEY_BYTES) throw new Error('备份密钥长度必须为 32 字节');
  return createHash('sha256').update(Buffer.concat([Buffer.from('litepanel-backup-key-id-v1\0', 'utf8'), key])).digest('hex').slice(0, 16);
}

export function parseBackupKey(raw) {
  const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8');
  if (buffer.length === BACKUP_KEY_BYTES) return Buffer.from(buffer);
  const text = buffer.toString('utf8').trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex');
  if (/^[A-Za-z0-9+/]{43}=$/.test(text)) {
    const decoded = Buffer.from(text, 'base64');
    if (decoded.length === BACKUP_KEY_BYTES) return decoded;
  }
  throw new Error('密钥必须是 32 字节原始数据、64 位十六进制或 32 字节的 Base64 文本');
}

export async function loadBackupKey(file) {
  if (!file) throw new Error('缺少备份密钥文件路径');
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    throw new Error(`无法读取备份加密密钥文件（${error.code || error.message}）`);
  }
  if (info.isSymbolicLink() || !info.isFile()) throw new Error('备份加密密钥必须是独立保管的普通文件（不能是符号链接）');
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) throw new Error('备份加密密钥文件权限过宽，请设置为 0600（或 0400）');
  let raw;
  try {
    raw = await readFile(file);
  } catch (error) {
    throw new Error(`无法读取备份加密密钥文件（${error.code || error.message}）`);
  }
  if (raw.length > 4096) throw new Error('备份加密密钥文件内容过长');
  try {
    return parseBackupKey(raw);
  } catch (error) {
    throw new Error(`备份加密密钥无效：${error.message}`);
  }
}

export function encryptBackup(id, plaintext, key) {
  if (typeof id !== 'string' || !id) throw new Error('缺少备份编号');
  if (!Buffer.isBuffer(plaintext)) throw new Error('备份内容无效');
  if (!Buffer.isBuffer(key) || key.length !== BACKUP_KEY_BYTES) throw new Error('备份密钥长度必须为 32 字节');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALG, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aadFor(id));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: ALG,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: Buffer.concat([MAGIC, iv, tag, ciphertext]),
  };
}

export function isEncryptedArchive(buffer) {
  return Buffer.isBuffer(buffer)
    && buffer.length >= MAGIC.length + IV_BYTES + TAG_BYTES
    && buffer.subarray(0, MAGIC.length).equals(MAGIC);
}

export function decryptBackup(id, envelope, key) {
  if (!Buffer.isBuffer(key) || key.length !== BACKUP_KEY_BYTES) {
    throw new PanelError(409, '备份已加密，但未配置解密密钥（PANEL_BACKUP_KEY_FILE）', { code: 'BACKUP_KEY_REQUIRED' });
  }
  if (!isEncryptedArchive(envelope)) throw new PanelError(400, '备份加密格式无效或已损坏');
  const start = MAGIC.length;
  const iv = envelope.subarray(start, start + IV_BYTES);
  const tag = envelope.subarray(start + IV_BYTES, start + IV_BYTES + TAG_BYTES);
  const ciphertext = envelope.subarray(start + IV_BYTES + TAG_BYTES);
  try {
    const decipher = createDecipheriv(ALG, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aadFor(id));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new PanelError(400, '备份解密失败：密钥不匹配或密文被篡改', { code: 'BACKUP_DECRYPT_FAILED' });
  }
}
