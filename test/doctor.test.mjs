import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  DEFAULT_MIN_DISK_MB,
  EXIT_CODES,
  OPTIONAL_TOOLS,
  REQUIRED_RELEASE_FILES,
  main,
  parseArgs,
  renderText,
  runDoctor,
} from '../scripts/doctor.mjs';

const ROOT = path.resolve('/srv/litepanel');
const DATA_DIR = path.resolve('/var/lib/litepanel');
const SOCKET_PATH = '/run/litepanel-shop/worker.sock';
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

function makeEnv(overrides = {}) {
  return { PATH: '/usr/local/bin:/usr/bin:/bin', ...overrides };
}

function makeWorld(overrides = {}) {
  const world = {
    files: new Set(REQUIRED_RELEASE_FILES.map((relativePath) => path.join(ROOT, relativePath))),
    dirs: new Set(['/run/systemd/system', DATA_DIR]),
    writable: new Set([DATA_DIR]),
    sockets: new Set([SOCKET_PATH]),
    executables: new Set(['systemctl', ...OPTIONAL_TOOLS]),
    diskBytes: 2 * GIB,
    diskError: null,
    calls: [],
    ...overrides,
  };

  world.deps = {
    isReadableFile(filePath) {
      world.calls.push(['isReadableFile', filePath]);
      return world.files.has(filePath);
    },
    isDirectory(dirPath) {
      world.calls.push(['isDirectory', dirPath]);
      return world.dirs.has(dirPath);
    },
    canWriteDirectory(dirPath) {
      world.calls.push(['canWriteDirectory', dirPath]);
      return world.writable.has(dirPath);
    },
    isSocket(socketPath) {
      world.calls.push(['isSocket', socketPath]);
      return world.sockets.has(socketPath);
    },
    readDiskSpace(dirPath) {
      world.calls.push(['readDiskSpace', dirPath]);
      if (world.diskError) throw world.diskError;
      return { availableBytes: world.diskBytes };
    },
    findExecutable(command, envPath, platform) {
      world.calls.push(['findExecutable', command, envPath, platform]);
      return world.executables.has(command) ? `/usr/bin/${command}` : null;
    },
  };

  return world;
}

function optionsFor(world, overrides = {}) {
  return {
    platform: 'linux',
    nodeVersion: '22.14.0',
    uid: 1000,
    rootDir: ROOT,
    dataDir: DATA_DIR,
    minDiskMb: DEFAULT_MIN_DISK_MB,
    env: makeEnv(),
    deps: world.deps,
    ...overrides,
  };
}

function checkById(report, id) {
  const item = report.checks.find((entry) => entry.id === id);
  assert.ok(item, `缺少检查项：${id}`);
  return item;
}

function runMain(argv, world, overrides = {}) {
  let stdout = '';
  let stderr = '';
  const code = main(argv, {
    stdout: { write: (chunk) => { stdout += chunk; } },
    stderr: { write: (chunk) => { stderr += chunk; } },
    ...optionsFor(world, overrides),
  });
  return { code, stdout, stderr };
}

test('正常环境：全部检查通过，且不泄露环境变量值或套接字路径', () => {
  const world = makeWorld();
  const env = makeEnv({
    PANEL_SHOP_SOCKET: SOCKET_PATH,
    PANEL_SECRET: 'TOP-SECRET-VALUE',
  });
  const report = runDoctor(optionsFor(world, { env }));

  assert.equal(report.ok, true);
  assert.equal(report.exitCode, EXIT_CODES.OK);
  assert.deepEqual(report.summary, { pass: 11, warn: 0, fail: 0, skip: 0 });
  assert.equal(report.checks.length, 11);
  assert.ok(report.checks.every((item) => item.status === 'pass'));
  assert.equal(checkById(report, 'shop-socket').required, true);
  assert.equal(checkById(report, 'release-files').details.total, REQUIRED_RELEASE_FILES.length);
  assert.deepEqual(checkById(report, 'release-files').details.missing, []);

  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes('TOP-SECRET-VALUE'));
  assert.ok(!serialized.includes(SOCKET_PATH));

  const text = renderText(report);
  assert.match(text, /LitePanel 3\.0 RC2 部署预检（只读）/);
  assert.match(text, /\[通过\] 发布必要文件/);
  assert.match(text, /结论：预检通过。/);
  assert.ok(!text.includes('TOP-SECRET-VALUE'));
  assert.ok(!text.includes(SOCKET_PATH));
});

test('可选工具全部缺失且商店未开启：仅警告和跳过，仍通过', () => {
  const world = makeWorld({ executables: new Set(['systemctl']) });
  const report = runDoctor(optionsFor(world));

  assert.equal(report.ok, true);
  assert.equal(report.exitCode, EXIT_CODES.OK);
  assert.deepEqual(report.summary, { pass: 7, warn: 3, fail: 0, skip: 1 });

  for (const tool of OPTIONAL_TOOLS) {
    const item = checkById(report, `optional-${tool}`);
    assert.equal(item.status, 'warn');
    assert.equal(item.required, false);
    assert.equal(item.details.found, false);
  }

  const shop = checkById(report, 'shop-socket');
  assert.equal(shop.status, 'skip');
  assert.equal(shop.required, false);
  assert.equal(checkById(report, 'systemd').status, 'pass');
});

test('基础异常：旧版 Node、非 Linux、root、systemd 缺失均失败', () => {
  const world = makeWorld({
    executables: new Set(),
    dirs: new Set([DATA_DIR]),
  });
  const report = runDoctor(optionsFor(world, {
    platform: 'darwin',
    nodeVersion: 'v20.19.0',
    uid: 0,
  }));

  assert.equal(report.ok, false);
  assert.equal(report.exitCode, EXIT_CODES.FAILED);
  for (const id of ['node', 'linux', 'systemd', 'non-root']) {
    assert.equal(checkById(report, id).status, 'fail');
  }
  assert.match(checkById(report, 'node').message, /20\.19\.0/);
  assert.match(checkById(report, 'linux').message, /darwin/);
  assert.match(checkById(report, 'systemd').message, /未找到 systemctl/);
  assert.match(checkById(report, 'systemd').message, /\/run\/systemd\/system 不存在/);
  assert.deepEqual(checkById(report, 'systemd').details, { systemctl: false, runtime: false });
  assert.match(checkById(report, 'non-root').message, /root/);
  assert.deepEqual(report.summary, { pass: 3, warn: 3, fail: 4, skip: 1 });

  const unknownUser = runDoctor(optionsFor(makeWorld(), { uid: null }));
  assert.equal(checkById(unknownUser, 'non-root').status, 'fail');
  assert.match(checkById(unknownUser, 'non-root').message, /无法确认/);
});

test('systemd 部分可用仍判定失败', () => {
  const noBinary = makeWorld({ executables: new Set(OPTIONAL_TOOLS) });
  const first = runDoctor(optionsFor(noBinary));
  assert.equal(checkById(first, 'systemd').status, 'fail');
  assert.deepEqual(checkById(first, 'systemd').details, { systemctl: false, runtime: true });

  const noRuntime = makeWorld({ dirs: new Set([DATA_DIR]) });
  const second = runDoctor(optionsFor(noRuntime));
  assert.equal(checkById(second, 'systemd').status, 'fail');
  assert.deepEqual(checkById(second, 'systemd').details, { systemctl: true, runtime: false });
  assert.equal(second.exitCode, EXIT_CODES.FAILED);
});

test('发布必要文件缺失：列出全部缺失项', () => {
  const world = makeWorld();
  const removed = ['package.json', 'src/shop.mjs', 'src/shop-releases.mjs', 'scripts/shop-worker.mjs'];
  for (const relativePath of removed) {
    world.files.delete(path.join(ROOT, relativePath));
  }

  const report = runDoctor(optionsFor(world));
  const item = checkById(report, 'release-files');

  assert.equal(item.status, 'fail');
  assert.equal(item.details.total, REQUIRED_RELEASE_FILES.length);
  assert.deepEqual(item.details.missing, REQUIRED_RELEASE_FILES.filter((p) => removed.includes(p)));
  assert.match(item.message, /src\/shop\.mjs/);
  assert.match(item.message, /scripts\/shop-worker\.mjs/);
  assert.equal(report.exitCode, EXIT_CODES.FAILED);
});

test('数据目录缺失、不可写或磁盘不足均失败', () => {
  const missingDir = makeWorld({ dirs: new Set(['/run/systemd/system']) });
  const missing = runDoctor(optionsFor(missingDir));
  assert.equal(checkById(missing, 'data-dir').status, 'fail');
  assert.match(checkById(missing, 'data-dir').message, /不存在或不是目录/);
  assert.equal(missing.exitCode, EXIT_CODES.FAILED);

  const readOnly = makeWorld({ writable: new Set() });
  const unwritable = runDoctor(optionsFor(readOnly));
  assert.equal(checkById(unwritable, 'data-dir').status, 'fail');
  assert.match(checkById(unwritable, 'data-dir').message, /不可写/);

  const lowDisk = makeWorld({ diskBytes: 100 * MIB });
  const insufficient = runDoctor(optionsFor(lowDisk, { minDiskMb: 128 }));
  const low = checkById(insufficient, 'disk-space');
  assert.equal(low.status, 'fail');
  assert.deepEqual(low.details, { freeMiB: 100, minMiB: 128 });
  assert.match(low.message, /不足/);
  assert.equal(insufficient.exitCode, EXIT_CODES.FAILED);

  const exactDisk = makeWorld({ diskBytes: DEFAULT_MIN_DISK_MB * MIB });
  const enough = runDoctor(optionsFor(exactDisk));
  assert.equal(checkById(enough, 'disk-space').status, 'pass');
  assert.equal(enough.ok, true);

  const statFailed = makeWorld({ diskError: new Error('statfs 失败') });
  const unreadable = runDoctor(optionsFor(statFailed));
  const broken = checkById(unreadable, 'disk-space');
  assert.equal(broken.status, 'fail');
  assert.match(broken.message, /无法读取/);
  assert.equal(unreadable.exitCode, EXIT_CODES.FAILED);
});

test('商店 Unix 套接字：开启失败、相对路径失败、空值跳过且不回显路径', () => {
  const noSocket = makeWorld({ sockets: new Set() });
  const env = makeEnv({
    PANEL_SHOP_SOCKET: SOCKET_PATH,
    PANEL_SECRET: 'ENV-SECRET-123',
  });
  const failed = runDoctor(optionsFor(noSocket, { env }));
  const item = checkById(failed, 'shop-socket');

  assert.equal(item.status, 'fail');
  assert.equal(item.required, true);
  assert.equal(failed.exitCode, EXIT_CODES.FAILED);
  const serialized = JSON.stringify(failed);
  assert.ok(!serialized.includes(SOCKET_PATH));
  assert.ok(!serialized.includes('ENV-SECRET-123'));
  const text = renderText(failed);
  assert.ok(!text.includes(SOCKET_PATH));
  assert.ok(!text.includes('ENV-SECRET-123'));

  const relative = makeWorld();
  const relativeReport = runDoctor(optionsFor(relative, {
    env: makeEnv({ PANEL_SHOP_SOCKET: 'worker.sock' }),
  }));
  assert.equal(checkById(relativeReport, 'shop-socket').status, 'fail');
  assert.match(checkById(relativeReport, 'shop-socket').message, /绝对路径/);
  assert.equal(relative.calls.some(([name]) => name === 'isSocket'), false);

  const disabled = makeWorld();
  const disabledReport = runDoctor(optionsFor(disabled, {
    env: makeEnv({ PANEL_SHOP_SOCKET: '   ' }),
  }));
  assert.equal(checkById(disabledReport, 'shop-socket').status, 'skip');
  assert.equal(disabledReport.exitCode, EXIT_CODES.OK);
  assert.equal(disabled.calls.some(([name]) => name === 'isSocket'), false);
});

test('parseArgs 解析合法参数并拒绝非法参数', () => {
  assert.deepEqual(
    parseArgs(['--json', '--root', '/srv/app', '--data-dir=/var/lib/lite', '--min-disk-mb=1024']),
    { json: true, help: false, root: '/srv/app', dataDir: '/var/lib/lite', minDiskMb: 1024 },
  );
  assert.equal(parseArgs(['-h']).help, true);
  assert.equal(parseArgs(['--min-disk-mb', '512']).minDiskMb, 512);

  for (const argv of [
    ['--unknown'],
    ['positional'],
    ['--root'],
    ['--root', '--json'],
    ['--root='],
    ['--root', ''],
    ['--data-dir'],
    ['--data-dir='],
    ['--min-disk-mb'],
    ['--min-disk-mb', '0'],
    ['--min-disk-mb=abc'],
    ['--min-disk-mb', '1.5'],
    ['--min-disk-mb=-1'],
    ['--json=1'],
  ]) {
    assert.throws(
      () => parseArgs(argv),
      /缺少参数值|未知选项|不支持位置参数|正整数/,
      JSON.stringify(argv),
    );
  }
});

test('CLI：中文文本与 --json 正常输出', () => {
  const world = makeWorld({ executables: new Set(['systemctl']) });

  const text = runMain([], world);
  assert.equal(text.code, EXIT_CODES.OK);
  assert.equal(text.stderr, '');
  assert.match(text.stdout, /\[通过\] 发布必要文件/);
  assert.match(text.stdout, /\[警告\] 可选工具 docker/);
  assert.match(text.stdout, /\[跳过\] 商店 Unix 套接字/);
  assert.match(text.stdout, /结论：预检通过。/);

  const json = runMain(['--json'], world);
  assert.equal(json.code, EXIT_CODES.OK);
  assert.equal(json.stderr, '');
  const report = JSON.parse(json.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, EXIT_CODES.OK);
  assert.deepEqual(report.summary, { pass: 7, warn: 3, fail: 0, skip: 1 });
});

test('CLI：失败时退出码 1', () => {
  const world = makeWorld({ writable: new Set() });

  const json = runMain(['--json'], world);
  assert.equal(json.code, EXIT_CODES.FAILED);
  const report = JSON.parse(json.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.exitCode, EXIT_CODES.FAILED);
  assert.equal(checkById(report, 'data-dir').status, 'fail');

  const text = runMain([], world);
  assert.equal(text.code, EXIT_CODES.FAILED);
  assert.equal(text.stderr, '');
  assert.match(text.stdout, /\[失败\] 数据目录/);
  assert.match(text.stdout, /结论：预检未通过/);
});

test('CLI：--help 退出 0 且不执行检查，参数错误退出 2', () => {
  const helpWorld = makeWorld();
  const help = runMain(['--help'], helpWorld);
  assert.equal(help.code, EXIT_CODES.OK);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /用法：/);
  assert.match(help.stdout, /PANEL_SHOP_SOCKET/);
  assert.match(help.stdout, /退出码：/);
  assert.equal(helpWorld.calls.length, 0);

  const unknownWorld = makeWorld();
  const unknown = runMain(['--bad'], unknownWorld);
  assert.equal(unknown.code, EXIT_CODES.USAGE);
  assert.equal(unknown.stdout, '');
  assert.match(unknown.stderr, /参数错误：未知选项/);
  assert.equal(unknownWorld.calls.length, 0);

  const badValue = runMain(['--min-disk-mb', '0'], makeWorld());
  assert.equal(badValue.code, EXIT_CODES.USAGE);
  assert.equal(badValue.stdout, '');
  assert.match(badValue.stderr, /正整数/);
});

test('CLI：自定义根目录、数据目录与磁盘阈值生效', () => {
  const customRoot = path.resolve('/opt/litepanel');
  const customData = path.resolve('/srv/litepanel-data');
  const world = makeWorld({
    files: new Set(REQUIRED_RELEASE_FILES.map((relativePath) => path.join(customRoot, relativePath))),
    dirs: new Set(['/run/systemd/system', customData]),
    writable: new Set([customData]),
    diskBytes: 96 * MIB,
  });

  const result = runMain(
    ['--json', '--root', customRoot, '--data-dir', customData, '--min-disk-mb', '96'],
    world,
    {
      rootDir: path.resolve('/wrong/root'),
      dataDir: path.resolve('/wrong/data'),
      minDiskMb: 9999,
    },
  );

  assert.equal(result.code, EXIT_CODES.OK);
  const report = JSON.parse(result.stdout);
  assert.equal(checkById(report, 'release-files').status, 'pass');
  assert.equal(checkById(report, 'data-dir').status, 'pass');
  assert.deepEqual(checkById(report, 'disk-space').details, { freeMiB: 96, minMiB: 96 });
});

test('CLI：内部异常退出 3 且不回显环境变量', () => {
  const world = makeWorld();
  world.deps.isReadableFile = () => {
    throw new Error('模拟文件系统异常');
  };

  const result = runMain(['--json'], world, {
    env: makeEnv({ PANEL_SECRET: 'INTERNAL-SECRET' }),
  });

  assert.equal(result.code, EXIT_CODES.INTERNAL);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /内部错误：模拟文件系统异常/);
  assert.ok(!result.stderr.includes('INTERNAL-SECRET'));
});
