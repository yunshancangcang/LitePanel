import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, readdir } from 'node:fs/promises';
import { ROOT } from './helpers.mjs';

const execFileAsync = promisify(execFile);

async function read(rel) {
  return await readFile(path.join(ROOT, rel), 'utf8');
}

test('新增运维脚本静态检查：node --check 通过、LF 换行、升级/发布/验收脚本具备关键安全门禁', async () => {
  const scripts = (await readdir(path.join(ROOT, 'scripts'))).filter((name) => name.endsWith('.mjs'));
  for (const name of scripts) {
    const full = path.join(ROOT, 'scripts', name);
    await execFileAsync(process.execPath, ['--check', full]);
  }
  const shellScripts = (await readdir(path.join(ROOT, 'scripts'))).filter((name) => name.endsWith('.sh'));
  for (const name of shellScripts) {
    const text = await read(`scripts/${name}`);
    assert.match(text, /^#!\/usr\/bin\/env bash\n/, `${name} 需要 bash shebang`);
    assert.match(text, /set -euo pipefail/, `${name} 需要严格模式`);
    assert.equal(text.includes('\r'), false, `${name} 不应包含 CRLF`);
  }

  const upgrade = await read('scripts/upgrade.sh');
  assert.match(upgrade, /flock -n 9/, '升级必须互斥锁');
  assert.match(upgrade, /--pubkey/, '升级必须要求公钥验证签名');
  assert.match(upgrade, /verify-release\.mjs/, '升级必须调用发布包校验器');
  assert.match(upgrade, /health_check\(\)/, '升级必须有健康检查');
  assert.match(upgrade, /wait_health "\$\{PKG_VERSION\}"/, '升级健康检查必须核对新版本号');
  assert.match(upgrade, /系统目录|\\\.\\\.|\/\\\//, '升级必须拒绝路径穿越条目');
  assert.match(upgrade, /tar -tvzf[^\n]*awk/, '升级必须拒绝链接/特殊文件条目');
  assert.match(upgrade, /restore_data "\$\{SNAP_FILE\}"/, '升级失败必须恢复数据快照');
  assert.match(upgrade, /--rollback/, '必须提供一键回退');
  assert.match(upgrade, /latest_snapshot/, '回退必须能找到升级前数据快照');
  assert.match(upgrade, /PREV_DIR/, '升级必须保留上一版本目录');
  assert.match(upgrade, /mktemp -d/, '升级必须先在临时目录解包验证');
  assert.match(upgrade, /ENV_FILE/, '升级不得覆盖环境配置（仅提示）');
  assert.doesNotMatch(upgrade, /rm -rf "\$\{ENV_FILE\}|> "\$\{ENV_FILE\}/, '升级不得改写环境配置文件');
  assert.doesNotMatch(upgrade, /curl |wget /, '升级脚本不联网');
  assert.match(upgrade, /chown -R "\$\{SERVICE_USER\}:\$\{SERVICE_USER\}" "\$\{DATA_DIR\}"/, '恢复数据后需修正属主');
  assert.match(upgrade, /chmod 0600 "\$\{file\}"/, '数据快照应为 0600');

  const release = await read('scripts/release.sh');
  assert.match(release, /PANEL_SIGNING_KEY/, '发布必须使用签名私钥');
  assert.match(release, /sign-release\.mjs/);
  assert.match(release, /release\.json/);
  assert.match(release, /sha256sum/);
  assert.equal(/cp [^\n]*SIGNING_KEY|install [^\n]*SIGNING_KEY/.test(release), false, '私钥不得复制进发布物');

  const e2e = await read('scripts/e2e-linux.sh');
  assert.match(e2e, /PANEL_E2E_CONFIRM/, '真实 Linux 验收必须显式确认后才运行');
  assert.match(e2e, /docker run --rm/, '验收必须使用一次性容器');
  assert.match(e2e, /-v "\$\{SRC_DIR\}:\/src:ro"/, '验收源码只读挂载');
  assert.match(e2e, /scripts\/install\.sh/, '验收需执行安装');
  assert.match(e2e, /scripts\/upgrade\.sh --rollback/, '验收需验证回退');
  assert.match(e2e, /tampered/, '验收需验证篡改包被拒');
  assert.match(e2e, /E2E_RESULT=PASS/);
  assert.doesNotMatch(e2e, /curl[^\n]*\|[^\n]*bash/, '验收脚本不应存在 curl|bash 模式（nodesource 安装除外需显式）');

  const hints = await read('README.md');
  assert.match(hints, /upgrade\.sh/);
});
