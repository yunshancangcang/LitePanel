#!/usr/bin/env node
// 使用本地私钥签名 release.json（Ed25519 优先；也支持 RSA/ECDSA）。私钥不进入发布包、不写入日志。
import path from 'node:path';
import { createPrivateKey, sign } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const args = {};
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (!arg.startsWith('--')) continue;
  const key = arg.slice(2);
  const next = process.argv[i + 1];
  if (next === undefined || next.startsWith('--')) args[key] = true;
  else { args[key] = next; i += 1; }
}

async function main() {
  if (!args.key || !args.in || !args.out) throw new Error('用法：sign-release.mjs --key <私钥 PEM> --in <release.json> --out <release.json.sig>');
  const keyPem = await readFile(path.resolve(String(args.key)), 'utf8');
  const data = await readFile(path.resolve(String(args.in)));
  const privateKey = createPrivateKey(keyPem);
  const algorithm = privateKey.asymmetricKeyType === 'ed25519' || privateKey.asymmetricKeyType === 'ed448' ? null : 'sha256';
  const signature = sign(algorithm, data, privateKey);
  await writeFile(path.resolve(String(args.out)), signature, { mode: 0o644 });
  console.log(JSON.stringify({ ok: true, keyType: privateKey.asymmetricKeyType, bytes: signature.length }));
}

main().catch((error) => {
  console.error(`签名失败：${error.message}`);
  process.exit(1);
});
