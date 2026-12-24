// 统一的 HTTP 错误类型：模块抛出它，由 app.mjs 转换为 JSON 响应。
export class PanelError extends Error {
  constructor(status, message, options = {}) {
    super(message);
    this.name = 'PanelError';
    this.status = status;
    this.code = options.code;
    this.detail = options.detail ? String(options.detail).slice(0, 600) : undefined;
  }
}

export function fail(status, message, options) {
  throw new PanelError(status, message, options);
}
