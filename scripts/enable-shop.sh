#!/usr/bin/env bash
# Register a single fixed task. The web account only touches a marker, never a command.
set -euo pipefail
[[ $EUID == 0 && -d /run/systemd/system ]]
node=$(command -v node)
[[ "$node" =~ ^/(opt/litepanel-runtime/node-v[0-9.]+/bin|usr/(local/)?bin)/node$ ]] || { echo '需要系统或面板专用的 Node.js'; exit 1; }
cd /opt/litepanel
if [[ -f /etc/systemd/system/litepanel-shop.service && ! -f /etc/systemd/system/litepanel.service.d/managed-shop.conf ]]; then
  echo '已检测到手工配置的商店服务。保留原有单元和权限，跳过托管环境配置。'
  exit 0
fi
umask 022
install -d -m 0755 /etc/systemd/system/litepanel.service.d /etc/tmpfiles.d
cat >/etc/tmpfiles.d/litepanel-setup.conf <<'CONF'
d /run/litepanel-setup 0750 root litepanel -
f /run/litepanel-setup/request 0620 root litepanel -
CONF
systemd-tmpfiles --create /etc/tmpfiles.d/litepanel-setup.conf
cat >/etc/systemd/system/litepanel-setup.path <<'UNIT'
[Unit]
Description=Watch for a LitePanel rootless engine request
After=systemd-tmpfiles-setup.service
[Path]
PathChanged=/run/litepanel-setup/request
Unit=litepanel-setup.service
[Install]
WantedBy=multi-user.target
UNIT
cat >/etc/systemd/system/litepanel-setup.service <<'UNIT'
[Unit]
Description=Provision isolated Docker for LitePanel
After=network-online.target
StartLimitIntervalSec=600
StartLimitBurst=4
[Service]
Type=oneshot
TimeoutStartSec=20min
WorkingDirectory=/opt/litepanel
ExecStart=/bin/bash /opt/litepanel/scripts/provision.sh
UNIT
sed "s|/usr/bin/node|$node|g; /Group=litepanel$/a Environment=LITEPANEL_DOCKER=managed" scripts/litepanel-shop.service >/etc/systemd/system/litepanel-shop.service
cat >/etc/systemd/system/litepanel.service.d/managed-shop.conf <<'UNIT'
[Service]
Environment=PANEL_MANAGED_SHOP=1
ReadWritePaths=-/run/litepanel-setup/request
UNIT
systemctl daemon-reload
systemctl enable --now litepanel-setup.path
systemctl restart litepanel.service
systemctl try-restart litepanel-shop.service
echo '已启用环境管理。请在面板中选择「运行环境 → 安装 Docker」，无需开放文件和系统写入。'
