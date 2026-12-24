import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { ROOT, tempDir } from './helpers.mjs';

const execFileAsync = promisify(execFile);

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

async function runNode(script, args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], { cwd: ROOT });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout || '', stderr: error.stderr || '' };
  }
}

async function makeRelease(base, version = '3.0.0-rc.2') {
  const dir = path.join(base, 'pkg');
  await mkdir(path.join(dir, 'src'), { recursive: true });
  const files = {
    'package.json': JSON.stringify({ name: 'litepanel', version }, null, 2) + '\n',
    'server.mjs': '// fake server for release verification test\n',
    'src/app.mjs': 'export const ok = true;\n',
  };
  const manifestFiles = [];
  for (const [rel, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    await writeFile(path.join(dir, ...rel.split('/')), data);
    manifestFiles.push({ path: rel, size: data.length, sha256: sha256(data) });
  }
  const manifest = { format: 1, name: 'litepanel', version, files: manifestFiles };
  const manifestRaw = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(path.join(dir, 'release.json'), manifestRaw);
  return { dir, manifestRaw };
}

async function makeKeys(base) {
  await mkdir(base, { recursive: true });
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const priv = path.join(base, 'release-key.pem');
  const pub = path.join(base, 'release-pub.pem');
  await writeFile(priv, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  await writeFile(pub, publicKey.export({ type: 'spki', format: 'pem' }));
  return { priv, pub };
}

test('发布包签名与校验：Ed25519 签名通过；篡改文件/清单/签名、额外文件、路径穿越与版本不符均被拒绝', async (t) => {
  const base = await tempDir('litepanel-release-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const { dir, manifestRaw } = await makeRelease(base);
  const { priv, pub } = await makeKeys(base);
  const sig = path.join(dir, 'release.json.sig');

  const signed = await runNode('sign-release.mjs', ['--key', priv, '--in', path.join(dir, 'release.json'), '--out', sig]);
  assert.equal(signed.code, 0, signed.stderr);
  assert.equal(JSON.parse(signed.stdout).keyType, 'ed25519');

  const ok = await runNode('verify-release.mjs', ['--dir', dir, '--pubkey', pub, '--version', '3.0.0-rc.2']);
  assert.equal(ok.code, 0, ok.stderr);
  const okJson = JSON.parse(ok.stdout);
  assert.equal(okJson.ok, true);
  assert.equal(okJson.version, '3.0.0-rc.2');
  assert.equal(okJson.files, 3);
  assert.equal(okJson.signature, 'verified');
  assert.equal(okJson.manifestSha256, sha256(Buffer.from(manifestRaw, 'utf8')));

  // 未指定公钥时必须显式允许未签名，否则拒绝
  assert.equal((await runNode('verify-release.mjs', ['--dir', dir])).code, 1);
  const unsigned = await runNode('verify-release.mjs', ['--dir', dir, '--allow-unsigned']);
  assert.equal(unsigned.code, 0, unsigned.stderr);
  assert.equal(JSON.parse(unsigned.stdout).signature, 'skipped');

  // 版本不符
  assert.equal((await runNode('verify-release.mjs', ['--dir', dir, '--pubkey', pub, '--version', '9.9.9'])).code, 1);

  // 缺少签名文件
  const noSigDir = path.join(base, 'nosig');
  await mkdir(noSigDir, { recursive: true });
  for (const rel of ['package.json', 'server.mjs', 'src/app.mjs', 'release.json']) {
    const target = path.join(noSigDir, ...rel.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, await readFile(path.join(dir, ...rel.split('/'))));
  }
  assert.equal((await runNode('verify-release.mjs', ['--dir', noSigDir, '--pubkey', pub])).code, 1);

  // 文件被篡改（同长度）→ SHA-256 不匹配
  const original = await readFile(path.join(dir, 'server.mjs'));
  await writeFile(path.join(dir, 'server.mjs'), Buffer.from(original.toString('utf8').replace('fake', 'evil')));
  const tampered = await runNode('verify-release.mjs', ['--dir', dir, '--pubkey', pub]);
  assert.equal(tampered.code, 1);
  assert.match(tampered.stderr, /SHA-256/);
  await writeFile(path.join(dir, 'server.mjs'), original);
  assert.equal((await runNode('verify-release.mjs', ['--dir', dir, '--pubkey', pub])).code, 0);

  // 清单被篡改但复用旧签名 → 签名校验失败
  const tamperedManifest = manifestRaw.replace('"version": "3.0.0-rc.2"', '"version": "3.0.0-rc.3"');
  assert.notEqual(tamperedManifest, manifestRaw);
  await writeFile(path.join(dir, 'release.json'), tamperedManifest);
  const badSig = await runNode('verify-release.mjs', ['--dir', dir, '--pubkey', pub]);
  assert.equal(badSig.code, 1);
  assert.match(badSig.stderr, /签名验证失败/);
  await writeFile(path.join(dir, 'release.json'), manifestRaw);

  // 额外文件
  const extra = path.join(dir, 'src', 'evil.mjs');
  await writeFile(extra, 'export default 1;\n');
  const extraRes = await runNode('verify-release.mjs', ['--dir', dir, '--pubkey', pub]);
  assert.equal(extraRes.code, 1);
  assert.match(extraRes.stderr, /清单外文件/);
  await rm(extra);

  // 用另一把密钥签名 → 公钥不匹配
  const other = await makeKeys(path.join(base, 'other'));
  const badKeySig = path.join(base, 'other.sig');
  assert.equal((await runNode('sign-release.mjs', ['--key', other.priv, '--in', path.join(dir, 'release.json'), '--out', badKeySig])).code, 0);
  const wrongKey = await runNode('verify-release.mjs', ['--dir', dir, '--pubkey', pub, '--signature', badKeySig]);
  assert.equal(wrongKey.code, 1);
  assert.match(wrongKey.stderr, /签名验证失败/);
  const rightKey = await runNode('verify-release.mjs', ['--dir', dir, '--pubkey', other.pub, '--signature', badKeySig]);
  assert.equal(rightKey.code, 0, rightKey.stderr);

  // 路径穿越条目
  await writeFile(path.join(dir, 'release.json'), JSON.stringify({
    format: 1, name: 'litepanel', version: '3.0.0-rc.2',
    files: [{ path: '../escape', size: 1, sha256: '0'.repeat(64) }],
  }));
  const traversal = await runNode('verify-release.mjs', ['--dir', dir, '--allow-unsigned']);
  assert.equal(traversal.code, 1);
  assert.match(traversal.stderr, /路径/);

  // 清单缺失
  await rm(path.join(dir, 'release.json'));
  const missing = await runNode('verify-release.mjs', ['--dir', dir, '--allow-unsigned']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /release\.json/);
});

test('发布包签名与校验：RSA 私钥同样可用，清单不得列出自身', async (t) => {
  const base = await tempDir('litepanel-release-rsa-');
  t.after(() => rm(base, { recursive: true, force: true }));
  const { dir } = await makeRelease(base, '3.0.0-rc.2');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const priv = path.join(base, 'rsa-key.pem');
  const pub = path.join(base, 'rsa-pub.pem');
  await writeFile(priv, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  await writeFile(pub, publicKey.export({ type: 'spki', format: 'pem' }));
  const sig = path.join(dir, 'release.json.sig');
  const signed = await runNode('sign-release.mjs', ['--key', priv, '--in', path.join(dir, 'release.json'), '--out', sig]);
  assert.equal(signed.code, 0, signed.stderr);
  const verified = await runNode('verify-release.mjs', ['--dir', dir, '--pubkey', pub]);
  assert.equal(verified.code, 0, verified.stderr);
  assert.equal(JSON.parse(verified.stdout).signature, 'verified');

  const manifest = JSON.parse(await readFile(path.join(dir, 'release.json'), 'utf8'));
  manifest.files.push({ path: 'release.json', size: 1, sha256: '0'.repeat(64) });
  await writeFile(path.join(dir, 'release.json'), JSON.stringify(manifest));
  const bad = await runNode('verify-release.mjs', ['--dir', dir, '--allow-unsigned']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /release\.json/);
});
