import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { resolveRelease } from '../src/shop-releases.mjs';

const APP = Object.freeze({
  repo: 'gethomepage/homepage',
  image: 'ghcr.io/gethomepage/homepage',
  keepV: true,
});
const GH_URL = 'https://api.github.com/repos/gethomepage/homepage/releases/latest';
const TOKEN_URL = 'https://ghcr.io/token?service=ghcr.io&scope=repository:gethomepage/homepage:pull';
const MANIFEST_PREFIX = 'https://ghcr.io/v2/gethomepage/homepage/manifests/';
const OCI_INDEX = 'application/vnd.oci.image.index.v1+json';
const DOCKER_LIST = 'application/vnd.docker.distribution.manifest.list.v2+json';
const MAX_BYTES = 2 * 1024 * 1024;
const TOKEN = 'ghcr-super-secret-token';

function digestOf(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function jsonResponse(value, { status = 200, headers = {} } = {}) {
  return new Response(typeof value === 'string' ? value : JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function rawResponse(bytes, { status = 200, headers = {} } = {}) {
  return new Response(bytes, { status, headers });
}

function chunkedResponse(bytes, { status = 200, headers = {}, chunkSize = 64 * 1024 } = {}) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  let offset = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (offset >= data.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkSize, data.length);
      controller.enqueue(data.subarray(offset, end));
      offset = end;
    },
  });
  return new Response(stream, { status, headers });
}

function oversizedStreamResponse(headers = {}) {
  const chunk = new Uint8Array(256 * 1024);
  const total = MAX_BYTES + chunk.length;
  let sent = 0;
  let canceled = false;
  const stream = new ReadableStream({
    pull(controller) {
      if (sent >= total) {
        controller.close();
        return;
      }
      sent += chunk.length;
      controller.enqueue(chunk);
    },
    cancel() {
      canceled = true;
    },
  });
  return {
    response: new Response(stream, { status: 200, headers }),
    wasCanceled: () => canceled,
  };
}

function releaseJson(overrides = {}) {
  return {
    tag_name: 'v1.2.3',
    draft: false,
    prerelease: false,
    published_at: '2025-01-02T03:04:05Z',
    ...overrides,
  };
}

function indexRaw({
  mediaType = OCI_INDEX,
  manifests = [
    { platform: { os: 'linux', architecture: 'amd64' } },
    { platform: { os: 'linux', architecture: 'arm64' } },
    { platform: { os: 'linux', architecture: 'arm', variant: 'v7' } },
    { platform: { os: 'unknown', architecture: 'unknown' } },
  ],
} = {}) {
  return `${JSON.stringify({ schemaVersion: 2, mediaType, manifests }, null, 2)}\n`;
}

function routeOf(url) {
  if (url === GH_URL) return 'github';
  if (url === TOKEN_URL) return 'token';
  if (url.startsWith(MANIFEST_PREFIX)) return 'manifest';
  return null;
}

function mockFetch(handlers) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const target = String(url);
    calls.push({ url: target, init });
    const route = routeOf(target);
    const handler = route ? handlers[route] : null;
    if (!handler) throw new Error(`unexpected request: ${target}`);
    return handler(target, init);
  };
  return { calls, fetchImpl };
}

function standardHandlers({
  release = releaseJson(),
  token = TOKEN,
  raw = indexRaw(),
  digest = digestOf(Buffer.from(raw)),
  manifestMediaType = OCI_INDEX,
} = {}) {
  return {
    github: () => jsonResponse(release),
    token: () => jsonResponse({ token }),
    manifest: () => rawResponse(Buffer.from(raw), {
      headers: { 'content-type': manifestMediaType, 'docker-content-digest': digest },
    }),
  };
}

async function rejectsChinese(promise, pattern) {
  let caught = null;
  await assert.rejects(promise, (error) => {
    caught = error;
    assert.ok(error instanceof Error);
    assert.match(error.message, pattern);
    assert.match(error.message, /[\u4e00-\u9fff]/);
    return true;
  });
  return caught;
}

function assertNoToken(error, token = TOKEN) {
  assert.ok(!String(error.message).includes(token), '错误信息不得包含访问令牌');
}

test('resolveRelease: 核验 GitHub 正式版与 OCI 索引，严格固定来源并返回指定结构', async () => {
  const raw = indexRaw();
  const digest = digestOf(Buffer.from(raw));
  const { calls, fetchImpl } = mockFetch(standardHandlers({ raw, digest }));

  const result = await resolveRelease(APP, { fetchImpl });

  assert.deepEqual(result, {
    release: 'v1.2.3',
    tag: 'v1.2.3',
    digest,
    arches: ['amd64', 'arm64'],
    published: '2025-01-02T03:04:05Z',
  });
  assert.deepEqual(Object.keys(result), ['release', 'tag', 'digest', 'arches', 'published']);
  assert.equal(JSON.stringify(result).includes(TOKEN), false);

  assert.deepEqual(calls.map((call) => call.url), [GH_URL, TOKEN_URL, `${MANIFEST_PREFIX}v1.2.3`]);
  for (const call of calls) {
    const headers = new Headers(call.init.headers);
    const parsed = new URL(call.url);
    assert.equal(call.init.method, 'GET');
    assert.equal(call.init.redirect, 'error');
    assert.ok(call.init.signal instanceof AbortSignal);
    assert.equal(parsed.protocol, 'https:');
    assert.ok(['api.github.com', 'ghcr.io'].includes(parsed.hostname));
    assert.ok(headers.get('user-agent'));
  }

  const ghHeaders = new Headers(calls[0].init.headers);
  assert.equal(ghHeaders.get('authorization'), null);
  assert.match(ghHeaders.get('accept'), /application\/vnd\.github\+json/);

  const tokenHeaders = new Headers(calls[1].init.headers);
  assert.equal(tokenHeaders.get('authorization'), null);

  const manifestHeaders = new Headers(calls[2].init.headers);
  assert.equal(manifestHeaders.get('authorization'), `Bearer ${TOKEN}`);
  assert.match(manifestHeaders.get('accept'), /application\/vnd\.oci\.image\.index\.v1\+json/);
  assert.match(manifestHeaders.get('accept'), /application\/vnd\.docker\.distribution\.manifest\.list\.v2\+json/);
});

test('resolveRelease: 支持三种标签模式、keepV 开关与两种清单类型，架构去重并固定排序', async (t) => {
  const cases = [
    {
      release: 'v1.2.3',
      keepV: false,
      tag: '1.2.3',
      mediaType: DOCKER_LIST,
      manifests: [
        { platform: { os: 'linux', architecture: 'arm64' } },
        { platform: { os: 'linux', architecture: 'amd64' } },
      ],
      arches: ['amd64', 'arm64'],
    },
    {
      release: '1.2.3',
      keepV: true,
      tag: '1.2.3',
      mediaType: OCI_INDEX,
      manifests: [{ platform: { os: 'linux', architecture: 'arm64' } }],
      arches: ['arm64'],
    },
    {
      release: '1.2.3',
      keepV: false,
      tag: '1.2.3',
      mediaType: DOCKER_LIST,
      manifests: [
        { platform: { os: 'linux', architecture: 'amd64' } },
        { platform: { os: 'linux', architecture: 'amd64' } },
      ],
      arches: ['amd64'],
    },
    {
      release: 'v2024.10.22-7ca5933',
      keepV: true,
      tag: 'v2024.10.22-7ca5933',
      mediaType: OCI_INDEX,
      manifests: [
        { platform: { os: 'linux', architecture: 'arm64' } },
        { platform: { os: 'linux', architecture: 'amd64' } },
      ],
      arches: ['amd64', 'arm64'],
    },
    {
      release: 'v2024.10.22-7ca5933',
      keepV: false,
      tag: '2024.10.22-7ca5933',
      mediaType: DOCKER_LIST,
      manifests: [{ platform: { os: 'linux', architecture: 'arm64' } }],
      arches: ['arm64'],
    },
  ];

  for (const item of cases) {
    await t.test(`${item.release} keepV=${item.keepV}`, async () => {
      const raw = indexRaw({ mediaType: item.mediaType, manifests: item.manifests });
      const digest = digestOf(Buffer.from(raw));
      const app = { ...APP, keepV: item.keepV };
      const { calls, fetchImpl } = mockFetch({
        github: () => jsonResponse(releaseJson({ tag_name: item.release })),
        token: () => jsonResponse({ token: TOKEN }),
        manifest: () => chunkedResponse(Buffer.from(raw), {
          chunkSize: 13,
          headers: { 'content-type': item.mediaType, 'docker-content-digest': digest },
        }),
      });

      const result = await resolveRelease(app, { fetchImpl });

      assert.deepEqual(result, {
        release: item.release,
        tag: item.tag,
        digest,
        arches: item.arches,
        published: '2025-01-02T03:04:05Z',
      });
      assert.equal(calls.length, 3);
      assert.equal(calls[2].url, `${MANIFEST_PREFIX}${item.tag}`);
    });
  }
});

test('resolveRelease: GitHub 与令牌响应分块读取时同样正确', async () => {
  const raw = indexRaw();
  const digest = digestOf(Buffer.from(raw));
  const { calls, fetchImpl } = mockFetch({
    github: () => chunkedResponse(Buffer.from(JSON.stringify(releaseJson())), {
      chunkSize: 7,
      headers: { 'content-type': 'application/json' },
    }),
    token: () => chunkedResponse(Buffer.from(JSON.stringify({ token: TOKEN })), {
      chunkSize: 5,
      headers: { 'content-type': 'application/json' },
    }),
    manifest: () => chunkedResponse(Buffer.from(raw), {
      chunkSize: 31,
      headers: { 'content-type': OCI_INDEX, 'docker-content-digest': digest },
    }),
  });

  const result = await resolveRelease(APP, { fetchImpl });
  assert.equal(result.digest, digest);
  assert.deepEqual(result.arches, ['amd64', 'arm64']);
  assert.equal(calls.length, 3);
});

test('resolveRelease: 兼容 async iterable 响应体并按原始字节校验摘要', async () => {
  const raw = indexRaw();
  const bytes = Buffer.from(raw);
  const digest = digestOf(bytes);
  const { calls, fetchImpl } = mockFetch({
    github: () => jsonResponse(releaseJson()),
    token: () => jsonResponse({ token: TOKEN }),
    manifest: () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': OCI_INDEX, 'docker-content-digest': digest }),
      body: Readable.from((function* chunks() {
        for (let offset = 0; offset < bytes.length; offset += 11) yield bytes.subarray(offset, offset + 11);
      })()),
    }),
  });

  const result = await resolveRelease(APP, { fetchImpl });
  assert.equal(result.digest, digest);
  assert.deepEqual(result.arches, ['amd64', 'arm64']);
  assert.equal(calls.length, 3);
});

test('resolveRelease: 拒绝异常输入与不受支持的 fetchImpl，且不发起请求', async () => {
  const invalidApps = [
    null,
    undefined,
    [],
    {},
    { repo: 'gethomepage', image: APP.image, keepV: true },
    { repo: 'https://evil.example/repo', image: APP.image, keepV: true },
    { repo: 'gethomepage/homepage/extra', image: APP.image, keepV: true },
    { repo: APP.repo, image: 'docker.io/gethomepage/homepage', keepV: true },
    { repo: APP.repo, image: 'https://ghcr.io/gethomepage/homepage', keepV: true },
    { repo: APP.repo, image: 'ghcr.io/gethomepage/../homepage', keepV: true },
    { repo: APP.repo, image: 'ghcr.io/gethomepage/homepage:latest', keepV: true },
    { repo: APP.repo, image: APP.image, keepV: 'true' },
    { repo: APP.repo, image: APP.image },
  ];

  for (const app of invalidApps) {
    let called = 0;
    await rejectsChinese(
      resolveRelease(app, { fetchImpl: async () => { called += 1; throw new Error('must not call'); } }),
      /商店应用配置无效/,
    );
    assert.equal(called, 0);
  }

  for (const fetchImpl of [null, 0, 'fetch', {}]) {
    await rejectsChinese(resolveRelease(APP, { fetchImpl }), /当前环境不支持联网请求/);
  }
});

test('resolveRelease: 拒绝 draft、prerelease、非法标签模式和无效发布日期', async () => {
  const releaseCases = [
    { overrides: { draft: true }, pattern: /不是正式版/ },
    { overrides: { prerelease: true }, pattern: /不是正式版/ },
    { overrides: { draft: undefined }, pattern: /不是正式版/ },
    { overrides: { prerelease: undefined }, pattern: /不是正式版/ },
    { overrides: { draft: 'false' }, pattern: /不是正式版/ },
  ];
  for (const item of releaseCases) {
    const { calls, fetchImpl } = mockFetch({ github: () => jsonResponse(releaseJson(item.overrides)) });
    await rejectsChinese(resolveRelease(APP, { fetchImpl }), item.pattern);
    assert.deepEqual(calls.map((call) => call.url), [GH_URL]);
  }

  const badTags = [
    '', 'latest', 'v1.2', 'v1.2.3.4', 'V1.2.3', 'v1.2.3-rc.1', 'v1.2.3+build', '1.2.3-beta',
    ' v1.2.3', 'v1.2.3 ', 'v2024.10.22-7ca593', 'v2024.10.22-7ca59330',
    'v2024.10.22-7CA5933', 'v2024.10.22-7ca593g', 'v2024.10.22-7ca5933-extra', '2024.10.22-7ca5933',
  ];
  for (const tag_name of badTags) {
    const { calls, fetchImpl } = mockFetch({
      github: () => jsonResponse(releaseJson({ tag_name })),
    });
    await rejectsChinese(resolveRelease(APP, { fetchImpl }), /标签格式不受支持/);
    assert.deepEqual(calls.map((call) => call.url), [GH_URL]);
  }

  const badPublished = [
    undefined, null, '', '2025-01-02', '2025-01-02 03:04:05', 'not-a-date',
    '2025-13-01T00:00:00Z', '2025-01-02T03:04:05', 1735787045,
  ];
  for (const published_at of badPublished) {
    const { calls, fetchImpl } = mockFetch({
      github: () => jsonResponse(releaseJson({ published_at })),
    });
    await rejectsChinese(resolveRelease(APP, { fetchImpl }), /发布日期格式无效/);
    assert.deepEqual(calls.map((call) => call.url), [GH_URL]);
  }
});

test('resolveRelease: GitHub 响应异常、重定向拒绝、流式超限与凭据隔离', async () => {
  {
    const { calls, fetchImpl } = mockFetch({
      github: () => jsonResponse({ message: 'github-secret-body' }, { status: 503 }),
    });
    const error = await rejectsChinese(resolveRelease(APP, { fetchImpl }), /GitHub 发布信息请求失败（HTTP 503）/);
    assert.ok(!error.message.includes('github-secret-body'));
    assert.equal(calls.length, 1);
  }
  {
    const { calls, fetchImpl } = mockFetch({
      github: () => { throw new Error('Authorization: Bearer github-secret'); },
    });
    const error = await rejectsChinese(resolveRelease(APP, { fetchImpl }), /GitHub 发布信息请求失败/);
    assert.ok(!error.message.includes('github-secret'));
    assert.equal(calls.length, 1);
  }
  {
    const { calls, fetchImpl } = mockFetch({
      github: () => jsonResponse('{"secret":"github-secret"'),
    });
    const error = await rejectsChinese(resolveRelease(APP, { fetchImpl }), /GitHub 发布信息格式无效/);
    assert.ok(!error.message.includes('github-secret'));
    assert.equal(calls.length, 1);
  }
  {
    const { calls, fetchImpl } = mockFetch({
      github: () => jsonResponse('[]'),
    });
    await rejectsChinese(resolveRelease(APP, { fetchImpl }), /GitHub 发布信息格式无效/);
    assert.equal(calls.length, 1);
  }
  {
    let redirect = null;
    const { calls, fetchImpl } = mockFetch({
      github: (_url, init) => {
        redirect = init.redirect;
        throw new TypeError('fetch failed: redirect');
      },
    });
    await rejectsChinese(resolveRelease(APP, { fetchImpl }), /GitHub 发布信息请求失败/);
    assert.equal(redirect, 'error');
    assert.equal(calls.length, 1);
  }
  {
    let stream = null;
    const { calls, fetchImpl } = mockFetch({
      github: () => {
        stream = oversizedStreamResponse({ 'content-type': 'application/json' });
        return stream.response;
      },
    });
    await rejectsChinese(resolveRelease(APP, { fetchImpl }), /响应内容超过 2 MiB 限制/);
    assert.equal(calls.length, 1);
  }
  {
    const { calls, fetchImpl } = mockFetch({
      github: () => new Response('{}', {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': String(MAX_BYTES + 1) },
      }),
    });
    await rejectsChinese(resolveRelease(APP, { fetchImpl }), /响应内容超过 2 MiB 限制/);
    assert.equal(calls.length, 1);
  }
});

test('resolveRelease: 每个请求独立限时 8 秒，超时会中止请求', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let seenSignal = null;
  const { calls, fetchImpl } = mockFetch({
    github: (_url, init) => {
      seenSignal = init.signal;
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    },
  });

  let settled = false;
  const pending = resolveRelease(APP, { fetchImpl });
  pending.then(() => { settled = true; }, () => { settled = true; });
  await Promise.resolve();
  assert.ok(seenSignal);

  t.mock.timers.tick(7_999);
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(seenSignal.aborted, false);

  t.mock.timers.tick(1);
  const error = await rejectsChinese(pending, /请求超时/);
  assert.equal(seenSignal.aborted, true);
  assert.equal(calls.length, 1);
  assertNoToken(error);
});

test('resolveRelease: GHCR 令牌失败时不请求清单且不泄漏凭据', async () => {
  const runTokenCase = async (tokenHandler, pattern, forbidden = []) => {
    const { calls, fetchImpl } = mockFetch({
      github: () => jsonResponse(releaseJson()),
      token: tokenHandler,
    });
    const error = await rejectsChinese(resolveRelease(APP, { fetchImpl }), pattern);
    assert.equal(calls.length, 2);
    assert.equal(calls.some((call) => call.url.startsWith(MANIFEST_PREFIX)), false);
    assertNoToken(error);
    for (const text of forbidden) assert.ok(!error.message.includes(text));
    return { error, calls };
  };

  await runTokenCase(
    () => jsonResponse({ error: 'ghcr-secret-body' }, { status: 401 }),
    /GHCR 访问令牌请求失败（HTTP 401）/,
    ['ghcr-secret-body'],
  );
  await runTokenCase(
    () => { throw new Error(`Authorization: Bearer ${TOKEN}`); },
    /GHCR 访问令牌请求失败/,
  );
  await runTokenCase(
    () => jsonResponse(`{"token":"${TOKEN}"`),
    /GHCR 访问令牌无效/,
  );
  await runTokenCase(() => jsonResponse('[]'), /GHCR 访问令牌无效/);
  await runTokenCase(() => jsonResponse('not json'), /GHCR 访问令牌无效/);

  const badTokenBodies = [
    {},
    { token: '' },
    { token: 123 },
    { access_token: TOKEN },
    { token: 'abc def' },
    { token: 'abc\r\nX-Evil: 1' },
  ];
  for (const body of badTokenBodies) {
    await runTokenCase(() => jsonResponse(body), /GHCR 访问令牌无效/);
  }

  let stream = null;
  const { calls, fetchImpl } = mockFetch({
    github: () => jsonResponse(releaseJson()),
    token: () => {
      stream = oversizedStreamResponse({ 'content-type': 'application/json' });
      return stream.response;
    },
  });
  const error = await rejectsChinese(resolveRelease(APP, { fetchImpl }), /响应内容超过 2 MiB 限制/);
  assert.equal(calls.length, 2);
  assertNoToken(error);
});

test('resolveRelease: 镜像清单摘要、类型、JSON 与架构校验失败时拒绝且不泄漏凭据', async () => {
  const withManifest = (handler) => mockFetch({
    github: () => jsonResponse(releaseJson()),
    token: () => jsonResponse({ token: TOKEN }),
    manifest: handler,
  });
  const manifestResponse = (raw, { digest = digestOf(Buffer.from(raw)), mediaType = OCI_INDEX } = {}) => rawResponse(
    Buffer.from(raw),
    { headers: { 'content-type': mediaType, 'docker-content-digest': digest } },
  );

  {
    const raw = indexRaw();
    const { calls, fetchImpl } = withManifest(() => manifestResponse(raw, { digest: `sha256:${'0'.repeat(64)}` }));
    const error = await rejectsChinese(resolveRelease(APP, { fetchImpl }), /镜像清单摘要校验失败/);
    assert.equal(calls.length, 3);
    assertNoToken(error);
  }
  {
    const raw = indexRaw();
    const { calls, fetchImpl } = withManifest(() => rawResponse(Buffer.from(raw), {
      headers: { 'content-type': OCI_INDEX },
    }));
    const error = await rejectsChinese(resolveRelease(APP, { fetchImpl }), /镜像清单摘要校验失败/);
    assert.equal(calls.length, 3);
    assertNoToken(error);
  }
  {
    const raw = indexRaw();
    const uppercaseDigest = `sha256:${digestOf(Buffer.from(raw)).slice(7).toUpperCase()}`;
    const { calls, fetchImpl } = withManifest(() => manifestResponse(raw, { digest: uppercaseDigest }));
    await rejectsChinese(resolveRelease(APP, { fetchImpl }), /镜像清单摘要校验失败/);
    assert.equal(calls.length, 3);
  }
  {
    const raw = '{"mediaType":"application/vnd.oci.image.index.v1+json"';
    const { calls, fetchImpl } = withManifest(() => manifestResponse(raw));
    const error = await rejectsChinese(resolveRelease(APP, { fetchImpl }), /镜像清单格式无效/);
    assert.equal(calls.length, 3);
    assertNoToken(error);
  }
  {
    const raw = '[]';
    const { calls, fetchImpl } = withManifest(() => manifestResponse(raw));
    await rejectsChinese(resolveRelease(APP, { fetchImpl }), /镜像清单格式无效/);
    assert.equal(calls.length, 3);
  }
  {
    const raw = indexRaw({ mediaType: 'application/vnd.oci.image.manifest.v1+json' });
    const { calls, fetchImpl } = withManifest(() => manifestResponse(raw, {
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
    }));
    await rejectsChinese(resolveRelease(APP, { fetchImpl }), /镜像清单类型不受支持/);
    assert.equal(calls.length, 3);
  }
  {
    const raw = JSON.stringify({ schemaVersion: 2, mediaType: OCI_INDEX, manifests: {} });
    const { calls, fetchImpl } = withManifest(() => manifestResponse(raw));
    await rejectsChinese(resolveRelease(APP, { fetchImpl }), /镜像清单格式无效/);
    assert.equal(calls.length, 3);
  }
  {
    const raw = indexRaw({
      manifests: [
        { platform: { os: 'linux', architecture: 'arm', variant: 'v7' } },
        { platform: { os: 'linux', architecture: '386' } },
        { platform: { os: 'darwin', architecture: 'amd64' } },
        { platform: { os: 'windows', architecture: 'arm64' } },
        { platform: { os: 'linux' } },
        {},
      ],
    });
    const { calls, fetchImpl } = withManifest(() => manifestResponse(raw));
    await rejectsChinese(resolveRelease(APP, { fetchImpl }), /缺少受支持的 Linux 架构/);
    assert.equal(calls.length, 3);
  }
  {
    const raw = indexRaw({ manifests: [] });
    const { calls, fetchImpl } = withManifest(() => manifestResponse(raw));
    await rejectsChinese(resolveRelease(APP, { fetchImpl }), /缺少受支持的 Linux 架构/);
    assert.equal(calls.length, 3);
  }
  {
    const { calls, fetchImpl } = withManifest(() => jsonResponse({ message: TOKEN }, { status: 500 }));
    const error = await rejectsChinese(resolveRelease(APP, { fetchImpl }), /镜像清单请求失败（HTTP 500）/);
    assert.equal(calls.length, 3);
    assertNoToken(error);
  }
  {
    let sawRedirect = null;
    let sawAuthorization = null;
    const { calls, fetchImpl } = withManifest((_url, init) => {
      sawRedirect = init.redirect;
      sawAuthorization = new Headers(init.headers).get('authorization');
      throw new Error(`Bearer ${TOKEN}`);
    });
    const error = await rejectsChinese(resolveRelease(APP, { fetchImpl }), /镜像清单请求失败/);
    assert.equal(calls.length, 3);
    assert.equal(sawRedirect, 'error');
    assert.equal(sawAuthorization, `Bearer ${TOKEN}`);
    assertNoToken(error);
  }
  {
    let stream = null;
    const { calls, fetchImpl } = withManifest(() => {
      stream = oversizedStreamResponse({ 'content-type': OCI_INDEX });
      return stream.response;
    });
    const error = await rejectsChinese(resolveRelease(APP, { fetchImpl }), /响应内容超过 2 MiB 限制/);
    assert.equal(calls.length, 3);
    assertNoToken(error);
  }
});
