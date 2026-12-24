#!/usr/bin/env node
import { accessSync, constants, statfsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REQUIRED_NODE_MAJOR = 22;
export const DEFAULT_DATA_DIR = '/var/lib/litepanel';
export const DEFAULT_MIN_DISK_MB = 512;
export const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 与 scripts/install.sh 的必要源码清单保持一致，并额外要求商店模块齐全。
export const REQUIRED_RELEASE_FILES = Object.freeze([
  'package.json',
  'server.mjs',
  'index.html',
  'app.js',
  'styles.css',
  'src/app.mjs',
  'src/helper-client.mjs',
  'src/shop.mjs', 'src/shop-catalog.mjs', 'src/shop-lock.mjs', 'scripts/litepanel-shop.service',
  'src/access.mjs','scripts/access-cli.mjs','scripts/lp.sh','scripts/renew-panel.sh',
  'src/shop-releases.mjs','src/environment.mjs','scripts/provision.sh','scripts/enable-shop.sh',
  'scripts/litepanel.service',
  'scripts/litepanel-helper.mjs',
  'scripts/litepanel-helper.service',
  'scripts/litepanel-helper.settings.example',
  'scripts/litepanel-helper.polkit.rules.example',
  'scripts/shop-worker.mjs',
]);

export const OPTIONAL_TOOLS = Object.freeze(['docker', 'caddy', 'sqlite3']);

export const EXIT_CODES = Object.freeze({
  OK: 0,
  FAILED: 1,
  USAGE: 2,
  INTERNAL: 3,
});

const MIB = 1024 * 1024;
const STATUS_LABELS = Object.freeze({ pass: '通过', warn: '警告', fail: '失败', skip: '跳过' });

const DEFAULT_DEPS = {
  isReadableFile(filePath) {
    try {
      if (!statSync(filePath).isFile()) return false;
      accessSync(filePath, constants.R_OK);
      return true;
    } catch {
      return false;
    }
  },
  isDirectory(dirPath) {
    try {
      return statSync(dirPath).isDirectory();
    } catch {
      return false;
    }
  },
  canWriteDirectory(dirPath) {
    try {
      accessSync(dirPath, constants.W_OK | constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
  isSocket(socketPath) {
    try {
      return statSync(socketPath).isSocket();
    } catch {
      return false;
    }
  },
  readDiskSpace(dirPath) {
    const info = statfsSync(dirPath);
    const availableBytes = Number(info.bsize) * Number(info.bavail ?? info.bfree);
    if (!Number.isFinite(availableBytes) || availableBytes < 0) {
      throw new Error('无效的磁盘空间信息');
    }
    return { availableBytes };
  },
  findExecutable(command, envPath, platform) {
    const delimiter = platform === 'win32' ? ';' : ':';
    for (const dir of String(envPath ?? '').split(delimiter)) {
      if (!dir) continue;
      const candidate = path.join(dir, command);
      try {
        if (!statSync(candidate).isFile()) continue;
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // 继续查找下一个 PATH 目录。
      }
    }
    return null;
  },
};

const HELP_TEXT = `LitePanel 3.0 RC2 部署预检（只读，不修改系统）

用法：
  node scripts/doctor.mjs [选项]

选项：
  --json              以 JSON 输出结果
  --root <目录>       发布文件根目录（默认：脚本所在项目根目录）
  --data-dir <目录>   数据目录（默认：${DEFAULT_DATA_DIR}）
  --min-disk-mb <N>   数据目录最低可用空间，单位 MiB（默认：${DEFAULT_MIN_DISK_MB}）
  -h, --help          显示本帮助

说明：
  - 仅支持 Linux、systemd 与 Node.js 22 及以上，请使用非 root 用户运行。
  - 可选检查 docker、caddy、sqlite3；缺失仅警告，不导致失败。
  - 若环境变量 PANEL_SHOP_SOCKET 已设置，则检查对应 Unix 套接字。
  - 不读取令牌、密码等敏感文件内容，不输出环境变量值，不自动修复。

退出码：
  0  必需检查全部通过（允许警告和跳过）
  1  存在检查失败
  2  命令行参数错误
  3  内部错误
`;

class UsageError extends Error {}

function makeCheck(id, title, status, message, options = {}) {
  const item = {
    id,
    title,
    status,
    required: options.required ?? true,
    message,
  };
  if (options.details !== undefined) item.details = options.details;
  return item;
}

function takeValue(flag, inline, argv, index) {
  let value = inline;
  let nextIndex = index;
  if (value === undefined) {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--') || next === '-h') {
      throw new UsageError(`选项 ${flag} 缺少参数值`);
    }
    value = next;
    nextIndex = index + 1;
  }
  if (value.trim() === '') {
    throw new UsageError(`选项 ${flag} 缺少参数值`);
  }
  return { value, nextIndex };
}

export function parseArgs(argv = []) {
  const args = {
    json: false,
    help: false,
    root: undefined,
    dataDir: undefined,
    minDiskMb: undefined,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === '--json') {
      args.json = true;
      continue;
    }
    if (token === '--help' || token === '-h') {
      args.help = true;
      continue;
    }
    if (token === '--root' || token.startsWith('--root=')) {
      const inline = token.startsWith('--root=') ? token.slice('--root='.length) : undefined;
      const taken = takeValue('--root', inline, argv, index);
      args.root = taken.value;
      index = taken.nextIndex;
      continue;
    }
    if (token === '--data-dir' || token.startsWith('--data-dir=')) {
      const inline = token.startsWith('--data-dir=') ? token.slice('--data-dir='.length) : undefined;
      const taken = takeValue('--data-dir', inline, argv, index);
      args.dataDir = taken.value;
      index = taken.nextIndex;
      continue;
    }
    if (token === '--min-disk-mb' || token.startsWith('--min-disk-mb=')) {
      const inline = token.startsWith('--min-disk-mb=') ? token.slice('--min-disk-mb='.length) : undefined;
      const taken = takeValue('--min-disk-mb', inline, argv, index);
      const value = Number(taken.value);
      if (!/^\d+$/.test(taken.value) || !Number.isSafeInteger(value) || value <= 0) {
        throw new UsageError('选项 --min-disk-mb 必须是正整数（单位 MiB）');
      }
      args.minDiskMb = value;
      index = taken.nextIndex;
      continue;
    }
    if (token.startsWith('-')) {
      throw new UsageError(`未知选项：${token}`);
    }
    throw new UsageError(`不支持位置参数：${token}`);
  }

  return args;
}

export function runDoctor(options = {}) {
  const {
    platform = process.platform,
    nodeVersion = process.versions.node,
    uid = typeof process.getuid === 'function' ? process.getuid() : undefined,
    rootDir = DEFAULT_ROOT,
    dataDir = DEFAULT_DATA_DIR,
    minDiskMb = DEFAULT_MIN_DISK_MB,
    env = process.env,
    deps: overrides = {},
  } = options;

  if (!Number.isSafeInteger(minDiskMb) || minDiskMb <= 0) {
    throw new RangeError('minDiskMb 必须为正整数');
  }

  const deps = { ...DEFAULT_DEPS, ...overrides };
  const root = path.resolve(rootDir);
  const dataDirectory = path.resolve(dataDir);
  const envPath = typeof env?.PATH === 'string' ? env.PATH : '';
  const checks = [];
  const hasExecutable = (command) =>
    Boolean(deps.findExecutable(command, envPath, platform));

  const rawVersion = String(nodeVersion ?? '').trim();
  const version = rawVersion.replace(/^v/i, '');
  const versionMatch = /^(\d+)(?:\.|$)/.exec(version);
  const nodeMajor = versionMatch ? Number(versionMatch[1]) : NaN;
  const nodePass = Number.isInteger(nodeMajor) && nodeMajor >= REQUIRED_NODE_MAJOR;
  checks.push(makeCheck(
    'node',
    'Node.js 版本',
    nodePass ? 'pass' : 'fail',
    nodePass
      ? `当前 ${version}（要求 >= ${REQUIRED_NODE_MAJOR}）`
      : `需要 Node.js ${REQUIRED_NODE_MAJOR} 或更高版本（当前 ${version || '未知'}）`,
    { details: { current: version || null, requiredMajor: REQUIRED_NODE_MAJOR } },
  ));

  const isLinux = platform === 'linux';
  checks.push(makeCheck(
    'linux',
    '操作系统',
    isLinux ? 'pass' : 'fail',
    isLinux
      ? '当前系统为 Linux'
      : `仅支持 Linux（当前 ${platform || '未知'}）`,
    { details: { platform: platform || null } },
  ));

  const hasSystemctl = hasExecutable('systemctl');
  const hasSystemdRuntime = Boolean(deps.isDirectory('/run/systemd/system'));
  if (hasSystemctl && hasSystemdRuntime) {
    checks.push(makeCheck('systemd', 'systemd', 'pass', 'systemctl 与 systemd 运行目录均可用', {
      details: { systemctl: true, runtime: true },
    }));
  } else {
    const missing = [];
    if (!hasSystemctl) missing.push('未找到 systemctl');
    if (!hasSystemdRuntime) missing.push('/run/systemd/system 不存在');
    checks.push(makeCheck('systemd', 'systemd', 'fail', `systemd 不可用：${missing.join('；')}`, {
      details: { systemctl: hasSystemctl, runtime: hasSystemdRuntime },
    }));
  }

  if (Number.isInteger(uid) && uid > 0) {
    checks.push(makeCheck('non-root', '非 root 用户', 'pass', '当前为非 root 用户'));
  } else if (uid === 0) {
    checks.push(makeCheck('non-root', '非 root 用户', 'fail', '当前为 root 用户，请改用非 root 用户运行预检'));
  } else {
    checks.push(makeCheck('non-root', '非 root 用户', 'fail', '无法确认当前用户身份，请使用非 root 的 Linux 用户运行'));
  }

  const missingFiles = REQUIRED_RELEASE_FILES.filter(
    (relativePath) => !deps.isReadableFile(path.join(root, relativePath)),
  );
  if (missingFiles.length === 0) {
    checks.push(makeCheck(
      'release-files',
      '发布必要文件',
      'pass',
      `发布必要文件齐全（共 ${REQUIRED_RELEASE_FILES.length} 个）`,
      { details: { total: REQUIRED_RELEASE_FILES.length, missing: [] } },
    ));
  } else {
    checks.push(makeCheck(
      'release-files',
      '发布必要文件',
      'fail',
      `缺少或不可读 ${missingFiles.length} 个文件：${missingFiles.join('、')}`,
      { details: { total: REQUIRED_RELEASE_FILES.length, missing: missingFiles } },
    ));
  }

  if (!deps.isDirectory(dataDirectory)) {
    checks.push(makeCheck('data-dir', '数据目录', 'fail', '数据目录不存在或不是目录'));
  } else if (!deps.canWriteDirectory(dataDirectory)) {
    checks.push(makeCheck('data-dir', '数据目录', 'fail', '数据目录不可写（需要写权限与进入权限）'));
  } else {
    checks.push(makeCheck('data-dir', '数据目录', 'pass', '数据目录存在且可写'));
  }

  try {
    const space = deps.readDiskSpace(dataDirectory);
    const availableBytes = Number(space?.availableBytes);
    if (!Number.isFinite(availableBytes) || availableBytes < 0) {
      throw new Error('无效的磁盘空间信息');
    }
    const freeMiB = Math.floor(availableBytes / MIB);
    const minimumBytes = minDiskMb * MIB;
    if (availableBytes < minimumBytes) {
      checks.push(makeCheck(
        'disk-space',
        '磁盘空间',
        'fail',
        `数据目录所在磁盘可用空间不足：${freeMiB} MiB < 最低 ${minDiskMb} MiB`,
        { details: { freeMiB, minMiB: minDiskMb } },
      ));
    } else {
      checks.push(makeCheck(
        'disk-space',
        '磁盘空间',
        'pass',
        `数据目录所在磁盘可用空间 ${freeMiB} MiB（最低 ${minDiskMb} MiB）`,
        { details: { freeMiB, minMiB: minDiskMb } },
      ));
    }
  } catch {
    checks.push(makeCheck(
      'disk-space',
      '磁盘空间',
      'fail',
      '无法读取数据目录所在磁盘的可用空间',
      { details: { minMiB: minDiskMb } },
    ));
  }

  for (const tool of OPTIONAL_TOOLS) {
    const found = hasExecutable(tool);
    checks.push(makeCheck(
      `optional-${tool}`,
      `可选工具 ${tool}`,
      found ? 'pass' : 'warn',
      found ? `已检测到 ${tool}` : `未检测到 ${tool}（可选，不影响预检结果）`,
      { required: false, details: { found } },
    ));
  }

  const socketSetting = typeof env?.PANEL_SHOP_SOCKET === 'string'
    ? env.PANEL_SHOP_SOCKET.trim()
    : '';
  if (!socketSetting) {
    checks.push(makeCheck(
      'shop-socket',
      '商店 Unix 套接字',
      'skip',
      '商店未开启，跳过 Unix 套接字检查',
      { required: false },
    ));
  } else if (!path.isAbsolute(socketSetting)) {
    checks.push(makeCheck(
      'shop-socket',
      '商店 Unix 套接字',
      'fail',
      '商店已开启，但套接字路径必须是绝对路径',
    ));
  } else if (deps.isSocket(socketSetting)) {
    checks.push(makeCheck(
      'shop-socket',
      '商店 Unix 套接字',
      'pass',
      '商店已开启，Unix 套接字可用',
    ));
  } else {
    checks.push(makeCheck(
      'shop-socket',
      '商店 Unix 套接字',
      'fail',
      '商店已开启，但 Unix 套接字不存在或类型不正确',
    ));
  }

  const summary = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const item of checks) summary[item.status] += 1;
  const exitCode = summary.fail > 0 ? EXIT_CODES.FAILED : EXIT_CODES.OK;

  return { ok: exitCode === EXIT_CODES.OK, exitCode, summary, checks };
}

export function renderText(report) {
  const lines = ['LitePanel 3.0 RC2 部署预检（只读）', ''];
  for (const item of report.checks) {
    lines.push(`[${STATUS_LABELS[item.status] ?? item.status}] ${item.title}：${item.message}`);
  }
  const { pass, warn, fail, skip } = report.summary;
  lines.push('');
  lines.push(`汇总：通过 ${pass}，警告 ${warn}，失败 ${fail}，跳过 ${skip}`);
  lines.push(report.ok ? '结论：预检通过。' : '结论：预检未通过，请先处理失败项。');
  return `${lines.join('\n')}\n`;
}

export function main(argv = process.argv.slice(2), context = {}) {
  const {
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    ...doctorOptions
  } = context;

  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`参数错误：${error.message}\n使用 --help 查看用法。\n`);
      return EXIT_CODES.USAGE;
    }
    stderr.write('内部错误：无法解析命令行参数。\n');
    return EXIT_CODES.INTERNAL;
  }

  if (args.help) {
    stdout.write(HELP_TEXT);
    return EXIT_CODES.OK;
  }

  try {
    const report = runDoctor({
      ...doctorOptions,
      env,
      rootDir: args.root ?? doctorOptions.rootDir,
      dataDir: args.dataDir ?? doctorOptions.dataDir,
      minDiskMb: args.minDiskMb ?? doctorOptions.minDiskMb,
    });
    stdout.write(args.json ? `${JSON.stringify(report, null, 2)}\n` : renderText(report));
    return report.exitCode;
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : '未知错误';
    stderr.write(`内部错误：${message}\n`);
    return EXIT_CODES.INTERNAL;
  }
}

const entryUrl = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (entryUrl === import.meta.url) {
  process.exitCode = main();
}
