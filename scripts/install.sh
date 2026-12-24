#!/usr/bin/env bash
# LitePanel 安装脚本：仅支持带 systemd 的 Linux；请以 root（sudo bash scripts/install.sh）运行。
set -euo pipefail

APP_DIR="/opt/litepanel"
DATA_DIR="/var/lib/litepanel"
CONF_DIR="/etc/litepanel"
ENV_FILE="${CONF_DIR}/litepanel.env"
SERVICE_NAME="litepanel.service"
UNIT_FILE="/etc/systemd/system/${SERVICE_NAME}"
SERVICE_USER="litepanel"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "错误：请使用 root 运行（例如 sudo bash scripts/install.sh）。" >&2
  exit 1
fi

if ! command -v systemctl >/dev/null 2>&1; then
  echo "错误：未找到 systemctl，本脚本只适用于 systemd 系统。" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "错误：未找到 node，请先安装 Node.js 22 或更高版本。" >&2
  exit 1
fi
NODE_BIN="$(command -v node)"
NODE_MAJOR="$(node -p "Number(process.versions.node.split('.')[0])")"
if [ "${NODE_MAJOR}" -lt 22 ]; then
  echo "错误：需要 Node.js 22 或更高版本，当前为 $(node -v)（${NODE_BIN}）。" >&2
  exit 1
fi

for required in server.mjs package.json index.html app.js styles.css src/app.mjs src/helper-client.mjs src/shop.mjs src/shop-lock.mjs src/shop-catalog.mjs src/shop-releases.mjs scripts/shop-worker.mjs scripts/litepanel-shop.service scripts/litepanel.service scripts/litepanel-helper.mjs scripts/litepanel-helper.service scripts/litepanel-helper.settings.example scripts/litepanel-helper.polkit.rules.example; do
  if [ ! -e "${SRC_DIR}/${required}" ]; then
    echo "错误：源码目录缺少 ${required}（${SRC_DIR}）。" >&2
    exit 1
  fi
done

echo "[1/5] 创建专用系统用户 ${SERVICE_USER}（禁止登录）"
if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  NOLOGIN="$(command -v nologin || echo /usr/sbin/nologin)"
  useradd --system --home-dir "${DATA_DIR}" --shell "${NOLOGIN}" --user-group "${SERVICE_USER}"
fi

echo "[2/5] 安装程序到 ${APP_DIR}"
install -d -m 0755 "${APP_DIR}"
install -d -m 0755 "${APP_DIR}/src"
install -m 0644 "${SRC_DIR}/package.json" "${APP_DIR}/package.json"
install -m 0644 "${SRC_DIR}/server.mjs" "${APP_DIR}/server.mjs"
install -m 0644 "${SRC_DIR}/index.html" "${APP_DIR}/index.html"
install -m 0644 "${SRC_DIR}/app.js" "${APP_DIR}/app.js"
install -m 0644 "${SRC_DIR}/styles.css" "${APP_DIR}/styles.css"
for file in "${SRC_DIR}"/src/*.mjs; do
  install -m 0644 "${file}" "${APP_DIR}/src/$(basename "${file}")"
done
install -d -m 0755 "${APP_DIR}/scripts"
for file in "${SRC_DIR}"/scripts/*.sh "${SRC_DIR}"/scripts/*.mjs "${SRC_DIR}"/scripts/*.service "${SRC_DIR}"/scripts/*.example; do
  [ -f "${file}" ] || continue
  install -m 0755 "${file}" "${APP_DIR}/scripts/$(basename "${file}")"
done
if [ -f "${SRC_DIR}/README.md" ]; then
  install -m 0644 "${SRC_DIR}/README.md" "${APP_DIR}/README.md"
fi
if [ -f "${SRC_DIR}/CHANGELOG.md" ]; then
  install -m 0644 "${SRC_DIR}/CHANGELOG.md" "${APP_DIR}/CHANGELOG.md"
fi
chown -R root:root "${APP_DIR}"
chmod -R go-w "${APP_DIR}"

echo "[3/5] 准备数据目录 ${DATA_DIR}"
install -d -m 0750 -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${DATA_DIR}"
install -d -m 0750 -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${DATA_DIR}/files"
install -d -m 0750 -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${DATA_DIR}/backups"
install -d -m 0750 -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${DATA_DIR}/caddy"
if [ -f "${DATA_DIR}/token" ]; then
  chown "${SERVICE_USER}:${SERVICE_USER}" "${DATA_DIR}/token"
  chmod 0600 "${DATA_DIR}/token"
fi

echo "[4/5] 写入环境配置 ${ENV_FILE}（已存在则保留）"
install -d -m 0750 -o root -g "${SERVICE_USER}" "${CONF_DIR}"
if [ ! -f "${ENV_FILE}" ]; then
  cat > "${ENV_FILE}" <<'EOF'
# LitePanel 环境配置（由 install.sh 首次生成；修改后需 systemctl restart litepanel）
PANEL_PORT=8765
PANEL_DATA_DIR=/var/lib/litepanel
PANEL_FILES_ROOT=/var/lib/litepanel/files
PANEL_BACKUP_DIR=/var/lib/litepanel/backups
PANEL_CADDY_DIR=/var/lib/litepanel/caddy
# 启动令牌持久化文件（权限 0600，属主 litepanel；重启后复用，删除该文件可强制轮换）
PANEL_TOKEN_FILE=/var/lib/litepanel/token
# 认证模式：token（默认兼容旧版）或 password（scrypt 密码 + 短时 HttpOnly 会话）
#PANEL_AUTH_MODE=token
# 密码模式二选一：PANEL_PASSWORD_FILE/var/lib/litepanel/admin-password 或 PANEL_PASSWORD_HASH=scrypt$...
#PANEL_PASSWORD_FILE=
#PANEL_SESSION_MINUTES=30
#PANEL_SESSION_IDLE_MINUTES=15
#PANEL_LOGIN_MAX_FAILURES=5
#PANEL_LOGIN_LOCK_MINUTES=15

# 写入开关：默认 0（只读）。确认需要在线编辑/上传/删除/重启/备份恢复后再改为 1
PANEL_ENABLE_WRITES=0

# 白名单（逗号分隔；留空表示未配置，对应功能不可用）
#PANEL_SYSTEMD_SERVICES=nginx.service
#PANEL_DOCKER_CONTAINERS=
#PANEL_SHOP_SOCKET=/run/litepanel-shop/worker.sock
# 可选独立特权助手（默认关闭；部署 litepanel-helper 后再显式启用，失败不回退本机直调）
#PANEL_HELPER_ENABLE=1
#PANEL_HELPER_SECRET_FILE=/etc/litepanel-helper/secret
#PANEL_HELPER_SOCKET=/run/litepanel-helper/helper.sock
#PANEL_HELPER_CLIENT_TIMEOUT_MS=35000
# 跨主机访问时，显式允许的浏览器来源（协议+主机+端口，逗号分隔）
#PANEL_ALLOWED_ORIGINS=

PANEL_MAX_UPLOAD_MB=5
PANEL_MAX_BACKUP_MB=64
EOF
  chown root:"${SERVICE_USER}" "${ENV_FILE}"
  chmod 0640 "${ENV_FILE}"
  echo "      已生成默认只读配置；需要写操作时编辑 ${ENV_FILE} 设置 PANEL_ENABLE_WRITES=1。"
else
  echo "      保留已有 ${ENV_FILE}。"
fi

echo "[5/5] 安装并启动 systemd 单元"
sed "s#/usr/bin/node#${NODE_BIN}#" "${SRC_DIR}/scripts/litepanel.service" > "${UNIT_FILE}"
chown root:root "${UNIT_FILE}"
chmod 0644 "${UNIT_FILE}"
systemctl daemon-reload
systemctl enable "${SERVICE_NAME}"
systemctl restart "${SERVICE_NAME}"

echo ""
echo "LitePanel 已安装并启动（仅监听 127.0.0.1:8765，不会直接暴露公网）。"
echo "查看状态：systemctl status ${SERVICE_NAME}"
echo "写入令牌：${DATA_DIR}/token（持久化复用；删除后重启即轮换）"
echo "本机读取令牌：sudo cat ${DATA_DIR}/token"
echo "SSH 隧道：ssh -N -L 8765:127.0.0.1:8765 你的用户@服务器地址"
echo "然后浏览器打开：http://127.0.0.1:8765/"
echo "提示：默认只读；开启写操作请编辑 ${ENV_FILE} 后执行 systemctl restart ${SERVICE_NAME}。"
