#!/usr/bin/env bash
# Fixed Debian 13 recipe. No fields, paths or commands from the browser.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 022
state=/run/litepanel-setup
user=litepanel-shop
home=/var/lib/litepanel-shop
engine=/opt/litepanel-runtime/docker-29.10.2
stage=''
step=检查系统
status() {
  printf '%s\n' "$1" > "$state/progress.tmp"
  mv -f "$state/progress.tmp" "$state/progress"
}
finish() {
  local code=$?
  if ((code)); then status "failed:$step"; fi
  if [[ -n $stage ]]; then rm -rf -- "$stage"; fi
}
phase() { step="$1"; status "running:$step"; }
trap finish EXIT
phase '检查 Debian 版本和用户命名空间'
[[ $EUID == 0 && $# == 0 ]]
. /etc/os-release
[[ "$ID" == debian && "$VERSION_ID" == 13 ]]
[[ "$(cat /proc/sys/user/max_user_namespaces)" -gt 0 ]]
arch=$(uname -m)
case "$arch" in
  x86_64)
    core=6813af07af22b513006ef8c5a06ce9de8e19342274fdd300999ebd11ef5501d9
    extra=6d5c1ca19b94d47a7fe07af0156fb1a228728880d2a45baaa013afa39bf2d200 ;;
  aarch64)
    core=99b00c61e432feedd1c723fb95c9d8b639e7d46948d527346764f467611d205f
    extra=9cdadfde2a77c27308ed06d0b610e9ddaf8b21449cb38f99f674020de91fc932 ;;
  *) exit 1 ;;
esac
if id "$user" >/dev/null 2>&1; then
  phase '核对已有专用账户及主目录'
  [[ "$(getent passwd "$user" | cut -d: -f6)" == "$home" && "$(id -u "$user")" -gt 0 ]]
  [[ -f /etc/litepanel/shop-managed ]] || exit 1
fi
if [[ ! -x "$engine/docker" ]]; then
  phase '下载并核验 Docker Engine 29.10.2 和 RootlessKit'
  install -d -m 0755 /opt/litepanel-runtime
  stage=$(mktemp -d /opt/litepanel-runtime/.docker.XXXXXXXX)
  mkdir "$stage/bin"
  download() {
    local file="$1-29.10.2.tgz"
    curl -q -fsSL --proto '=https' --max-time 240 --retry 2 "https://download.docker.com/linux/static/stable/$arch/$file" -o "$stage/$file"
    echo "$2  $stage/$file" | sha256sum -c -
    tar -xzf "$stage/$file" --strip-components=1 --no-same-owner -C "$stage/bin"
  }
  download docker "$core"
  download docker-rootless-extras "$extra"
  "$stage/bin/docker" --version
  mv -T "$stage/bin" "$engine"
fi
phase '通过 APT 安装 uidmap、用户总线和网络依赖'
export DEBIAN_FRONTEND=noninteractive
apt-get -o Acquire::Retries=2 update
apt-get -o DPkg::Lock::Timeout=90 --no-remove -y --no-install-recommends install uidmap dbus-user-session slirp4netns iptables fuse-overlayfs
phase '创建隔离用户并分配用户命名空间'
if ! id "$user" >/dev/null 2>&1; then
  [[ ! -e $home && ! -L $home ]]
  useradd --create-home --home-dir "$home" --shell /usr/sbin/nologin --user-group "$user"
  touch /etc/litepanel/shop-managed
fi
uid=$(id -u "$user")
for db in /etc/subuid /etc/subgid; do
  awk -F: -v u="$user" '$1==u && $3>=65536 {ok=1} END {exit !ok}' "$db"
done
phase '启动用户级 systemd 和 Docker 引擎'
loginctl enable-linger "$user"
systemctl start "user@$uid.service"
as_user() {
  runuser -u "$user" -- env -i HOME="$home" USER="$user" PATH="$engine:$PATH" XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" "$@"
}
install -d -m 0755 /etc/systemd/user
cat >/etc/systemd/user/litepanel-engine.service <<UNIT
[Unit]
Description=LitePanel dedicated rootless Docker
ConditionUser=$user
[Service]
Environment=PATH=$engine:$PATH
Environment=DOCKERD_ROOTLESS_ROOTLESSKIT_NET=slirp4netns
ExecStart=$engine/dockerd-rootless.sh --host=unix://%t/docker.sock
Restart=on-failure
RestartSec=5
Delegate=true
KillMode=mixed
TimeoutStopSec=90
[Install]
WantedBy=default.target
UNIT
as_user systemctl --user daemon-reload
as_user systemctl --user enable --now litepanel-engine.service
phase '验证 Docker 权限与版本'
for attempt in {1..50}; do
  if as_user docker --host "unix:///run/user/$uid/docker.sock" info --format '{{json .SecurityOptions}}' | grep -q 'name=rootless'; then break; fi
  sleep 1
done
as_user docker --host "unix:///run/user/$uid/docker.sock" info --format '{{json .SecurityOptions}}' | grep -q 'name=rootless'
phase '连接应用商店'
systemctl enable --now litepanel-shop.service
for attempt in {1..15}; do
  [[ -S /run/litepanel-shop/worker.sock ]] && break
  sleep 1
done
[[ -S /run/litepanel-shop/worker.sock ]]
status 'done:已启动商店服务'
