#!/usr/bin/env bash
# LitePanel 离线发布包构建：生成 release.json 文件清单与 SHA-256、签名、tar.gz 与外部 .sig/.sha256。
# 用法：PANEL_SIGNING_KEY=/path/private.pem bash scripts/release.sh
# 私钥只在本机使用，不会复制进发布包或 dist 目录。
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
DIST_DIR="${PANEL_DIST_DIR:-${SRC_DIR}/dist}"
SIGNING_KEY="${PANEL_SIGNING_KEY:-}"

if [ -z "${NODE_BIN}" ] || [ ! -x "${NODE_BIN}" ]; then
  echo "错误：未找到 node，可通过 NODE_BIN 指定 Node.js 22+ 路径。" >&2
  exit 1
fi
if [ -z "${SIGNING_KEY}" ] || [ ! -f "${SIGNING_KEY}" ]; then
  echo "错误：必须通过 PANEL_SIGNING_KEY 指定发布签名私钥 PEM 文件。" >&2
  exit 1
fi
for required in package.json server.mjs index.html app.js styles.css README.md src/helper-client.mjs src/shop.mjs src/shop-lock.mjs src/shop-catalog.mjs src/shop-releases.mjs scripts/shop-worker.mjs scripts/litepanel-shop.service scripts/verify-release.mjs scripts/sign-release.mjs scripts/upgrade.sh scripts/litepanel.service scripts/litepanel-helper.mjs scripts/litepanel-helper.service scripts/litepanel-helper.settings.example scripts/litepanel-helper.polkit.rules.example; do
  if [ ! -e "${SRC_DIR}/${required}" ]; then
    echo "错误：发布源缺少 ${required}" >&2
    exit 1
  fi
done

VERSION="$("${NODE_BIN}" -p "JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')).version" "${SRC_DIR}/package.json")"
if [ "${VERSION}" != "3.1.0-rc.1" ]; then
  echo "提示：当前包版本为 ${VERSION}（预期 3.1.0-rc.1）"
fi

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/litepanel-release.XXXXXX")"
trap 'rm -rf "${STAGE}"' EXIT
mkdir -p "${STAGE}/src" "${STAGE}/scripts" "${DIST_DIR}"

for file in package.json server.mjs index.html app.js styles.css README.md CHANGELOG.md; do
  install -m 0644 "${SRC_DIR}/${file}" "${STAGE}/${file}"
done
cp -a "${SRC_DIR}/src/." "${STAGE}/src/"
for file in "${SRC_DIR}"/scripts/*.sh "${SRC_DIR}"/scripts/*.mjs "${SRC_DIR}"/scripts/*.service "${SRC_DIR}"/scripts/*.example; do
  [ -f "${file}" ] || continue
  install -m 0755 "${file}" "${STAGE}/scripts/$(basename "${file}")"
done

echo "[1/4] 生成 release.json 文件清单与逐文件 SHA-256（版本 ${VERSION}）"
"${NODE_BIN}" - "${STAGE}" "${VERSION}" <<'NODE'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const stage = process.argv[2];
const version = process.argv[3];
const files = [];
function walk(rel) {
  const abs = rel ? path.join(stage, ...rel.split('/')) : stage;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error(`发布源不允许符号链接：${child}`);
    if (entry.isDirectory()) walk(child);
    else if (entry.isFile()) {
      if (child === 'release.json' || child === 'release.json.sig') continue;
      const data = fs.readFileSync(path.join(stage, ...child.split('/')));
      files.push({ path: child, size: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') });
    } else throw new Error(`发布源包含特殊文件：${child}`);
  }
}
walk('');
if (!files.length) throw new Error('发布源为空');
const manifest = { format: 1, name: 'litepanel', version, files };
fs.writeFileSync(path.join(stage, 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
console.log(`      已登记 ${files.length} 个文件`);
NODE

echo "[2/4] 使用 Ed25519/RSA 私钥签名 release.json"
SIG_TMP="${STAGE}/release.json.sig"
"${NODE_BIN}" "${SRC_DIR}/scripts/sign-release.mjs" --key "${SIGNING_KEY}" --in "${STAGE}/release.json" --out "${SIG_TMP}"
BASE="litepanel-${VERSION}"
PKG="${DIST_DIR}/${BASE}.tar.gz"
cp "${STAGE}/release.json" "${DIST_DIR}/${BASE}.release.json"
cp "${SIG_TMP}" "${DIST_DIR}/${BASE}.tar.gz.sig"
rm -f "${SIG_TMP}"

echo "[3/4] 打包 ${PKG}"
tar --sort=name --mtime='UTC 2020-01-01' --owner=0 --group=0 --numeric-owner -C "${STAGE}" -czf "${PKG}" .

echo "[4/4] 生成发布包 SHA-256 与本地自检"
(
  cd "${DIST_DIR}"
  sha256sum "$(basename "${PKG}")" > "$(basename "${PKG}").sha256"
)
echo "      发布物：${PKG}"
echo "      签名：${PKG}.sig（校验公钥由接收方独立保管）"
echo "      校验和：${PKG}.sha256"
echo "      说明：签名私钥未写入 dist；请分别保管公钥，升级时使用 upgrade.sh --pubkey 指定。"
