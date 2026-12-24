import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createTarGz, extractTarGz } from '../src/tar.mjs';
import { PanelError } from '../src/errors.mjs';

const isPanel = (status, pattern) => (error) => error instanceof PanelError && error.status === status && (!pattern || pattern.test(error.message));

test('tar.gz 读写往返：普通文件、多级路径、长路径与中文名称', () => {
  const longName = `${'a'.repeat(40)}/${'b'.repeat(40)}/${'c'.repeat(90)}.txt`;
  const unicodeLong = `${'目录/'.repeat(10)}${'文'.repeat(30)}.txt`;
  const entries = [
    { name: 'manifest.json', data: Buffer.from('{"format":1}'), mtime: 1_700_000_000_000 },
    { name: 'payload/notes.txt', data: Buffer.from('hello 世界', 'utf8'), mtime: 1_700_000_001_000 },
    { name: `payload/${longName}`, data: Buffer.alloc(513, 7) },
    { name: `payload/${unicodeLong}`, data: Buffer.from('中文内容') },
  ];
  const archive = createTarGz(entries);
  assert.ok(Buffer.isBuffer(archive));
  const out = extractTarGz(archive);
  assert.equal(out.length, entries.length);
  assert.deepEqual(out.map((entry) => entry.name), entries.map((entry) => entry.name));
  assert.equal(out[0].data.toString('utf8'), '{"format":1}');
  assert.equal(out[1].data.toString('utf8'), 'hello 世界');
  assert.equal(out[1].mtime, 1_700_000_001_000);
  assert.equal(out[2].data.length, 513);
  assert.equal(out[3].data.toString('utf8'), '中文内容');
});

test('tar.gz 写入时拒绝非法名称、重复条目与超限内容', () => {
  for (const bad of ['', '../escape.txt', 'payload/../../x', '/abs.txt', 'a\\b', 'dir/', 'a//b', 'dir/./x']) {
    assert.throws(() => createTarGz([{ name: bad, data: Buffer.from('x') }]), isPanel(400), `应拒绝：${JSON.stringify(bad)}`);
  }
  assert.throws(() => createTarGz([
    { name: 'a.txt', data: Buffer.from('1') },
    { name: 'a.txt', data: Buffer.from('2') },
  ]), isPanel(400, /重复/));
  assert.throws(() => createTarGz([{ name: 'big.bin', data: Buffer.alloc(600) }], { maxBytes: 500 }), isPanel(413, /超过大小上限/));
  const hugeName = `${'a'.repeat(120)}/${'b'.repeat(120)}`;
  assert.throws(() => createTarGz([{ name: hugeName, data: Buffer.from('x') }]), isPanel(400, /文件名过长/));
  assert.throws(() => createTarGz([null]), isPanel(400));
});

test('tar.gz 解包拒绝损坏文件、错误校验和与非普通文件类型', () => {
  assert.throws(() => extractTarGz(Buffer.from('not gzip')), isPanel(400, /损坏/));
  const raw = gunzipSync(createTarGz([{ name: 'oops.txt', data: Buffer.from('hello') }]));

  const badChecksum = Buffer.from(raw);
  badChecksum[0] ^= 0xff;
  assert.throws(() => extractTarGz(gzipSync(badChecksum)), isPanel(400, /校验和/));

  const symlink = Buffer.from(raw);
  symlink[156] = '2'.charCodeAt(0);
  symlink.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += symlink[i];
  symlink.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  assert.throws(() => extractTarGz(gzipSync(symlink)), isPanel(400, /非普通文件/));

  const traversal = Buffer.from(raw);
  traversal.write('./../evil.txt', 0, 100, 'utf8');
  traversal.fill(0x20, 148, 156);
  sum = 0;
  for (let i = 0; i < 512; i += 1) sum += traversal[i];
  traversal.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  assert.throws(() => extractTarGz(gzipSync(traversal)), isPanel(400, /不安全路径/));

  const truncated = raw.subarray(0, 512 + 3);
  assert.throws(() => extractTarGz(gzipSync(truncated)), isPanel(400, /不完整/));
});

test('tar.gz 解包执行条目数量与解压大小上限', () => {
  const archive = createTarGz([
    { name: 'a.txt', data: Buffer.alloc(100) },
    { name: 'b.txt', data: Buffer.alloc(100) },
  ]);
  assert.throws(() => extractTarGz(archive, { maxEntries: 1 }), isPanel(413, /条目数量/));
  assert.throws(() => extractTarGz(archive, { maxBytes: 150 }), isPanel(413, /超过大小上限/));
  const duplicateArchive = (() => {
    const a = createTarGz([{ name: 'dup.txt', data: Buffer.from('1') }]);
    const raw1 = gunzipSync(a);
    const header = raw1.subarray(0, 1024);
    const raw2 = Buffer.concat([header, header, Buffer.alloc(1024)]);
    return gzipSync(raw2);
  })();
  assert.throws(() => extractTarGz(duplicateArchive), isPanel(400, /重复条目/));
});
