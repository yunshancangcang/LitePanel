import test from 'node:test';
import assert from 'node:assert/strict';
import { tunnel } from '../src/access.mjs';

const connection = '198.51.100.20 54321 192.0.2.4 22';

test('生成 IPv4 转发命令，localPort 默认等于 port', () => {
  assert.deepEqual(tunnel({ connection, user: 'root', port: 8765 }), {
    command: 'ssh -N -L 127.0.0.1:8765:127.0.0.1:8765 -p 22 root@192.0.2.4',
    url: 'http://127.0.0.1:8765/',
  });
});

test('显式 localPort 仅改变本机端口和 URL', () => {
  assert.deepEqual(tunnel({ connection, user: 'deploy', port: 8765, localPort: 65535 }), {
    command: 'ssh -N -L 127.0.0.1:65535:127.0.0.1:8765 -p 22 deploy@192.0.2.4',
    url: 'http://127.0.0.1:65535/',
  });
});

test('IPv6 目标不加方括号', () => {
  const ipv6 = '198.51.100.20 54321 2001:db8::4 2222';
  assert.deepEqual(tunnel({ connection: ipv6, user: 'deploy', port: 8443, localPort: 9000 }), {
    command: 'ssh -N -L 127.0.0.1:9000:127.0.0.1:8443 -p 2222 deploy@2001:db8::4',
    url: 'http://127.0.0.1:9000/',
  });
});

test('畸形 connection 抛错', () => {
  for (const bad of [
    '',
    '198.51.100.20 54321 192.0.2.4',
    '198.51.100.20 54321 192.0.2.4 22 extra',
    '198.51.100.20 54321 not-an-ip 22',
    '198.51.100.20 54321 192.0.2.999 22',
  ]) {
    assert.throws(() => tunnel({ connection: bad, user: 'deploy', port: 8765 }));
  }
});

test('非法 user 抛错', () => {
  for (const user of ['', 'root user', 'root@192.0.2.4', 'root\n']) {
    assert.throws(() => tunnel({ connection, user, port: 8765 }));
  }
});

test('非法 port/localPort 抛错', () => {
  for (const badPort of [0, -1, 1.5, 65536]) {
    assert.throws(() => tunnel({ connection, user: 'deploy', port: badPort }));
    assert.throws(() => tunnel({ connection, user: 'deploy', port: 8765, localPort: badPort }));
  }
});
