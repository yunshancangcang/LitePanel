import { createHash } from 'node:crypto';

const REQUEST_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const USER_AGENT = 'LitePanel-Shop/1.0';
const GITHUB_API = 'https://api.github.com';
const GHCR = 'https://ghcr.io';
const RELEASE_TAG_RE = /^(?:v?\d+\.\d+\.\d+|v\d{4}\.\d{2}\.\d{2}-[0-9a-f]{7})$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const IMAGE_RE = /^ghcr\.io\/([a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*)$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const OCI_INDEX_MEDIA_TYPE = 'application/vnd.oci.image.index.v1+json';
const DOCKER_MANIFEST_LIST_MEDIA_TYPE = 'application/vnd.docker.distribution.manifest.list.v2+json';
const INDEX_MEDIA_TYPES = new Set([OCI_INDEX_MEDIA_TYPE, DOCKER_MANIFEST_LIST_MEDIA_TYPE]);
const MANIFEST_ACCEPT = `${OCI_INDEX_MEDIA_TYPE}, ${DOCKER_MANIFEST_LIST_MEDIA_TYPE}`;
const SUPPORTED_ARCHES = ['amd64', 'arm64'];

class ResponseTooLargeError extends Error {}

function parseApp(app) {
  if (!app || typeof app !== 'object' || Array.isArray(app)) throw new Error('商店应用配置无效');
  if (typeof app.repo !== 'string' || !REPO_RE.test(app.repo)) throw new Error('商店应用配置无效');
  if (typeof app.image !== 'string') throw new Error('商店应用配置无效');
  const imageMatch = IMAGE_RE.exec(app.image);
  if (!imageMatch || typeof app.keepV !== 'boolean') throw new Error('商店应用配置无效');
  const [owner, repo] = app.repo.split('/');
  return { repository: `${owner}/${repo}`, imagePath: imageMatch[1], keepV: app.keepV };
}

function headerValue(response, name) {
  const headers = response?.headers;
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    const value = headers.get(name);
    return value == null ? null : String(value);
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value == null ? null : String(value);
  }
  return null;
}

function discardBody(response) {
  try {
    const pending = response?.body?.cancel?.();
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch { /* 忽略 */ }
}

function chunkToBuffer(value) {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError('invalid chunk');
}

async function readLimited(response) {
  const declared = headerValue(response, 'content-length');
  if (declared && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > MAX_RESPONSE_BYTES) {
    discardBody(response);
    throw new ResponseTooLargeError('响应内容超过 2 MiB 限制');
  }

  const body = response?.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value == null) continue;
        const chunk = chunkToBuffer(value);
        total += chunk.length;
        if (total > MAX_RESPONSE_BYTES) {
          try { await reader.cancel(); } catch { /* 忽略 */ }
          throw new ResponseTooLargeError('响应内容超过 2 MiB 限制');
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, total);
    } finally {
      try { reader.releaseLock?.(); } catch { /* 忽略 */ }
    }
  }

  if (body && typeof body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    for await (const value of body) {
      if (value == null) continue;
      const chunk = chunkToBuffer(value);
      total += chunk.length;
      if (total > MAX_RESPONSE_BYTES) {
        try { await body.return?.(); } catch { /* 忽略 */ }
        throw new ResponseTooLargeError('响应内容超过 2 MiB 限制');
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  }

  let bytes;
  if (typeof response?.arrayBuffer === 'function') {
    bytes = Buffer.from(await response.arrayBuffer());
  } else if (typeof response?.text === 'function') {
    bytes = Buffer.from(await response.text(), 'utf8');
  } else {
    throw new Error('响应体不可读');
  }
  if (bytes.length > MAX_RESPONSE_BYTES) throw new ResponseTooLargeError('响应内容超过 2 MiB 限制');
  return bytes;
}

function timeoutError() {
  return new Error('请求超时');
}

async function fetchLimited(url, { fetchImpl, headers, failureMessage }) {
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(timeoutError());
    }, REQUEST_TIMEOUT_MS);
    if (typeof timer?.unref === 'function') timer.unref();
  });

  const work = (async () => {
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: controller.signal,
      });
    } catch {
      if (timedOut) throw timeoutError();
      throw new Error(failureMessage);
    }
    if (!response || typeof response !== 'object') throw new Error(failureMessage);
    const status = Number(response.status);
    const ok = typeof response.ok === 'boolean' ? response.ok : status >= 200 && status < 300;
    if (!ok) {
      discardBody(response);
      throw new Error(Number.isInteger(status) && status > 0 ? `${failureMessage}（HTTP ${status}）` : failureMessage);
    }
    let bytes;
    try {
      bytes = await readLimited(response);
    } catch (error) {
      if (timedOut) throw timeoutError();
      if (error instanceof ResponseTooLargeError) throw error;
      if (error?.name === 'AbortError') throw timeoutError();
      throw new Error(failureMessage);
    }
    return { response, bytes };
  })();

  try {
    return await Promise.race([work, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

function parseJsonObject(bytes, message) {
  let data;
  try {
    data = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error(message);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(message);
  return data;
}

function isValidToken(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 8192
    && /^[\x21-\x7e]+$/.test(value);
}

function parseManifest(bytes) {
  const manifest = parseJsonObject(bytes, 'GHCR 镜像清单格式无效');
  if (manifest.mediaType !== undefined && !INDEX_MEDIA_TYPES.has(manifest.mediaType)) {
    throw new Error('GHCR 镜像清单类型不受支持');
  }
  if (!Array.isArray(manifest.manifests)) throw new Error('GHCR 镜像清单格式无效');
  const found = new Set();
  for (const entry of manifest.manifests) {
    const platform = entry && typeof entry === 'object' ? entry.platform : null;
    if (platform && typeof platform === 'object' && platform.os === 'linux' && SUPPORTED_ARCHES.includes(platform.architecture)) {
      found.add(platform.architecture);
    }
  }
  const arches = SUPPORTED_ARCHES.filter((arch) => found.has(arch));
  if (!arches.length) throw new Error('GHCR 镜像清单缺少受支持的 Linux 架构');
  return arches;
}

export async function resolveRelease(app, { fetchImpl = globalThis.fetch } = {}) {
  const { repository, imagePath, keepV } = parseApp(app);
  if (typeof fetchImpl !== 'function') throw new Error('当前环境不支持联网请求');

  const releaseUrl = `${GITHUB_API}/repos/${repository}/releases/latest`;
  const releaseResult = await fetchLimited(releaseUrl, {
    fetchImpl,
    headers: { accept: 'application/vnd.github+json', 'user-agent': USER_AGENT },
    failureMessage: 'GitHub 发布信息请求失败',
  });
  const release = parseJsonObject(releaseResult.bytes, 'GitHub 发布信息格式无效');
  if (release.draft !== false || release.prerelease !== false) {
    throw new Error('GitHub 最新发布不是正式版');
  }
  const releaseTag = release.tag_name;
  if (typeof releaseTag !== 'string' || !RELEASE_TAG_RE.test(releaseTag)) {
    throw new Error('发布标签格式不受支持');
  }
  const published = release.published_at;
  if (typeof published !== 'string' || !ISO_DATE_RE.test(published) || Number.isNaN(Date.parse(published))) {
    throw new Error('发布日期格式无效');
  }
  const tag = keepV ? releaseTag : releaseTag.replace(/^v/, '');

  const tokenUrl = `${GHCR}/token?service=ghcr.io&scope=repository:${imagePath}:pull`;
  const tokenResult = await fetchLimited(tokenUrl, {
    fetchImpl,
    headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    failureMessage: 'GHCR 访问令牌请求失败',
  });
  const tokenBody = parseJsonObject(tokenResult.bytes, 'GHCR 访问令牌无效');
  const token = tokenBody.token;
  if (!isValidToken(token)) throw new Error('GHCR 访问令牌无效');

  const manifestUrl = `${GHCR}/v2/${imagePath}/manifests/${tag}`;
  const manifestResult = await fetchLimited(manifestUrl, {
    fetchImpl,
    headers: {
      accept: MANIFEST_ACCEPT,
      authorization: `Bearer ${token}`,
      'user-agent': USER_AGENT,
    },
    failureMessage: 'GHCR 镜像清单请求失败',
  });
  const expectedDigest = headerValue(manifestResult.response, 'docker-content-digest')?.trim() ?? '';
  const actualDigest = `sha256:${createHash('sha256').update(manifestResult.bytes).digest('hex')}`;
  if (!DIGEST_RE.test(expectedDigest) || actualDigest !== expectedDigest) {
    throw new Error('GHCR 镜像清单摘要校验失败');
  }
  const arches = parseManifest(manifestResult.bytes);

  return { release: releaseTag, tag, digest: actualDigest, arches, published };
}
