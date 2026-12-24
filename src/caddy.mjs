import path from 'node:path';
import net from 'node:net';
import { randomBytes, X509Certificate } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { PanelError } from './errors.mjs';
import { failureSummary } from './runner.mjs';
import { isInside, normalizeDomain, normalizePort, normalizeTls } from './validate.mjs';

const TLS_LABEL = { auto: '自动 HTTPS', internal: '内部自签证书', off: '仅 HTTP' };
const MAIN_HEADER = '# Managed by LitePanel\n# 将本目录挂载/包含到系统 Caddy 主配置中：import /path/to/Caddyfile\nimport sites/*.caddy\n';
const SYSTEM_BEGIN = '# BEGIN LITEPANEL MANAGED IMPORT';
const SYSTEM_END = '# END LITEPANEL MANAGED IMPORT';
const WAF_MARKER = '# LITEPANEL WAF IMPORT';
const WAF_RE = /^[ \t]*# LITEPANEL WAF IMPORT[ \t]*\r?\n[ \t]*import ([^\r\n]+)[ \t]*\r?$/m;

export function renderCaddySite({ domain, port, tls, updatedAt = new Date().toISOString(), wafImport = '' }) {
  const d = normalizeDomain(domain);
  const p = normalizePort(port);
  const mode = normalizeTls(tls);
  const address = mode === 'off' ? `http://${d}` : d;
  const lines = [
    `# Managed by LitePanel — ${d}`,
    `# updated: ${updatedAt}`,
    `${address} {`,
    '    encode zstd gzip',
  ];
  if (wafImport) {
    const clean = String(wafImport);
    if (/[\r\n\0]/.test(clean)) throw new PanelError(400, 'WAF 引入路径非法');
    lines.push(`    ${WAF_MARKER}`, `    import ${clean}`);
  }
  if (mode === 'internal') lines.push('    tls internal');
  lines.push(`    reverse_proxy 127.0.0.1:${p}`, '}', '');
  return lines.join('\n');
}

export function extractWafImport(text) {
  if (typeof text !== 'string') return '';
  const match = WAF_RE.exec(text);
  return match ? match[1].trim() : '';
}

function parseSite(domain, text, statInfo) {
  const portMatch = /reverse_proxy\s+127\.0\.0\.1:(\d+)/.exec(text);
  let tls = 'auto';
  if (/^\s*http:\/\//m.test(text)) tls = 'off';
  else if (/^\s*tls\s+internal\s*$/m.test(text)) tls = 'internal';
  return {
    domain,
    port: portMatch ? Number(portMatch[1]) : null,
    tls,
    updatedAt: statInfo ? new Date(statInfo.mtimeMs).toISOString() : null,
  };
}

function errorFromValidation(validation) {
  const status = validation.kind === 'missing' ? 503 : validation.kind === 'failed' ? 504 : 422;
  return new PanelError(status, validation.message, { detail: validation.detail, code: 'CADDY_ROLLED_BACK' });
}

function commandFailureMessage(result, fallback) {
  if (result.missing) return `${fallback}：未找到所需命令`;
  if (result.timedOut) return `${fallback}：命令执行超时`;
  return `${fallback}：${failureSummary(result) || '命令执行失败'}`;
}

function parseAddresses(stdout) {
  const addresses = [];
  for (const line of String(stdout || '').split('\n')) {
    const token = line.trim().split(/\s+/)[0] || '';
    if (net.isIP(token) && !addresses.includes(token)) addresses.push(token);
    if (addresses.length >= 8) break;
  }
  return addresses;
}

function parseListenPorts(stdout) {
  const ports = new Set();
  for (const line of String(stdout || '').split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const local = parts[3] || '';
    const match = /:(\d+)$/.exec(local);
    if (match) ports.add(Number(match[1]));
  }
  return ports;
}

// Caddy 反向代理配置生成：写入托管目录前先校验整体配置，失败自动回滚；
// 仅当管理员显式配置 PANEL_CADDY_SYSTEM_FILE 时才把带标记 import 块写入系统主配置（先备份）并 reload caddy.service。
export function createCaddy({
  dir, runner, now = () => new Date(), systemFile = '', reloadUnit = 'caddy.service', certDir = '', helper = null,
} = {}) {
  if (!dir || !runner) throw new Error('Caddy 模块缺少目录或执行器');
  const mainFile = path.join(dir, 'Caddyfile');
  const sitesDir = path.join(dir, 'sites');
  const systemEnabled = Boolean(systemFile);
  const backupFile = systemEnabled ? `${systemFile}.litepanel.bak` : '';
  let lastReload = null;
  const recentErrors = [];

  function stamp() {
    return now().toISOString();
  }
  function recordError(message) {
    recentErrors.push({ at: stamp(), message: String(message || '').slice(0, 300) });
    if (recentErrors.length > 5) recentErrors.splice(0, recentErrors.length - 5);
  }

  async function ensureLayout() {
    await mkdir(sitesDir, { recursive: true, mode: 0o700 });
    try {
      await readFile(mainFile, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await writeFile(mainFile, MAIN_HEADER, { encoding: 'utf8', mode: 0o600 });
    }
  }

  async function validateViaHelper(target, label) {
    const response = await helper.execute('caddy.validate', target);
    if (response.ok) return { ok: true };
    const code = response.error?.code || 'INTERNAL';
    const detail = String(response.error?.message || '特权助手请求失败');
    if (code === 'TIMEOUT') return { ok: false, kind: 'failed', message: `${label}校验超时，已回滚更改` };
    if (code === 'COMMAND_FAILED') {
      return { ok: false, kind: 'invalid', message: `${label}校验失败，已回滚更改`, detail: detail.slice(0, 500) };
    }
    if (code === 'UNAVAILABLE' || code === 'CONFIG' || code === 'PROTOCOL') {
      return { ok: false, kind: 'missing', message: `特权助手不可用，无法校验${label}，未做任何更改` };
    }
    return { ok: false, kind: 'missing', message: `特权助手无法校验${label}，未做任何更改：${detail.slice(0, 300)}` };
  }

  async function validateConfig() {
    await ensureLayout();
    if (helper) return await validateViaHelper('managed', 'Caddy 配置');
    const result = await runner.run('caddy', ['validate', '--config', mainFile, '--adapter', 'caddyfile'], {
      timeout: 15_000, maxBuffer: 256 * 1024,
    });
    if (result.missing) return { ok: false, kind: 'missing', message: '未找到 caddy 命令，无法校验配置，未做任何更改' };
    if (result.timedOut) return { ok: false, kind: 'failed', message: 'Caddy 配置校验超时，已回滚更改' };
    if (!result.ok) {
      return { ok: false, kind: 'invalid', message: 'Caddy 配置校验失败，已回滚更改', detail: failureSummary(result, 500) };
    }
    return { ok: true };
  }

  async function validateSystemConfig() {
    if (!systemEnabled) return { ok: true };
    if (helper) return await validateViaHelper('system', '系统 Caddy 配置');
    const result = await runner.run('caddy', ['validate', '--config', systemFile, '--adapter', 'caddyfile'], {
      timeout: 15_000, maxBuffer: 256 * 1024,
    });
    if (result.missing) return { ok: false, kind: 'missing', message: '未找到 caddy 命令，无法校验系统配置，未做任何更改' };
    if (result.timedOut) return { ok: false, kind: 'failed', message: '系统 Caddy 配置校验超时，已回滚更改' };
    if (!result.ok) {
      return { ok: false, kind: 'invalid', message: '系统 Caddy 配置校验失败，已回滚更改', detail: failureSummary(result, 500) };
    }
    return { ok: true };
  }

  async function reloadSystem() {
    let result;
    if (helper) {
      const response = await helper.execute('caddy.reload', reloadUnit);
      if (response.ok) {
        lastReload = { ok: true, at: stamp(), message: `已 reload ${reloadUnit}` };
        return { ok: true };
      }
      const code = response.error?.code || 'INTERNAL';
      const detail = String(response.error?.message || '特权助手请求失败');
      const denied = code === 'WHITELIST_DENIED' || code === 'PATH_NOT_ALLOWED';
      result = {
        ok: false,
        missing: code === 'UNAVAILABLE' || code === 'CONFIG' || code === 'PROTOCOL',
        timedOut: code === 'TIMEOUT',
        denied,
        stdout: '',
        stderr: detail,
      };
      const message = commandFailureMessage(result, `reload ${reloadUnit} 失败`);
      lastReload = { ok: false, at: stamp(), message };
      recordError(message);
      return { ok: false, result, message };
    }
    result = await runner.run('systemctl', ['reload', reloadUnit], { timeout: 15_000, maxBuffer: 128 * 1024 });
    if (result.ok) {
      lastReload = { ok: true, at: stamp(), message: `已 reload ${reloadUnit}` };
      return { ok: true };
    }
    const message = commandFailureMessage(result, `reload ${reloadUnit} 失败`);
    lastReload = { ok: false, at: stamp(), message };
    recordError(message);
    return { ok: false, result, message };
  }

  async function siteFiles() {
    try {
      return (await readdir(sitesDir)).filter((name) => name.endsWith('.caddy'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  async function scanCertFiles(current, depth = 0, out = []) {
    if (out.length >= 100 || depth > 6) return out;
    let dirents;
    try {
      dirents = await readdir(current, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const dirent of dirents.slice(0, 500)) {
      if (out.length >= 100) break;
      const full = path.join(current, dirent.name);
      if (dirent.isSymbolicLink()) continue;
      if (dirent.isDirectory()) await scanCertFiles(full, depth + 1, out);
      else if (dirent.isFile() && /\.(crt|pem|cer)$/i.test(dirent.name)) out.push(full);
    }
    return out;
  }

  async function certificates() {
    if (!certDir) return { enabled: false, dir: '', certificates: [] };
    let baseInfo;
    try {
      baseInfo = await lstat(certDir);
    } catch (error) {
      if (error.code === 'ENOENT') return { enabled: true, dir: certDir, certificates: [], warning: '证书目录不存在' };
      return { enabled: true, dir: certDir, certificates: [], warning: `证书目录不可读（${error.code || error.message}）` };
    }
    if (!baseInfo.isDirectory() || baseInfo.isSymbolicLink()) {
      return { enabled: true, dir: certDir, certificates: [], warning: '证书目录必须是普通目录' };
    }
    const items = [];
    for (const file of await scanCertFiles(certDir)) {
      try {
        const info = await lstat(file);
        if (!info.isFile() || info.isSymbolicLink() || info.size > 256 * 1024) continue;
        const cert = new X509Certificate(await readFile(file));
        const validToMs = Date.parse(cert.validTo);
        const validFromMs = Date.parse(cert.validFrom);
        items.push({
          file: path.relative(certDir, file).split(path.sep).join('/'),
          subject: String(cert.subject || '').replace(/\r?\n/g, ', ').slice(0, 240),
          issuer: String(cert.issuer || '').replace(/\r?\n/g, ', ').slice(0, 240),
          validFrom: Number.isFinite(validFromMs) ? new Date(validFromMs).toISOString() : '',
          validTo: Number.isFinite(validToMs) ? new Date(validToMs).toISOString() : '',
          daysLeft: Number.isFinite(validToMs) ? Math.floor((validToMs - now().getTime()) / 86_400_000) : null,
          expired: Number.isFinite(validToMs) ? validToMs <= now().getTime() : true,
          subjectAltName: String(cert.subjectAltName || '').slice(0, 300),
        });
      } catch (error) {
        items.push({ file: path.relative(certDir, file).split(path.sep).join('/'), error: `证书解析失败：${error.message}` });
      }
    }
    items.sort((a, b) => String(a.validTo).localeCompare(String(b.validTo)));
    return { enabled: true, dir: certDir, certificates: items };
  }

  function systemStatus() {
    return {
      enabled: systemEnabled,
      file: systemFile || '',
      backupFile,
      reloadUnit,
      lastReload,
      certDir: certDir || '',
      recentErrors: [...recentErrors],
    };
  }

  async function list() {
    await ensureLayout();
    const sites = [];
    for (const fileName of await siteFiles()) {
      const domain = fileName.slice(0, -'.caddy'.length);
      try {
        const [text, info] = await Promise.all([
          readFile(path.join(sitesDir, fileName), 'utf8'),
          stat(path.join(sitesDir, fileName)),
        ]);
        sites.push(parseSite(domain, text, info));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    sites.sort((a, b) => a.domain.localeCompare(b.domain));
    return {
      dir, mainFile, sitesDir, sites, mainHeader: MAIN_HEADER.trimEnd(),
      system: systemStatus(), certificates: await certificates(),
    };
  }

  function preview(input) {
    const site = { domain: normalizeDomain(input.domain), port: normalizePort(input.port), tls: normalizeTls(input.tls) };
    const config = renderCaddySite({ ...site, updatedAt: now().toISOString() });
    return { site, config };
  }

  async function preflight(input) {
    const site = { domain: normalizeDomain(input.domain), port: normalizePort(input.port), tls: normalizeTls(input.tls) };
    const checks = [];
    let dnsResult;
    try {
      dnsResult = await runner.run('getent', ['ahosts', site.domain], { timeout: 5000, maxBuffer: 64 * 1024 });
    } catch {
      dnsResult = { ok: false, missing: true };
    }
    if (dnsResult.missing) {
      checks.push({ id: 'dns', status: 'unknown', label: 'DNS A/AAAA', message: '未找到 getent，跳过 DNS 预检；请人工确认域名 A/AAAA 指向本机' });
    } else if (!dnsResult.ok) {
      checks.push({ id: 'dns', status: 'warn', label: 'DNS A/AAAA', message: `无法解析 ${site.domain}（${failureSummary(dnsResult, 160)}）；请先配置 A/AAAA 记录再申请证书` });
    } else {
      const addresses = parseAddresses(dnsResult.stdout);
      if (addresses.length) checks.push({ id: 'dns', status: 'ok', label: 'DNS A/AAAA', message: `${site.domain} 解析到 ${addresses.join('、')}（请确认包含本机公网地址）` });
      else checks.push({ id: 'dns', status: 'warn', label: 'DNS A/AAAA', message: `未从 getent 获得 ${site.domain} 的 A/AAAA 地址` });
    }

    const bindPorts = site.tls === 'off' ? [80] : site.tls === 'internal' ? [443] : [80, 443];
    let listenPorts = null;
    let ssResult = { ok: false, missing: true };
    try {
      ssResult = await runner.run('ss', ['-ltnH'], { timeout: 5000, maxBuffer: 256 * 1024 });
    } catch {
      ssResult = { ok: false, missing: true };
    }
    if (ssResult.missing) {
      checks.push({ id: 'ports', status: 'unknown', label: '80/443 占用', message: '未找到 ss 命令，跳过端口占用预检' });
    } else if (!ssResult.ok) {
      checks.push({ id: 'ports', status: 'unknown', label: '80/443 占用', message: `读取监听端口失败（${failureSummary(ssResult, 160)}）` });
    } else {
      listenPorts = parseListenPorts(ssResult.stdout);
      const busy = bindPorts.filter((port) => listenPorts.has(port));
      if (busy.length) {
        checks.push({ id: 'ports', status: 'warn', label: '80/443 占用', message: `端口 ${busy.join('、')} 已有监听；如为本机现有 Caddy 可继续，否则请先停止占用进程` });
      } else {
        checks.push({ id: 'ports', status: 'ok', label: '80/443 占用', message: `端口 ${bindPorts.join('、')} 当前未被占用` });
      }
    }

    if (bindPorts.includes(site.port)) {
      checks.push({ id: 'backend', status: 'error', label: '后端端口', message: `后端端口 ${site.port} 与站点监听端口冲突，请改用其他回环端口` });
    } else if (listenPorts && !listenPorts.has(site.port)) {
      checks.push({ id: 'backend', status: 'warn', label: '后端端口', message: `127.0.0.1:${site.port} 当前未监听；请先启动后端应用再生成/重载站点` });
    } else if (listenPorts) {
      checks.push({ id: 'backend', status: 'ok', label: '后端端口', message: `后端端口 ${site.port} 已有本地监听` });
    } else {
      checks.push({ id: 'backend', status: 'unknown', label: '后端端口', message: `未能检查后端端口 ${site.port} 是否监听` });
    }

    const ok = checks.every((check) => check.status !== 'error');
    const summary = checks.map((check) => `${check.label}：${check.message}`).join('\n');
    return { ok, site, checks, summary };
  }

  async function atomicWrite(abs, text) {
    const temp = `${abs}.tmp-${randomBytes(4).toString('hex')}`;
    try {
      await writeFile(temp, text, { encoding: 'utf8', mode: 0o600 });
      await rename(temp, abs);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  async function readSystemConfig() {
    try {
      return await readFile(systemFile, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') throw new PanelError(500, `系统 Caddy 主配置不存在：${systemFile}（请检查 PANEL_CADDY_SYSTEM_FILE）`);
      throw new PanelError(500, `无法读取系统 Caddy 主配置（${error.code || error.message}）`);
    }
  }

  function withImportBlock(before, importPath) {
    const block = `${SYSTEM_BEGIN}\nimport ${importPath}\n${SYSTEM_END}`;
    if (before.includes(SYSTEM_BEGIN) || before.includes(SYSTEM_END)) {
      const begin = before.indexOf(SYSTEM_BEGIN);
      const end = before.indexOf(SYSTEM_END);
      if (begin < 0 || end < 0 || end < begin || before.indexOf(SYSTEM_BEGIN, begin + 1) >= 0 || before.indexOf(SYSTEM_END, end + 1) >= 0) {
        throw new PanelError(422, '系统 Caddy 主配置中的 LitePanel 标记块不完整或重复，已拒绝修改');
      }
      const next = `${before.slice(0, begin)}${block}${before.slice(end + SYSTEM_END.length)}`;
      return { text: next, changed: next !== before };
    }
    const sep = before && !before.endsWith('\n') ? '\n\n' : before ? '\n' : '';
    return { text: `${before}${sep}${block}\n`, changed: true };
  }

  async function writeSite(fileAbs, previous, nextText) {
    try {
      if (nextText === null) await unlink(fileAbs);
      else await atomicWrite(fileAbs, nextText);
      return true;
    } catch (error) {
      if (nextText === null && error.code === 'ENOENT') return false;
      throw new PanelError(500, `写入 Caddy 站点文件失败（${error.code || error.message}）`);
    }
  }

  async function restoreSite(fileAbs, previous, wrote) {
    if (!wrote) return;
    if (previous === null) await unlink(fileAbs).catch(() => {});
    else await atomicWrite(fileAbs, previous);
  }

  // 统一提交路径：写站点 → 校验托管配置 →（可选系统集成：备份主配置/校验/reload）；任一步失败恢复站点与系统配置。
  async function commitChange(fileAbs, previous, nextText) {
    let wrote = false;
    let systemBefore = null;
    let systemChanged = false;
    let reloadTried = false;
    try {
      if (nextText !== previous) {
        wrote = await writeSite(fileAbs, previous, nextText);
      }
      const validation = await validateConfig();
      if (!validation.ok) throw errorFromValidation(validation);
      if (!systemEnabled) return { system: systemStatus(), validated: true };

      systemBefore = await readSystemConfig();
      const merged = withImportBlock(systemBefore, mainFile);
      if (merged.changed) {
        await writeFile(backupFile, systemBefore, { encoding: 'utf8', mode: 0o600 });
        await atomicWrite(systemFile, merged.text);
        systemChanged = true;
      }
      const sysValidation = await validateSystemConfig();
      if (!sysValidation.ok) throw errorFromValidation(sysValidation);
      reloadTried = true;
      const reloaded = await reloadSystem();
      if (!reloaded.ok) {
        const status = reloaded.result?.denied ? 403 : reloaded.result?.missing ? 503 : reloaded.result?.timedOut ? 504 : 502;
        throw new PanelError(status, `${reloaded.message}；已回滚配置`, { detail: failureSummary(reloaded.result || {}, 300), code: 'CADDY_ROLLED_BACK' });
      }
      return { system: systemStatus(), validated: true };
    } catch (error) {
      let rollbackFailed = false;
      try {
        if (systemChanged && systemBefore !== null) await atomicWrite(systemFile, systemBefore);
      } catch {
        rollbackFailed = true;
      }
      try {
        await restoreSite(fileAbs, previous, wrote);
      } catch {
        rollbackFailed = true;
      }
      if (reloadTried && systemEnabled) {
        const oldReload = await reloadSystem();
        if (!oldReload.ok) rollbackFailed = true;
      }
      const message = rollbackFailed
        ? `${error.message || 'Caddy 操作失败'}；自动回滚未完全成功，请立即人工检查站点目录与系统 Caddy 主配置`
        : (error.message || 'Caddy 操作失败');
      recordError(message);
      if (error instanceof PanelError) {
        throw new PanelError(error.status, message, { detail: error.detail, code: 'CADDY_ROLLED_BACK' });
      }
      throw new PanelError(500, message, { detail: error.code || error.message, code: 'CADDY_ROLLED_BACK' });
    }
  }

  async function apply(input) {
    await ensureLayout();
    const site = { domain: normalizeDomain(input.domain), port: normalizePort(input.port), tls: normalizeTls(input.tls) };
    const fileAbs = path.join(sitesDir, `${site.domain}.caddy`);
    let previous = null;
    try {
      previous = await readFile(fileAbs, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw new PanelError(500, `读取现有站点配置失败（${error.code || error.message}）`);
    }
    const created = previous === null;
    const wafImport = extractWafImport(previous || '');
    const text = renderCaddySite({ ...site, updatedAt: now().toISOString(), wafImport });
    const info = await commitChange(fileAbs, previous, text);
    const systemNote = systemEnabled ? `；已纳入系统主配置 ${systemFile} 并 reload ${reloadUnit}` : '';
    return {
      ok: true, site, created, validated: true, ...info,
      message: `已校验并写入 ${site.domain}（${TLS_LABEL[site.tls]} → 127.0.0.1:${site.port}）${created ? '' : '，旧配置已更新'}${systemNote}`,
      note: systemEnabled
        ? `系统主配置备份：${backupFile}；reload 结果已记录。`
        : '配置写入托管目录；如需生效，请在“服务”页重启已加入白名单的 caddy.service（或由管理员 reload Caddy）。',
    };
  }

  async function remove(domainInput) {
    await ensureLayout();
    const domain = normalizeDomain(domainInput);
    const fileAbs = path.join(sitesDir, `${domain}.caddy`);
    let previous;
    try {
      previous = await readFile(fileAbs, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') throw new PanelError(404, '站点配置不存在');
      throw error;
    }
    const info = await commitChange(fileAbs, previous, null);
    return { ok: true, domain, ...info, message: `已删除 ${domain} 的站点配置并通过校验${systemEnabled ? `，已 reload ${reloadUnit}` : ''}` };
  }

  async function readSiteText(domainInput) {
    const domain = normalizeDomain(domainInput);
    try {
      return await readFile(path.join(sitesDir, `${domain}.caddy`), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  // WAF 集成：仅改托管站点文件中的标记 import 行，失败按统一提交路径回滚。
  async function setWafImport(domainInput, snippetFile) {
    await ensureLayout();
    const domain = normalizeDomain(domainInput);
    const fileAbs = path.join(sitesDir, `${domain}.caddy`);
    const previous = await readSiteText(domain);
    if (previous === null) throw new PanelError(404, '站点配置不存在，请先创建 Caddy 站点');
    let cleanSnippet = '';
    if (snippetFile) {
      cleanSnippet = String(snippetFile);
      if (/[\r\n\0]/.test(cleanSnippet) || !isInside(dir, path.resolve(cleanSnippet))) {
        throw new PanelError(400, 'WAF 规则引入文件必须位于托管的 Caddy 目录内');
      }
    }
    if (cleanSnippet) {
      const block = `    ${WAF_MARKER}\n    import ${cleanSnippet}\n`;
      if (WAF_RE.test(previous)) {
        const next = previous.replace(WAF_RE, block.trimEnd());
        // 即使站点 import 行未变化，也要校验（片段内容可能已变，如 observe → protect）。
        const changed = next !== previous;
        const info = await commitChange(fileAbs, previous, changed ? (next.endsWith('\n') ? next : `${next}\n`) : previous);
        return { ok: true, domain, changed, ...info };
      }
      const close = previous.lastIndexOf('}');
      if (close < 0) throw new PanelError(422, '站点配置结构异常，未找到结束花括号');
      const next = `${previous.slice(0, close).replace(/\s*$/, '\n')}${block}${previous.slice(close)}`;
      const info = await commitChange(fileAbs, previous, next);
      return { ok: true, domain, changed: true, ...info };
    }
    if (!WAF_RE.test(previous)) {
      return { ok: true, domain, changed: false, validated: false, message: '站点未配置 WAF 引入' };
    }
    const next = previous.replace(/^[ \t]*# LITEPANEL WAF IMPORT[ \t]*\r?\n[ \t]*import [^\r\n]+[ \t]*\r?\n?/m, '');
    const info = await commitChange(fileAbs, previous, next);
    return { ok: true, domain, changed: true, ...info };
  }

  return {
    list, preview, preflight, apply, remove, validateConfig, ensureLayout, certificates, systemStatus,
    readSiteText, setWafImport,
  };
}
