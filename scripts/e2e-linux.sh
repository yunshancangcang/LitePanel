#!/usr/bin/env bash
# LitePanel 真实 Linux 隔离验收（一次性 systemd 容器；不触碰生产机）。
# 需人工在装有 Docker 的 Linux 主机上显式运行：PANEL_E2E_CONFIRM=1 bash scripts/e2e-linux.sh [debian12|ubuntu2404|all]
# 需要可拉取基础镜像与联网安装 Node.js 22/caddy/sqlite3；日志保存在 artifacts/e2e/。本脚本不会由测试自动执行。
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ARTIFACT_DIR="${PANEL_E2E_ARTIFACT_DIR:-${SRC_DIR}/artifacts/e2e}"
TARGET="${1:-all}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

die() { echo "错误：$*" >&2; exit 1; }
[ "${PANEL_E2E_CONFIRM:-}" = "1" ] || die "未设置 PANEL_E2E_CONFIRM=1；为防止误触生产机，已拒绝运行。"
command -v docker >/dev/null 2>&1 || die "未找到 docker。"
docker info >/dev/null 2>&1 || die "Docker 守护进程不可用。"
case "${TARGET}" in
  debian12|ubuntu2404|all) ;;
  *) die "用法：PANEL_E2E_CONFIRM=1 bash scripts/e2e-linux.sh [debian12|ubuntu2404|all]";;
esac
mkdir -p "${ARTIFACT_DIR}"

IMAGE_DEBIAN="${E2E_IMAGE_DEBIAN:-jrei/systemd-debian:12}"
IMAGE_UBUNTU="${E2E_IMAGE_UBUNTU:-jrei/systemd-ubuntu:24.04}"

run_one() {
  local label="$1" image="$2"
  local log="${ARTIFACT_DIR}/${label}-${STAMP}.log"
  local name="litepanel-e2e-${label}-$$"
  echo "=== 隔离验收 ${label}（${image}），日志：${log} ==="
  local rc=0
  docker run --rm --name "${name}" --hostname "${name}" \
    --privileged --tmpfs /run --tmpfs /run/lock --tmpfs /tmp \
    -v /sys/fs/cgroup:/sys/fs/cgroup:ro \
    -v "${SRC_DIR}:/src:ro" \
    -e "DEBIAN_FRONTEND=noninteractive" \
    "${image}" /bin/bash -c '
set -euo pipefail
trap "rc=\$?; echo INNER_EXIT=\$rc; if [ \$rc -ne 0 ]; then journalctl -u litepanel --no-pager 2>/dev/null | tail -n 200 || true; fi; exit \$rc" EXIT

echo "[container] 安装 Node.js 22、caddy、sqlite3"
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg tar gzip coreutils openssl sqlite3 caddy >/dev/null
install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
apt-get update -qq
apt-get install -y -qq nodejs >/dev/null
node -e "if (Number(process.versions.node.split(\".\")[0]) < 22) process.exit(1)"
caddy version
sqlite3 --version

echo "[1/9] 从只读挂载源码安装到隔离容器"
cp -a /src /tmp/src
cd /tmp/src
bash scripts/install.sh
test "$(stat -c %a /var/lib/litepanel/token)" = "600"
systemctl is-active --quiet litepanel
TOKEN="$(cat /var/lib/litepanel/token)"
[ -n "${TOKEN}" ]
BASE="http://127.0.0.1:8765"
[ "$(curl -s -o /dev/null -w "%{http_code}" "${BASE}/api/meta")" = "401" ]
[ "$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer ${TOKEN}" "${BASE}/api/meta")" = "200" ]
# 只读模式拒绝写入
[ "$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" -d "{\"path\":\"e2e\"}" "${BASE}/api/files/mkdir")" = "403" ]
echo "hello-e2e" > /var/lib/litepanel/e2e-data-marker

echo "[2/9] 开启写操作并验证二次确认 + Caddy validate"
sed -i "s/^PANEL_ENABLE_WRITES=0/PANEL_ENABLE_WRITES=1/" /etc/litepanel/litepanel.env
systemctl restart litepanel
sleep 1
TOKEN="$(cat /var/lib/litepanel/token)"
node --input-type=module - "$BASE" "$TOKEN" <<"NODE"
const [base, token] = process.argv.slice(2);
const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
const issue = await fetch(`${base}/api/confirm`, { method: "POST", headers, body: JSON.stringify({ action: "caddy.apply", payload: { domain: "e2e.internal.test", port: 8080, tls: "internal" } }) });
if (issue.status !== 200) throw new Error(`confirm 失败：${issue.status}`);
const { token: confirm } = await issue.json();
const apply = await fetch(`${base}/api/caddy/apply`, { method: "POST", headers: { ...headers, "X-Panel-Confirm": confirm }, body: JSON.stringify({ domain: "e2e.internal.test", port: 8080, tls: "internal" }) });
if (apply.status !== 200) throw new Error(`caddy apply 失败：${apply.status} ${await apply.text()}`);
const created = await fetch(`${base}/api/files/mkdir`, { method: "POST", headers, body: JSON.stringify({ path: "no-confirm" }) });
if (created.status !== 403) throw new Error("未携带确认令牌的写操作应被拒绝");
NODE
caddy validate --config /var/lib/litepanel/caddy/Caddyfile --adapter caddyfile
# 注入无效站点后校验失败且被拒绝，不得留下坏配置
if printf "broken {" > /var/lib/litepanel/caddy/sites/broken.caddy; then
  if caddy validate --config /var/lib/litepanel/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
    echo "错误：故意破坏的 Caddy 配置竟然通过校验" >&2
    exit 1
  fi
  rm -f /var/lib/litepanel/caddy/sites/broken.caddy
fi
systemctl restart litepanel
sleep 1

echo "[3/9] 重复安装保留环境与数据"
cp /etc/litepanel/litepanel.env /tmp/env.before
bash scripts/install.sh
cmp -s /tmp/env.before /etc/litepanel/litepanel.env
grep -q "hello-e2e" /var/lib/litepanel/e2e-data-marker

echo "[4/9] 构造签名离线发布包"
openssl genpkey -algorithm ED25519 -out /tmp/release-key.pem >/dev/null 2>&1
openssl pkey -in /tmp/release-key.pem -pubout -out /tmp/release-pub.pem >/dev/null 2>&1
PANEL_SIGNING_KEY=/tmp/release-key.pem PANEL_DIST_DIR=/tmp/dist bash scripts/release.sh
PKG="$(ls -1 /tmp/dist/litepanel-*.tar.gz | head -n1)"
sha256sum -c "${PKG}.sha256"

echo "[5/9] 连续升级两次（幂等）"
bash /tmp/src/scripts/upgrade.sh --package "${PKG}" --pubkey /tmp/release-pub.pem --version 3.1.0-rc.1
bash /tmp/src/scripts/upgrade.sh --package "${PKG}" --pubkey /tmp/release-pub.pem --version 3.1.0-rc.1
test -d /opt/litepanel.previous
test -d /opt/litepanel && test -f /opt/litepanel/server.mjs
grep -q "hello-e2e" /var/lib/litepanel/e2e-data-marker
[ "$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $(cat /var/lib/litepanel/token)" "${BASE}/api/meta")" = "200" ]

echo "[6/9] 篡改发布包内文件必须被清单 SHA-256 校验拒绝，且不影响现网"
TAMPER_DIR="$(mktemp -d /tmp/litepanel-tamper.XXXXXX)"
tar -xzf "${PKG}" -C "${TAMPER_DIR}"
printf "\\n// tampered payload\\n" >> "${TAMPER_DIR}/server.mjs"
cp "${PKG}.sig" /tmp/tampered.tar.gz.sig
tar --sort=name --mtime="UTC 2020-01-01" --owner=0 --group=0 --numeric-owner -C "${TAMPER_DIR}" -czf /tmp/tampered.tar.gz .
rm -rf "${TAMPER_DIR}"
if bash /tmp/src/scripts/upgrade.sh --package /tmp/tampered.tar.gz --pubkey /tmp/release-pub.pem >/tmp/tampered-upgrade.out 2>&1; then
  echo "错误：篡改的发布包不应通过校验" >&2
  exit 1
fi
grep -q "SHA-256" /tmp/tampered-upgrade.out
systemctl is-active --quiet litepanel
if grep -q "tampered payload" /opt/litepanel/server.mjs; then
  echo "错误：被篡改的文件不应进入运行目录" >&2
  exit 1
fi

echo "[7/9] 故意注入启动失败的新版本：应自动切回旧版并保留数据"
BAD_SRC="$(mktemp -d /tmp/litepanel-bad.XXXXXX)"
mkdir -p "${BAD_SRC}" && tar -xzf "${PKG}" -C "${BAD_SRC}"
printf "process.exit(1);\n" > "${BAD_SRC}/server.mjs"
node - "${BAD_SRC}" <<"NODE"
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const root = process.argv[2];
const manifestPath = path.join(root, "release.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
for (const item of manifest.files) {
  const data = fs.readFileSync(path.join(root, ...item.path.split("/")));
  item.size = data.length;
  item.sha256 = crypto.createHash("sha256").update(data).digest("hex");
}
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
node /tmp/src/scripts/sign-release.mjs --key /tmp/release-key.pem --in "${BAD_SRC}/release.json" --out /tmp/bad.tar.gz.sig
tar --sort=name --mtime="UTC 2020-01-01" --owner=0 --group=0 --numeric-owner -C "${BAD_SRC}" -czf /tmp/bad.tar.gz .
if bash /tmp/src/scripts/upgrade.sh --package /tmp/bad.tar.gz --pubkey /tmp/release-pub.pem >/tmp/bad-upgrade.out 2>&1; then
  echo "错误：启动失败的新版本不应升级成功" >&2
  exit 1
fi
cat /tmp/bad-upgrade.out
systemctl is-active --quiet litepanel
[ "$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $(cat /var/lib/litepanel/token)" "${BASE}/api/meta")" = "200" ]
grep -q "hello-e2e" /var/lib/litepanel/e2e-data-marker
ls -d /opt/litepanel.failed-* >/dev/null

echo "[8/9] 一键回退到上一版本"
bash /tmp/src/scripts/upgrade.sh --rollback --keep-data
systemctl is-active --quiet litepanel
[ "$(curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $(cat /var/lib/litepanel/token)" "${BASE}/api/meta")" = "200" ]
grep -q "hello-e2e" /var/lib/litepanel/e2e-data-marker

echo "[9/9] 卸载默认保留数据、--purge 清理"
bash /tmp/src/scripts/uninstall.sh
[ ! -e /opt/litepanel ]
grep -q "hello-e2e" /var/lib/litepanel/e2e-data-marker
bash /tmp/src/scripts/uninstall.sh --purge
[ ! -e /var/lib/litepanel ]
echo "E2E_RESULT=PASS"
' 2>&1 | tee "${log}" || rc=$?
  if [ "${rc}" -ne 0 ] || ! grep -q "E2E_RESULT=PASS" "${log}"; then
    echo "=== ${label} 验收失败（退出码 ${rc}），日志：${log} ===" >&2
    return 1
  fi
  echo "=== ${label} 验收通过 ==="
}

status=0
if [ "${TARGET}" = "debian12" ] || [ "${TARGET}" = "all" ]; then run_one debian12 "${IMAGE_DEBIAN}" || status=1; fi
if [ "${TARGET}" = "ubuntu2404" ] || [ "${TARGET}" = "all" ]; then run_one ubuntu2404 "${IMAGE_UBUNTU}" || status=1; fi
exit "${status}"
