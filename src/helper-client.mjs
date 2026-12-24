import path from 'node:path';
import { PanelError } from './errors.mjs';

export {
  HELPER_CLIENT_TIMEOUT_MS,
  HELPER_MAX_RESPONSE_BYTES,
  createHelperClient,
} from '../scripts/litepanel-helper.mjs';

export function isHelperSocketPath(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return false;
  if (process.platform === 'win32' && /^\\\\[.?]\\pipe\\[A-Za-z0-9._-]+$/i.test(raw)) return true;
  return path.isAbsolute(raw);
}

// 将助手/客户端错误映射为面板 HTTP 错误；启用助手后所有失败都在此终止，绝不回退本机直调。
export function helperPanelError(error, label = '特权操作') {
  const code = String(error?.code || 'INTERNAL');
  const detail = String(error?.message || '特权助手请求失败').slice(0, 500);
  if (code === 'TIMEOUT') return new PanelError(504, `${label}失败：特权助手请求超时`, { detail });
  if (code === 'UNAVAILABLE' || code === 'CONFIG' || code === 'PROTOCOL') {
    return new PanelError(503, `${label}失败：特权助手不可用`, { detail });
  }
  if (code === 'WHITELIST_DENIED' || code === 'PATH_NOT_ALLOWED') {
    return new PanelError(403, `${label}被特权助手拒绝`, { detail });
  }
  if (code === 'COMMAND_FAILED') return new PanelError(502, `${label}失败`, { detail });
  return new PanelError(502, `${label}失败：特权助手返回错误（${code}）`, { detail });
}
