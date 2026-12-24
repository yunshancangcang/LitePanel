import { execFile } from 'node:child_process';

// 日志脱敏：私钥块、Bearer 凭据、URL 账号密码、key=value 形式的敏感字段。
export function redactSecrets(input) {
  if (typeof input !== 'string') return '';
  return input
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[已脱敏私钥]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1***:***@')
    .replace(/((?:password|passwd|pwd|secret|token|api[_-]?key|authorization)\s*[=:]\s*)(?!Bearer\s+\*\*\*)[^\s,;&]+/gi, '$1***');
}

export function clipText(text, maxChars = 4000) {
  const value = String(text ?? '');
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n…（已截断，共 ${value.length} 字符）`;
}

function tailText(text, maxChars = 64 * 1024) {
  const value = String(text ?? '');
  if (value.length <= maxChars) return value;
  return `…（已截断较早内容）\n${value.slice(-maxChars)}`;
}

function describeFailure(result, timeout) {
  if (result.missing) return `未找到命令：${result.file}`;
  if (result.timedOut) return `命令执行超时（${timeout} ms）`;
  if (result.tooLarge) return '命令输出超过大小限制';
  return `命令执行失败（退出码 ${result.code ?? '未知'}）`;
}

// 固定命令执行器：只用 execFile 参数数组，不经过 shell；始终带超时与输出上限，永不抛出到调用方。
export function createRunner({ execFileImpl = execFile, redact = true } = {}) {
  return {
    async run(file, args, { timeout = 5000, maxBuffer = 256 * 1024 } = {}) {
      if (typeof file !== 'string' || !/^[A-Za-z0-9._-]+$/.test(file)) throw new Error('非法命令名');
      if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) throw new Error('命令参数必须是字符串数组');
      const outputLimit = Math.max(1024, Math.min(Math.trunc(maxBuffer), 4 * 1024 * 1024));
      return await new Promise((resolve) => {
        let done = false;
        const finish = (value) => {
          if (done) return;
          done = true;
          resolve(value);
        };
        let child;
        try {
          child = execFileImpl(file, args, {
            timeout,
            maxBuffer: outputLimit,
            windowsHide: true,
            encoding: 'utf8',
            shell: false,
            env: { ...Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('PANEL_'))), LC_ALL: 'C', LANG: 'C' },
          }, (error, stdout, stderr) => {
            const cleanOut = redact ? redactSecrets(String(stdout ?? '')) : String(stdout ?? '');
            const cleanErr = redact ? redactSecrets(String(stderr ?? '')) : String(stderr ?? '');
            if (!error) {
              return finish({ ok: true, code: 0, stdout: cleanOut, stderr: cleanErr, missing: false, timedOut: false, tooLarge: false });
            }
            const result = {
              ok: false,
              file,
              code: typeof error.code === 'number' ? error.code : (error.code || null),
              signal: error.signal || null,
              stdout: cleanOut,
              stderr: cleanErr,
              missing: error.code === 'ENOENT',
              timedOut: Boolean(error.killed) || error.code === 'ETIMEDOUT',
              tooLarge: error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
              message: '',
            };
            result.message = describeFailure(result, timeout);
            finish(result);
          });
        } catch (error) {
          return finish({
            ok: false, file, code: null, signal: null, stdout: '', stderr: '',
            missing: true, timedOut: false, tooLarge: false, message: `无法执行命令：${error.message}`,
          });
        }
        if (child && typeof child.on === 'error') child.on('error', () => {});
      });
    },
  };
}

export function failureSummary(result, maxChars = 300) {
  const parts = [result.stderr, result.stdout].map((part) => String(part || '').trim()).filter(Boolean);
  return clipText(parts.length ? parts.join(' ') : (result.message || '命令执行失败'), maxChars);
}

export { tailText };
