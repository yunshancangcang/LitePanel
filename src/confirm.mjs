import { randomBytes } from 'node:crypto';

// 敏感操作二次确认：一次性、短时有效、与动作+规范化目标+载荷摘要绑定。
export function createConfirmService({ ttlMs = 120_000, maxTokens = 256, now = Date.now, random = () => randomBytes(18).toString('base64url') } = {}) {
  const tokens = new Map();

  function prune() {
    for (const [token, record] of tokens) {
      if (record.expiresAt <= now()) tokens.delete(token);
    }
    while (tokens.size >= maxTokens) tokens.delete(tokens.keys().next().value);
  }

  function issue({ action, target, summary, digest = '' }) {
    prune();
    const token = random();
    const expiresAt = now() + ttlMs;
    tokens.set(token, { action, target, summary: String(summary || ''), digest: String(digest || ''), expiresAt });
    return { token, expiresAt };
  }

  function consume(token, action, target, digest) {
    if (typeof token !== 'string' || token.length < 16 || token.length > 128) {
      return { ok: false, reason: '缺少或无效的二次确认令牌' };
    }
    const record = tokens.get(token);
    if (!record) return { ok: false, reason: '确认令牌无效或已使用，请重新发起操作' };
    tokens.delete(token); // 无论校验结果如何都一次性作废，防止重复尝试
    if (record.expiresAt <= now()) return { ok: false, reason: '确认已过期，请重新发起操作' };
    if (record.action !== action || record.target !== target) {
      return { ok: false, reason: '确认内容与当前操作不一致，请重新发起' };
    }
    if (record.digest && digest !== undefined && record.digest !== String(digest || '')) {
      return { ok: false, reason: '确认内容摘要与当前操作不一致，请重新发起' };
    }
    return { ok: true, record };
  }

  function size() {
    prune();
    return tokens.size;
  }

  return { issue, consume, size };
}
