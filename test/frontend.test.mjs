import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { access, readFile } from 'node:fs/promises';
import { MUTATION_ACTIONS } from '../src/policy.mjs';

const root = path.resolve(import.meta.dirname, '..');
const read = (name) => readFile(path.join(root, name), 'utf8');
const exists = (name) => access(path.join(root, name)).then(() => true, () => false);

const EXPECTED_TABS = ['overview','templates','environment','docker','sites','files','services','backups','audit','settings'];

test('前端 HTML：静态资源引用、CSP 兼容（无内联脚本/事件）与基础无障碍结构', async () => {
  const html = await read('index.html');
  const app = await read('src/app.mjs');

  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(html, /<meta name="referrer" content="no-referrer">/);
  assert.match(html, /<link rel="stylesheet" href="\/styles\.css">/);

  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1, '只应有一个脚本标签');
  assert.match(scripts[0][1], /\bsrc="\/app\.js"/);
  assert.equal(scripts[0][2].trim(), '', '不允许内联脚本内容（CSP script-src self）');
  assert.equal(/<script\b[^>]*\bsrc="(?!\/app\.js")/.test(html), false, '不应加载外部或额外脚本');
  assert.equal(/<script\b[^>]*>[\s\S]*?\son[a-z]+\s*=/i.test(html), false, '不应存在内联事件处理器');
  assert.equal(/<[^>]+\son[a-z]+\s*=/i.test(html), false, '不应存在内联事件属性');
  assert.equal(/javascript:/i.test(html), false, '不应存在 javascript: 链接');
  assert.equal(/<style\b/i.test(html), false, '样式应放在 /styles.css');

  // 与后端 CSP 响应头保持一致
  assert.match(app, /"script-src 'self'"/);
  assert.match(app, /"object-src 'none'"/);
  assert.match(app, /"frame-ancestors 'none'"/);
  assert.match(app, /"style-src 'self' 'unsafe-inline'"/, '内联 style 属性需要 style-src 允许');

  for (const asset of ['index.html', 'styles.css', 'app.js', 'server.mjs', 'package.json']) {
    assert.equal(await exists(asset), true, `应存在 ${asset}`);
  }

  // 中文界面与响应式相关 meta
  assert.match(html, /<title>[^<]*LitePanel[^<]*<\/title>/);
  assert.match(html, /<html lang="zh-CN">/);
});

test('前端页签结构：10 个页签与面板一一对应，关键交互容器存在且无重复 id', async () => {
  const html = await read('index.html');
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const dup = ids.filter((id, index) => ids.indexOf(id) !== index);
  assert.deepEqual(dup, [], 'HTML id 不应重复');
  const idSet = new Set(ids);

  const tabs = [...html.matchAll(/data-tab="([^"]+)"/g)].map((m) => m[1]);
  const panels = [...html.matchAll(/data-panel="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tabs, EXPECTED_TABS);
  assert.deepEqual(panels.sort(), [...EXPECTED_TABS].sort());
  for (const tab of tabs) {
    assert.equal(idSet.has(`panel-${tab}`), true, `缺少面板 panel-${tab}`);
  }
  assert.match(html, /class="tab active" data-tab="overview"[^>]*aria-selected="true"/);
  assert.match(html, /id="tabs"[^>]*role="tablist"/);
  assert.equal((html.match(/role="tab"/g) || []).length, EXPECTED_TABS.length);
  assert.equal((html.match(/role="tabpanel"/g) || []).length, EXPECTED_TABS.length);

  for (const required of [
    'gate', 'gateForm', 'tokenInput', 'gateError',
    'modal', 'modalTitle', 'modalSummary', 'modalOk', 'modalCancel',
    'formModal', 'formModalTitle', 'formModalText', 'formModalInput', 'formModalError', 'formModalOk', 'formModalCancel', 'formModalClose',
    'hostSelect', 'hostModal', 'hostForm', 'hostList', 'hostNameInput', 'hostBaseInput', 'hostError',
    'fileList', 'fileCrumbs', 'fileHint', 'fileUploadInput', 'backupList', 'schedEnabled', 'schedKind', 'schedPath', 'schedInterval', 'schedRetention', 'schedState',
    'svcList', 'svcNotice', 'svcLogCard', 'svcLog', 'dockerList', 'dockerNotice', 'dockerLogCard', 'dockerLog',
    'caddyList', 'caddyPreview', 'caddyNote', 'tplSelect', 'tplPath', 'tplPreview', 'tplDesc', 'auditList', 'alertHistory', 'alertEnabled', 'alertCpu', 'alertMem', 'alertDisk', 'alertCooldown', 'toast', 'writeBanner', 'alertBanner',
  ]) {
    assert.equal(idSet.has(required), true, `缺少必要的 DOM id：${required}`);
  }

  // 弹层/门禁默认隐藏，避免未鉴权时闪现
  assert.match(html, /<div class="gate" id="gate" hidden>/);
  assert.match(html, /<div class="modal" id="modal" hidden>/);
  assert.match(html, /<div class="modal" id="formModal" hidden>/);
  assert.match(html, /<div class="modal" id="hostModal" hidden>/);

  const css = await read('styles.css');
  assert.match(css, /@media\s*\(max-width:\s*720px\)/, '需要窄屏响应式断点');
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(css, /\.tabs\s*\{[^}]*overflow-x:\s*auto/s, '窄屏页签应可横向滚动');
});

test('前端脚本：DOM 引用全部存在、无危险 HTML 注入、令牌仅存 sessionStorage、API 与动作均有后端实现', async () => {
  const html = await read('index.html');
  const js = await read('app.js');
  const app = await read('src/app.mjs');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));

  const used = new Set([
    ...[...js.matchAll(/\$\(\s*['"]([a-zA-Z0-9_-]+)['"]\s*\)/g)].map((m) => m[1]),
    ...[...js.matchAll(/getElementById\(\s*['"]([a-zA-Z0-9_-]+)['"]\s*\)/g)].map((m) => m[1]),
  ]);
  assert.ok(used.size > 50, '脚本应操作页面元素');
  const missing = [...used].filter((id) => !ids.has(id));
  assert.deepEqual(missing, [], `app.js 引用了不存在的 DOM id：${missing.join(', ')}`);

  // 以字符串 id 直接传入 setText 等辅助函数的引用也必须存在
  const helperIds = [...js.matchAll(/setText\(\s*['"]([a-zA-Z0-9_-]+)['"]/g)].map((m) => m[1]);
  assert.ok(helperIds.length > 0, '应通过 setText 更新概览数据');
  const missingHelper = [...new Set(helperIds)].filter((id) => !ids.has(id));
  assert.deepEqual(missingHelper, [], `setText 引用了不存在的 DOM id：${missingHelper.join(', ')}`);

  // 每个页签的核心交互容器都在脚本中被实际绑定
  for (const id of ['gate', 'modal', 'formModal', 'hostModal', 'fileList', 'backupList', 'svcList', 'dockerList', 'caddyList', 'tplSelect', 'auditList', 'alertHistory', 'writeBanner', 'alertBanner']) {
    assert.equal(used.has(id), true, `脚本未使用核心容器：${id}`);
  }

  for (const forbidden of [/\binnerHTML\b/, /\bouterHTML\b/, /\binsertAdjacentHTML\b/, /\bdocument\.write\b/, /\beval\s*\(/, /\bnew\s+Function\b/]) {
    assert.equal(forbidden.test(js), false, `app.js 不应使用 ${forbidden}`);
  }
  assert.equal(/\son[a-z]+\s*=/.test(js), false, '不应通过 HTML 字符串写内联事件');

  // 令牌只保存在 sessionStorage；localStorage 只保存主机列表与当前主机
  assert.match(js, /sessionStorage\.setItem\(TOKENS_KEY/);
  assert.equal(/localStorage\.setItem\([^)]*[Tt]oken/.test(js), false, '令牌不应写入 localStorage');
  assert.match(js, /localStorage\.setItem\(HOSTS_KEY/);
  assert.match(js, /sessionStorage\.removeItem\(LEGACY_TOKEN_KEY\)/, '旧版令牌应被清理');

  // 脚本中调用的 API 路径在后端路由中存在
  const paths = new Set([...js.matchAll(/\/api\/[a-z/]+/g)].map((m) => m[0]));
  for (const endpoint of paths) {
    assert.match(app, new RegExp(`case '${endpoint.replace('/', '\\/')}'`), `后端缺少路由 ${endpoint}`);
  }

  // 字面量确认动作均为合法的写动作
  const literalActions = [...js.matchAll(/action:\s*['"]([a-z]+\.[a-z]+)['"]/g)].map((m) => m[1]);
  assert.ok(literalActions.length >= 10);
  for (const action of literalActions) {
    assert.equal(MUTATION_ACTIONS.includes(action), true, `前端使用了未知写动作：${action}`);
  }
  // 动态 docker 动作也必须在合法集合中
  for (const suffix of ['start', 'stop', 'restart']) {
    assert.equal(MUTATION_ACTIONS.includes(`docker.${suffix}`), true);
  }
  assert.match(js, /X-Panel-Confirm/);
  assert.match(js, /Authorization/, '前端应携带 Bearer 鉴权头');
  assert.match(js, /\/api\/confirm/, '写操作前应先签发确认令牌');
});

test('部署脚本与 systemd 单元：非 root、默认只读、安全加固与卸载保留数据', async () => {
  const install = await read('scripts/install.sh');
  const uninstall = await read('scripts/uninstall.sh');
  const unit = await read('scripts/litepanel.service');

  assert.match(install, /^#!\/usr\/bin\/env bash\n/);
  assert.match(install, /set -euo pipefail/);
  assert.match(install, /EUID/);
  assert.match(install, /useradd --system/);
  assert.match(install, /PANEL_ENABLE_WRITES=0/, '安装后默认应为只读');
  assert.match(install, /PANEL_TOKEN_FILE=\/var\/lib\/litepanel\/token/);
  assert.match(install, /chmod 0600/);
  assert.match(install, /systemctl daemon-reload/);
  assert.match(install, /systemctl enable/);
  assert.match(install, /systemctl restart/);
  assert.match(install, /NODE_MAJOR.*22|22.*NODE_MAJOR/s, '应检查 Node.js 22+');
  assert.match(install, /chmod -R go-w/, '程序目录应对非 root 不可写');
  assert.match(install, /已存在则保留|\[ ! -f "\$\{ENV_FILE\}" \]/, '不得覆盖已有环境配置');

  assert.match(uninstall, /^#!\/usr\/bin\/env bash\n/);
  assert.match(uninstall, /set -euo pipefail/);
  assert.match(uninstall, /--purge/);
  assert.match(uninstall, /systemctl disable/);
  assert.match(uninstall, /rm -rf "\$\{APP_DIR\}"/);
  assert.match(uninstall, /if \[ "\$\{PURGE\}" -eq 1 \]/);
  assert.match(uninstall, /已保留数据目录/, '默认卸载应保留数据目录');

  assert.match(unit, /^\[Unit\]\n/);
  assert.match(unit, /^\[Service\]\n/m);
  assert.match(unit, /^User=litepanel$/m);
  assert.match(unit, /^Group=litepanel$/m);
  assert.equal(/^User=root$/m.test(unit), false);
  assert.match(unit, /^EnvironmentFile=\/etc\/litepanel\/litepanel\.env$/m);
  assert.match(unit, /^ExecStart=.*node --jitless \/opt\/litepanel\/server\.mjs$/m);
  assert.match(unit, /^NoNewPrivileges=true$/m);
  assert.match(unit, /^ProtectSystem=strict$/m);
  assert.match(unit, /^ReadWritePaths=\/var\/lib\/litepanel$/m);
  assert.equal(/^CapabilityBoundingSet=.*CAP_/m.test(unit), false, '不应授予额外 capability');
  assert.equal(/docker\.sock/i.test(unit), false, '单元不应引用 Docker 套接字');
  assert.equal(/^ReadWritePaths=.*\/etc/m.test(unit), false, '系统配置目录保持只读');
  assert.ok((await exists('scripts/install.sh')) && (await exists('scripts/uninstall.sh')) && (await exists('scripts/litepanel.service')));
});
