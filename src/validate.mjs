import path from 'node:path';
import { PanelError } from './errors.mjs';

// 仅依赖纯函数，供文件模块、确认策略与测试共同使用。
const BAD_CHARS = /[\u0000-\u001f\u007f\\:*?"<>|]/;
const UNIT_RE = /^[A-Za-z0-9][A-Za-z0-9@._:-]*\.service$/;
export const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const DOMAIN_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/;
const BACKUP_ID_RE = /^bk-[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/;
const SNAPSHOT_ID_RE = /^rs-[0-9]{8}-[0-9]{6}-[0-9a-f]{4}$/;
const TEMPLATE_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const PROJECT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const COMMIT_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const ARTIFACT_ID_RE = /^(pv|rel)-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;
const TRASH_ID_RE = /^tr-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;
const FLEET_NODE_ID_RE = /^nd-[0-9a-f]{8}$/;
export const DB_EXT_RE = /\.(db|sqlite|sqlite3)$/i;

function bad(message) {
  throw new PanelError(400, message);
}

// 规范化受限根目录内的相对路径，拒绝绝对路径、..、反斜杠、控制字符与 Windows 保留字符。
export function normalizeRel(input, { allowEmpty = false } = {}) {
  if (typeof input !== 'string') bad('路径必须是字符串');
  if (input.length > 1024) bad('路径过长');
  if (input.includes('\0') || input.includes('\\')) bad('路径包含非法字符');
  if (/^[A-Za-z]:/.test(input) || input.startsWith('/')) bad('只允许相对路径');
  const parts = [];
  for (const segment of input.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') bad('不允许路径穿越（..）');
    if (segment.length > 200) bad('路径片段过长');
    if (BAD_CHARS.test(segment)) bad('路径包含非法字符');
    if (segment !== segment.trim() || segment.endsWith('.')) bad('路径片段不能以空格或点结尾');
    parts.push(segment);
  }
  if (!parts.length && !allowEmpty) bad('路径不能为空');
  return parts.join('/');
}

export function normalizeName(input) {
  if (typeof input !== 'string') bad('名称必须是字符串');
  const value = normalizeRel(input);
  if (value.includes('/')) bad('名称不能包含斜杠');
  return value;
}

export function normalizeUnit(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > 120 || raw.includes('..')) return null;
  const unit = raw.endsWith('.service') ? raw : `${raw}.service`;
  return UNIT_RE.test(unit) ? unit : null;
}

export function unitAllowed(value, units) {
  const unit = normalizeUnit(value);
  if (!unit || !Array.isArray(units) || !units.includes(unit)) {
    throw new PanelError(400, '服务不在白名单中');
  }
  return unit;
}

export function containerAllowed(value, containers) {
  if (typeof value !== 'string' || !CONTAINER_RE.test(value) || !Array.isArray(containers) || !containers.includes(value)) {
    throw new PanelError(400, '容器不在白名单中');
  }
  return value;
}

export function normalizeDomain(value) {
  if (typeof value !== 'string') bad('域名必须是字符串');
  const domain = value.trim().toLowerCase();
  if (!DOMAIN_RE.test(domain)) bad('域名格式无效（示例：app.example.com，不含协议、端口或路径）');
  return domain;
}

export function normalizePort(value) {
  const port = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isInteger(port) || port < 1 || port > 65535) bad('端口必须是 1-65535 的整数');
  return port;
}

export function normalizeTls(value) {
  const tls = String(value ?? 'auto');
  if (!['auto', 'internal', 'off'].includes(tls)) bad('TLS 模式只能是 auto、internal 或 off');
  return tls;
}

export function normalizeLines(value, { min = 10, max = 300, fallback = 100 } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const lines = Number(value);
  if (!Number.isFinite(lines)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(lines)));
}

export function normalizeBackupKind(value) {
  if (value !== 'files' && value !== 'sqlite') bad('备份类型只能是 files 或 sqlite');
  return value;
}

export function normalizeBackupSource(kind, value) {
  if (kind === 'files') return normalizeRel(value ?? '', { allowEmpty: true });
  const rel = normalizeRel(value);
  if (!DB_EXT_RE.test(rel)) bad('SQLite 数据库文件扩展名必须是 .db、.sqlite 或 .sqlite3');
  return rel;
}

export function normalizeBackupId(value) {
  if (typeof value !== 'string' || !BACKUP_ID_RE.test(value)) bad('备份编号无效');
  return value;
}

export function normalizeSnapshotId(value) {
  if (typeof value !== 'string' || !SNAPSHOT_ID_RE.test(value)) bad('恢复前快照编号无效');
  return value;
}

export function normalizeTrashId(value) {
  if (typeof value !== 'string' || !TRASH_ID_RE.test(value)) bad('回收站条目编号无效');
  return value;
}

export function isTrashId(value) {
  return typeof value === 'string' && TRASH_ID_RE.test(value);
}

export function normalizeFleetNodeId(value) {
  if (typeof value !== 'string' || !FLEET_NODE_ID_RE.test(value)) bad('Fleet 节点编号无效');
  return value;
}

export function isFleetNodeId(value) {
  return typeof value === 'string' && FLEET_NODE_ID_RE.test(value);
}

export function normalizeFleetName(value) {
  if (typeof value !== 'string') bad('Fleet 节点名称无效');
  const name = value.trim();
  if (name.length < 1 || name.length > 40 || /[\u0000-\u001f\u007f]/.test(name)) bad('Fleet 节点名称需为 1-40 个字符且不含控制字符');
  return name;
}

export function normalizeFleetUrl(value) {
  if (typeof value !== 'string' || !value.trim()) bad('Fleet 节点地址无效');
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    bad('Fleet 节点地址必须是完整的 http(s) URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') bad('Fleet 节点地址仅支持 http 或 https');
  if (url.username || url.password) bad('Fleet 节点地址不能包含用户名或密码');
  if (url.search || url.hash) bad('Fleet 节点地址不能包含查询参数或锚点');
  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${pathname}`;
}

export function normalizeFleetToken(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._~+/=-]{8,512}$/.test(value)) bad('Fleet 节点令牌格式无效（需为 8-512 位可见字符，不含空白）');
  return value;
}

export function normalizeTemplateId(value) {
  if (typeof value !== 'string' || !TEMPLATE_ID_RE.test(value)) bad('模板编号无效');
  return value;
}

export function normalizeProjectName(value, label = '项目名称') {
  if (typeof value !== 'string' || !PROJECT_NAME_RE.test(value)) bad(`${label}无效（仅允许小写字母、数字、下划线和连字符）`);
  return value;
}

export function composeProjectAllowed(value, projects) {
  const name = normalizeProjectName(value, 'Compose 项目名称');
  if (!Array.isArray(projects) || !projects.some((item) => item.name === name)) {
    throw new PanelError(400, 'Compose 项目不在白名单中（PANEL_COMPOSE_PROJECTS）');
  }
  return name;
}

export function normalizeCommit(value) {
  if (typeof value !== 'string' || !COMMIT_RE.test(value)) bad('必须提供完整的固定提交 SHA（40 或 64 位小写十六进制）');
  return value;
}

export function normalizeArtifactId(value, kind) {
  const prefix = kind === 'preview' ? 'pv' : 'rel';
  if (typeof value !== 'string' || !ARTIFACT_ID_RE.test(value) || !value.startsWith(`${prefix}-`)) bad(`${kind === 'preview' ? '预览' : '发布'}编号无效`);
  return value;
}

export function normalizeWafMode(value) {
  if (!['observe', 'protect'].includes(value)) bad('WAF 模式只能是 observe（观察）或 protect（防护）');
  return value;
}

export function normalizeSiteMode(value) {
  if (!['observe', 'protect', 'revoke'].includes(value)) bad('WAF 操作只能是 observe、protect 或 revoke');
  return value;
}

// 判断 child 是否位于 parent 内部（或与 parent 相同）。
export function isInside(parent, child) {
  const rel = path.relative(parent, child);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
