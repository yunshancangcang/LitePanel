import path from 'node:path';
import { constants } from 'node:fs';
import { access, lstat, mkdir, realpath } from 'node:fs/promises';
import { CONTAINER_RE, isInside } from './validate.mjs';
import { isHelperSocketPath } from './helper-client.mjs';

const SYSTEM_ROOTS = new Set([
  '/', '/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/lib32', '/boot', '/dev', '/proc', '/sys',
  '/run', '/var', '/root', '/home', '/opt', '/srv', '/tmp', '/mnt', '/media',
]);

function configError(message) {
  return new Error(`配置错误：${message}`);
}

function flag(value) {
  return value === '1' || value === 'true';
}

function parseUnits(raw) {
  return [...new Set(
    String(raw || '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
      .map((name) => (name.endsWith('.service') ? name : `${name}.service`))
      .filter((name) => /^[A-Za-z0-9][A-Za-z0-9@._:-]*\.service$/.test(name) && !name.includes('..')),
  )].slice(0, 12);
}

function parseContainers(raw) {
  return [...new Set(
    String(raw || '')
      .split(',')
      .map((name) => name.trim())
      .filter((name) => CONTAINER_RE.test(name)),
  )].slice(0, 20);
}

function parseOrigins(raw) {
  const origins = [];
  for (const piece of String(raw || '').split(',').map((item) => item.trim()).filter(Boolean)) {
    let url;
    try {
      url = new URL(piece);
    } catch {
      throw configError(`PANEL_ALLOWED_ORIGINS 含无效来源：${piece}`);
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.origin === 'null' || piece.replace(/\/$/, '') !== url.origin) {
      throw configError(`PANEL_ALLOWED_ORIGINS 只能填写完整来源（协议+主机+端口），例如 http://127.0.0.1:8765`);
    }
    if (!origins.includes(url.origin)) origins.push(url.origin);
  }
  if (origins.length > 20) throw configError('PANEL_ALLOWED_ORIGINS 最多 20 个');
  return origins;
}

async function prepareDir(input, label) {
  const dir = path.resolve(input);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return await realpath(dir);
  } catch (error) {
    throw configError(`${label} 无法创建或访问（${error.code || error.message}）`);
  }
}

function intEnv(env, name, fallback, min, max) {
  if (env[name] === undefined || env[name] === '') return fallback;
  const value = Number(env[name]);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw configError(`${name} 必须是 ${min}-${max} 的整数`);
  }
  return value;
}

const PROJECT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function parseComposeProjects(raw, { base, filesRoot, dataDir }) {
  const items = [];
  for (const piece of String(raw || '').split(',').map((item) => item.trim()).filter(Boolean)) {
    const index = piece.indexOf('=');
    if (index <= 0) throw configError(`PANEL_COMPOSE_PROJECTS 条目必须为 名称=目录：${piece}`);
    const name = piece.slice(0, index).trim();
    const dirRaw = piece.slice(index + 1).trim();
    if (!PROJECT_NAME_RE.test(name)) throw configError(`PANEL_COMPOSE_PROJECTS 项目名无效：${name}`);
    if (!dirRaw) throw configError(`PANEL_COMPOSE_PROJECTS 项目 ${name} 缺少目录`);
    if (items.some((item) => item.name === name)) throw configError(`PANEL_COMPOSE_PROJECTS 项目名重复：${name}`);
    const dir = path.resolve(base, dirRaw);
    if (isInside(filesRoot, dir) || isInside(dataDir, dir)) throw configError(`PANEL_COMPOSE_PROJECTS 不能指向面板文件/数据目录：${name}`);
    items.push(Object.freeze({ name, dir }));
  }
  if (items.length > 20) throw configError('PANEL_COMPOSE_PROJECTS 最多 20 个项目');
  return items;
}

function parseGitProjects(raw, { base, filesRoot, dataDir }) {
  const items = [];
  for (const piece of String(raw || '').split(',').map((item) => item.trim()).filter(Boolean)) {
    const eq = piece.indexOf('=');
    if (eq <= 0) throw configError(`PANEL_GIT_PROJECTS 条目必须为 名称=仓库目录[|发布目录]：${piece}`);
    const name = piece.slice(0, eq).trim();
    const rest = piece.slice(eq + 1).trim();
    if (!PROJECT_NAME_RE.test(name)) throw configError(`PANEL_GIT_PROJECTS 项目名无效：${name}`);
    if (items.some((item) => item.name === name)) throw configError(`PANEL_GIT_PROJECTS 项目名重复：${name}`);
    const [repoRaw, deployRaw = ''] = rest.split('|').map((item) => item.trim());
    if (!repoRaw) throw configError(`PANEL_GIT_PROJECTS 项目 ${name} 缺少仓库目录`);
    // 仓库内项目名不能出现分隔符/空值；发布目录省略时使用受限文件目录下 sites/<name>
    let repoDir;
    let deployDir;
    try {
      repoDir = path.resolve(base, repoRaw);
    } catch {
      throw configError(`PANEL_GIT_PROJECTS 仓库目录无效：${name}`);
    }
    deployDir = deployRaw ? path.resolve(base, deployRaw) : path.join(filesRoot, 'sites', name);
    if (repoDir === deployDir || isInside(repoDir, deployDir) || isInside(deployDir, repoDir)) {
      throw configError(`PANEL_GIT_PROJECTS 项目 ${name} 的仓库与发布目录不能相同或互相包含`);
    }
    if (isInside(dataDir, deployDir)) throw configError(`PANEL_GIT_PROJECTS 发布目录不能位于面板数据目录：${name}`);
    items.push(Object.freeze({ name, repoDir, deployDir }));
  }
  if (items.length > 20) throw configError('PANEL_GIT_PROJECTS 最多 20 个项目');
  return items;
}

export async function loadConfig({ rootDir, env = process.env } = {}) {
  if (!rootDir) throw configError('缺少 rootDir');
  const base = await realpath(rootDir);
  const port = intEnv(env, 'PANEL_PORT', 8765, 1, 65535);

  const dataDir = await prepareDir(env.PANEL_DATA_DIR ? path.resolve(base, env.PANEL_DATA_DIR) : path.join(base, 'data'), 'PANEL_DATA_DIR');

  const filesInput = env.PANEL_FILES_ROOT ? path.resolve(base, env.PANEL_FILES_ROOT) : path.join(dataDir, 'files');
  const filesRoot = await prepareDir(filesInput, 'PANEL_FILES_ROOT');
  if (path.parse(filesRoot).root === filesRoot || SYSTEM_ROOTS.has(filesRoot)) {
    throw configError('PANEL_FILES_ROOT 不能是磁盘根目录或系统目录本身，请指定专用子目录');
  }
  if (isInside(filesRoot, dataDir)) {
    throw configError('PANEL_FILES_ROOT 不能等于或包含面板数据目录');
  }
  if (filesRoot === base) throw configError('PANEL_FILES_ROOT 不能与程序目录相同');

  const backupDir = await prepareDir(env.PANEL_BACKUP_DIR ? path.resolve(base, env.PANEL_BACKUP_DIR) : path.join(dataDir, 'backups'), 'PANEL_BACKUP_DIR');
  const caddyDir = await prepareDir(env.PANEL_CADDY_DIR ? path.resolve(base, env.PANEL_CADDY_DIR) : path.join(dataDir, 'caddy'), 'PANEL_CADDY_DIR');
  for (const [label, dir] of [['PANEL_DATA_DIR', dataDir], ['PANEL_BACKUP_DIR', backupDir], ['PANEL_CADDY_DIR', caddyDir]]) {
    if (isInside(filesRoot, dir)) throw configError(`PANEL_FILES_ROOT 不能包含 ${label}`);
  }

  // 备份加密密钥文件（单独保管，不写入设置/元数据/归档）；异地备份目录必须由管理员预先挂载，不自动创建。
  let backupKeyFile = '';
  if (env.PANEL_BACKUP_KEY_FILE) {
    backupKeyFile = path.resolve(base, env.PANEL_BACKUP_KEY_FILE);
    if (isInside(filesRoot, backupKeyFile)) throw configError('PANEL_BACKUP_KEY_FILE 不能位于受限文件目录内');
    if (isInside(backupDir, backupKeyFile)) throw configError('PANEL_BACKUP_KEY_FILE 不能位于备份目录内（密钥须与备份分开保管）');
  }
  let backupRemoteDir = '';
  if (env.PANEL_BACKUP_REMOTE_DIR) {
    const candidate = path.resolve(base, env.PANEL_BACKUP_REMOTE_DIR);
    let info;
    try {
      info = await lstat(candidate);
    } catch (error) {
      throw configError(`PANEL_BACKUP_REMOTE_DIR 不可访问（${error.code || error.message}），请先挂载异地目录`);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) throw configError('PANEL_BACKUP_REMOTE_DIR 必须是管理员预挂载的普通目录（不能是符号链接）');
    try {
      backupRemoteDir = await realpath(candidate);
      await access(backupRemoteDir, constants.W_OK);
    } catch (error) {
      throw configError(`PANEL_BACKUP_REMOTE_DIR 不可写或无法解析（${error.code || error.message}）`);
    }
    if (isInside(filesRoot, backupRemoteDir)) throw configError('PANEL_BACKUP_REMOTE_DIR 不能位于受限文件目录内');
    if (isInside(backupDir, backupRemoteDir)) throw configError('PANEL_BACKUP_REMOTE_DIR 不能与本地备份目录相同或位于其中');
  }

  let caddySystemFile = '';
  if (env.PANEL_CADDY_SYSTEM_FILE) {
    caddySystemFile = path.resolve(base, env.PANEL_CADDY_SYSTEM_FILE);
    if (isInside(filesRoot, caddySystemFile)) throw configError('PANEL_CADDY_SYSTEM_FILE 不能位于受限文件目录内');
    if (isInside(dataDir, caddySystemFile)) throw configError('PANEL_CADDY_SYSTEM_FILE 不能位于面板数据目录内');
  }
  let caddyCertDir = '';
  if (env.PANEL_CADDY_CERT_DIR) caddyCertDir = path.resolve(base, env.PANEL_CADDY_CERT_DIR);
  let wafCrsDir = '';
  if (env.PANEL_WAF_CRS_DIR) wafCrsDir = path.resolve(base, env.PANEL_WAF_CRS_DIR);
  const wafDir = await prepareDir(path.join(dataDir, 'waf'), 'WAF 目录');
  const composeSnapshotDir = await prepareDir(path.join(dataDir, 'compose-snapshots'), 'Compose 快照目录');
  const sitePreviewDir = await prepareDir(env.PANEL_SITE_PREVIEW_DIR ? path.resolve(base, env.PANEL_SITE_PREVIEW_DIR) : path.join(dataDir, 'previews'), 'PANEL_SITE_PREVIEW_DIR');
  const siteReleaseDir = await prepareDir(path.join(dataDir, 'site-releases'), '站点发布目录');
  if (isInside(filesRoot, sitePreviewDir) || isInside(filesRoot, siteReleaseDir)) throw configError('站点预览/发布记录目录不能位于受限文件目录内');
  const composeProjects = parseComposeProjects(env.PANEL_COMPOSE_PROJECTS, { base, filesRoot, dataDir });
  const gitProjects = parseGitProjects(env.PANEL_GIT_PROJECTS, { base, filesRoot, dataDir });
  const dockerSocket = env.PANEL_DOCKER_SOCK ? path.resolve(base, env.PANEL_DOCKER_SOCK) : '/var/run/docker.sock';

  let tokenFile = '';
  if (env.PANEL_TOKEN_FILE) {
    tokenFile = path.resolve(base, env.PANEL_TOKEN_FILE);
    if (isInside(filesRoot, tokenFile)) throw configError('PANEL_TOKEN_FILE 不能位于受限文件目录内');
  }

  const authMode = env.PANEL_AUTH_MODE === undefined || env.PANEL_AUTH_MODE === '' ? 'token' : String(env.PANEL_AUTH_MODE).trim();
  if (authMode !== 'token' && authMode !== 'password') throw configError('PANEL_AUTH_MODE 只能是 token 或 password');
  let passwordFile = '';
  if (env.PANEL_PASSWORD_FILE) {
    passwordFile = path.resolve(base, env.PANEL_PASSWORD_FILE);
    if (isInside(filesRoot, passwordFile)) throw configError('PANEL_PASSWORD_FILE 不能位于受限文件目录内');
  }
  const passwordHash = env.PANEL_PASSWORD_HASH ? String(env.PANEL_PASSWORD_HASH).trim() : '';
  if (authMode === 'password' && !passwordFile && !passwordHash) {
    throw configError('PANEL_AUTH_MODE=password 时必须配置 PANEL_PASSWORD_FILE 或 PANEL_PASSWORD_HASH');
  }
  const sessionMinutes = intEnv(env, 'PANEL_SESSION_MINUTES', 30, 1, 240);
  const sessionIdleMinutes = intEnv(env, 'PANEL_SESSION_IDLE_MINUTES', 15, 1, 240);
  if (sessionIdleMinutes > sessionMinutes) throw configError('PANEL_SESSION_IDLE_MINUTES 不能大于 PANEL_SESSION_MINUTES');

  const allowedOrigins = parseOrigins(env.PANEL_ALLOWED_ORIGINS);

  // 回收站目录：必须与受限文件目录分离（默认位于数据目录，与默认文件目录同盘）；跨文件系统时删除会明确报错。
  const trashDir = await prepareDir(env.PANEL_TRASH_DIR ? path.resolve(base, env.PANEL_TRASH_DIR) : path.join(dataDir, 'trash'), 'PANEL_TRASH_DIR');
  if (isInside(filesRoot, trashDir) || isInside(trashDir, filesRoot)) {
    throw configError('PANEL_TRASH_DIR 不能与受限文件目录相同或互相包含');
  }
  const metricsDir = await prepareDir(path.join(dataDir, 'metrics'), '指标持久化目录');
  const metricsPersist = env.PANEL_METRICS_PERSIST === undefined || env.PANEL_METRICS_PERSIST === '' ? true : flag(env.PANEL_METRICS_PERSIST);
  // Fleet 节点配置与密钥：密钥单独存放且不能位于受限文件目录内。
  let fleetFile = path.join(dataDir, 'fleet.json');
  if (env.PANEL_FLEET_FILE) fleetFile = path.resolve(base, env.PANEL_FLEET_FILE);
  if (isInside(filesRoot, fleetFile)) throw configError('PANEL_FLEET_FILE 不能位于受限文件目录内');
  let fleetKeyFile = path.join(dataDir, 'fleet.key');
  if (env.PANEL_FLEET_KEY_FILE) fleetKeyFile = path.resolve(base, env.PANEL_FLEET_KEY_FILE);
  if (isInside(filesRoot, fleetKeyFile)) throw configError('PANEL_FLEET_KEY_FILE 不能位于受限文件目录内');
  if (fleetFile === fleetKeyFile) throw configError('PANEL_FLEET_FILE 与 PANEL_FLEET_KEY_FILE 不能是同一文件');

  // 可选特权助手客户端：仅 PANEL_HELPER_ENABLE=1 时启用；启用后失败即报错，不回退本机直调。
  const helperEnabled = flag(env.PANEL_HELPER_ENABLE);
  let helperSocket = '';
  let helperSecretFile = '';
  if (helperEnabled) {
    if (!env.PANEL_HELPER_SECRET_FILE || !String(env.PANEL_HELPER_SECRET_FILE).trim()) {
      throw configError('启用 PANEL_HELPER_ENABLE=1 时必须配置 PANEL_HELPER_SECRET_FILE');
    }
    helperSecretFile = path.resolve(base, env.PANEL_HELPER_SECRET_FILE);
    for (const [label, dir] of [['PANEL_FILES_ROOT', filesRoot], ['PANEL_DATA_DIR', dataDir], ['PANEL_BACKUP_DIR', backupDir]]) {
      if (isInside(dir, helperSecretFile)) throw configError(`PANEL_HELPER_SECRET_FILE 不能位于 ${label} 内（避免被文件 API 读取或随备份外泄）`);
    }
    const rawSocket = env.PANEL_HELPER_SOCKET ? String(env.PANEL_HELPER_SOCKET).trim() : '/run/litepanel-helper/helper.sock';
    if (!isHelperSocketPath(rawSocket)) throw configError('PANEL_HELPER_SOCKET 必须是绝对路径');
    helperSocket = path.isAbsolute(rawSocket) ? path.resolve(rawSocket) : rawSocket;
  }

  return Object.freeze({
    rootDir: base,
    host: '127.0.0.1',
    port,
    dataDir,
    filesRoot,
    backupDir,
    caddyDir,
    caddySystemFile,
    caddyCertDir,
    wafDir,
    wafCrsDir,
    composeSnapshotDir,
    composeProjects: Object.freeze(composeProjects),
    gitProjects: Object.freeze(gitProjects),
    sitePreviewDir,
    siteReleaseDir,
    dockerSocket,
    tokenFile,
    authMode,
    passwordFile,
    passwordHash,
    sessionMinutes,
    sessionIdleMinutes,
    loginMaxFailures: intEnv(env, 'PANEL_LOGIN_MAX_FAILURES', 5, 1, 20),
    loginWindowMinutes: intEnv(env, 'PANEL_LOGIN_WINDOW_MINUTES', 15, 1, 1440),
    loginLockMinutes: intEnv(env, 'PANEL_LOGIN_LOCK_MINUTES', 15, 1, 1440),
    backupKeyFile,
    backupRemoteDir,
    auditFile: path.join(dataDir, 'audit.log'),
    settingsFile: path.join(dataDir, 'settings.json'),
    alertsStateFile: path.join(dataDir, 'alerts-state.json'),
    notifyStateFile: path.join(dataDir, 'notify-state.json'),
    reportStateFile: path.join(dataDir, 'report-state.json'),
    writeEnabled: flag(env.PANEL_ENABLE_WRITES),
    systemdUnits: Object.freeze(parseUnits(env.PANEL_SYSTEMD_SERVICES)),
    dockerContainers: Object.freeze(parseContainers(env.PANEL_DOCKER_CONTAINERS)),
    allowedOrigins: Object.freeze(allowedOrigins),
    maxUploadBytes: intEnv(env, 'PANEL_MAX_UPLOAD_MB', 5, 1, 20) * 1024 * 1024,
    maxBackupBytes: intEnv(env, 'PANEL_MAX_BACKUP_MB', 64, 1, 256) * 1024 * 1024,
    maxReadBytes: 512 * 1024,
    maxEditBytes: 1024 * 1024,
    maxJsonBytes: 3 * 1024 * 1024,
    trashDir,
    trashRetentionDays: intEnv(env, 'PANEL_TRASH_RETENTION_DAYS', 7, 1, 365),
    metricsDir,
    metricsPersist,
    metricsRetentionDays: intEnv(env, 'PANEL_METRICS_DAYS', 7, 1, 31),
    fleetFile,
    fleetKeyFile,
    fleetIntervalSec: intEnv(env, 'PANEL_FLEET_INTERVAL_SEC', 60, 10, 3600),
    backupRateKbps: intEnv(env, 'PANEL_BACKUP_RATE_KBPS', 0, 0, 1048576),
    backupConcurrency: intEnv(env, 'PANEL_BACKUP_CONCURRENCY', 1, 1, 8),
    helperEnabled,
    helperSocket,
    helperSecretFile,
    helperTimeoutMs: intEnv(env, 'PANEL_HELPER_CLIENT_TIMEOUT_MS', 35_000, 1000, 120_000),
  });
}
