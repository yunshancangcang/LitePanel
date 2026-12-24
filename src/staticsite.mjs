import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import {
  copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, unlink, writeFile,
} from 'node:fs/promises';
import { PanelError } from './errors.mjs';
import { failureSummary } from './runner.mjs';
import { extractTarGz } from './tar.mjs';
import { isInside, normalizeArtifactId, normalizeCommit, normalizeRel } from './validate.mjs';

const MAX_PREVIEW_FILE_READ = 256 * 1024;

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function artifactId(prefix, nowMs) {
  const date = new Date(nowMs);
  const pad = (value) => String(value).padStart(2, '0');
  return `${prefix}-${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}-${randomBytes(3).toString('hex')}`;
}

function gitError(result, label) {
  if (result.missing) return new PanelError(503, `${label}失败：未找到 git 命令`);
  if (result.timedOut) return new PanelError(504, `${label}超时`);
  return new PanelError(502, `${label}失败`, { detail: failureSummary(result, 300) });
}

async function lstatOrNull(abs) {
  try {
    return await lstat(abs);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Git 固定提交静态站点：只对预配项目执行 git 归档（不执行仓库脚本/构建/钩子），隔离预览后原子发布并可回滚。
export function createStaticSites({
  projects = [], runner, previewDir, releaseDir, now = Date.now,
  maxArchiveBytes = 32 * 1024 * 1024, maxPreviewBytes = 64 * 1024 * 1024, maxFiles = 2000, keepPreviews = 3, keepReleases = 6,
} = {}) {
  if (!runner) throw new Error('静态站点模块缺少命令执行器');
  if (!previewDir || !releaseDir) throw new Error('静态站点模块缺少预览/发布目录');
  const byName = new Map(projects.map((project) => [project.name, project]));
  let queue = Promise.resolve();

  function serial(task) {
    const run = queue.then(task);
    queue = run.catch(() => {});
    return run;
  }

  function projectOf(name) {
    const found = byName.get(name);
    if (!found) throw new PanelError(400, '静态站点项目不在白名单中（PANEL_GIT_PROJECTS）');
    return found;
  }

  function stateFileFor(project) {
    return path.join(releaseDir, project.name, 'state.json');
  }
  function releasesRootFor(project) {
    return path.join(releaseDir, project.name, 'releases');
  }
  function previewsRootFor(project) {
    return path.join(previewDir, project.name);
  }
  function previewMetaFile(project, id) {
    return path.join(previewsRootFor(project), `${id}.json`);
  }
  function previewFilesDir(project, id) {
    return path.join(previewsRootFor(project), `${id}.files`);
  }

  async function readState(project) {
    try {
      const parsed = JSON.parse(await readFile(stateFileFor(project), 'utf8'));
      return {
        current: typeof parsed.current === 'string' ? parsed.current : null,
        previous: typeof parsed.previous === 'string' ? parsed.previous : null,
        history: Array.isArray(parsed.history) ? parsed.history.slice(0, 30) : [],
      };
    } catch (error) {
      if (error.code === 'ENOENT') return { current: null, previous: null, history: [] };
      return { current: null, previous: null, history: [], warning: '发布状态文件无法解析' };
    }
  }

  async function writeState(project, state) {
    const file = stateFileFor(project);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.tmp-${randomBytes(4).toString('hex')}`;
    await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(temp, file);
  }

  async function readPreviewMeta(project, idInput) {
    const id = normalizeArtifactId(idInput, 'preview');
    try {
      const meta = JSON.parse(await readFile(previewMetaFile(project, id), 'utf8'));
      if (!meta || meta.project !== project.name || meta.id !== id || !Array.isArray(meta.files)) throw new Error('结构无效');
      return meta;
    } catch (error) {
      if (error.code === 'ENOENT') throw new PanelError(404, '预览不存在或已被清理');
      throw new PanelError(422, '预览元数据损坏，请重新创建预览');
    }
  }

  async function listPreviews(project) {
    let names;
    try {
      names = await readdir(previewsRootFor(project));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      return [];
    }
    const items = [];
    for (const name of names.filter((item) => /^pv-/.test(item) && item.endsWith('.json')).sort().reverse().slice(0, 20)) {
      try {
        const meta = JSON.parse(await readFile(path.join(previewsRootFor(project), name), 'utf8'));
        if (meta && meta.id) {
          items.push({
            id: meta.id, commit: meta.commit, at: meta.at, fileCount: meta.fileCount,
            totalBytes: meta.totalBytes, project: meta.project,
          });
        }
      } catch {
        // 忽略损坏的预览记录
      }
    }
    return items;
  }

  async function prunePreviews(project, keepId) {
    const root = previewsRootFor(project);
    let names;
    try {
      names = await readdir(root);
    } catch {
      return;
    }
    const ids = [...new Set(names.filter((item) => /^pv-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}\.(json|files)$/.test(item)).map((item) => item.replace(/\.(json|files)$/, '')))].sort().reverse();
    for (const id of ids.slice(keepPreviews)) {
      if (id === keepId) continue;
      await rm(previewFilesDir(project, id), { recursive: true, force: true }).catch(() => {});
      await unlink(previewMetaFile(project, id)).catch(() => {});
    }
  }

  async function ensureTrustedRepo(project) {
    let info;
    try {
      info = await lstat(project.repoDir);
    } catch (error) {
      if (error.code === 'ENOENT') throw new PanelError(404, `受信项目仓库目录不存在：${project.name}`);
      throw new PanelError(500, `无法读取受信项目仓库目录（${error.code || error.message}）`);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) throw new PanelError(422, `受信项目仓库目录必须是普通目录：${project.name}`);
    const real = await realpath(project.repoDir);
    const resolved = path.resolve(project.repoDir);
    if (real !== resolved && !(process.platform === 'win32' && real.toLowerCase() === resolved.toLowerCase())) {
      throw new PanelError(422, `受信项目仓库目录路径含符号链接：${project.name}`);
    }
    return real;
  }

  async function resolvePinnedCommit(project, commitInput) {
    const commit = normalizeCommit(commitInput);
    const repo = await ensureTrustedRepo(project);
    const result = await runner.run('git', [
      '-C', repo, '-c', 'core.hooksPath=/dev/null', 'rev-parse', '--verify', '--quiet', `${commit}^{commit}`,
    ], { timeout: 10_000, maxBuffer: 64 * 1024 });
    if (!result.ok) {
      if (result.missing) throw gitError(result, '校验固定提交');
      throw new PanelError(404, '仓库中不存在该固定提交（仅接受完整提交 SHA，不接受分支/标签）');
    }
    const resolved = String(result.stdout || '').trim().toLowerCase();
    if (resolved !== commit) throw new PanelError(422, '提交解析结果与请求的固定 SHA 不一致，已拒绝');
    return { repo, commit };
  }

  async function extractCommit(project, repo, commit, targetFilesDir) {
    await mkdir(targetFilesDir, { recursive: true, mode: 0o700 });
    const archive = path.join(previewsRootFor(project), `.archive-${randomBytes(6).toString('hex')}.tar.gz`);
    try {
      const result = await runner.run('git', [
        '-C', repo, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
        'archive', '--format=tar.gz', `--output=${archive}`, commit,
      ], { timeout: 30_000, maxBuffer: 64 * 1024 });
      if (!result.ok) throw gitError(result, '导出固定提交');
      let archiveInfo;
      try {
        archiveInfo = await lstat(archive);
      } catch {
        throw new PanelError(500, '导出固定提交失败：未生成归档文件');
      }
      if (!archiveInfo.isFile() || archiveInfo.size > maxArchiveBytes) throw new PanelError(413, '提交归档超过大小上限');
      let entries;
      try {
        entries = extractTarGz(await readFile(archive), {
          allowDirectories: true, maxBytes: maxPreviewBytes, maxEntries: maxFiles + 500,
        });
      } catch (error) {
        if (error instanceof PanelError) throw error;
        throw new PanelError(422, `提交归档无法安全解包：${error.message}`);
      }
      if (entries.length > maxFiles) throw new PanelError(413, `静态站点文件数超过上限（${maxFiles}）`);
      const files = [];
      let totalBytes = 0;
      for (const entry of entries) {
        const rel = normalizeRel(entry.name, { allowEmpty: false });
        if (rel.split('/').some((segment) => segment === '.git')) throw new PanelError(422, '归档包含 .git 条目，已拒绝');
        const data = entry.data;
        totalBytes += data.length;
        if (totalBytes > maxPreviewBytes) throw new PanelError(413, '静态站点解包大小超过上限');
        const abs = path.join(targetFilesDir, ...rel.split('/'));
        if (!isInside(targetFilesDir, abs)) throw new PanelError(400, '归档路径超出预览目录');
        await mkdir(path.dirname(abs), { recursive: true, mode: 0o700 });
        await writeFile(abs, data, { mode: 0o644 });
        files.push({ path: rel, size: data.length, sha256: sha256(data) });
      }
      files.sort((a, b) => a.path.localeCompare(b.path));
      return { files, totalBytes };
    } finally {
      await unlink(archive).catch(() => {});
    }
  }

  async function preview(_name, commitInput) {
    return await serial(async () => {
      const project = projectOf(_name);
      const { repo, commit } = await resolvePinnedCommit(project, commitInput);
      const id = artifactId('pv', now());
      const root = previewsRootFor(project);
      await mkdir(root, { recursive: true, mode: 0o700 });
      const finalFiles = previewFilesDir(project, id);
      const tempFiles = path.join(root, `.tmp-${id}`);
      try {
        const result = await extractCommit(project, repo, commit, tempFiles);
        await rename(tempFiles, finalFiles);
        const meta = {
          id, project: project.name, commit, at: new Date(now()).toISOString(), status: 'ready',
          files: result.files, fileCount: result.files.length, totalBytes: result.totalBytes,
          note: '隔离预览：仅 git archive 导出，未执行仓库脚本/构建/钩子',
        };
        const metaTemp = `${previewMetaFile(project, id)}.tmp`;
        await writeFile(metaTemp, `${JSON.stringify(meta)}\n`, { encoding: 'utf8', mode: 0o600 });
        await rename(metaTemp, previewMetaFile(project, id));
        await prunePreviews(project, id);
        return {
          ok: true, preview: { id, project: project.name, commit, at: meta.at, fileCount: meta.fileCount, totalBytes: meta.totalBytes },
          files: result.files.slice(0, 500),
          message: `已创建隔离预览 ${id}（${project.name} @ ${commit.slice(0, 12)}，${result.files.length} 个文件）；未执行仓库脚本`,
        };
      } catch (error) {
        await rm(tempFiles, { recursive: true, force: true }).catch(() => {});
        await unlink(previewMetaFile(project, id)).catch(() => {});
        throw error;
      }
    });
  }

  async function readPreview(_name, idInput, fileInput = 'index.html') {
    const project = projectOf(_name);
    const meta = await readPreviewMeta(project, idInput);
    const rel = normalizeRel(fileInput || 'index.html');
    const filesDir = previewFilesDir(project, meta.id);
    const abs = path.join(filesDir, ...rel.split('/'));
    if (!isInside(filesDir, abs)) throw new PanelError(400, '预览文件路径越界');
    let info;
    try {
      info = await lstat(abs);
    } catch (error) {
      if (error.code === 'ENOENT') throw new PanelError(404, '预览文件不存在');
      throw error;
    }
    if (info.isSymbolicLink() || !info.isFile()) throw new PanelError(403, '预览文件必须是普通文件');
    const base = { project: project.name, previewId: meta.id, path: rel, size: info.size, sha256: null, binary: false, truncated: false, text: '' };
    if (info.size > MAX_PREVIEW_FILE_READ) return { ...base, truncated: true };
    const buffer = await readFile(abs);
    base.sha256 = sha256(buffer);
    if (buffer.includes(0)) return { ...base, binary: true };
    try {
      base.text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
      base.binary = true;
    }
    return base;
  }

  async function verifyRelease(project, releaseId, expectedMeta = null) {
    const dir = path.join(releasesRootFor(project), releaseId);
    let meta = expectedMeta;
    if (!meta) {
      try {
        meta = JSON.parse(await readFile(path.join(dir, 'meta.json'), 'utf8'));
      } catch {
        throw new PanelError(422, `发布版本 ${releaseId} 的元数据缺失或损坏`);
      }
    }
    if (!Array.isArray(meta.files)) throw new PanelError(422, `发布版本 ${releaseId} 元数据无效`);
    for (const item of meta.files) {
      const rel = normalizeRel(item.path);
      const abs = path.join(dir, 'files', ...rel.split('/'));
      if (!isInside(path.join(dir, 'files'), abs)) throw new PanelError(422, '发布版本包含越界路径');
      let info;
      try {
        info = await lstat(abs);
      } catch {
        throw new PanelError(422, `发布版本缺少文件：${rel}`);
      }
      if (!info.isFile() || info.isSymbolicLink() || Number(info.size) !== Number(item.size)) throw new PanelError(422, `发布版本文件大小不一致：${rel}`);
      const data = await readFile(abs);
      if (sha256(data) !== item.sha256) throw new PanelError(422, `发布版本文件校验失败：${rel}`);
    }
    return meta;
  }

  async function copyFiles(srcFilesDir, files, destDir) {
    await mkdir(destDir, { recursive: true, mode: 0o700 });
    for (const item of files) {
      const rel = normalizeRel(item.path);
      const src = path.join(srcFilesDir, ...rel.split('/'));
      const dest = path.join(destDir, ...rel.split('/'));
      if (!isInside(srcFilesDir, src) || !isInside(destDir, dest)) throw new PanelError(400, '复制路径越界');
      await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      await copyFile(src, dest);
    }
  }

  async function switchDeployDir(project, sourceFilesDir, files) {
    const deployDir = path.resolve(project.deployDir);
    const parent = path.dirname(deployDir);
    const baseName = path.basename(deployDir);
    await mkdir(parent, { recursive: true, mode: 0o755 });
    const stage = path.join(parent, `.${baseName}.lp-stage-${randomBytes(5).toString('hex')}`);
    const backup = path.join(parent, `.${baseName}.lp-old-${randomBytes(5).toString('hex')}`);
    let movedOld = false;
    try {
      await copyFiles(sourceFilesDir, files, stage);
      const existing = await lstatOrNull(deployDir);
      if (existing) {
        if (existing.isSymbolicLink()) throw new PanelError(422, '发布目录不能是符号链接');
        if (!existing.isDirectory()) throw new PanelError(422, '发布目录已存在且不是目录');
        await rename(deployDir, backup);
        movedOld = true;
      }
      try {
        await rename(stage, deployDir);
      } catch (error) {
        if (movedOld) await rename(backup, deployDir).catch(() => {});
        throw error;
      }
      if (movedOld) await rm(backup, { recursive: true, force: true }).catch(() => {});
      return { deployDir };
    } catch (error) {
      await rm(stage, { recursive: true, force: true }).catch(() => {});
      if (error instanceof PanelError) throw error;
      throw new PanelError(500, `发布目录切换失败（${error.code || error.message}），已保留旧版本`);
    }
  }

  async function pruneReleases(project, state) {
    const root = releasesRootFor(project);
    let names;
    try {
      names = await readdir(root);
    } catch {
      return;
    }
    const ids = names.filter((name) => /^rel-[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/.test(name)).sort().reverse();
    const keep = new Set([state.current, state.previous].filter(Boolean));
    for (const id of ids) {
      if (keep.has(id)) continue;
      if ([...keep].length >= keepReleases) break;
      keep.add(id);
    }
    for (const id of ids) {
      if (keep.has(id)) continue;
      await rm(path.join(root, id), { recursive: true, force: true }).catch(() => {});
    }
  }

  async function publish(_name, previewIdInput) {
    return await serial(async () => {
      const project = projectOf(_name);
      const meta = await readPreviewMeta(project, previewIdInput);
      const previewDir = previewFilesDir(project, meta.id);
      // 发布前重新校验预览文件哈希，避免预览后被本地篡改
      for (const item of meta.files) {
        const rel = normalizeRel(item.path);
        const abs = path.join(previewDir, ...rel.split('/'));
        if (!isInside(previewDir, abs)) throw new PanelError(422, '预览包含越界路径');
        let info;
        try {
          info = await lstat(abs);
        } catch {
          throw new PanelError(422, `预览文件缺失：${rel}`);
        }
        if (!info.isFile() || info.isSymbolicLink() || Number(info.size) !== Number(item.size)) throw new PanelError(422, `预览文件大小不一致：${rel}`);
        if (sha256(await readFile(abs)) !== item.sha256) throw new PanelError(422, `预览文件校验失败：${rel}`);
      }
      const releaseId = artifactId('rel', now());
      const root = releasesRootFor(project);
      await mkdir(root, { recursive: true, mode: 0o700 });
      const finalDir = path.join(root, releaseId);
      const tempDir = path.join(root, `.tmp-${releaseId}`);
      let switched = false;
      try {
        await copyFiles(previewDir, meta.files, path.join(tempDir, 'files'));
        const releaseMeta = {
          id: releaseId, project: project.name, commit: meta.commit, previewId: meta.id,
          at: new Date(now()).toISOString(), files: meta.files, totalBytes: meta.totalBytes,
          fileCount: meta.files.length,
        };
        await writeFile(path.join(tempDir, 'meta.json'), `${JSON.stringify(releaseMeta)}\n`, { encoding: 'utf8', mode: 0o600 });
        await rename(tempDir, finalDir);
        await switchDeployDir(project, path.join(finalDir, 'files'), meta.files);
        switched = true;
        const before = await readState(project);
        const at = new Date(now()).toISOString();
        const next = {
          current: releaseId,
          previous: before.current,
          history: [{ id: releaseId, commit: meta.commit, at, action: 'publish', previewId: meta.id }, ...before.history].slice(0, 30),
        };
        await writeState(project, next);
        await pruneReleases(project, next);
        return {
          ok: true, project: project.name, releaseId, commit: meta.commit, previous: next.previous,
          fileCount: meta.files.length,
          message: `已发布 ${project.name} @ ${meta.commit.slice(0, 12)}（版本 ${releaseId}）；${next.previous ? `上一版本 ${next.previous} 可用于回滚` : '首次发布'}`,
        };
      } catch (error) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => {});
        if (!switched) await rm(finalDir, { recursive: true, force: true }).catch(() => {});
        if (error instanceof PanelError) throw error;
        throw new PanelError(500, `发布失败（${error.code || error.message}）`, { code: 'SITE_PUBLISH_FAILED' });
      }
    });
  }

  async function rollback(_name) {
    return await serial(async () => {
      const project = projectOf(_name);
      const state = await readState(project);
      if (!state.previous) throw new PanelError(404, '没有可回滚的上一发布版本');
      const targetId = state.previous;
      const targetDir = path.join(releasesRootFor(project), targetId);
      const meta = await verifyRelease(project, targetId);
      await switchDeployDir(project, path.join(targetDir, 'files'), meta.files);
      const at = new Date(now()).toISOString();
      const next = {
        current: targetId,
        previous: state.current,
        history: [{ id: targetId, commit: meta.commit, at, action: 'rollback', from: state.current }, ...state.history].slice(0, 30),
      };
      await writeState(project, next);
      return {
        ok: true, project: project.name, releaseId: targetId, commit: meta.commit, previous: next.previous,
        message: `已回滚 ${project.name} 到版本 ${targetId}（${String(meta.commit).slice(0, 12)}）；原版本 ${state.current} 已保留为可回滚版本`,
      };
    });
  }

  async function list() {
    const items = [];
    for (const project of projects) {
      const state = await readState(project);
      const previews = await listPreviews(project);
      items.push({
        name: project.name,
        repoDir: project.repoDir,
        deployDir: project.deployDir,
        current: state.current,
        previous: state.previous,
        history: state.history.slice(0, 10),
        previews,
        warning: state.warning || '',
      });
    }
    return {
      configured: projects.length > 0,
      projects: items,
      note: '仅对预配受信项目执行 git 固定提交归档与隔离预览；不执行仓库内脚本/构建/钩子，拒绝分支或标签引用',
    };
  }

  return { list, preview, readPreview, publish, rollback, listPreviews, readState };
}
