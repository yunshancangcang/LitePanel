import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createFiles } from '../src/files.mjs';
import { PanelError } from '../src/errors.mjs';
import { tempDir } from './helpers.mjs';

async function setup(options = {}) {
  const root = await tempDir('litepanel-files-');
  const files = await createFiles({ root, maxUploadBytes: 8, maxReadBytes: 12, maxEditBytes: 24, ...options });
  return { root, files };
}

const isPanel = (status, pattern) => (error) => error instanceof PanelError && error.status === status && (!pattern || pattern.test(error.message));

test('文件模块：新建、读取、编辑、校验冲突与列表', async (t) => {
  const { root, files } = await setup();
  t.after(() => import('node:fs/promises').then((fs) => fs.rm(root, { recursive: true, force: true })));
  assert.equal(files.root, await import('node:fs/promises').then((fs) => fs.realpath(root)));

  const created = await files.writeText('notes.txt', 'hello world', {});
  assert.equal(created.created, true);
  assert.equal(created.path, 'notes.txt');
  const read = await files.readText('notes.txt');
  assert.equal(read.content, 'hello world');
  assert.equal(read.binary, false);
  assert.equal(read.tooLarge, false);
  assert.equal(read.sha256, created.sha256);

  const updated = await files.writeText('notes.txt', 'updated', { expectedSha256: created.sha256 });
  assert.equal(updated.created, false);
  const conflict = files.writeText('notes.txt', 'other', { expectedSha256: created.sha256 });
  await assert.rejects(conflict, isPanel(409, /已被修改/));
  assert.equal((await files.readText('notes.txt')).content, 'updated');

  await assert.rejects(files.writeText('notes.txt', 'x', { mustNotExist: true }), isPanel(409, /未覆盖/));
  const createdOnly = await files.writeText('fresh.txt', '', { mustNotExist: true });
  assert.equal(createdOnly.created, true);
  assert.equal((await files.readText('fresh.txt')).content, '');

  await assert.rejects(files.writeText('big.txt', 'x'.repeat(25), {}), isPanel(413, /在线编辑上限/));
  await assert.rejects(files.writeText('notes.txt', 123, {}), isPanel(400, /必须是文本/));
  await assert.rejects(files.writeText('missing/dir/a.txt', 'a'), isPanel(404, /上级目录不存在/));
  await assert.rejects(files.writeText('notes.txt/inner.txt', 'a'), isPanel(400, /不是目录/));

  const listing = await files.list('');
  assert.equal(listing.path, '');
  assert.deepEqual(listing.entries.map((entry) => entry.name), ['fresh.txt', 'notes.txt']);
  assert.equal(listing.entries[0].type, 'file');
  assert.equal((await files.list('')).entries[1].size, 7);

  const long = await files.writeText('long.txt', '1234567890123', {});
  assert.equal(long.size, 13);
  const tooLargeRead = await files.readText('long.txt');
  assert.equal(tooLargeRead.tooLarge, true);
  assert.equal(tooLargeRead.content, '');
  assert.equal(tooLargeRead.sha256, null);

  const binary = await files.writeUpload('', 'bin.dat', Buffer.from([0, 1, 2, 3]));
  assert.equal(binary.path, 'bin.dat');
  const binRead = await files.readText('bin.dat');
  assert.equal(binRead.binary, true);
  assert.equal(binRead.content, '');
  const badUtf8 = await files.writeUpload('', 'bad.txt', Buffer.from([0xff, 0xfe]));
  assert.equal(badUtf8.path, 'bad.txt');
  assert.equal((await files.readText('bad.txt')).binary, true);
});

test('文件模块：目录、上传、下载与删除限制', async (t) => {
  const { root, files } = await setup();
  t.after(() => import('node:fs/promises').then((fs) => fs.rm(root, { recursive: true, force: true })));

  assert.deepEqual(await files.mkdir('docs'), { path: 'docs', type: 'dir' });
  await assert.rejects(files.mkdir('docs'), isPanel(409, /已存在/));
  await assert.rejects(files.mkdir('missing/sub'), isPanel(404));
  await files.writeText('docs/a.txt', 'a');
  await assert.rejects(files.remove('docs'), isPanel(409, /非空/));
  assert.equal((await files.fileForDownload('docs/a.txt')).name, 'a.txt');
  await assert.rejects(files.fileForDownload('docs'), isPanel(400, /只能下载普通文件/));
  await files.remove('docs/a.txt');
  assert.deepEqual(await files.remove('docs'), { path: 'docs', type: 'dir' });

  await assert.rejects(files.writeUpload('', 'too-big.bin', Buffer.alloc(9)), isPanel(413, /上传上限/));
  await assert.rejects(files.writeUpload('nope', 'x.txt', Buffer.from('x')), isPanel(404, /目录不存在/));
  await assert.rejects(files.writeUpload('', 'sub/x.txt', Buffer.from('x')), PanelError);
  await files.writeUpload('', 'up.txt', Buffer.from('12345678'));
  await assert.rejects(files.writeUpload('', 'up.txt', Buffer.from('again')), isPanel(409, /同名文件已存在/));
  await assert.rejects(files.writeUpload('', 'x.txt', 'not-buffer'), isPanel(400, /上传内容无效/));
  const listing = await files.list('');
  assert.ok(listing.entries.some((entry) => entry.name === 'up.txt'));

  await assert.rejects(files.remove(''), isPanel(400));
  await assert.rejects(files.remove('missing.txt'), isPanel(404));
  await assert.rejects(files.readText(''), isPanel(400));
  await assert.rejects(files.list('missing'), isPanel(404, /目录不存在/));
  await assert.rejects(files.list('up.txt'), isPanel(400, /不是目录/));
});

test('文件模块：拒绝路径穿越、绝对路径与反斜杠', async (t) => {
  const { root, files } = await setup();
  t.after(() => import('node:fs/promises').then((fs) => fs.rm(root, { recursive: true, force: true })));
  const badPaths = ['../secret.txt', 'docs/../../secret.txt', '/etc/passwd', '..', 'C:\\Windows\\win.ini', 'docs\\a.txt', 'a\u0000b'];
  for (const bad of badPaths) {
    await assert.rejects(files.readText(bad), isPanel(400), `readText 应拒绝：${bad}`);
    await assert.rejects(files.writeText(bad, 'x'), isPanel(400), `writeText 应拒绝：${bad}`);
    await assert.rejects(files.mkdir(bad), isPanel(400), `mkdir 应拒绝：${bad}`);
    await assert.rejects(files.remove(bad), isPanel(400), `remove 应拒绝：${bad}`);
    await assert.rejects(files.list(bad), isPanel(400), `list 应拒绝：${bad}`);
  }
  await assert.rejects(files.writeUpload('../outside', 'x.txt', Buffer.from('x')), isPanel(400));
});

test('文件模块：拒绝符号链接文件与目录（平台不支持创建链接时跳过）', async (t) => {
  const { root, files } = await setup();
  const outside = await tempDir('litepanel-outside-');
  t.after(async () => {
    const fs = await import('node:fs/promises');
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });
  await writeFile(path.join(outside, 'secret.txt'), 'secret');
  let linked = false;
  try {
    await symlink(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'), 'file');
    linked = true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'EINVAL', 'ENOSYS'].includes(error.code)) throw error;
  }
  let linkedDir = false;
  try {
    await symlink(outside, path.join(root, 'linkdir'), 'junction');
    linkedDir = true;
  } catch (error) {
    if (!['EPERM', 'EACCES', 'EINVAL', 'ENOSYS'].includes(error.code)) throw error;
  }
  if (!linked && !linkedDir) {
    t.skip('当前 Windows 环境不允许创建符号链接/联接');
    return;
  }
  const listing = await files.list('');
  if (linked) {
    const link = listing.entries.find((entry) => entry.name === 'link.txt');
    assert.equal(link.type, 'link');
    await assert.rejects(files.readText('link.txt'), isPanel(403, /符号链接/));
    await assert.rejects(files.writeText('link.txt', 'x'), isPanel(403, /符号链接/));
    await assert.rejects(files.mkdir('link.txt'), isPanel(403, /符号链接/));
    await assert.rejects(files.remove('link.txt'), isPanel(403, /符号链接/));
    await assert.rejects(files.fileForDownload('link.txt'), isPanel(403, /符号链接/));
    await assert.rejects(files.writeUpload('', 'link.txt', Buffer.from('x')), isPanel(403, /符号链接/));
    await assert.rejects(files.restoreFile('link.txt', Buffer.from('x')), isPanel(403, /符号链接/));
  }
  if (linkedDir) {
    await assert.rejects(files.list('linkdir'), isPanel(403, /符号链接/));
    await assert.rejects(files.writeText('linkdir/x.txt', 'x'), isPanel(403, /符号链接/));
    await assert.rejects(files.mkdir('linkdir/sub'), isPanel(403, /符号链接/));
    await assert.rejects(files.ensureDir('linkdir/deep'), isPanel(403, /符号链接/));
  }
});

test('文件模块：restoreFile 自动建目录并支持覆盖普通文件', async (t) => {
  const { root, files } = await setup();
  t.after(() => import('node:fs/promises').then((fs) => fs.rm(root, { recursive: true, force: true })));
  const first = await files.restoreFile('restore/a/b.bin', Buffer.from([9, 8, 7]));
  assert.equal(first.overwritten, false);
  assert.deepEqual([...await readFile(path.join(root, 'restore', 'a', 'b.bin'))], [9, 8, 7]);
  const second = await files.restoreFile('restore/a/b.bin', Buffer.from([1, 2]));
  assert.equal(second.overwritten, true);
  assert.deepEqual([...await readFile(path.join(root, 'restore', 'a', 'b.bin'))], [1, 2]);
  await mkdir(path.join(root, 'restore', 'folder'));
  await assert.rejects(files.restoreFile('restore/folder', Buffer.from('x')), isPanel(409, /不是普通文件/));
  await assert.rejects(files.restoreFile('../escape.txt', Buffer.from('x')), isPanel(400));
  const dirOnly = await files.ensureDir('new/nested');
  assert.equal(dirOnly, 'new/nested');
});
