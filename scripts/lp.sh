#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $EUID == 0 ]] || { echo '请用 sudo litepanel 运行。' >&2; exit 1; }
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
unset NODE_PATH NODE_OPTIONS
cd /opt/litepanel
if [[ -x /opt/litepanel-runtime/node-v24.24.0/bin/node ]]; then
  export PATH=/opt/litepanel-runtime/node-v24.24.0/bin:$PATH
fi
cli() { node scripts/access-cli.mjs "$@"; }
if [[ $# == 0 ]]; then
  echo 'LitePanel   服务器管理'
  echo '  1  查看登录与隧道命令       2  设置管理员密码'
  echo '  3  修改本机端口             4  启用域名 HTTPS'
  echo '  5  查看 HTTPS 私密入口      6  关闭公网访问'
  echo '  7  服务自检                 8  查看日志'
  echo '  9  轮换安全入口             0  退出'
  read -rp '请选择 [1] ' option </dev/tty
  case "$option" in
    1|'') set -- info ;;
    2) read -rp '用户名 [admin] ' user </dev/tty; set -- passwd "${user:-admin}" ;;
    3) read -rp '本机监听端口 ' port </dev/tty; set -- port "$port" ;;
    4) read -rp '已解析至本机的域名 ' domain </dev/tty
       read -rp '公网 HTTPS 端口 [18443] ' port </dev/tty; set -- https "$domain" "${port:-18443}" ;;
    5) set -- url ;;
    6) set -- local ;;
    7) set -- check ;;
    8) set -- logs ;;
    9) set -- rotate ;;
    0) exit 0 ;;
    *) exit 2 ;;
  esac
fi
case "$1" in
  register)
    [[ -d /usr/local/bin ]] || install -d -m 0755 /usr/local/bin
    for alias_name in litepanel lp; do
      if ! command -v "$alias_name" >/dev/null && [[ ! -L /usr/local/bin/$alias_name ]]; then
        ln -s /opt/litepanel/scripts/lp.sh "/usr/local/bin/$alias_name"
      fi
    done
    cli info ;;
  info|url|check|forward) cli "$@" ;;
  logs) journalctl -u litepanel.service -u litepanel-setup.service -u litepanel-shop.service --no-pager -n 60 ;;
  passwd|port|https|tls|renew|local|rotate)
    exec 8>/run/litepanel-upgrade.lock
    flock -n 8 || { echo '另一个管理任务正在执行。'; exit 1; }
    case "$1" in
      passwd)
        (( $# <= 2 )) || { echo '密码只能交互输入'; exit 2; }
        read -rsp '新密码（至少 12 位） ' first </dev/tty; echo
        read -rsp '再次输入 ' second </dev/tty; echo
        [[ "$first" == "$second" ]] || { echo '两次密码不一致。'; exit 1; }
        printf '%s' "$first" | cli passwd "${2:-admin}" ;;
      https)
        domain="${2:-}"
        port="${3:-18443}"
        cli preflight "$domain" "$port"
        echo '请确认 DNS 已解析到本机，TCP 80 空闲并可从公网访问。'
        echo "将使用 Certbot 申请域名证书，启用 TCP $port 的公网 HTTPS。不会改动防火墙。"
        read -rp '输入 HTTPS 确认开启 ' confirmation </dev/tty
        [[ "$confirmation" == HTTPS ]] || exit 1
        if ! command -v certbot >/dev/null; then
          apt-get update
          apt-get --no-remove install -y certbot
        fi
        lineage="/etc/letsencrypt/live/litepanel-$domain"
        certbot certonly --standalone --cert-name "litepanel-$domain" -d "$domain" --keep-until-expiring
        cli tls "$domain" "$port" "$lineage/fullchain.pem" "$lineage/privkey.pem" "$lineage"
        hook=/etc/letsencrypt/renewal-hooks/deploy/90-litepanel
        if [[ ! -e $hook || -L $hook && $(readlink "$hook") == /opt/litepanel/scripts/renew-panel.sh ]]; then
          [[ -d /etc/letsencrypt/renewal-hooks/deploy ]] || install -d -m 0755 /etc/letsencrypt/renewal-hooks/deploy
          [[ -L $hook ]] || ln -s /opt/litepanel/scripts/renew-panel.sh "$hook"
        else
          echo "保留已有 $hook，请手动配置续期部署钩子。" >&2
        fi
        systemctl enable --now certbot.timer || echo '请检查 Certbot 自动续期计划。' ;;
      tls)
        [[ $# == 5 ]] || { echo '用法：litepanel tls 域名或IPv4 端口 证书链绝对路径 私钥绝对路径'; exit 2; }
        read -rp '将启用公网 HTTPS，输入 HTTPS 确认 ' confirmation </dev/tty
        [[ "$confirmation" == HTTPS ]] || exit 1
        cli "$@" ;;
      *) cli "$@" ;;
    esac ;;
  *) echo '用法：litepanel [info [本机转发端口]|forward 应用端口|passwd [用户名]|port 端口|https 域名 [端口]|tls 主机 端口 证书链 私钥|url|rotate|local|check|logs]'; exit 2 ;;
esac
