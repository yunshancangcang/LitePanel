import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createPanel } from '../src/app.mjs';

export const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

export async function tempDir(prefix = 'litepanel-test-') {
  return await mkdtemp(path.join(os.tmpdir(), prefix));
}

// 可控的假命令执行器：记录每次调用参数，按命令名分发处理函数；未注册的命令视为不存在。
export function makeFakeRunner(handlers = {}) {
  const calls = [];
  const runner = {
    async run(file, args, opts = {}) {
      calls.push({ file, args: [...args], opts });
      const handler = handlers[file];
      if (!handler) {
        return { ok: false, file, code: 'ENOENT', signal: null, stdout: '', stderr: '', missing: true, timedOut: false, tooLarge: false, message: `未找到命令：${file}` };
      }
      const result = (await handler(args, opts, calls)) || {};
      return {
        ok: true, file, code: 0, signal: null, stdout: '', stderr: '', missing: false, timedOut: false, tooLarge: false, message: '', ...result,
      };
    },
  };
  return { runner, calls };
}

export async function startPanel({
  env = {}, runner, shopTransport, envTransport, token = 'test-token-0123456789abcdef', now, rootDir = ROOT, cleanupDir, logger, platform,
} = {}) {
  let dataDir = env.PANEL_DATA_DIR;
  let ownDir = null;
  if (!dataDir) {
    ownDir = await tempDir('litepanel-data-');
    dataDir = ownDir;
  }
  const panel = await createPanel({
    rootDir,
    env: { ...env, PANEL_DATA_DIR: dataDir },
    token,
    runner,
    now,
    logger: logger || { error() {}, log() {} },
    platform, shopTransport, envTransport,
  });
  await new Promise((resolve, reject) => {
    panel.server.once('error', reject);
    panel.server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = panel.server.address();
  const base = `http://127.0.0.1:${port}`;

  async function request(pathname, { method = 'GET', body, headers = {}, confirm, rawBody, origin, contentType, auth = true } = {}) {
    const finalHeaders = { ...headers };
    if (auth) finalHeaders.Authorization = `Bearer ${token}`;
    if (origin !== undefined) finalHeaders.Origin = origin;
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
      if (contentType) finalHeaders['Content-Type'] = contentType;
    } else if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      finalHeaders['Content-Type'] = contentType || 'application/json';
    }
    if (confirm) finalHeaders['X-Panel-Confirm'] = confirm;
    const response = await fetch(base + pathname, { method, headers: finalHeaders, body: payload });
    const ct = response.headers.get('content-type') || '';
    let data = null;
    if (ct.includes('application/json')) data = await response.json().catch(() => null);
    else data = Buffer.from(await response.arrayBuffer());
    return { status: response.status, headers: response.headers, data };
  }

  async function issueConfirm(action, payload) {
    return await request('/api/confirm', { method: 'POST', body: { action, payload } });
  }

  async function confirmAnd(pathname, action, payload, opts = {}) {
    const issued = await issueConfirm(action, payload);
    if (issued.status !== 200) return { issued, response: null };
    const response = await request(pathname, { ...opts, confirm: issued.data.token });
    return { issued, response };
  }

  async function close() {
    await panel.close();
    if (ownDir) await rm(ownDir, { recursive: true, force: true }).catch(() => {});
    if (cleanupDir) await rm(cleanupDir, { recursive: true, force: true }).catch(() => {});
  }

  return { panel, base, port, token, request, issueConfirm, confirmAnd, close, dataDir };
}
