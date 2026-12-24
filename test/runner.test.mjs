import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunner, redactSecrets, clipText, tailText } from '../src/runner.mjs';

test('redactSecrets 脱敏常见敏感字段', () => {
  assert.equal(redactSecrets('Authorization: Bearer abc.def-123'), 'Authorization: Bearer ***');
  assert.equal(redactSecrets('password=hunter2 user=ok'), 'password=*** user=ok');
  assert.equal(redactSecrets('api_key: sk-123456'), 'api_key: ***');
  assert.equal(redactSecrets('postgres://user:secret@db:5432/app'), 'postgres://***:***@db:5432/app');
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----';
  assert.equal(redactSecrets(pem), '[已脱敏私钥]');
  assert.equal(redactSecrets('https://example.com/?token=abc123&x=1'), 'https://example.com/?token=***&x=1');
  assert.equal(redactSecrets(null), '');
});

test('clipText 与 tailText 限制输出长度', () => {
  assert.equal(clipText('abcdef', 3).startsWith('abc'), true);
  assert.match(clipText('abcdef', 3), /已截断/);
  assert.equal(clipText('abc', 10), 'abc');
  const tail = tailText('0123456789', 4);
  assert.equal(tail.endsWith('6789'), true);
  assert.match(tail, /已截断较早内容/);
  assert.equal(tailText('short'), 'short');
});

test('createRunner 使用固定参数数组并返回成功输出', async () => {
  let captured = null;
  const execFileImpl = (file, args, options, callback) => {
    captured = { file, args, options };
    callback(null, 'line1\n', '');
  };
  const runner = createRunner({ execFileImpl });
  const result = await runner.run('systemctl', ['restart', 'nginx.service'], { timeout: 1234, maxBuffer: 2048 });
  assert.equal(result.ok, true);
  assert.equal(result.stdout, 'line1\n');
  assert.equal(captured.file, 'systemctl');
  assert.deepEqual(captured.args, ['restart', 'nginx.service']);
  assert.equal(captured.options.timeout, 1234);
  assert.equal(captured.options.maxBuffer, 2048);
  assert.equal(captured.options.shell, false);
  assert.equal(captured.options.windowsHide, true);
});

test('createRunner 对输出做脱敏并区分失败类型', async () => {
  const make = (error, stdout = '', stderr = '') => createRunner({
    execFileImpl: (file, args, options, callback) => callback(error, stdout, stderr),
  });
  const secret = await make(null, 'token=abcdef123\nnormal line\n').run('journalctl', ['-u', 'nginx'], {});
  assert.equal(secret.ok, true);
  assert.equal(secret.stdout.includes('abcdef123'), false);
  assert.match(secret.stdout, /token=\*\*\*/);

  const missing = await make(Object.assign(new Error('spawn missing ENOENT'), { code: 'ENOENT' })).run('journalctl', [], {});
  assert.equal(missing.ok, false);
  assert.equal(missing.missing, true);
  assert.match(missing.message, /未找到命令/);

  const timedOut = await make(Object.assign(new Error('killed'), { killed: true, signal: 'SIGTERM', code: null })).run('systemctl', ['restart', 'x'], {});
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.timedOut, true);
  assert.match(timedOut.message, /超时/);

  const tooLarge = await make(Object.assign(new Error('maxBuffer'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })).run('journalctl', [], {});
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.tooLarge, true);

  const failed = await make(Object.assign(new Error('exit 1'), { code: 1 }), '', 'permission denied').run('docker', ['restart', 'web'], {});
  assert.equal(failed.ok, false);
  assert.equal(failed.stderr, 'permission denied');
  assert.equal(failed.code, 1);
  assert.match(failed.message, /退出码 1/);
});

test('createRunner 拒绝非法命令名与非字符串参数', async () => {
  const runner = createRunner({ execFileImpl: () => { throw new Error('不应被调用'); } });
  await assert.rejects(() => runner.run('bad command', []), /非法命令名/);
  await assert.rejects(() => runner.run('systemctl', ['ok', 123]), /字符串数组/);
  await assert.rejects(() => runner.run('systemctl', 'restart nginx'), /字符串数组/);
});

test('createRunner 捕获同步抛出并标记为命令不存在', async () => {
  const runner = createRunner({ execFileImpl: () => { throw new Error('boom'); } });
  const result = await runner.run('docker', ['ps'], {});
  assert.equal(result.ok, false);
  assert.equal(result.missing, true);
  assert.match(result.message, /无法执行命令/);
});
