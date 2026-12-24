#!/usr/bin/env bash
# LitePanel 升级 / 回退：离线包 + 清单 SHA-256 + 签名验证 → 解压到 .next → 数据快照 → 切换 → 健康检查；失败自动切回旧版并恢复数据快照。
# 用法：
#   sudo bash scripts/upgrade.sh --package /path/litepanel-3.0.0-rc.2.tar.gz --pubkey /path/release-pub.pem [--version 3.0.0-rc.2] [--node /usr/bin/node]
#   sudo bash scripts/upgrade.sh --rollback [--keep-data]
# 不修改 /etc/litepanel/litepanel.env；失败保留 /opt/litepanel.failed-* 便于排查。
set -euo pipefail

APP_DIR="/opt/litepanel"
NEXT_DIR="${APP_DIR}.next"
PREV_DIR="${APP_DIR}.previous"
DATA_DIR="/var/lib/litepanel"
CONF_DIR="/etc/litepanel"
ENV_FILE="${CONF_DIR}/litepanel.env"
SERVICE_NAME="litepanel.service"
UNIT_FILE="/etc/systemd/system/${SERVICE_NAME}"
SERVICE_USER="litepanel"
SNAP_ROOT="/var/lib/litepanel-upgrade-snapshots"
LOCK_FILE="/run/litepanel-upgrade.lock"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VERIFY_SCRIPT="${SCRIPT_DIR}/verify-release.mjs"

PACKAGE=""
VERSION=""
PUBKEY="${PANEL_RELEASE_PUBKEY:-}"
SIGNATURE=""
NODE_BIN="${NODE_BIN:-}"
ROLLBACK=0
KEEP_DATA=0
WORK=""

die() { echo "错误：$*" >&2; exit 1; }
log() { echo "[upgrade] $*"; }
usage() {
  sed -n '2,7p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --package) [ $# -ge 2 ] || die "--package 缺少路径"; PACKAGE="$2"; shift 2;;
    --version) [ $# -ge 2 ] || die "--version 缺少版本号"; VERSION="$2"; shift 2;;
    --pubkey) [ $# -ge 2 ] || die "--pubkey 缺少公钥路径"; PUBKEY="$2"; shift 2;;
    --signature) [ $# -ge 2 ] || die "--signature 缺少签名文件"; SIGNATURE="$2"; shift 2;;
    --node) [ $# -ge 2 ] || die "--node 缺少路径"; NODE_BIN="$2"; shift 2;;
    --rollback) ROLLBACK=1; shift;;
    --keep-data) KEEP_DATA=1; shift;;
    -h|--help) usage 0;;
    *) die "未知参数：$1（使用 --help 查看用法）";;
  esac
done

if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  die "请使用 root 运行（例如 sudo bash scripts/upgrade.sh ...）。"
fi
command -v systemctl >/dev/null 2>&1 || die "未找到 systemctl，本脚本只适用于 systemd 系统。"
command -v sha256sum >/dev/null 2>&1 || die "未找到 sha256sum（请安装 coreutils）。"
command -v tar >/dev/null 2>&1 || die "未找到 tar。"

if [[ -z $NODE_BIN && -x /opt/litepanel-runtime/node-v24.24.0/bin/node ]]; then NODE_BIN=/opt/litepanel-runtime/node-v24.24.0/bin/node; fi
if [ -z "${NODE_BIN}" ]; then NODE_BIN="$(command -v node || true)"; fi
[ -n "${NODE_BIN}" ] && [ -x "${NODE_BIN}" ] || die "未找到 Node.js 22+（可用 --node 或 NODE_BIN 指定）。"
NODE_MAJOR="$("${NODE_BIN}" -p "Number(process.versions.node.split('.')[0])")"
[ "${NODE_MAJOR}" -ge 22 ] || die "需要 Node.js 22 或更高版本，当前为 $("${NODE_BIN}" -v)。"
[ -f "${ENV_FILE}" ] || die "未找到 ${ENV_FILE}，请先运行 scripts/install.sh。"
[ -f "${VERIFY_SCRIPT}" ] || die "缺少可信的发布包校验脚本：${VERIFY_SCRIPT}"

if command -v flock >/dev/null 2>&1; then
  exec 9>"${LOCK_FILE}"
  flock -n 9 || die "已有另一个升级/回退进程正在运行。"
fi

PORT="$(sed -n 's/^PANEL_PORT=\([0-9][0-9]*\).*/\1/p' "${ENV_FILE}" | tail -n1)"
PORT="${PORT:-8765}"
TOKEN_FILE="$(sed -n 's/^PANEL_TOKEN_FILE=//p' "${ENV_FILE}" | tail -n1)"
TOKEN_FILE="${TOKEN_FILE%\"}"; TOKEN_FILE="${TOKEN_FILE#\"}"
TOKEN_FILE="${TOKEN_FILE:-${DATA_DIR}/token}"

cleanup() { if [ -n "${WORK}" ] && [ -d "${WORK}" ]; then rm -rf "${WORK}"; fi; }
trap cleanup EXIT

health_check() {
  local want="${1:-}"
  systemctl is-active --quiet "${SERVICE_NAME}" || return 1
  HEALTH_PORT="${PORT}" HEALTH_TOKEN_FILE="${TOKEN_FILE}" HEALTH_VERSION="${want}" "${NODE_BIN}" --input-type=commonjs - <<'NODE'
const fs = require('fs');
const base = 'http://127.0.0.1:'+process.env.HEALTH_PORT;
const want = process.env.HEALTH_VERSION || '';
const timer = setTimeout(() => process.exit(1), 4000);
fetch(base+'/healthz',{redirect:'error'}).then(async res=>{
  if(res.status!==404) return res;
  // Older versions only provide authenticated metadata.
  const token = fs.readFileSync(process.env.HEALTH_TOKEN_FILE,'utf8').trim();
  return fetch(base+'/api/meta',{redirect:'error',headers:{Authorization:'Bearer '+token}});
})
  .then(async (response) => {
    if (response.status !== 200) process.exit(1);
    const data = await response.json();
    if (!data || typeof data.version !== 'string' || !data.version) process.exit(1);
    if (want && data.version !== want) process.exit(1);
    clearTimeout(timer);
    process.exit(0);
  })
  .catch(() => process.exit(1));
NODE
}

wait_health() {
  local want="${1:-}"
  local i
  for i in $(seq 1 30); do
    if health_check "${want}"; then return 0; fi
    sleep 1
  done
  return 1
}

snapshot_data() {
  local label="$1"
  local parent base file
  parent="$(dirname "${DATA_DIR}")"
  base="$(basename "${DATA_DIR}")"
  install -d -m 0700 "${SNAP_ROOT}"
  file="${SNAP_ROOT}/${label}-$(date -u +%Y%m%dT%H%M%SZ)-$$.tar.gz"
  tar -C "${parent}" -czf "${file}" "${base}"
  chmod 0600 "${file}"
  printf '%s\n' "${file}"
}

latest_snapshot() {
  ls -1t "${SNAP_ROOT}"/pre-upgrade-*.tar.gz 2>/dev/null | head -n1 || true
}

# 恢复数据快照：先解到临时目录，成功后再替换，失败保留当前数据目录不动。
restore_data() {
  local snap="$1"
  [ -f "${snap}" ] || { echo "警告：数据快照不存在，跳过数据恢复：${snap}" >&2; return 1; }
  local parent base tmp old
  parent="$(dirname "${DATA_DIR}")"
  base="$(basename "${DATA_DIR}")"
  tmp="$(mktemp -d "${parent}/.litepanel-restore.XXXXXX")"
  old="${DATA_DIR}.replace-$$"
  if ! tar -xzf "${snap}" -C "${tmp}" || [ ! -d "${tmp}/${base}" ]; then
    rm -rf "${tmp}"
    echo "警告：数据快照解压失败，保留当前数据目录。" >&2
    return 1
  fi
  rm -rf "${old}"
  if [ -d "${DATA_DIR}" ]; then mv "${DATA_DIR}" "${old}"; fi
  if ! mv "${tmp}/${base}" "${DATA_DIR}"; then
    if [ -d "${old}" ]; then mv "${old}" "${DATA_DIR}"; fi
    rm -rf "${tmp}"
    echo "警告：替换数据目录失败，已恢复原数据目录。" >&2
    return 1
  fi
  rm -rf "${tmp}" "${old}"
  chown -R "${SERVICE_USER}:${SERVICE_USER}" "${DATA_DIR}"
  return 0
}

apply_unit_from() {
  local src="$1"
  if [ -f "${src}/scripts/litepanel.service" ]; then
    sed "s#/usr/bin/node#${NODE_BIN}#" "${src}/scripts/litepanel.service" > "${UNIT_FILE}"
    chown root:root "${UNIT_FILE}"
    chmod 0644 "${UNIT_FILE}"
  fi
}

# ---------------- 一键回退到上一版本 ----------------
if [ "${ROLLBACK}" -eq 1 ]; then
  [ -d "${PREV_DIR}" ] || die "没有可回退的上一版本（${PREV_DIR} 不存在）。"
  [ -d "${APP_DIR}" ] || die "当前程序目录 ${APP_DIR} 不存在，状态异常。"
  log "[1/4] 保存当前状态（程序目录改名保留，数据创建回退前快照）"
  PRE_SNAP="$(snapshot_data pre-rollback)"
  OLD_SNAP="$(latest_snapshot)"
  STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
  MOVED="${APP_DIR}.rollback-${STAMP}"
  WORK="$(mktemp -d "${TMPDIR:-/tmp}/litepanel-rollback.XXXXXX")"
  if [ -f "${UNIT_FILE}" ]; then cp "${UNIT_FILE}" "${WORK}/unit.bak"; fi

  log "[2/4] 切回上一版本并恢复数据快照"
  mv "${APP_DIR}" "${MOVED}"
  if ! mv "${PREV_DIR}" "${APP_DIR}"; then mv "${MOVED}" "${APP_DIR}"; die "切换程序目录失败，已保持原状。"; fi
  if [ "${KEEP_DATA}" -eq 0 ] && [ -n "${OLD_SNAP}" ]; then
    if ! restore_data "${OLD_SNAP}"; then
      echo "警告：数据快照恢复失败，继续以当前数据启动旧版本。" >&2
    fi
  fi
  if [ -f "${WORK}/unit.bak" ]; then cp "${WORK}/unit.bak" "${UNIT_FILE}"; fi
  systemctl daemon-reload
  systemctl restart "${SERVICE_NAME}" >/dev/null 2>&1 || true

  log "[3/4] 等待健康检查"
  if wait_health ""; then
    log "[4/4] 已回退到上一版本。当前程序保留在 ${MOVED}；回退前的数据快照：${PRE_SNAP}；使用的升级前数据快照：${OLD_SNAP:-（无）}"
    exit 0
  fi
  echo "错误：回退后健康检查失败，正在恢复回退前状态..." >&2
  systemctl stop "${SERVICE_NAME}" >/dev/null 2>&1 || true
  BROKEN="${APP_DIR}.rollback-failed-${STAMP}"
  mv "${APP_DIR}" "${BROKEN}"
  mv "${MOVED}" "${APP_DIR}"
  restore_data "${PRE_SNAP}" || true
  if [ -f "${WORK}/unit.bak" ]; then cp "${WORK}/unit.bak" "${UNIT_FILE}"; fi
  systemctl daemon-reload
  systemctl restart "${SERVICE_NAME}" >/dev/null 2>&1 || true
  if wait_health ""; then
    die "回退失败，已恢复到回退前版本；失败目录保留在 ${BROKEN}，请检查日志。"
  fi
  die "回退失败且自动恢复未通过健康检查，请人工检查 systemd 日志与目录 ${APP_DIR} / ${BROKEN}。"
fi

# ---------------- 升级 ----------------
[ -n "${PACKAGE}" ] || die "缺少 --package <tar.gz|目录>。"
[ -e "${PACKAGE}" ] || die "发布包不存在：${PACKAGE}"
[ -d "${APP_DIR}" ] || die "当前未安装 LitePanel（${APP_DIR} 不存在）；首次安装请使用 scripts/install.sh。"
[ -d "${DATA_DIR}" ] || die "数据目录 ${DATA_DIR} 不存在，状态异常。"
[ -n "${PUBKEY}" ] || die "必须提供 --pubkey 或 PANEL_RELEASE_PUBKEY 验证发布包签名。"
[ -f "${PUBKEY}" ] || die "公钥文件不存在：${PUBKEY}"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/litepanel-upgrade.XXXXXX")"
log "[1/6] 解包到隔离临时目录并验证路径安全"
if [ -d "${PACKAGE}" ]; then
  PKG_ROOT="${PACKAGE}"
  [ -z "${SIGNATURE}" ] && SIGNATURE="${PKG_ROOT}/release.json.sig"
else
  PKG_ROOT="${WORK}/pkg"
  mkdir -p "${PKG_ROOT}"
  if ! tar -tzf "${PACKAGE}" | awk 'BEGIN{bad=0} { if ($0 ~ /^\// || $0 == ".." || $0 ~ /^\.\.\// || $0 ~ /\/\.\.\// || $0 ~ /\/\.\.$/) bad=1 } END{exit bad?1:0}'; then
    die "发布包包含绝对路径或 ..，已拒绝。"
  fi
  if ! tar -tvzf "${PACKAGE}" | awk 'BEGIN{bad=0} $1 !~ /^[-d]/ {bad=1} END{exit bad?1:0}'; then
    die "发布包包含符号链接、硬链接或特殊文件，已拒绝。"
  fi
  tar -xzf "${PACKAGE}" -C "${PKG_ROOT}"
  [ -z "${SIGNATURE}" ] && SIGNATURE="${PACKAGE}.sig"
fi
[ -d "${PKG_ROOT}" ] || die "发布包目录无效。"

log "[2/6] 校验 release.json、逐文件 SHA-256 与数字签名"
VERIFY_ARGS=(--dir "${PKG_ROOT}" --pubkey "${PUBKEY}")
if [ -n "${SIGNATURE}" ]; then VERIFY_ARGS+=(--signature "${SIGNATURE}"); fi
if [ -n "${VERSION}" ]; then VERIFY_ARGS+=(--version "${VERSION}"); fi
"${NODE_BIN}" "${VERIFY_SCRIPT}" "${VERIFY_ARGS[@]}" >/dev/null
[ -f "${PKG_ROOT}/server.mjs" ] && [ -d "${PKG_ROOT}/src" ] || die "发布包缺少 server.mjs 或 src/。"
PKG_VERSION="$("${NODE_BIN}" -e 'const fs=require("fs");process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version))' "${PKG_ROOT}/release.json")"
log "      签名与完整性校验通过：版本 ${PKG_VERSION}"

log "[3/6] 迁移前创建数据快照与 unit 备份"
if [ -f "${UNIT_FILE}" ]; then cp "${UNIT_FILE}" "${WORK}/unit.bak"; fi
SNAP_FILE="$(snapshot_data pre-upgrade)"
log "      数据快照：${SNAP_FILE}"

log "[4/6] 安装到隔离目录 ${NEXT_DIR}（不触碰 /etc/litepanel/litepanel.env）"
rm -rf "${NEXT_DIR}"
mkdir -p "${NEXT_DIR}"
cp -a "${PKG_ROOT}/." "${NEXT_DIR}/"
rm -f "${NEXT_DIR}/release.json.sig"
chown -R root:root "${NEXT_DIR}"
chmod -R go-w "${NEXT_DIR}"
chmod 0755 "${NEXT_DIR}" "${NEXT_DIR}/src" "${NEXT_DIR}/scripts"
install -d -m 0750 -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${DATA_DIR}" "${DATA_DIR}/files" "${DATA_DIR}/backups" "${DATA_DIR}/caddy"

log "[5/6] 切换程序目录并重启服务"
rm -rf "${PREV_DIR}"
if ! mv "${APP_DIR}" "${PREV_DIR}"; then
  rm -rf "${NEXT_DIR}"
  die "无法将当前程序移动到 ${PREV_DIR}，升级已取消。"
fi
if ! mv "${NEXT_DIR}" "${APP_DIR}"; then
  mv "${PREV_DIR}" "${APP_DIR}"
  die "无法启用新版本目录，已恢复旧版本。"
fi
apply_unit_from "${APP_DIR}"
systemctl daemon-reload
systemctl restart "${SERVICE_NAME}" >/dev/null 2>&1 || true

log "[6/6] 健康检查（/healthz、端口 ${PORT} 与版本 ${PKG_VERSION}）"
if wait_health "${PKG_VERSION}"; then
  if [[ -x "$APP_DIR/scripts/lp.sh" && -z "${LP_BOOTSTRAP:-}" ]]; then /bin/bash "$APP_DIR/scripts/lp.sh" register; fi
  log "升级成功：${PKG_VERSION}（上一版本保留在 ${PREV_DIR}；数据快照 ${SNAP_FILE}）"
  log "如需回退：sudo bash ${APP_DIR}/scripts/upgrade.sh --rollback"
  exit 0
fi

echo "错误：新版本健康检查失败，正在自动回退到上一版本并恢复数据快照..." >&2
systemctl stop "${SERVICE_NAME}" >/dev/null 2>&1 || true
FAILED_DIR="${APP_DIR}.failed-$(date -u +%Y%m%dT%H%M%SZ)"
if mv "${APP_DIR}" "${FAILED_DIR}" && mv "${PREV_DIR}" "${APP_DIR}"; then
  if [ -f "${WORK}/unit.bak" ]; then cp "${WORK}/unit.bak" "${UNIT_FILE}"; fi
  systemctl daemon-reload
  restore_data "${SNAP_FILE}" || true
  systemctl restart "${SERVICE_NAME}" >/dev/null 2>&1 || true
  if wait_health ""; then
    die "新版本健康检查失败；已自动回退旧版本并恢复数据快照（${SNAP_FILE}）。失败版本保留在 ${FAILED_DIR}，未改动 ${ENV_FILE}。"
  fi
  die "新版本失败且自动回退后健康检查仍未通过；失败版本在 ${FAILED_DIR}，数据快照 ${SNAP_FILE}，请人工排查。"
fi
die "新版本失败且自动切回目录失败；请人工检查 ${APP_DIR}、${PREV_DIR}、${FAILED_DIR:-（未生成）} 与数据快照 ${SNAP_FILE}。"
