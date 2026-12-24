#!/usr/bin/env node
// 离线发布包校验：逐文件 SHA-256 + 文件清单完整性 + 可选 Ed25519/RSA 签名验证；零第三方依赖，升级脚本调用。
import path from 'node:path';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i += 1; }
  }
  return out;
}

function bad(message) {
  throw new Error(message);
}

function safeRelPath(value) {
  if (typeof value !== 'string' || !value || value.length > 512) bad('清单文件路径无效');
  if (value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) bad(`清单文件路径不安全：${value}`);
  if (value.split('/').some((part) => !part || part === '.' || part === '..')) bad(`清单文件路径包含空段或 ..：${value}`);
  return value;
}

async function walk(root, rel = '', files = []) {
  const abs = rel ? path.join(root, ...rel.split('/')) : root;
  const entries = await readdir(abs, { withFileTypes: true });
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) bad(`发布包不允许符号链接：${childRel}`);
    if (entry.isDirectory()) {
      await walk(root, childRel, files);
    } else if (entry.isFile()) {
      files.push(childRel);
    } else {
      bad(`发布包包含特殊文件：${childRel}`);
    }
    if (files.length > 10000) bad('发布包文件数量超过上限');
  }
  return files;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dir) bad('用法：verify-release.mjs --dir <发布目录> --pubkey <公钥 PEM> [--signature <签名文件>] [--version <版本>] [--allow-unsigned]');
  const root = await realpath(path.resolve(String(args.dir)));
  const manifestPath = path.join(root, 'release.json');
  let manifestRaw;
  try {
    manifestRaw = await readFile(manifestPath);
  } catch {
    bad('发布包缺少 release.json');
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestRaw.toString('utf8'));
  } catch {
    bad('release.json 无法解析');
  }
  if (!manifest || manifest.format !== 1 || manifest.name !== 'litepanel') bad('release.json 格式或名称无效');
  if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)) bad('release.json 版本号无效');
  if (args.version && manifest.version !== String(args.version)) bad(`发布包版本不匹配：期望 ${args.version}，实际 ${manifest.version}`);
  if (!Array.isArray(manifest.files) || !manifest.files.length) bad('release.json 文件清单为空');
  if (manifest.files.length > 10000) bad('release.json 文件数量超过上限');

  const expected = new Map();
  for (const item of manifest.files) {
    if (!item || typeof item !== 'object') bad('release.json 文件条目无效');
    const rel = safeRelPath(item.path);
    if (expected.has(rel)) bad(`release.json 文件条目重复：${rel}`);
    if (!Number.isInteger(item.size) || item.size < 0 || typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.sha256)) bad(`release.json 条目字段无效：${rel}`);
    if (rel === 'release.json' || rel === 'release.json.sig') bad('release.json 不应列出自有清单/签名文件');
    expected.set(rel, item);
  }
  const actual = await walk(root, '');
  const extra = actual.filter((rel) => rel !== 'release.json' && rel !== 'release.json.sig' && !expected.has(rel));
  if (extra.length) bad(`发布包包含清单外文件：${extra.slice(0, 5).join(', ')}`);
  let total = 0;
  for (const [rel, item] of expected) {
    const abs = path.join(root, ...rel.split('/'));
    const info = await lstat(abs).catch(() => null);
    if (!info || !info.isFile() || info.isSymbolicLink()) bad(`发布包缺少普通文件：${rel}`);
    const buffer = await readFile(abs);
    total += buffer.length;
    if (buffer.length > 64 * 1024 * 1024) bad(`发布包文件过大：${rel}`);
    if (buffer.length !== item.size) bad(`文件大小不匹配：${rel}`);
    if (sha256(buffer) !== item.sha256) bad(`文件 SHA-256 不匹配：${rel}`);
  }

  let signatureState = 'skipped';
  const pubkeyPath = args.pubkey ? path.resolve(String(args.pubkey)) : '';
  if (!pubkeyPath && !args['allow-unsigned']) bad('必须提供 --pubkey 验证发布包签名（或显式 --allow-unsigned）');
  if (pubkeyPath) {
    const sigPath = args.signature ? path.resolve(String(args.signature)) : path.join(root, 'release.json.sig');
    let pubPem;
    let signature;
    try {
      pubPem = await readFile(pubkeyPath, 'utf8');
      signature = await readFile(sigPath);
    } catch (error) {
      bad(`读取公钥或签名文件失败：${error.code || error.message}`);
    }
    let publicKey;
    try {
      publicKey = createPublicKey(pubPem);
    } catch {
      bad('发布公钥不是有效的 PEM 公钥');
    }
    if (!signature.length || signature.length > 16384) bad('签名文件为空或过大');
    const algorithm = publicKey.asymmetricKeyType === 'ed25519' || publicKey.asymmetricKeyType === 'ed448' ? null : 'sha256';
    let valid = false;
    try {
      valid = verify(algorithm, manifestRaw, publicKey, signature);
    } catch {
      valid = false;
    }
    if (!valid) bad('release.json 签名验证失败（公钥不匹配或清单被篡改）');
    signatureState = 'verified';
  }
  console.log(JSON.stringify({
    ok: true, name: manifest.name, version: manifest.version, files: expected.size, bytes: total,
    manifestSha256: sha256(manifestRaw), signature: signatureState,
  }));
}

main().catch((error) => {
  console.error(`发布包校验失败：${error.message}`);
  process.exit(1);
});
