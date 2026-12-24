import { randomBytes } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { PanelError } from './errors.mjs';
import { normalizeRel, DB_EXT_RE } from './validate.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const TG_TOKEN_RE = /^[0-9]{5,20}:[A-Za-z0-9_-]{20,100}$/;
const TG_CHAT_RE = /^(@[A-Za-z0-9_]{5,32}|-?\d{1,20})$/;

export function defaultSettings() {
  return {
    alerts: { enabled: true, cpu: 85, memory: 90, disk: 90, cooldownMinutes: 10, sustainSeconds: 0, resumeNotify: true, muteUntil: '' },
    backupSchedule: { enabled: false, intervalHours: 24, kind: 'files', path: '', retention: 7, encrypt: false, remote: false, remoteRetention: 7 },
    audit: { retentionDays: 30, maxBytes: 5 * 1024 * 1024 },
    notifications: {
      enabled: false,
      channel: 'webhook',
      webhookUrl: '',
      telegramToken: '',
      telegramChatId: '',
      smtpHost: '',
      smtpPort: 587,
      smtpSecure: false,
      smtpUser: '',
      smtpPass: '',
      smtpFrom: '',
      smtpTo: '',
      retryBaseSeconds: 30,
    },
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function rejectUnknown(object, allowed, label) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) throw new PanelError(400, `${label} 含未知设置项：${key}`);
  }
}

function requireBoolean(value, label) {
  if (typeof value !== 'boolean') throw new PanelError(400, `${label} 必须是布尔值`);
  return value;
}

function numberIn(value, label, min, max, { integer = false, digits = 1 } = {}) {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number) || number < min || number > max || (integer && !Number.isInteger(number))) {
    throw new PanelError(400, `${label} 必须是 ${min}-${max} 之间的${integer ? '整数' : '数字'}`);
  }
  return integer ? number : Math.round(number * 10 ** digits) / 10 ** digits;
}

function textIn(value, label, max) {
  if (typeof value !== 'string') throw new PanelError(400, `${label} 必须是字符串`);
  if (value.length > max) throw new PanelError(400, `${label} 过长（最多 ${max} 字符）`);
  if (/[\r\n\0]/.test(value)) throw new PanelError(400, `${label} 不能包含换行或控制字符`);
  return value.trim();
}

function mergeAlerts(current, patch) {
  if (!isPlainObject(patch)) throw new PanelError(400, 'alerts 必须是对象');
  rejectUnknown(patch, ['enabled', 'cpu', 'memory', 'disk', 'cooldownMinutes', 'sustainSeconds', 'resumeNotify', 'muteUntil'], '告警设置');
  const next = { ...current };
  if ('enabled' in patch) next.enabled = requireBoolean(patch.enabled, '告警开关');
  for (const key of ['cpu', 'memory', 'disk']) {
    if (key in patch) next[key] = numberIn(patch[key], `${key} 阈值`, 1, 99);
  }
  if ('cooldownMinutes' in patch) next.cooldownMinutes = numberIn(patch.cooldownMinutes, '告警冷却分钟', 1, 1440, { integer: true });
  if ('sustainSeconds' in patch) next.sustainSeconds = numberIn(patch.sustainSeconds, '告警持续时长秒', 0, 3600, { integer: true });
  if ('resumeNotify' in patch) next.resumeNotify = requireBoolean(patch.resumeNotify, '恢复通知开关');
  if ('muteUntil' in patch) {
    if (typeof patch.muteUntil !== 'string') throw new PanelError(400, '静默截止时间必须是字符串');
    const raw = patch.muteUntil.trim();
    if (!raw) {
      next.muteUntil = '';
    } else {
      const ms = Date.parse(raw);
      if (!Number.isFinite(ms)) throw new PanelError(400, '静默截止时间不是有效的 ISO 时间');
      next.muteUntil = new Date(ms).toISOString();
    }
  }
  return next;
}

function mergeSchedule(current, patch) {
  if (!isPlainObject(patch)) throw new PanelError(400, 'backupSchedule 必须是对象');
  rejectUnknown(patch, ['enabled', 'intervalHours', 'kind', 'path', 'retention', 'encrypt', 'remote', 'remoteRetention'], '定时备份设置');
  const next = { ...current };
  if ('enabled' in patch) next.enabled = requireBoolean(patch.enabled, '定时备份开关');
  if ('intervalHours' in patch) next.intervalHours = numberIn(patch.intervalHours, '备份间隔小时', 1, 168, { integer: true });
  if ('kind' in patch) {
    if (patch.kind !== 'files' && patch.kind !== 'sqlite') throw new PanelError(400, '备份类型只能是 files 或 sqlite');
    next.kind = patch.kind;
  }
  if ('path' in patch) {
    if (typeof patch.path !== 'string') throw new PanelError(400, '备份路径必须是字符串');
    next.path = patch.kind === 'sqlite' || next.kind === 'sqlite' ? normalizeRel(patch.path) : normalizeRel(patch.path, { allowEmpty: true });
  } else if (next.kind === 'sqlite') {
    next.path = normalizeRel(next.path);
  }
  if (next.kind === 'sqlite' && !DB_EXT_RE.test(next.path || '')) {
    throw new PanelError(400, 'SQLite 定时备份路径必须以 .db、.sqlite 或 .sqlite3 结尾');
  }
  if ('retention' in patch) next.retention = numberIn(patch.retention, '保留份数', 1, 30, { integer: true });
  if ('encrypt' in patch) next.encrypt = requireBoolean(patch.encrypt, '定时备份加密开关');
  if ('remote' in patch) next.remote = requireBoolean(patch.remote, '异地备份开关');
  if ('remoteRetention' in patch) next.remoteRetention = numberIn(patch.remoteRetention, '异地保留份数', 1, 30, { integer: true });
  return next;
}

function validWebhookUrl(value) {
  if (!value) return '';
  if (value.length > 500) throw new PanelError(400, 'Webhook 地址过长（最多 500 字符）');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new PanelError(400, 'Webhook 地址格式无效');
  }
  if (url.username || url.password) throw new PanelError(400, 'Webhook 地址不能包含账号密码');
  if (url.protocol === 'https:') {
    // 仅允许 HTTPS 外部地址
  } else if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) {
    // 允许本机回环 HTTP 用于本地模拟/中继
  } else {
    throw new PanelError(400, 'Webhook 地址必须使用 https（仅本机回环地址允许 http）');
  }
  return url.toString();
}

function mergeNotifications(current, patch) {
  if (!isPlainObject(patch)) throw new PanelError(400, 'notifications 必须是对象');
  rejectUnknown(patch, [
    'enabled', 'channel', 'webhookUrl', 'telegramToken', 'telegramChatId',
    'smtpHost', 'smtpPort', 'smtpSecure', 'smtpUser', 'smtpPass', 'smtpFrom', 'smtpTo', 'retryBaseSeconds',
  ], '外部通知设置');
  const next = { ...current };
  if ('enabled' in patch) next.enabled = requireBoolean(patch.enabled, '外部通知开关');
  if ('channel' in patch) {
    if (!['webhook', 'telegram', 'email'].includes(patch.channel)) throw new PanelError(400, '通知通道只能是 webhook、telegram 或 email');
    next.channel = patch.channel;
  }
  if ('webhookUrl' in patch) next.webhookUrl = validWebhookUrl(textIn(patch.webhookUrl, 'Webhook 地址', 500));
  if ('telegramToken' in patch) {
    const token = textIn(patch.telegramToken, 'Telegram Bot Token', 200);
    if (token && !TG_TOKEN_RE.test(token)) throw new PanelError(400, 'Telegram Bot Token 格式无效（应为 数字:字母数字串）');
    next.telegramToken = token;
  }
  if ('telegramChatId' in patch) {
    const chat = textIn(patch.telegramChatId, 'Telegram Chat ID', 64);
    if (chat && !TG_CHAT_RE.test(chat)) throw new PanelError(400, 'Telegram Chat ID 格式无效（数字 ID 或 @频道名）');
    next.telegramChatId = chat;
  }
  if ('smtpHost' in patch) {
    const host = textIn(patch.smtpHost, 'SMTP 主机', 253);
    if (host && !HOST_RE.test(host)) throw new PanelError(400, 'SMTP 主机格式无效（仅主机名或 IPv4 地址）');
    next.smtpHost = host;
  }
  if ('smtpPort' in patch) next.smtpPort = numberIn(patch.smtpPort, 'SMTP 端口', 1, 65535, { integer: true });
  if ('smtpSecure' in patch) next.smtpSecure = requireBoolean(patch.smtpSecure, 'SMTP 隐式 TLS 开关');
  if ('smtpUser' in patch) next.smtpUser = textIn(patch.smtpUser, 'SMTP 用户名', 200);
  if ('smtpPass' in patch) next.smtpPass = textIn(patch.smtpPass, 'SMTP 密码', 500);
  if ('smtpFrom' in patch) {
    const from = textIn(patch.smtpFrom, '发件人邮箱', 254);
    if (from && !EMAIL_RE.test(from)) throw new PanelError(400, '发件人邮箱格式无效');
    next.smtpFrom = from;
  }
  if ('smtpTo' in patch) {
    const to = textIn(patch.smtpTo, '收件人邮箱', 254);
    if (to && !EMAIL_RE.test(to)) throw new PanelError(400, '收件人邮箱格式无效');
    next.smtpTo = to;
  }
  if ('retryBaseSeconds' in patch) next.retryBaseSeconds = numberIn(patch.retryBaseSeconds, '通知重试基础间隔秒', 1, 3600, { integer: true });
  return next;
}

function mergeAudit(current, patch) {
  if (!isPlainObject(patch)) throw new PanelError(400, 'audit 必须是对象');
  rejectUnknown(patch, ['retentionDays', 'maxBytes'], '审计保留设置');
  const next = { ...current };
  if ('retentionDays' in patch) next.retentionDays = numberIn(patch.retentionDays, '审计保留天数', 1, 3650, { integer: true });
  if ('maxBytes' in patch) next.maxBytes = numberIn(patch.maxBytes, '审计单文件最大体积（字节）', 64 * 1024, 100 * 1024 * 1024, { integer: true });
  return next;
}

export function validateSettingsPatch(current, patch) {
  if (!isPlainObject(patch) || !Object.keys(patch).length) throw new PanelError(400, '没有可更新的设置');
  rejectUnknown(patch, ['alerts', 'backupSchedule', 'notifications', 'audit'], '设置');
  const next = {
    alerts: { ...current.alerts },
    backupSchedule: { ...current.backupSchedule },
    notifications: { ...current.notifications },
    audit: { ...(current.audit || defaultSettings().audit) },
  };
  if ('alerts' in patch) next.alerts = mergeAlerts(current.alerts, patch.alerts);
  if ('backupSchedule' in patch) next.backupSchedule = mergeSchedule(current.backupSchedule, patch.backupSchedule);
  if ('notifications' in patch) next.notifications = mergeNotifications(current.notifications, patch.notifications);
  if ('audit' in patch) next.audit = mergeAudit(next.audit, patch.audit);
  return next;
}

// 返回给浏览器的设置副本：三处凭据类字段不回显，仅标记是否已配置。
export function redactSettings(settings) {
  const clone = structuredClone(settings);
  const notifications = clone.notifications || {};
  const secretsSet = {
    webhookUrl: Boolean(notifications.webhookUrl),
    telegramToken: Boolean(notifications.telegramToken),
    smtpPass: Boolean(notifications.smtpPass),
  };
  notifications.webhookUrl = '';
  notifications.telegramToken = '';
  notifications.smtpPass = '';
  notifications.secretsSet = secretsSet;
  clone.notifications = notifications;
  return clone;
}

function sanitizeLoaded(raw) {
  const defaults = defaultSettings();
  if (!isPlainObject(raw)) return defaults;
  try {
    const next = {
      alerts: { ...defaults.alerts },
      backupSchedule: { ...defaults.backupSchedule },
      notifications: { ...defaults.notifications },
      audit: { ...defaults.audit },
    };
    if (isPlainObject(raw.alerts)) next.alerts = mergeAlerts(defaults.alerts, raw.alerts);
    if (isPlainObject(raw.backupSchedule)) next.backupSchedule = mergeSchedule(defaults.backupSchedule, raw.backupSchedule);
    if (isPlainObject(raw.notifications)) next.notifications = mergeNotifications(defaults.notifications, raw.notifications);
    if (isPlainObject(raw.audit)) next.audit = mergeAudit(defaults.audit, raw.audit);
    return next;
  } catch {
    return defaults;
  }
}

export async function createSettings({ file, now = Date.now } = {}) {
  if (!file) throw new Error('设置模块缺少文件路径');
  let current = defaultSettings();
  let loadWarning = '';
  try {
    current = sanitizeLoaded(JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') loadWarning = '设置文件无法解析，已使用默认值';
  }
  let queue = Promise.resolve();

  async function write(next) {
    const temp = `${file}.tmp-${randomBytes(4).toString('hex')}`;
    await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(temp, file);
  }

  function get() {
    return structuredClone(current);
  }

  function update(patch) {
    const task = queue.then(async () => {
      const next = validateSettingsPatch(current, patch);
      await write(next);
      current = next;
      return structuredClone(current);
    });
    queue = task.catch(() => {});
    return task;
  }

  function flush() {
    return queue;
  }

  return { get, update, flush, loadWarning };
}
