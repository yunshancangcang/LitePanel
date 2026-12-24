#!/usr/bin/env bash
# LitePanel 卸载脚本：默认保留数据目录与系统用户；加 --purge 才会删除数据目录和用户。
set -euo pipefail

APP_DIR="/opt/litepanel"
DATA_DIR="/var/lib/litepanel"
CONF_DIR="/etc/litepanel"
SERVICE_NAME="litepanel.service"
UNIT_FILE="/etc/systemd/system/${SERVICE_NAME}"
SERVICE_USER="litepanel"
PURGE=0
if [ "${1:-}" = "--purge" ]; then
  PURGE=1
elif [ "${1:-}" != "" ]; then
  echo "用法：sudo bash $0 [--purge]" >&2
  exit 2
fi

if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "错误：请使用 root 运行（例如 sudo bash scripts/uninstall.sh [--purge]）。" >&2
  exit 1
fi

if command -v systemctl >/dev/null 2>&1; then
  echo "[1/4] 停止并禁用 ${SERVICE_NAME}"
  systemctl disable --now "${SERVICE_NAME}" 2>/dev/null || true
  if [ -f /etc/systemd/system/litepanel.service.d/managed-shop.conf ]; then
    systemctl disable --now litepanel-setup.path litepanel-shop.service || true
    systemctl stop litepanel-setup.service || true
    rm -f /etc/systemd/system/litepanel.service.d/managed-shop.conf /etc/systemd/system/litepanel-setup.{path,service} /etc/systemd/system/litepanel-shop.service /etc/tmpfiles.d/litepanel-setup.conf
    echo '保留独立用户的 Docker 引擎及应用数据。'
  fi
  if [ -f "${UNIT_FILE}" ]; then
    rm -f "${UNIT_FILE}"
    systemctl daemon-reload
    systemctl reset-failed "${SERVICE_NAME}" 2>/dev/null || true
  fi
else
  echo "提示：未找到 systemctl，跳过服务停止。"
fi

for link in /usr/local/bin/litepanel /usr/local/bin/lp /etc/letsencrypt/renewal-hooks/deploy/90-litepanel; do
  if [[ -L "$link" ]]; then
    case "$(readlink "$link")" in
      /opt/litepanel/scripts/lp.sh|/opt/litepanel/scripts/renew-panel.sh) unlink "$link" ;;
    esac
  fi
done
echo "[2/4] 删除程序目录 ${APP_DIR}"
rm -rf "${APP_DIR}"

echo "[3/4] 删除环境配置目录 ${CONF_DIR}"
rm -rf "${CONF_DIR}"

if [ "${PURGE}" -eq 1 ]; then
  echo "[4/4] --purge：删除数据目录 ${DATA_DIR} 与系统用户 ${SERVICE_USER}"
  rm -rf "${DATA_DIR}"
  if id -u "${SERVICE_USER}" >/dev/null 2>&1; then
    userdel "${SERVICE_USER}" 2>/dev/null || true
  fi
  if getent group "${SERVICE_USER}" >/dev/null 2>&1; then
    groupdel "${SERVICE_USER}" 2>/dev/null || true
  fi
  echo "已完成彻底卸载（程序、配置、数据、用户均已移除）。"
else
  echo "[4/4] 已保留数据目录 ${DATA_DIR}（含受限文件、备份、设置与审计日志）与系统用户 ${SERVICE_USER}。"
  echo "      如需一并删除，请重新运行：sudo bash $0 --purge"
  echo "      Caddy 托管目录若在被保留数据目录内，请自行确认系统 Caddy 主配置不再 import 它。"
fi
