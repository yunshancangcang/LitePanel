import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { PanelError } from './errors.mjs';
import { normalizeDomain, normalizeWafMode } from './validate.mjs';

const ENGINE = { observe: 'DetectionOnly', protect: 'On' };
const MODE_LABEL = { observe: '观察', protect: '防护', revoke: '撤销' };

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function renderCorazaSnippet({ domain, mode, crsDir }) {
  const engine = ENGINE[mode];
  const setup = path.join(crsDir, 'crs-setup.conf');
  const rules = path.join(crsDir, 'rules', '*.conf');
  return [
    `# Managed by LitePanel — Coraza WAF for ${domain}`,
    `# mode: ${mode} (SecRuleEngine ${engine})`,
    'coraza {',
    `    SecRuleEngine ${engine}`,
    '    SecRequestBodyAccess On',
    '    SecResponseBodyAccess Off',
    '    SecRequestBodyLimit 13107200',
    '    SecRequestBodyNoFilesLimit 131072',
    `    Include "${setup}"`,
    `    Include "${rules}"`,
    '}',
    '',
  ].join('\n');
}

// 成熟 WAF（Coraza + OWASP CRS）配置集成：仅生成托管 Caddy 片段并更新站点 import；观察/防护/撤销均先校验，失败自动回滚。
export async function createWaf({ wafDir, caddyDir, caddy, crsDir = '', now = Date.now } = {}) {
  if (!wafDir || !caddyDir || !caddy) throw new Error('WAF 模块缺少目录或 Caddy 集成接口');
  const snippetDir = path.join(caddyDir, 'waf');
  const stateFile = path.join(wafDir, 'state.json');
  await mkdir(wafDir, { recursive: true, mode: 0o700 });
  await mkdir(snippetDir, { recursive: true, mode: 0o700 });
  let state = { sites: {}, history: [] };
  let loadWarning = '';
  try {
    const parsed = JSON.parse(await readFile(stateFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.sites && typeof parsed.sites === 'object') {
      state = { sites: parsed.sites, history: Array.isArray(parsed.history) ? parsed.history.slice(0, 30) : [] };
    } else {
      loadWarning = 'WAF 状态文件结构无效，已使用空状态';
    }
  } catch (error) {
    if (error.code !== 'ENOENT') loadWarning = 'WAF 状态文件无法解析，已使用空状态';
  }
  let queue = Promise.resolve();

  function persist(next) {
    queue = queue.then(async () => {
      const temp = `${stateFile}.tmp-${randomBytes(4).toString('hex')}`;
      await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(temp, stateFile);
      state = next;
    });
    return queue;
  }

  function snippetPathFor(domain) {
    return path.join(snippetDir, `${domain}.waf.caddy`);
  }

  async function atomicWrite(abs, text, mode = 0o644) {
    const temp = `${abs}.tmp-${randomBytes(4).toString('hex')}`;
    try {
      await writeFile(temp, text, { encoding: 'utf8', mode });
      await rename(temp, abs);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }

  async function verifyCrs() {
    if (!crsDir) throw new PanelError(422, '未配置 OWASP CRS 目录（PANEL_WAF_CRS_DIR），无法启用 Coraza 观察/防护');
    let info;
    try {
      info = await lstat(crsDir);
    } catch (error) {
      throw new PanelError(422, `OWASP CRS 目录不存在或不可读：${crsDir}`);
    }
    if (!info.isDirectory() || info.isSymbolicLink()) throw new PanelError(422, 'OWASP CRS 目录必须是普通目录');
    try {
      const setupInfo = await lstat(path.join(crsDir, 'crs-setup.conf'));
      if (!setupInfo.isFile() || setupInfo.isSymbolicLink()) throw new Error('crs-setup.conf 不是普通文件');
      const rulesDirInfo = await lstat(path.join(crsDir, 'rules'));
      if (!rulesDirInfo.isDirectory() || rulesDirInfo.isSymbolicLink()) throw new Error('rules 不是目录');
      const rules = (await readdir(path.join(crsDir, 'rules'))).filter((name) => name.endsWith('.conf'));
      if (!rules.length) throw new Error('rules 目录没有 .conf 规则文件');
    } catch (error) {
      throw new PanelError(422, `OWASP CRS 不完整（需要 crs-setup.conf 与 rules/*.conf）：${error.message}`);
    }
  }

  async function readSnippetIfExists(file) {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function apply(input) {
    const domain = normalizeDomain(input.domain);
    const mode = normalizeWafMode(input.mode);
    await verifyCrs();
    const site = await caddy.readSiteText(domain);
    if (site === null) throw new PanelError(404, '站点配置不存在，请先创建 Caddy 站点');
    const snippetFile = snippetPathFor(domain);
    const snippet = renderCorazaSnippet({ domain, mode, crsDir });
    const previousSnippet = await readSnippetIfExists(snippetFile);
    const previousRecord = state.sites[domain] || null;
    try {
      await atomicWrite(snippetFile, snippet, 0o644);
      const result = await caddy.setWafImport(domain, snippetFile);
      const record = {
        domain,
        mode,
        engine: ENGINE[mode],
        updatedAt: new Date(now()).toISOString(),
        snippetFile,
        sha256: sha256(snippet),
        crsDir,
      };
      const next = {
        sites: { ...state.sites, [domain]: record },
        history: [{ domain, mode, at: record.updatedAt }, ...state.history].slice(0, 30),
      };
      await persist(next);
      return {
        ok: true, domain, mode, engine: ENGINE[mode], snippetFile, sha256: record.sha256,
        changed: Boolean(result.changed),
        message: `已为 ${domain} 写入 Coraza ${MODE_LABEL[mode]}配置（SecRuleEngine ${ENGINE[mode]}），并更新站点 import${result.changed ? '' : '（内容未变化）'}`,
      };
    } catch (error) {
      if (previousSnippet === null) await unlink(snippetFile).catch(() => {});
      else await atomicWrite(snippetFile, previousSnippet, 0o644).catch(() => {});
      // caddy.setWafImport 已回滚站点文件；若站点 import 此前不存在则保持原样
      void previousRecord;
      throw error;
    }
  }

  async function revoke(domainInput) {
    const domain = normalizeDomain(domainInput);
    const snippetFile = snippetPathFor(domain);
    const previousSnippet = await readSnippetIfExists(snippetFile);
    const previousRecord = state.sites[domain] || null;
    const result = await caddy.setWafImport(domain, null);
    try {
      if (previousSnippet !== null) await unlink(snippetFile).catch(() => {});
      const sites = { ...state.sites };
      delete sites[domain];
      const at = new Date(now()).toISOString();
      const next = { sites, history: [{ domain, mode: 'revoke', at }, ...state.history].slice(0, 30) };
      await persist(next);
      return {
        ok: true, domain, mode: 'revoke', changed: Boolean(result.changed),
        message: `已撤销 ${domain} 的 Coraza WAF 配置与站点 import${result.changed ? '' : '（站点原本未配置 WAF）'}`,
      };
    } catch (error) {
      if (previousSnippet !== null) await atomicWrite(snippetFile, previousSnippet, 0o644).catch(() => {});
      void previousRecord;
      throw error;
    }
  }

  async function list() {
    const sites = [];
    for (const record of Object.values(state.sites)) {
      let config = '';
      try {
        config = await readFile(record.snippetFile, 'utf8');
      } catch {
        config = '';
      }
      sites.push({ ...record, config: config.slice(0, 12 * 1024) });
    }
    sites.sort((a, b) => a.domain.localeCompare(b.domain));
    return {
      crsConfigured: Boolean(crsDir),
      crsDir: crsDir || '',
      snippetDir,
      sites,
      history: state.history.slice(0, 20),
      loadWarning: loadWarning || '',
      writeEnabled: undefined,
    };
  }

  async function cleanup(domainInput) {
    const domain = normalizeDomain(domainInput);
    if (!state.sites[domain]) return;
    const snippetFile = snippetPathFor(domain);
    await unlink(snippetFile).catch(() => {});
    const sites = { ...state.sites };
    delete sites[domain];
    await persist({ sites, history: state.history });
  }

  return { apply, revoke, list, cleanup, snippetPathFor, verifyCrs };
}
