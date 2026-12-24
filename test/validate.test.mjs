import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  normalizeRel, normalizeName, normalizeDomain, normalizePort, normalizeTls, normalizeLines,
  normalizeBackupId, unitAllowed, containerAllowed, isInside, normalizeBackupSource,
} from '../src/validate.mjs';
import { createConfirmService } from '../src/confirm.mjs';
import { canonicalTarget, isMutationAction } from '../src/policy.mjs';
import { PanelError } from '../src/errors.mjs';

test('normalizeRel 规范化合法相对路径', () => {
  assert.equal(normalizeRel('a/b/c.txt'), 'a/b/c.txt');
  assert.equal(normalizeRel('a//b/./c.txt'), 'a/b/c.txt');
  assert.equal(normalizeRel('', { allowEmpty: true }), '');
  assert.equal(normalizeRel('中文 目录/文件-1.txt'), '中文 目录/文件-1.txt');
});

test('normalizeRel 拒绝穿越、绝对路径与非法字符', () => {
  for (const bad of ['..', '../etc/passwd', 'a/../../b', '/etc/passwd', 'C:\\Windows', 'a\\b', 'a\u0000b', 'a:b', 'trail.', ' lead', 'a\nb']) {
    assert.throws(() => normalizeRel(bad), (error) => error instanceof PanelError && error.status === 400, `应拒绝：${JSON.stringify(bad)}`);
  }
  assert.throws(() => normalizeRel('', { allowEmpty: false }), PanelError);
  assert.throws(() => normalizeRel(123), PanelError);
  assert.throws(() => normalizeRel('a'.repeat(2000)), PanelError);
});

test('normalizeName 拒绝多级路径', () => {
  assert.equal(normalizeName('notes.txt'), 'notes.txt');
  assert.throws(() => normalizeName('a/b'), PanelError);
  assert.throws(() => normalizeName('..'), PanelError);
  assert.throws(() => normalizeName(''), PanelError);
});

test('域名、端口、TLS、行数与备份编号校验', () => {
  assert.equal(normalizeDomain(' App.Example.COM '), 'app.example.com');
  assert.equal(normalizeDomain('sub-1.example.co'), 'sub-1.example.co');
  for (const bad of ['', 'localhost', 'http://a.com', 'a.com/path', 'a.com:8080', 'bad_domain.com', '-a.com', 'a-.com', '1.2.3.4', 'a..com']) {
    assert.throws(() => normalizeDomain(bad), PanelError, `应拒绝域名：${bad}`);
  }
  assert.equal(normalizePort('8080'), 8080);
  assert.equal(normalizePort(443), 443);
  for (const bad of [0, 65536, 1.5, 'abc', '', -1, null]) assert.throws(() => normalizePort(bad), PanelError);
  assert.equal(normalizeTls(undefined), 'auto');
  assert.equal(normalizeTls('internal'), 'internal');
  assert.throws(() => normalizeTls('selfsigned'), PanelError);
  assert.equal(normalizeLines('999'), 300);
  assert.equal(normalizeLines('1'), 10);
  assert.equal(normalizeLines('abc', { fallback: 100 }), 100);
  assert.equal(normalizeLines('', { fallback: 50 }), 50);
  assert.equal(normalizeBackupId('bk-20260101-120000-ab12'), 'bk-20260101-120000-ab12');
  assert.throws(() => normalizeBackupId('../x'), PanelError);
  assert.throws(() => normalizeBackupId('bk-2026-1'), PanelError);
});

test('白名单校验拒绝未列出的服务与容器', () => {
  assert.equal(unitAllowed('nginx', ['nginx.service']), 'nginx.service');
  assert.equal(unitAllowed('ssh.service', ['ssh.service']), 'ssh.service');
  assert.throws(() => unitAllowed('docker', ['nginx.service']), /白名单/);
  assert.throws(() => unitAllowed('nginx; rm -rf /', ['nginx.service']), /白名单/);
  assert.throws(() => unitAllowed('nginx.service --now', ['nginx.service']), /白名单/);
  assert.equal(containerAllowed('web-1', ['web-1']), 'web-1');
  assert.throws(() => containerAllowed('other', ['web-1']), /白名单/);
  assert.throws(() => containerAllowed('web;id', ['web-1']), /白名单/);
  assert.throws(() => containerAllowed('web-1', []), /白名单/);
});

test('isInside 与备份来源校验', () => {
  const parent = path.resolve('/srv/files');
  assert.equal(isInside(parent, path.join(parent, 'a', 'b')), true);
  assert.equal(isInside(parent, parent), true);
  assert.equal(isInside(parent, path.resolve('/srv/files2')), false);
  assert.equal(isInside(parent, path.resolve('/srv')), false);
  assert.equal(normalizeBackupSource('files', ''), '');
  assert.equal(normalizeBackupSource('sqlite', 'data/app.db'), 'data/app.db');
  assert.throws(() => normalizeBackupSource('sqlite', 'data/app.txt'), PanelError);
  assert.throws(() => normalizeBackupSource('sqlite', ''), PanelError);
});

test('确认服务：一次性、过期、动作与目标绑定', () => {
  let current = 1000;
  let counter = 0;
  const service = createConfirmService({ ttlMs: 1000, now: () => current, random: () => `token-${String(++counter).padStart(20, '0')}` });
  const issued = service.issue({ action: 'files.write', target: 'a.txt', summary: '写入' });
  assert.equal(service.size(), 1);
  assert.equal(service.consume(issued.token, 'files.write', 'a.txt').ok, true);
  assert.equal(service.consume(issued.token, 'files.write', 'a.txt').ok, false, '令牌不能复用');
  assert.equal(service.consume('short', 'files.write', 'a.txt').ok, false);

  const issued2 = service.issue({ action: 'files.write', target: 'b.txt', summary: '写入' });
  const wrong = service.consume(issued2.token, 'files.write', 'c.txt');
  assert.equal(wrong.ok, false);
  assert.match(wrong.reason, /不一致/);
  assert.equal(service.consume(issued2.token, 'files.write', 'b.txt').ok, false, '不匹配的尝试也会作废令牌');

  const issued3 = service.issue({ action: 'files.write', target: 'd.txt', summary: '写入' });
  current += 1001;
  const expired = service.consume(issued3.token, 'files.write', 'd.txt');
  assert.equal(expired.ok, false);
  assert.match(expired.reason, /过期/);
  assert.equal(service.size(), 0);
});

test('canonicalTarget 规范化确认目标并拒绝非法载荷', () => {
  const config = { systemdUnits: ['nginx.service'], dockerContainers: ['web'] };
  assert.equal(canonicalTarget('files.write', { path: 'a/./b.txt' }, config).target, 'a/b.txt');
  assert.throws(() => canonicalTarget('files.write', { path: '/a/b.txt' }, config), PanelError, '绝对路径应被拒绝');
  assert.equal(canonicalTarget('files.upload', { path: 'docs', name: 'x.txt' }, config).target, 'docs/x.txt');
  assert.equal(canonicalTarget('files.upload', { path: '', name: 'x.txt' }, config).target, 'x.txt');
  assert.equal(canonicalTarget('caddy.apply', { domain: 'App.Example.com', port: '8080', tls: 'auto' }, config).target, 'app.example.com|8080|auto');
  assert.equal(canonicalTarget('backup.create', { kind: 'files', path: '' }, config).target, 'files:.');
  assert.equal(canonicalTarget('systemd.restart', { unit: 'nginx' }, config).target, 'nginx.service');
  assert.equal(canonicalTarget('docker.restart', { name: 'web' }, config).target, 'web');
  assert.throws(() => canonicalTarget('systemd.restart', { unit: 'ssh' }, config), PanelError);
  assert.throws(() => canonicalTarget('docker.restart', { name: 'db' }, config), PanelError);
  assert.throws(() => canonicalTarget('files.write', { path: '../x' }, config), PanelError);
  assert.throws(() => canonicalTarget('unknown.action', {}, config), PanelError);
  assert.equal(isMutationAction('files.write'), true);
  assert.equal(isMutationAction('files.read'), false);
});
