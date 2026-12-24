# LitePanel 3.1.0-rc.2

面向个人 Linux VPS 的轻量面板。当前是候选版，发布前已做本地测试和模拟引擎验证，仍需在真实 Debian 13 主机验证完整安装及重启。请优先用测试机，升级前另行备份数据。

## Debian 13 快速安装与升级

在使用 systemd 的 x86_64 或 ARM64 主机上，以 root 进入 Bash。安装入口来自本仓库，获取代码前可先[审阅脚本](https://github.com/yunshancangcang/LitePanel/blob/main/install.sh)。缺少 curl 或系统证书时先执行 `apt-get update && apt-get install -y curl ca-certificates`。

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/yunshancangcang/LitePanel/main/install.sh) --enable-shop
```

- 脚本优先使用已有的兼容运行时。缺少 Node.js 22+ 时，自动下载 [Node.js 24.24.0](https://nodejs.org/dist/v24.24.0/) 并校验 SHA-256，将可执行文件存入 `/opt/litepanel-runtime/node-v24.24.0/bin/node`。不修改全局 node 和 npm。没有 xz 时通过 APT 补齐。
- `--enable-shop` 让管理员可以在网页上单独安装 Docker 和管理商店应用。新装默认开启，已有面板省略该参数则保留原权限。不会接管手工配置的商店单元。系统文件写入、服务重启等仍由 `PANEL_ENABLE_WRITES` 单独控制。
- `--check` 只验证签名和下载文件，不安装软件，需要已装 Node.js 22+。安装和升级使用 Ed25519 签名清单与逐文件 SHA-256。入口脚本本身的信任来自下载渠道，请核对仓库所有者和脚本内容。
- 如启用默认令牌认证，在服务器执行 `cat /var/lib/litepanel/token`。在自己电脑上运行 `ssh -N -L 8765:127.0.0.1:8765 用户名@服务器地址`，浏览器打开 http://127.0.0.1:8765/ 并输入令牌。不要把令牌发给别人。
- 登录后进入 **运行环境 → 安装 Docker**，确认系统变更。面板通过 systemd 触发固定任务，不接受命令或安装源。任务下载 [Docker 静态包](https://download.docker.com/linux/static/stable/) 与 Rootless 工具，校验内置摘要，用 APT 安装依赖，创建专用账户和用户级服务。主机需允许用户命名空间及用户级 systemd。独立引擎不会直接管理其他 Docker 中的容器。静态运行时和引擎不会随 apt upgrade 自动更新。
- 引擎连接后进入 **应用商店**。以 Nginx 为例，安装后点击「发布首页」，可覆盖单页 HTML，最大 32 KiB。在本机另开 `ssh -N -L 18309:127.0.0.1:18309 用户名@服务器地址` 后，浏览器访问 http://127.0.0.1:18309/ 。其他应用替换相应端口。PostgreSQL 和 Redis 使用数据库客户端。数据库初始化密码写入容器内的配置文件，请妥善保存。已有 PostgreSQL 卷保留旧密码。
- 仅适合可信单用户主机。部分应用初始无认证或有默认账号。请先通过隧道完成初始化，不要直接暴露。容器显示运行中不代表应用已就绪。停止后可移除容器，数据卷和网络保留。卸载面板也不会删除独立引擎和应用卷。

## RC2 访问指南

升级会保留已有的本机端口、登录方式和商店配置，不会自动开启公网入口。安装器会按 SSH 会话生成一条转发命令。**把它复制到自己电脑的 PowerShell 或终端运行**，保留窗口，在本机浏览器打开命令下方的网址。存在跳板机、NAT 或映射端口时，以实际 SSH 登录地址为准。Xshell 也可以在会话中添加本地转发，将本机 8765 转发到服务器的 127.0.0.1:8765。请勿启用对其他主机的监听。

在服务器上以 root 执行 `litepanel` 打开交互菜单。若系统没有同名命令，也会注册 `lp`。遇到已有命令冲突，请直接运行 `bash /opt/litepanel/scripts/lp.sh`。

| 命令 | 用途 |
|---|---|
| `litepanel info` | 重新显示本机访问说明和 Xshell 转发参数 |
| `litepanel info 18765` | 本机端口冲突时，改用 18765 生成命令，不修改服务器配置 |
| `litepanel passwd admin` | 设置管理员账号和密码，密码交互输入两次，至少 12 个字符。重启后旧会话失效。本地 API 仍兼容令牌 |
| `litepanel port 18765` | 修改服务器的回环监听端口，自检失败时恢复原配置 |
| `litepanel forward 18309` | 显示转发指定商店应用的命令，可选范围为 18000 至 18999 |
| `litepanel check` 与 `litepanel logs` | 查看本地服务、健康检查和最近日志 |
| `litepanel url` | 查看已启用的 HTTPS 私密入口，请勿分享 |
| `litepanel rotate` | 轮换入口并重启面板，旧入口及旧会话失效 |
| `litepanel local` | 关闭独立 HTTPS 监听，保留回环访问和证书文件 |

商店中点击运行中应用的「检测服务」，Web 应用只检查根路径的 HTTP 状态，不跟随跳转。数据库仅检查 TCP 连接。结果不能代替登录、写入和恢复演练。

### 可选公网 HTTPS

默认建议保留 SSH 隧道。确需公网访问时，先设置独立强密码，并在服务器安全组限制允许访问面板端口的来源。保留一个 SSH 窗口以便恢复。下列示例使用 18443，可换为其他空闲的非特权端口。该功能会监听所有 IPv4 网卡，不会代为修改防火墙或安全组。

```bash
litepanel passwd admin
litepanel https panel.example.com 18443
```

请替换为已经解析到本机的真实小写域名。域名方式使用 [Certbot 独立模式](https://eff-certbot.readthedocs.io/en/stable/using.html#standalone)，需要公网能访问 TCP 80 且申请和续期时端口空闲。确认后会在缺少 Certbot 时通过 APT 安装，按终端提示完成证书申请。配置成功后会安装续期部署钩子并尝试启用 certbot.timer。续期部署会重启面板。如已使用其他 Web 服务占用 80，请使用现有证书方案。

```bash
litepanel tls 192.0.2.4 18443 /absolute/fullchain.pem /absolute/privkey.pem
```

此例中的地址须换为自己的 IPv4 或域名，证书必须与地址匹配且证书链受系统信任。手工提供的证书更新后需重新执行该命令。仅在通过本地 TLS 探测后展示私密链接，外部网络可达性需单独验证。请使用完整链接，根地址对未持有入口 Cookie 的请求返回 404。入口凭据有效期 12 小时，到期后重开完整链接。公网入口拒绝 Bearer 令牌，账号密码和短时会话仍为必需条件。关闭入口不会取消 Certbot 续期计划或撤销证书。

### 出错时检查

```bash
systemctl status litepanel litepanel-setup.path litepanel-shop --no-pager
journalctl -u litepanel-setup.service -u litepanel-shop.service -n 60 --no-pager
curl -fsS http://127.0.0.1:8765/healthz
```

若安装卡在下载阶段，检查到 nodejs.org、raw.githubusercontent.com、codeload.github.com、download.docker.com、GHCR 和 Docker Hub 的连通性。若用户命名空间不可用，建议更换支持 Rootless 的主机。启动限制触发后，排除原因再执行 `systemctl reset-failed litepanel-setup.service litepanel-setup.path && systemctl restart litepanel-setup.path`。

## 面板运行方式

网页服务以专用非 root 用户启动，无第三方 npm 依赖，默认仅监听 127.0.0.1。支持启动令牌和密码会话。商店使用独立用户的 [Rootless Docker](https://docs.docker.com/engine/security/rootless/)，面板用户无需加入 docker 组。

---

## 应用商店和 Docker 商店

打开「应用商店」按用途搜索。进入「Docker → Docker 商店」可以查看同一目录的镜像名、内部端口和卷。模板草稿仍在应用列表下方。两个入口共享安装状态，均通过 Docker 部署。

| 分组 | 应用与上游发布 | 内置镜像标签 | 本机端口 | 用途 |
|---|---|---|---:|---|
| 必备 | [Uptime Kuma](https://github.com/louislam/uptime-kuma/releases) | 2.5.13 | 18301 | 可用性监控 |
| 必备 | [Homepage](https://github.com/gethomepage/homepage/releases) | v2.11.0 | 18302 | 服务导航 |
| 必备 | [IT-Tools](https://github.com/corentinth/it-tools/releases) | 2024.10.22-7ca5933 | 18303 | 工具箱 |
| 必备 | [Vaultwarden](https://github.com/dani-garcia/vaultwarden/releases) | 1.38.0 | 18304 | 密码库 |
| 推荐 | [Memos](https://github.com/usememos/memos/releases) | 26.11.3 | 18305 | 笔记 |
| 推荐 | [FreshRSS](https://github.com/FreshRSS/FreshRSS/releases) | 1.31.0 | 18306 | RSS 阅读 |
| 推荐 | [Stirling PDF](https://github.com/Stirling-Tools/Stirling-PDF/releases) | 3.6.2 | 18307 | 文档处理 |
| 推荐 | [Actual Budget](https://github.com/actualbudget/actual/releases) | 26.12.0 | 18308 | 个人预算 |
| 必备 | [Nginx](https://hub.docker.com/_/nginx) | stable-alpine | 18309 | 部署轻量静态站，支持在线发布单页 HTML。 |
| 必备 | [PostgreSQL](https://hub.docker.com/_/postgres) | 17-alpine | 18310 | 部署 PostgreSQL 17，适合保存业务数据。 |
| 必备 | [Redis](https://hub.docker.com/_/redis) | 8-alpine | 18311 | 启用密码和 AOF 持久化的 Redis 8。 |
| 推荐 | [ChangeDetection.io](https://github.com/dgtlmoon/changedetection.io/releases) | 0.71.5 | 18312 | 监控网页内容变动，比较前后差异。 |
| 推荐 | [Opengist](https://github.com/thomiceli/opengist/releases) | 1.16.0 | 18313 | 托管代码片段与团队常用命令。 |
| 推荐 | [Kanboard](https://github.com/kanboard/kanboard/releases) | v1.2.60 | 18314 | 用看板安排项目任务和进度。 |
| 推荐 | [Mealie](https://github.com/mealie-recipes/mealie/releases) | v3.33.0 | 18315 | 管理菜谱、用餐计划及购物清单。 |
| 推荐 | [Trilium Notes](https://github.com/TriliumNext/Trilium/releases) | v0.108.1 | 18316 | 搭建分层笔记和个人知识库。 |
| 推荐 | [SilverBullet](https://github.com/silverbulletmd/silverbullet/releases) | 3.0.1 | 18317 | 浏览器中的 Markdown 笔记空间。 |
| 推荐 | [SFTPGo](https://github.com/drakkan/sftpgo/releases) | v2.8.0 | 18318 | 用 WebClient 管理文件共享及用户。 |
| 推荐 | [Komga](https://github.com/gotson/komga/releases) | 1.30.3 | 18319 | 整理漫画与电子书，在线阅读。 |
| 推荐 | [Navidrome](https://github.com/navidrome/navidrome/releases) | 0.66.0 | 18320 | 管理个人音乐库和播放列表。 |

Nginx、PostgreSQL、Redis 使用 Docker 官方镜像的固定索引摘要，随签名版本更新。其余 17 款可在面板中在线核验。

内置快照于 2026-12-24 核验，记录在 `src/shop-lock.mjs`。点「检查 GitHub 版本」或安装时按需请求 [GitHub Releases](https://docs.github.com/en/rest/releases/releases) 和 GHCR。仅接受内置上游的正式发布和对应的 Linux 多架构镜像，逐字节核对清单 SHA-256。成功缓存 1 小时，失败保留已核验记录并提示。镜像按 [固定摘要](https://docs.docker.com/reference/cli/docker/image/pull/) 拉取。不会自动更新运行中的容器。清单摘要核对不能证明上游软件本身安全。

### 手工模式（仅用于不采用一键配置的管理员）

1. 使用单用户 Linux VPS，安装 Node 22+ 与面板。未连接商店服务可浏览、搜索和联网核验。不要把面板用户加入 docker 组。
2. 为独立的普通系统用户 `litepanel-shop` 配置 [Rootless Docker](https://docs.docker.com/engine/security/rootless/) 28+ 与持久运行的用户服务。该用户应有独立家目录、subuid 和 subgid。按 Docker 官方步骤完成安装后，用该用户检查 `docker info` 显示 rootless。商店只使用 `/usr/bin/docker` 和 `/run/user/<该用户的 UID>/docker.sock`。Web 面板、商店服务和容器不共享宿主 root Docker 套接字。
3. 部署以下 systemd 单元。如 Node 不在 `/usr/bin/node`，请按实际安装路径调整单元的 ExecStart。

```bash
sudo install -m 0644 /opt/litepanel/scripts/litepanel-shop.service /etc/systemd/system/litepanel-shop.service
sudo systemctl daemon-reload
sudo systemctl enable --now litepanel-shop.service
sudoedit /etc/litepanel/litepanel.env
```

在环境文件里设置 `PANEL_SHOP_SOCKET=/run/litepanel-shop/worker.sock` 和 `PANEL_ENABLE_WRITES=1`。后者会开启整个面板的写入能力，请先检查其他白名单。随后执行以下命令。

```bash
sudo systemctl restart litepanel
sudo -u litepanel env PANEL_SHOP_SOCKET=/run/litepanel-shop/worker.sock node /opt/litepanel/scripts/doctor.mjs --json
```

4. 在商店选择应用，保留默认端口或改用 18000–18999 内的空闲端口。点「一键安装」，核对版本、来源、端口、挂载和镜像摘要后确认。容器启动状态与应用业务就绪状态分开判断。以 Uptime Kuma 为例，在自己的电脑运行 `ssh -N -L 18301:127.0.0.1:18301 用户@VPS`，然后访问 `http://localhost:18301`。立即完成首次管理员设置。回环端口仍可被同机其他用户访问，未完成初始化前不要对公网代理。Vaultwarden 在正式存储密码前还要完成 HTTPS、注册限制和可恢复备份配置。
5. 可在「已安装」启停商店管理的容器。使用独立网络及命名卷，启动失败只尝试撤销本次新建的容器，保留卷和网络。商店卷在 Rootless Docker 用户目录下，面板的文件备份不会自动包含这些卷。当前不支持自动删除数据、自动跨版本迁移或任意第三方 Compose。

### 从开发机同步到 GitHub

当前公开仓库目标固定为 `yunshancangcang/LitePanel`。在解压的**完整源码**根目录，Windows 双击 `GitHub-Sync.cmd`，或者执行 `node scripts/github-sync.mjs`。需要 Node 22+ 和 [GitHub CLI](https://cli.github.com/manual/gh_api)。首次按提示登录本人账号，脚本自动测试、核对目标仓库、计算变更并通过 GitHub API 非强制提交。无 Git 工作区也能使用。仓库不存在时仅尝试创建私有仓库。遇到多个维护者时先合并远端改动，脚本以本地同名文件为准，保留远端额外文件，不代替 Git 合并。

- `node scripts/github-sync.mjs --check` 只做本地检查，不上传。
- 当前源码附带已签名清单 `updates/current.json` 和公钥。修改程序后不提供签名私钥时，脚本只同步源码，VPS 继续指向最近的签名版本。
- 正式签发新版时先递增 package.json 与 src/app.mjs 的版本及相关测试。将 `PANEL_SIGNING_KEY` 指向项目外的 Ed25519 私钥文件，再运行同步命令。`--prepare` 可只更新本地签名清单。请离线保存私钥，严禁将其放入仓库或 VPS。若更换签名方，先通过独立渠道核实并更新 VPS 信任公钥。
- GitHub 同步只包括项目根目录指定文件、程序、测试、脚本和签名清单。不会上传 data、.env、备份、私钥或本地日志。脚本无法判断源码中所有敏感内容，发布前请审阅改动。

### 旧版 GitHub API 升级工具（可选，公开仓库请优先使用顶部一键命令）

首次在私有仓库设置好仅此仓库 Contents 只读权限的凭据，放到 VPS 的 `/etc/litepanel/github.token` 内，要求 root 所有、权限 0600。把通过独立渠道核验的发布公钥安装到 `/etc/litepanel/release-public.pem`，要求 root 所有、不可由其他用户写入。不要把凭据放入命令行、URL 或仓库。RC1 没有在线升级脚本，先用本次签名离线包升级，或从已核验源码将 `scripts/github-upgrade.mjs` 安装到 `/opt/litepanel/scripts/` 再运行。

```bash
# 只下载并检查，保留当前安装
sudo node /opt/litepanel/scripts/github-upgrade.mjs --rc --check
# 允许候选版，签名及文件核验通过才交给本机升级脚本
sudo node /opt/litepanel/scripts/github-upgrade.mjs --rc
# 只接受正式版时去掉 --rc
```

升级器查找最后修改 `updates/current.json` 的提交，固定该提交下载，拒绝签名不匹配、未允许的候选版、同版替换或降级。升级前仍请单独备份业务数据。上线前需在测试 VPS 复核安装、升级、回滚与商店的真实镜像启动。当前自动化测试使用模拟 Docker 和模拟 GitHub 写入。

### 后续计划与验收

| 版本 | 交付范围 | 放行条件 |
|---|---|---|
| 3.1 RC2 后续验收 | Debian 13 全新安装、3.0 升级、引擎故障恢复、应用可用性探测 | x64 与 ARM64 实机通过。覆盖断网重试、重启、保留已有 Docker、应用数据重装、面板升级回退。20 款逐项检查启动、首次初始化及持久化。 |
| 3.1 稳定版 | 安装进度、资源预检、容器日志、卷备份与恢复 | 1 核 1 GiB 主机完成 24 小时测量，记录空闲与部署时内存、CPU 和磁盘。备份在空卷恢复后核对内容。 |
| 3.2 | 网站向导、反向代理、证书续期、PHP 与 MariaDB、应用间专用网络 | 从空机完成 WordPress 建站、域名绑定、HTTPS 续期演练、迁移恢复。 |
| 3.3 | Compose 项目、数据库管理、镜像更新与备份回滚、更多商店应用 | 每个模板通过双架构验证，升级失败后可恢复旧服务和数据。 |
| 3.4 | 多用户权限、二步验证、多机任务、通知与审计 | 验证越权拒绝、会话撤销、审计导出和跨节点恢复。 |

新模板须记录来源、镜像摘要、支持架构、端口、持久化路径与首次登录方式。候选版通过测试后才纳入稳定渠道。

## 一、快速开始

```bash
# 在本目录（Node.js 22+）直接启动：默认只读、数据写入 ./data
node server.mjs

# 开启写操作（文件修改/上传/删除、备份恢复/删除、服务重启、Docker 启停、Caddy 写入、模板应用、设置保存）
PANEL_ENABLE_WRITES=1 node server.mjs

# Windows PowerShell
$env:PANEL_ENABLE_WRITES = '1'; node server.mjs
```

仅在交互式终端的临时令牌模式下显示一次令牌。持久化令牌请从 PANEL_TOKEN_FILE 读取。密码模式和无人值守启动不打印令牌。

在远程 VPS 上使用时，先建立 SSH 隧道，再在**本机浏览器**打开 `http://127.0.0.1:8765/`：

```bash
ssh -N -L 8765:127.0.0.1:8765 你的用户@服务器地址
```

> 令牌仅保存在浏览器当前标签页的 `sessionStorage`；点击页面“锁定 / 退出”会清除本页所有主机的令牌并退出当前会话。配置了 `PANEL_TOKEN_FILE` 时令牌会持久化到该文件（权限 0600），**重启后复用同一令牌**，删除该文件并重启即可强制轮换；未配置时每次重启轮换。
>
> **密码模式（可选）**：生成哈希后设置 `PANEL_AUTH_MODE=password` 与 `PANEL_PASSWORD_FILE`（或 `PANEL_PASSWORD_HASH`），页面登录后建立 30 分钟（闲置 15 分钟失效）的内存会话，Cookie 为 `HttpOnly` + `SameSite=Strict`，写请求需同时携带 `X-CSRF-Token`。详见“环境变量”和“systemd 部署”。旧的 Bearer 令牌方式在密码模式下仍兼容。

---

## 二、功能与页签工作流

界面为中文、响应式多页签布局（窄屏下页签横向滚动），数据按页签懒加载；概览页优先通过 SSE 每秒接收指标（`/api/stats/stream`，断线 5 秒重连并回退到 5 秒轮询，可暂停）。

| 页签 | 可用功能 | 说明 / 边界 |
| --- | --- | --- |
| **概览** | CPU（环形仪表 + 型号/核心数）、内存、磁盘（`statfs`）、系统运行时间、1/5/15 分钟负载（Windows 显示不可用）、CPU/内存趋势图（实时 60 秒 / 最近 1 小时 / 24 小时 / 7 天切换，长区间基于持久化历史）、节点信息、本地告警横幅、**多机健康聚合（Fleet）**、systemd 白名单状态概览、每周可用性/安全报表 | 复用原监控口径；磁盘不可读时明确显示“不可用”；平台不支持负载时明确标注；趋势来自 `<PANEL_DATA_DIR>/metrics/<YYYY-MM-DD>.jsonl`（默认保留 7 天、降采样最多 600 点，可用 `PANEL_METRICS_PERSIST=0` 关闭）；周报可用率基于面板每 5 秒监控采样（非外部探针），按 UTC 自然日持久化到 `<PANEL_DATA_DIR>/report-state.json`（保留约 14 天）。Fleet 卡片展示各被管理节点在线状态、延迟、CPU/内存/磁盘、版本偏差、活动告警、备份失败与证书到期（≤14 天），可手动刷新、添加/轮换令牌/移除节点并提供节点下钻链接；轮询由中心节点主动发 HTTP 请求，单节点离线/超时不影响其他节点 |
| **文件** | 在 `PANEL_FILES_ROOT` 内浏览目录、新建文件、新建文件夹、在线编辑文本、上传（多选）、下载、**重命名/移动/复制**、**多选打包下载（流式 ZIP）**、**删除文件/目录到回收站**；**回收站**列表、恢复、永久删除、清空、清理过期 | 逐级 `lstat` 拒绝符号链接；禁止路径穿越、绝对路径、反斜杠与 Windows 非法字符；保存时校验 `sha256`，若文件已被其他程序修改返回冲突（`CONFLICT`），不会静默覆盖；在线编辑上限 `maxReadBytes=512KB` 读取/`maxEditBytes=1MB` 写入，二进制文件提示下载处理；上传默认上限 5MB，已存在同名文件拒绝覆盖。重命名/移动/复制遇同名返回 `409`，目录不能移入自身或子目录（`400`），复制失败自动回滚。旧 `/api/files/delete` 保持“仅文件/空目录，非空目录 409”但实际移入回收站；递归删除目录使用 `/api/files/trash`。回收站位于 `<PANEL_DATA_DIR>/trash`（`PANEL_TRASH_DIR` 可改），默认保留 7 天、最多 200 条/单条上限 512 MiB，恢复时原路径已存在返回 `409`，跨文件系统恢复返回 `409 TRASH_CROSS_DEVICE`；永久删除/清空/过期清理不可恢复。ZIP 为纯 Node 流式 store（不压缩）打包，不跟随符号链接 |
| **备份** | 文件目录归档备份（tar.gz）、SQLite 在线备份、可选 AES-256-GCM 加密、可选上传管理员预挂载异地目录、恢复前预览（不写入）、从备份恢复、隔离恢复演练与演练历史、恢复前自动快照与一键回退、删除备份、定时备份计划（开关/间隔 1–168 小时/本地保留 1–30 份/加密/异地/异地保留 1–30 份/类型/相对路径） | 新备份写入 `format: 2` 清单（逐文件大小 + SHA-256 及整体 `contentSha256`），预览/恢复时逐文件校验，归档被篡改或损坏立即拒绝且不写入任何文件；**旧版 `format: 1` 备份仍可预览/恢复**（标记“旧版格式，兼容读取”，无可校验摘要）。启用加密时归档整体用 AES-256-GCM 封装（`LPBK1` + 随机 IV + 认证标签，AAD 绑定备份编号，仍存为 `<id>.tar.gz`），密钥只从 `PANEL_BACKUP_KEY_FILE`（非符号链接、非 Windows 要求 0600）读取，不写入设置/元数据/归档；恢复或演练时缺密钥返回 409，密文被篡改或密钥不匹配返回 400。异地副本写入 `PANEL_BACKUP_REMOTE_DIR` 后回读校验大小与 SHA-256，远端保留策略独立；远端失败时本地备份与本地保留不受影响。恢复演练在备份目录下独立临时沙箱解包/解密并逐文件复核 SHA-256，不改动现有文件，结果写入 `backups/drills.json`（最多 20 条）。恢复前先展示“新增/覆盖/不变/冲突”与磁盘空间预检，自动创建恢复前快照（`backups/snapshots/rs-...`），暂存校验后逐个原子切换，失败自动回退到操作前状态；恢复后可在“恢复前快照”列表一键回退。**SQLite 备份依赖系统安装 `sqlite3` 命令**（使用 `.backup`），缺失时返回 503 并明确提示；定时备份由面板进程内 `setInterval` 调度（非系统 cron），面板停止时不执行，状态写入 `backups/schedule-state.json` |
| **服务** | `PANEL_SYSTEMD_SERVICES` 白名单内服务的状态、日志（行数 10–500）、重启 | 状态来自 `systemctl show`（10 秒缓存），日志来自 `journalctl -u <白名单单元>` 并做脱敏与 64KB 尾部截断；**非 root 运行的面板重启服务通常需要管理员配置 polkit 授权，否则会显示失败原因（502/503/504）**，不会假装成功 |
| **Docker** | `PANEL_DOCKER_CONTAINERS` 白名单内容器的列表、日志、启动/停止/重启；只读诊断（`inspect` / `stats` / `port` / 最近事件）；Docker 套接字权限自检；`PANEL_COMPOSE_PROJECTS` 受信 Compose 项目的服务状态、日志、up/pull/stop/restart、更新与快照回滚 | 仅 Linux 执行 Docker/Compose 命令，**不打开、不拼接 Docker 套接字做管理**（权限自检只 `lstat` 元数据）；Compose 仅操作预配目录与显式 `-f` 文件，拒绝 `build`/`include`/`extends` 与符号链接；更新前自动记录配置与镜像快照，拉取/重建/健康检查失败自动回滚；Docker/Compose 权限取决于运行用户，或交给独立最小权限助手（见 systemd 部署） |
| **网站** | 生成域名反代到 `127.0.0.1:<端口>` 的 Caddy 站点配置、预览、写入并校验、删除；HTTPS 预检、系统接入状态与证书到期扫描；Coraza + OWASP CRS WAF 观察/防护/撤销；Git 固定提交静态站点的隔离预览、原子发布与回滚 | 默认只写 `PANEL_CADDY_DIR` 托管目录；配置 `PANEL_CADDY_SYSTEM_FILE` 后才把带标记 import 块写入系统主配置（先备份）、校验并 `reload caddy.service`，任一步失败自动回滚站点、主配置与 reload；WAF 需 `PANEL_WAF_CRS_DIR`（含 `crs-setup.conf` 与 `rules/*.conf`），只切换 `SecRuleEngine` 并更新站点带标记 import；静态站点仅接受完整 40/64 位小写十六进制提交 SHA，只执行 `git archive` 与隔离解包，**不运行仓库脚本/构建/钩子** |
| **模板** | 3 个应用模板：静态欢迎页、Docker Compose Web 草稿、Node 服务 systemd 单元草稿；查看内容并写入受限目录 | 仅写入新文件，**不覆盖已有文件、不自动部署、不执行 docker/systemctl**；目标目录不存在时逐级创建（拒绝符号链接） |
| **审计** | 分页倒序展示（每页 100 条，可翻页）、按动作/成功与否/起止时间筛选、**哈希链校验**、**CSV/JSON 导出**、链状态提示 | JSONL 文件（默认 `data/audit.log`，默认单文件 5MB 轮转，归档保留 30 天，可在设置页调整）；每条记录含 `prevHash/hash`（SHA-256 链，创世为 64 个 `0`，稳定字段计算）；`verify()` 逐文件逐行校验并定位首个断链/篡改（文件、行号、原因），旧版无 hash 日志标记 `legacy` 兼容读取；筛选/分页/导出覆盖轮转归档，导出最多 10 万条。记录时间、动作、目标、成功与否、状态码、消息、来源地址；敏感操作的成功与失败（含只读拦截、确认失败、白名单拒绝）都会记录。哈希链仅用于本机防篡改/误删检测，不是外部可信时间戳 |
| **设置** | 只读展示运行模式、白名单、目录与大小限制；告警阈值（CPU/内存/磁盘 1–99%，冷却 1–1440 分钟，持续时长 0–3600 秒，恢复通知开关）与告警静默（0–10080 分钟）；可选受限外部通知（Webhook / Telegram Bot / SMTP 邮件，默认关闭，失败指数退避与事件去重、测试发送）；查看告警进行中状态/待定状态/历史与通知发送历史；**审计保留策略**（归档保留天数 1–3650、单文件上限 1–100 MB）与立即校验 | 告警活动/待定/历史状态与通知投递状态分别落盘 `alerts-state.json`、`notify-state.json`，重启不丢活动告警；静默期仍记录告警历史与审计但不外发通知。Webhook 仅允许 `https`（仅本机回环允许 `http`），不允许 URL 内账号密码；Telegram 仅调用固定 `sendMessage` API；SMTP 远端强制隐式 TLS 或 STARTTLS（仅本机回环中继允许明文），固定邮件模板与 `AUTH PLAIN`；Webhook 地址、Telegram Token、SMTP 密码不回显（GET 设置与通知接口仅返回是否已配置），仅使用固定模板发送，不接受任意通知内容/请求头。审计保留设置保存后立即生效（下次轮转/启动按新阈值清理过期归档）。“写入开关”只能通过启动环境变量开启，界面不可修改 |

### 敏感操作二次确认

所有写操作都走同一入口（`runAuthorized`）：

1. 检查 `PANEL_ENABLE_WRITES`，未开启立即返回 `403 READ_ONLY`；
2. 规范化载荷并计算目标（与白名单校验，非法输入在签发确认前即被拒绝）；
3. 界面先调用 `POST /api/confirm {action, payload}` 换取一次性令牌（有效期 120 秒），弹出确认框展示服务端生成的中文摘要与目标；用户确认后，写请求携带 `X-Panel-Confirm: <令牌>`；
4. 服务端校验令牌与“动作 + 规范化目标”绑定：令牌**一次性**使用，不匹配、过期、重复使用或只读模式均拒绝并返回 `403 CONFIRM_REQUIRED` / `403 READ_ONLY`；
5. 执行并写入成功/失败审计。

使用密码会话（Cookie）时，所有非 `GET/HEAD` 请求还必须通过双提交 CSRF 校验（`lp_csrf` Cookie 与 `X-CSRF-Token` 一致），跨站 `Sec-Fetch-Site: cross-site` 或非白名单 `Origin` 的请求直接拒绝；Bearer 客户端（旧版或脚本）不需要 CSRF。连续登录失败（默认 5 次 / 15 分钟窗口，按来源 IP + 账号锁定 15 分钟，返回 `429` 与 `Retry-After`）并写入审计。

文件保存额外携带 `sha256` 做乐观并发控制；模板与上传均拒绝覆盖已有文件。

---

## 三、多主机切换

“当前主机”下拉框可添加/移除被管理主机，配置保存在浏览器 `localStorage`，各主机的令牌独立保存在当前标签页的 `sessionStorage`。

1. 每台被管理主机各自运行 LitePanel，并各自建立 SSH 隧道到**本机不同端口**，例如：
   ```bash
   ssh -N -L 8765:127.0.0.1:8765 user@host-a
   ssh -N -L 18766:127.0.0.1:8765 user@host-b
   ```
2. 在页面下拉框选择“＋ 管理主机…”，填写显示名称与本地隧道地址（只允许 `http://127.0.0.1:<端口>`、`http://localhost:<端口>` 或 `http://[::1]:<端口>`，必须带端口、不能带路径）。
3. 跨主机时浏览器来源与目标不同源，需要在**被访问的主机**上通过 `PANEL_ALLOWED_ORIGINS` 显式允许当前页面的来源（协议+主机+端口，逗号分隔），例如：
   ```bash
   PANEL_ALLOWED_ORIGINS=http://127.0.0.1:8765,http://localhost:8765 node server.mjs
   ```
   未配置时默认**仅同源**可访问。服务端对跨域响应返回 `Access-Control-Allow-Origin`（精确来源）、`Vary: Origin`，并处理 `OPTIONS` 预检；不在白名单的 `Origin`、`Origin: null` 以及 `Sec-Fetch-Site: cross-site` 但未获 CORS 允许的请求返回 `403`。

---

## 四、环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PANEL_PORT` | `8765` | 监听端口（1–65535，仅绑定 `127.0.0.1`） |
| `PANEL_DATA_DIR` | `<程序目录>/data` | 面板数据目录：默认包含受限文件目录、备份、Caddy 托管目录、审计与设置文件 |
| `PANEL_FILES_ROOT` | `<PANEL_DATA_DIR>/files` | 受限文件根目录；不能是磁盘根/系统目录本身、不能与程序目录相同，也不能包含数据/备份/Caddy 目录；备份、Caddy 与令牌文件路径都不能位于受限文件根目录内（默认布局为数据目录下的 `files`） |
| `PANEL_BACKUP_DIR` | `<PANEL_DATA_DIR>/backups` | 备份归档与元数据目录（不能位于受限文件目录内）；同时保存调度状态、演练历史与恢复前快照 |
| `PANEL_BACKUP_KEY_FILE` | 空 | 备份加密密钥文件（32 字节原始数据、64 位十六进制或 32 字节 Base64 文本）；不能位于受限文件目录或备份目录内，建议 0600 且与备份分开保管；未设置时无法创建/解密加密备份（旧未加密备份仍可用） |
| `PANEL_BACKUP_REMOTE_DIR` | 空 | 异地备份目录：必须由管理员预先挂载/创建为普通目录（不会自动创建，拒绝符号链接），面板运行用户需可写；不能位于受限文件目录内，也不能与本地备份目录相同或位于其中；未设置时无法上传异地副本 |
| `PANEL_CADDY_DIR` | `<PANEL_DATA_DIR>/caddy` | Caddy 托管配置目录（不能位于受限文件目录内） |
| `PANEL_TOKEN_FILE` | 未设置 | 设置后把当前令牌以 0600 写入该文件；文件已有非空令牌时复用（重启后令牌不变，删除该文件可强制轮换）；不能位于受限文件目录内 |
| `PANEL_AUTH_MODE` | `token` | `token`（旧版启动令牌，兼容）或 `password`（管理员密码登录；旧 Bearer 仍可用） |
| `PANEL_PASSWORD_FILE` | 空 | 密码模式使用；内容为 `scripts/hash-password.mjs` 生成的 `scrypt$N$r$p$salt$hash` 文件路径（或 JSON 记录）；不能位于受限文件目录内；需面板运行用户可读（0600） |
| `PANEL_PASSWORD_HASH` | 空 | 密码模式替代 `PANEL_PASSWORD_FILE`：直接填写 `scrypt$N$r$p$salt$hash` 字符串（需保护环境文件权限） |
| `PANEL_SESSION_MINUTES` | `30` | 会话绝对有效期（1–240 分钟） |
| `PANEL_SESSION_IDLE_MINUTES` | `15` | 会话闲置超时（1–240 分钟，不能大于会话总时长） |
| `PANEL_LOGIN_MAX_FAILURES` | `5` | 同一来源 IP + 账号在统计窗口内允许的失败次数（1–20），达到后锁定 |
| `PANEL_LOGIN_WINDOW_MINUTES` | `15` | 登录失败统计窗口（1–1440 分钟） |
| `PANEL_LOGIN_LOCK_MINUTES` | `15` | 锁定时长（1–1440 分钟） |
| `PANEL_ENABLE_WRITES` | 关闭 | 仅 `1` 或 `true` 视为开启写操作；其他值/未设置均为只读 |
| `PANEL_SYSTEMD_SERVICES` | 空 | systemd 白名单，逗号分隔，最多 12 个；自动补 `.service`，非法名称被忽略；空表示未配置（服务页明确提示） |
| `PANEL_DOCKER_CONTAINERS` | 空 | Docker 容器白名单，逗号分隔，最多 20 个；空表示未配置 |
| `PANEL_DOCKER_SOCK` | `/var/run/docker.sock` | 仅用于 Docker 权限自检（只读 `lstat` 套接字元数据，不连接）；可指向自定义套接字路径 |
| `PANEL_COMPOSE_PROJECTS` | 空 | 受信 Compose 项目白名单，格式 `name=dir`（逗号分隔，最多 20 个）；`name` 仅小写字母/数字/下划线/连字符；`dir` 不能位于受限文件目录或数据目录内 |
| `PANEL_CADDY_SYSTEM_FILE` | 空 | 设置后允许把带标记 import 块并入该系统 Caddy 主配置，校验后 `systemctl reload caddy.service`，失败自动回滚；不能位于数据目录或受限文件目录内 |
| `PANEL_CADDY_CERT_DIR` | 空 | 证书目录（只读扫描 `.crt`/`.pem`/`.cer` 到期时间；仅展示，不续期、不写入） |
| `PANEL_WAF_CRS_DIR` | 空 | OWASP CRS 目录（需包含 `crs-setup.conf` 与 `rules/*.conf`）；未配置时只读展示状态，观察/防护写入返回 422 |
| `PANEL_GIT_PROJECTS` | 空 | 受信 Git 静态站点白名单，格式 `name=repoDir[|deployDir]`（逗号分隔，最多 20 个）；省略 `deployDir` 时发布到 `<PANEL_FILES_ROOT>/sites/<name>`；仓库与发布目录不能相同或互相包含，发布目录不能位于数据目录内 |
| `PANEL_SITE_PREVIEW_DIR` | `<PANEL_DATA_DIR>/previews` | Git 静态站点隔离预览目录；不能在受限文件目录内；发布记录固定保存在 `<PANEL_DATA_DIR>/site-releases` |
| `PANEL_ALLOWED_ORIGINS` | 空（仅同源） | 跨主机 CORS 白名单，逗号分隔完整来源（如 `http://127.0.0.1:8765`），最多 20 个；格式非法会让面板拒绝启动 |
| `PANEL_MAX_UPLOAD_MB` | `5` | 单文件上传上限（1–20 MB） |
| `PANEL_MAX_BACKUP_MB` | `64` | 单次备份上限（1–256 MB） |
| `PANEL_FLEET_NODES` | 空 | Fleet 引导节点，格式 `名称=地址\|令牌`（逗号分隔，最多 50 个；名称 1–40 字符，地址仅 `http/https` 且不含账号密码）；仅补充不存在的节点并以 AES-256-GCM 加密写入 `fleet.json`，不覆盖已有节点；格式非法的条目会被忽略并记录错误日志（不阻止面板启动） |
| `PANEL_FLEET_FILE` | `<PANEL_DATA_DIR>/fleet.json` | Fleet 节点配置（名称、地址与加密令牌；不能位于受限文件目录内） |
| `PANEL_FLEET_KEY_FILE` | `<PANEL_DATA_DIR>/fleet.key` | Fleet 令牌加密密钥文件（32 字节随机数、0600；不能位于受限文件目录内，不能与 `fleet.json` 相同；删除后已有节点令牌无法解密，需重新接入） |
| `PANEL_FLEET_INTERVAL_SEC` | `60` | Fleet 后台轮询间隔（10–3600 秒）；每个节点请求超时 5 秒；`0` 个节点时不轮询 |
| `PANEL_TRASH_DIR` | `<PANEL_DATA_DIR>/trash` | 回收站目录；不能与受限文件目录相同或互相包含；与文件目录不在同一文件系统时删除/恢复会报 `409 TRASH_CROSS_DEVICE` |
| `PANEL_TRASH_RETENTION_DAYS` | `7` | 回收站保留天数（1–365）；过期条目在启动或下一次回收站操作时自动清理 |
| `PANEL_METRICS_PERSIST` | `1`（开启） | 设为 `0`/`false` 关闭指标按天 JSONL 持久化（趋势图长区间不可用） |
| `PANEL_METRICS_DAYS` | `7` | 指标持久化保留天数（1–31），清理早于该天数的 `<YYYY-MM-DD>.jsonl` |
| `PANEL_BACKUP_RATE_KBPS` | `0` | 流式备份写入限速（KB/s，0–1048576，0 表示不限速；仅作用于未加密文件备份的流式写入） |
| `PANEL_BACKUP_CONCURRENCY` | `1` | 备份任务并发数（1–8）；等待队列上限 20，队列满返回 `429`（`code: BACKUP_QUEUE_FULL`） |

固定的内部上限：在线读取 `512 KB`、在线编辑写入 `1 MB`、JSON 请求体 `3 MB`、目录列表 `2000` 项、命令输出按调用点 `64 KB–1 MB`、日志展示尾部 `64 K` 字符、回收站 200 条 / 单条 512 MiB、ZIP 打包条目与总大小上限、指标历史查询最多降采样 `600` 点、审计导出 `10` 万条、审计校验读取上限 `64 MiB`。

配置错误（非法端口、白名单外路径布局、无法创建目录、`PANEL_ALLOWED_ORIGINS` 非法、无法写入 `PANEL_TOKEN_FILE` 等）会在启动时直接报错退出，不会带病运行。

---

## 五、Caddy、WAF 与 Git 静态站点如何生效

### Caddy HTTPS 预检、站点写入与系统接入

1. **HTTPS 预检（只读）**：`POST /api/caddy/preflight` 与网站页“HTTPS 预检”使用固定命令检查：`getent ahosts <domain>` 解析 A/AAAA、`ss -ltnH` 检查 80/443 是否已有监听，并核对后端端口 `127.0.0.1:<port>` 是否监听及是否与站点端口冲突。`getent`/`ss` 缺失时在结果中标记“未知/跳过”，不会假装通过；预检不会修改配置，也不会代为配置 DNS 或防火墙。
2. **生成托管站点配置**：首次使用“网站”页时，面板在 `PANEL_CADDY_DIR` 生成 `Caddyfile`（含 `import sites/*.caddy`）和 `sites/<domain>.caddy`，例如：
   ```caddyfile
   # Managed by LitePanel — app.example.com
   # updated: 2026-01-02T03:04:05.000Z
   app.example.com {
       encode zstd gzip
       reverse_proxy 127.0.0.1:3000
   }
   ```
   TLS 模式：`auto`（Caddy 自动 HTTPS）、`internal`（追加 `tls internal` 自签）、`off`（地址使用 `http://<domain>`）。
3. **写入与系统接入**：每次新建/更新/删除站点或变更 WAF import 都走同一提交流程：
   - 先写站点文件，再运行 `caddy validate --config <托管 Caddyfile> --adapter caddyfile`；
   - 若配置了 `PANEL_CADDY_SYSTEM_FILE`：把 LitePanel 标记的 `import <托管 Caddyfile>` 块并入该系统主配置（首次或块变化前备份到 `<PANEL_CADDY_SYSTEM_FILE>.litepanel.bak`），运行 `caddy validate --config <系统主配置> --adapter caddyfile`，再执行 `systemctl reload caddy.service`；
   - 校验失败、超时、命令缺失、reload 失败或写入异常时自动恢复：还原系统主配置（若本次改过）、恢复或删除站点文件，若已尝试 reload 则再 reload 旧配置；返回 `CADDY_ROLLED_BACK`，界面明确提示是否“回滚未完全成功，请人工检查”。
   - 面板进程需对 `PANEL_CADDY_SYSTEM_FILE` 可写、对托管目录可写，并具备 reload `caddy.service` 的权限（systemd 单元下通常需最小 polkit 规则或由独立助手承担）；否则会如实失败并回滚。
4. **未配置 `PANEL_CADDY_SYSTEM_FILE` 时**：面板只写托管目录并校验；管理员需自行在系统主配置中 `import /var/lib/litepanel/caddy/Caddyfile` 并 reload Caddy。
5. **证书到期扫描**：配置 `PANEL_CADDY_CERT_DIR` 后，只读扫描该目录下（最多 100 个、深度 6 层）`.crt`/`.pem`/`.cer`，在网站页显示到期天数、是否过期与最近错误；不签发、不续期、不修改证书。

### Coraza WAF（观察 / 防护 / 撤销）

- 前置条件：Caddy 需以 Coraza WAF 模块构建；`PANEL_WAF_CRS_DIR` 指向含 `crs-setup.conf` 与至少一个 `rules/*.conf` 的 OWASP CRS 目录。未配置时 WAF 列表仍可只读查看，但写入返回 422。
- 站点 WAF 片段写入 `<PANEL_CADDY_DIR>/waf/<domain>.waf.caddy`，状态保存在 `<PANEL_DATA_DIR>/waf/state.json`；同时在站点配置中维护带标记的 WAF `import` 行。
- 观察模式写入 `SecRuleEngine DetectionOnly`，防护模式写入 `SecRuleEngine On`，撤销会移除站点 WAF import 并删除片段；所有变更都会触发托管 Caddy 配置校验（配置了系统接入时同样进入系统校验与 reload 流程），失败自动恢复旧片段与旧站点配置。
- 本功能只管理引擎模式与 CRS include，不提供规则编辑器、日志平台、IP 黑名单或自定义拦截响应；CRS 规则升级与 Caddy 实际是否已加载 Coraza 模块仍需管理员负责。

### Git 固定提交静态站点

- 仅操作 `PANEL_GIT_PROJECTS` 白名单内项目；请求只接受完整 40 或 64 位小写十六进制提交 SHA，不接受分支、标签、短 SHA 或工作区未提交内容。
- **隔离预览**：使用固定 `git` 参数导出该提交的 `git archive`，检查归档大小/条目/路径后，在 `PANEL_SITE_PREVIEW_DIR`（默认 `<PANEL_DATA_DIR>/previews/<project>`）下隔离解包并生成文件清单与 SHA-256；默认最多保留 3 个预览。
- **发布**：重新校验预览文件清单与哈希，复制到发布记录目录的暂存位置后，原子切换项目的 `deployDir`（默认 `<PANEL_FILES_ROOT>/sites/<name>`）；旧发布目录保留为 `previous`，最多保留 6 个发布记录，失败时尝试恢复原发布目录。
- **回滚**：校验上一发布记录文件后再次原子切换 `deployDir`，当前版本转为可再次回滚的 `previous`；没有可回滚版本时返回 404。
- **边界**：只读取固定提交的归档内容，**不运行仓库脚本、构建/安装命令、Git 钩子、子模块拉取或 Git LFS 下载**，也不自动执行 `npm run build` 等步骤；需要构建的站点应预先把产物提交到仓库，或由管理员在外部完成构建。默认上限：归档 32 MiB、预览 64 MiB、2000 个文件。

---

## 六、依赖与外部命令说明

| 功能 | 依赖 | 使用方式 | 缺失时表现 |
| --- | --- | --- | --- |
| 服务状态/日志/重启 | `systemctl` / `journalctl` | 固定子命令与白名单单元 | 状态显示“读取失败”；日志/重启返回 503/502/504 并说明原因 |
| Docker 列表/日志/启停/诊断 | `docker` CLI | 固定子命令与白名单容器（`logs`/`start`/`stop`/`restart`/`inspect`/`stats`/`port`/`events`） | 列表显示错误提示；日志/诊断/操作返回 503/502/504 |
| Compose 项目 | `docker compose`（v2 插件） | 固定 `--project-name/--project-directory/-f` 与子命令（`ps`/`logs`/`up`/`pull`/`stop`/`restart`） | 返回 503/502/504 并提示，不执行任何 shell |
| Caddy 校验/预检 | `caddy`；可选 `getent`、`ss` | `caddy validate --config ... --adapter caddyfile`；预检只读 | 校验失败自动回滚并返回 503 `CADDY_ROLLED_BACK`；预检命令缺失标记“未知” |
| Git 静态站点 | `git` | `git archive` 固定提交；不执行构建/钩子 | 返回 503/502/504，预览/发布失败不切换发布目录 |
| SQLite 备份 | `sqlite3` | `sqlite3 <db> ".backup '<临时路径>'"` | 返回 503 并提示安装 `sqlite3` |

所有命令都通过 `execFile(file, args, { shell: false, timeout, maxBuffer })` 执行；输出会做私钥块、`Bearer`、URL 账号密码、`password/token/secret/api_key` 等字段脱敏，并限制大小。**面板不提供任意命令、终端或自定义脚本执行功能。**

---

## 七、systemd 部署

提供三个文件：

- `scripts/install.sh`：以 root 运行，创建专用非登录系统用户 `litepanel`，安装程序（含 `scripts/` 下的升级/校验/密码工具）到 `/opt/litepanel`，创建 `/var/lib/litepanel/{files,backups,caddy}`，首次生成 `/etc/litepanel/litepanel.env`（默认 `PANEL_ENABLE_WRITES=0` 只读、`PANEL_TOKEN_FILE=/var/lib/litepanel/token`），安装并启用 `litepanel.service`。需要 Node.js 22+ 且已安装于 `PATH`（安装器会把实际 node 路径写入单元）。
- `scripts/litepanel.service`：非 root、`ProtectSystem=strict`、`NoNewPrivileges=true`、`PrivateTmp=true`、`RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`、`ReadWritePaths=/var/lib/litepanel` 等加固项，仅允许写入数据目录。
- `scripts/uninstall.sh`：停止并移除服务、程序与环境配置；默认保留 `/var/lib/litepanel` 与 `litepanel` 用户，`--purge` 才删除数据目录和用户。

```bash
sudo bash scripts/install.sh
sudo cat /var/lib/litepanel/token      # 读取当前令牌
ssh -N -L 8765:127.0.0.1:8765 user@server
# 需要写操作时：
sudoedit /etc/litepanel/litepanel.env  # 设置 PANEL_ENABLE_WRITES=1 等
sudo systemctl restart litepanel
sudo bash scripts/uninstall.sh [--purge]
```

### 管理员密码模式配置（可选）

```bash
# 1) 生成密码哈希文件（从标准输入读取，不进入 shell 历史；不传 --out 则打印 scrypt$... 供 PANEL_PASSWORD_HASH 使用）
sudo bash -c 'read -rs PW; printf "%s" "$PW" | node /opt/litepanel/scripts/hash-password.mjs --out /var/lib/litepanel/admin-password'
sudo chown litepanel:litepanel /var/lib/litepanel/admin-password
sudo chmod 0600 /var/lib/litepanel/admin-password
# 2) 编辑 /etc/litepanel/litepanel.env，启用：
#    PANEL_AUTH_MODE=password
#    PANEL_PASSWORD_FILE=/var/lib/litepanel/admin-password
sudo systemctl restart litepanel
# 3) 浏览器打开页面输入管理员密码；令牌文件（PANEL_TOKEN_FILE）仍保留，旧 Bearer 客户端与 #token= 直达继续可用
```

### 离线发布、升级与回退（`scripts/release.sh` / `scripts/upgrade.sh`）

- **构建发布包**（在源码目录、本机使用签名私钥）：`PANEL_SIGNING_KEY=/path/private.pem PANEL_DIST_DIR=/path/dist bash scripts/release.sh`
  - 收集程序文件（不含测试、不含 `data/`、不含私钥），生成 `release.json`（版本 + 逐文件大小与 SHA-256）、用私钥签名（Ed25519 优先，也支持 RSA/ECDSA），输出 `litepanel-<版本>.tar.gz`、`litepanel-<版本>.tar.gz.sig`、`litepanel-<版本>.tar.gz.sha256` 与 `litepanel-<版本>.release.json`；
  - `scripts/sign-release.mjs` 生成签名，`scripts/verify-release.mjs` 执行离线校验（清单格式、路径安全、无符号链接/特殊文件、无清单外文件、逐文件 SHA-256、公钥签名、可选 `--version` 匹配）。
- **升级**（root + systemd；离线包 + **独立渠道提供的公钥**）：
  ```bash
  sudo bash /opt/litepanel/scripts/upgrade.sh \
    --package /path/litepanel-3.1.0-rc.2.tar.gz --pubkey /path/release-pub.pem --version 3.1.0-rc.2
  ```
  1. 互斥锁 `/run/litepanel-upgrade.lock`；解包到临时目录（拒绝绝对路径/`..`/链接/特殊文件）；
  2. 调用 `verify-release.mjs` 校验清单、逐文件 SHA-256 与签名（默认取 `<包>.sig`，也可 `--signature` 指定；失败立即退出，不触碰现网）；
  3. 迁移前创建 `/var/lib/litepanel-upgrade-snapshots/pre-upgrade-*.tar.gz`（0600）与 unit 备份；不修改 `/etc/litepanel/litepanel.env`；
  4. 新版本先复制到 `/opt/litepanel.next`，再切换到 `/opt/litepanel`，旧版本保留为 `/opt/litepanel.previous`；
  5. 重启 `litepanel.service` 并等待健康检查（服务 active、/healthz 返回新版本号，兼容旧版 /api/meta，最多尝试 30 次）；
  6. **健康检查失败自动回退**：停止服务、新目录改名保留为 `/opt/litepanel.failed-*`、切回 `/opt/litepanel.previous`、恢复升级前数据快照与 unit 并重启旧版；若旧版也失败会保留全部现场并以非零退出，**不会**自动删除失败目录或快照。
- **一键回退到上一版本**：`sudo bash /opt/litepanel/scripts/upgrade.sh --rollback`（先为当前数据创建 `pre-rollback` 快照，切回上一版本并恢复最近一次 `pre-upgrade` 数据快照；加 `--keep-data` 只切程序不恢复数据；回退后健康检查失败会自动恢复回退前状态）。
- 限制与注意：升级脚本不处理跨大版本的数据格式迁移、不自动合并环境变量；不删除旧数据快照；`/var/lib/litepanel` 中的备份、恢复前快照、审计随数据快照一起备份/恢复；快照目录需要与数据目录同级的可写空间（默认 `/var/lib/litepanel-upgrade-snapshots`，root 0700）。
- **性能基线脚本**（`scripts/perf-baseline.mjs`，Node 22+，零依赖）：对运行中的面板预热后按固定间隔探测 `/api/stats`（`--mode page`）或 `/api/meta`（`--mode idle`），在 Linux 上读取 `/proc` 统计主进程及子进程树的 RSS 与 CPU，输出 JSON 报告与自定门禁（RSS < 80 MiB、空闲 CPU 均值 < 单核 1%、监控 API P95 < 200 ms）：
  ```bash
  node /opt/litepanel/scripts/perf-baseline.mjs --url http://127.0.0.1:8765 \
    --token-file /var/lib/litepanel/token --pid "$(systemctl show -p MainPID --value litepanel)" \
    --mode page --warmup 60 --duration 1800 --poll-ms 5000 --out perf-page.json
  ```
  非 Linux 平台会跳过资源项并在报告中标记 `unavailable`；门禁阈值是本项目自定基线，不是竞品对比数据；60 秒预热与 30 分钟测量仅为示例，长期趋势需另行采集。
- **真实 Linux 隔离验收脚本**（`scripts/e2e-linux.sh`）：仅面向装有 Docker 且可联网的一次性 Linux 主机，使用一次性 `--rm` 容器（Debian 12 / Ubuntu 24.04）验证安装、只读/写模式、二次确认、Caddy 校验、重复安装保留数据、签名发布包构建、连续升级、篡改包被拒、坏版本自动回退、一键回退与卸载保留数据。必须显式 `PANEL_E2E_CONFIRM=1` 才会运行，测试套件**不会自动执行**，日志输出到 `artifacts/e2e/`。本阶段仅编写并做静态检查，未实际运行。

### 独立最小权限特权助手（可选）

为落实“Web/面板进程不持有宿主 Docker 套接字或通用 sudo，特权操作交由独立助手再次校验白名单”的部署模型，提供零依赖助手与部署示例：

- `scripts/litepanel-helper.mjs`：仅支持 Linux/Unix，拒绝 root 启动，默认监听 `/run/litepanel-helper/helper.sock`（0660）。请求为单行 JSON `{version:1, action, target, timestamp, nonce, signature}`，其中 `signature = HMAC-SHA256(secret, "litepanel-helper-v1\n<version>\n<action>\n<target>\n<timestamp>\n<nonce>")` 的十六进制值。助手校验签名、±时间窗（默认 30 秒，`PANEL_HELPER_WINDOW_SECONDS` 5–120）与一次性 nonce（窗口内重放返回 `REPLAY`），再独立按助手自身白名单映射固定命令与固定参数数组：`systemd.restart`、`docker.start|stop|restart`、`caddy.validate`（target 仅 `system`/`managed`）、`caddy.reload`（仅 `caddy.service`）。未知动作、白名单外目标、任意路径、符号链接/非普通文件、无可执行权限的命令均拒绝；`execFile` 固定 `shell:false`、最小环境、超时与输出上限，输出脱敏并截断。
- `scripts/litepanel-helper.service`、`scripts/litepanel-helper.settings.example`、`scripts/litepanel-helper.polkit.rules.example`：部署模板。

```bash
# 1) 专用非 root 用户（不要用 root 运行助手）
sudo useradd --system --no-create-home --shell /usr/sbin/nologin litepanel-helper
sudo install -d -o litepanel-helper -g litepanel -m 0750 /etc/litepanel-helper
sudo install -o root -g litepanel -m 0640 /opt/litepanel/scripts/litepanel-helper.settings.example /etc/litepanel-helper/helper.env
sudo install -o root -g root -m 0644 /opt/litepanel/scripts/litepanel-helper.service /etc/systemd/system/litepanel-helper.service
# 2) 共享 HMAC 密钥：root:litepanel 0640（面板服务用户与助手主组可读，其他用户不可读/不可写）
sudo node -e 'const fs=require("node:fs");const c=require("node:crypto");fs.writeFileSync("/etc/litepanel-helper/secret",c.randomBytes(32).toString("hex")+"\n",{mode:0o640});'
sudo chown root:litepanel /etc/litepanel-helper/secret
sudo chmod 0640 /etc/litepanel-helper/secret
# 3) 编辑 helper.env：独立配置白名单、绝对路径与固定命令路径
sudoedit /etc/litepanel-helper/helper.env
# 4) 按需授予最小权限：Docker 组（等价 root，仅加入助手用户）与 systemd polkit 规则
sudo usermod -aG docker litepanel-helper
sudo install -o root -g root -m 0644 /opt/litepanel/scripts/litepanel-helper.polkit.rules.example /etc/polkit-1/rules.d/50-litepanel-helper.rules
# 如 PANEL_SYSTEMD_SERVICES 增加其他单元，必须同步编辑 polkit 规则中的精确单元/动作
sudo systemctl daemon-reload
sudo systemctl enable --now litepanel-helper.service
# 5) 可选：在 /etc/litepanel/litepanel.env 中显式启用 Web 面板接入（默认关闭）
#    PANEL_HELPER_ENABLE=1
#    PANEL_HELPER_SECRET_FILE=/etc/litepanel-helper/secret
#    PANEL_HELPER_SOCKET=/run/litepanel-helper/helper.sock
#    PANEL_HELPER_CLIENT_TIMEOUT_MS=35000
sudo systemctl restart litepanel.service
```

- 权限模型：助手以 `litepanel-helper:litepanel` 运行，`NoNewPrivileges=true`、`CapabilityBoundingSet=`、`ProtectSystem=strict`，只可写自己的 `/run/litepanel-helper` 运行时目录；不持有通用 sudo。Docker 管理仅通过把助手用户加入 `docker` 组；systemd 仅通过精确 polkit 规则；Caddy 校验只需对白名单配置只读访问。**不要把 `litepanel` 面板用户加入 `docker` 组，也不要把服务改为 root。**
- 密钥与套接字：面板与助手共享同一 HMAC 密钥（0640 `root:litepanel`），因此面板服务用户可读该文件；套接字 0660、目录 0750，同组可连接，其他本地用户不可读密钥或连接。密钥泄露等价于可提交白名单内动作，应按敏感凭据保护并轮换（轮换后重启助手与调用方）。
- 助手环境变量：`PANEL_HELPER_SOCKET`、`PANEL_HELPER_SECRET_FILE`、`PANEL_HELPER_WINDOW_SECONDS`、`PANEL_SYSTEMD_SERVICES`、`PANEL_DOCKER_CONTAINERS`、`PANEL_CADDY_DIR`、`PANEL_CADDY_SYSTEM_FILE`、`PANEL_HELPER_SYSTEMCTL`、`PANEL_HELPER_DOCKER`、`PANEL_HELPER_CADDY`；示例见 `scripts/litepanel-helper.settings.example`，与 Web 面板的环境文件分开管理。
- **Web 面板可选客户端（默认关闭）**：`scripts/litepanel-helper.mjs` 同时导出 `createHelperClient`（`src/helper-client.mjs` 为面板侧薄封装），仅在面板环境显式设置 `PANEL_HELPER_ENABLE=1` 时启用；启用时还需 `PANEL_HELPER_SECRET_FILE`（默认建议 `/etc/litepanel-helper/secret`）与绝对路径 `PANEL_HELPER_SOCKET`（默认 `/run/litepanel-helper/helper.sock`），可选 `PANEL_HELPER_CLIENT_TIMEOUT_MS`（1000–120000，默认 35000）。密钥只从文件读取并校验绝对路径、非符号链接、非组/其他可写、非其他可读、32–4096 字节；不写入 `/api/meta`、日志或错误消息，且禁止位于 `PANEL_FILES_ROOT`、`PANEL_DATA_DIR`、`PANEL_BACKUP_DIR` 内；密钥缺失/非法时面板拒绝启动。
- **接入范围与失败语义**：启用后 `systemd.restart`、`docker.start|stop|restart`、Caddy 的 `caddy.validate`（`managed`/`system`）与 `caddy.reload`（`caddy.service`）全部经助手 Unix 套接字执行；每次请求重新签名 HMAC-SHA256、使用一次性随机 nonce 与当前时间戳，客户端自带总超时、请求 16 KiB / 响应 64 KiB 上限，响应异常/过大/超时/断连均直接报错（502/503/504/403），**绝不回退本机直调**；助手仍会按其独立白名单与路径配置再次校验，拒绝时面板返回失败且不执行本机命令。未启用时保持原有本机执行器行为。systemd 状态/日志、Docker 列表/日志/诊断/统计等只读命令不在助手动作范围内，仍由面板本机只读执行；Compose 仍走本机 `docker compose`。`/api/meta` 仅返回 `helper.enabled` 布尔值。

### systemd 部署与权限说明

- 服务默认以 `litepanel` 非特权用户运行，**没有** `CAP_*`、**没有** root、**不会**加入 `docker` 组，也不加载 Docker 套接字。
- 因此在该单元下：
  - 写入受限文件目录、备份、模板、审计、设置、Caddy 托管目录写入（只要 `PANEL_CADDY_DIR` 在 `/var/lib/litepanel` 内）可正常工作；
  - 重启白名单 systemd 服务、reload 系统 Caddy 通常会被 polkit 拒绝（日志/界面会显示失败原因）；如需启用，请由管理员编写最小化 polkit 规则、交由独立助手，或调整单元权限，**不要**把 `User` 改为 root；
  - Docker / Compose 管理需要管理员另行决定是否授予 `docker` CLI 权限（加入 `docker` 组或等价授权），且仅 Linux 可用；更推荐仅把权限授予独立助手并保持面板无特权；
  - **系统 Caddy 接入**（`PANEL_CADDY_SYSTEM_FILE`）需要对主配置文件的写权限，`PANEL_CADDY_CERT_DIR` 与 `PANEL_WAF_CRS_DIR` 需要只读访问；`PANEL_COMPOSE_PROJECTS` 目录与 `PANEL_GIT_PROJECTS` 仓库需要面板运行用户可读、Compose 操作需要其可执行 `docker compose`；
  - `PANEL_FILES_ROOT` / `PANEL_CADDY_DIR` 若改到 `/var/lib/litepanel` 之外，必须同步调整单元中的 `ReadWritePaths`，否则会因只读系统保护而失败。
- 手动运行 `node server.mjs` 时同样拒绝 root 启动。

---

## 八、安全设计摘要

- **网络面**：仅绑定 `127.0.0.1`；应通过 SSH 隧道访问；面板本身不终结 TLS、不面向公网。
- **鉴权**：`/api/auth/login`、`/api/auth/session` 公开（登录本身受限速与审计保护），其余 `/api/*` 需要 `Authorization: Bearer <令牌>`（大小写不敏感匹配 `Bearer` 方案名，常量时间比较）或有效的管理员会话 Cookie；旧 Bearer 在密码模式下继续兼容。会话 ID、CSRF 令牌使用 `crypto.randomBytes` 生成，仅存于进程内存（重启即失效）；Cookie `lp_session` 为 `HttpOnly` + `SameSite=Strict`，CSRF 采用双提交（`lp_csrf` + `X-CSRF-Token`）；登录失败按来源 IP + 账号限速锁定。静态资源只有 `/`、`/index.html`、`/app.js`、`/styles.css`、`/favicon.ico`，不提供源码或数据文件。
- **来源校验**：默认仅同源；`Origin` 不匹配主机且不在 `PANEL_ALLOWED_ORIGINS` 时返回 403；拒绝 `Sec-Fetch-Site: cross-site` 的未授权跨站请求；CORS 只回显精确白名单来源。响应该带 CSP（`script-src 'self'`、`object-src 'none'`、`frame-ancestors 'none'`）、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Cache-Control: no-store`。
- **写入面**：默认只读，显式 `PANEL_ENABLE_WRITES=1` 才开放；写操作需要绑定“动作 + 规范化目标 + 载荷摘要”的 120 秒一次性确认令牌（`/api/confirm` 返回 `digest`，确认消费时重新计算并常量时间比较；文件写入绑定 `sha256`、上传绑定目标与内容哈希、Compose/WAF/静态站点绑定其目标与关键参数，旧调用未带摘要仍兼容）；全部进入审计。
- **文件系统**：受限目录内逐级 `lstat` 拒绝符号链接（包括列表中的链接、目标为链接、上传/恢复覆盖链接）；拒绝 `..`、绝对路径、反斜杠、控制字符、Windows 保留字符；写入使用同目录临时文件 + `rename` 原子替换；恢复/回退先暂存到受限目录内的临时目录并校验摘要，再逐个原子切换，失败自动回退；删除仅普通文件或空目录；数据/备份/Caddy/令牌文件与受限文件目录相互隔离。
- **归档与静态站点**：`src/tar.mjs` 为纯 Node ustar+gzip 实现，只接受普通文件/目录条目（跳过 `git archive` 的 `pax_global_header` 元数据头）、校验头部校验和、拒绝重复/越界/链接/特殊文件条目、限制条目数与解压大小；Git 静态站点只对白名单仓库执行固定 `git archive` 并校验归档与解包，不执行仓库脚本/构建/钩子；发布/回滚使用暂存目录 + 原子切换并保留上一版本。
- **Compose 与 WAF**：Compose 只接受白名单项目与固定子命令/显式 `-f`，拒绝 `build`/`include`/`extends`、符号链接与越界文件，更新前记录配置与镜像摘要快照，失败自动恢复；WAF 只写托管片段并把 `SecRuleEngine` 限制为 `DetectionOnly`/`On`，CRS 目录必须存在且非符号链接，失败自动恢复旧片段与站点配置。
- **命令执行**：`src/runner.mjs` 仅接受合法命令名和字符串参数数组，`execFile` 无 shell，强制超时与输出上限；错误输出脱敏后返回有限摘要。
- **独立助手**：`scripts/litepanel-helper.mjs` 拒绝 root，监听 0660 Unix 套接字；请求必须携带 HMAC-SHA256 签名、时间戳与一次性 nonce，助手独立再次校验白名单、拒绝符号链接并构造固定命令参数，使用 `shell:false`、最小环境、超时/输出上限与输出脱敏；套接字协议本身不提供任意命令或任意路径参数。Web 侧 `createHelperClient` 仅在 `PANEL_HELPER_ENABLE=1` 时启用，密钥从受保护文件懒加载且不暴露给 API/日志/错误，超时与请求/响应大小均有限制；启用后特权动作失败即终止，不回退本机直调。
- **进程**：`server.mjs` 拒绝 root；`server.mjs` 检查 Node 主版本 >= 22；助手入口同样拒绝 root 且仅支持 Linux/Unix。

---

## 九、HTTP API 一览

所有接口（除静态资源、`OPTIONS` 预检、`/api/auth/login` 与 `/api/auth/session`）都需要 `Authorization: Bearer <令牌>` 或有效的 `lp_session` 会话 Cookie；会话 Cookie 下的非 `GET/HEAD` 请求还需 `X-CSRF-Token`（与 `lp_csrf` Cookie 一致）。JSON 写请求需要 `Content-Type: application/json`；上传使用 `application/octet-stream`。错误响应形如 `{ "error": "中文消息", "code"?: "...", "detail"?: "..." }`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/auth/session` | 返回当前认证状态、模式与（会话模式下的）CSRF 令牌；未认证 `401` |
| POST | `/api/auth/login` | 密码模式 `{password}` 或令牌模式 `{token}`（或 `{password}`）换取短时会话 Cookie；失败限速 `429` + `Retry-After`，锁定与失败计入审计 |
| POST | `/api/auth/logout` | 销毁当前会话并清除 Cookie（会话模式需 CSRF；Bearer 调用仅记审计，不影响 Bearer 令牌） |
| GET | `/api/meta` | 版本、主机、写入开关、白名单、目录、限制、允许来源、`authMode`、`fleet/trash/metrics/auditChain` 与 `paths` 摘要、设置加载告警 |
| GET | `/api/stats` | 监控指标、60 秒历史、`perf`（请求耗时/事件循环延迟/持久化状态），同时评估本地告警 |
| GET | `/api/stats/history?hours=` | 持久化指标历史（默认 24 小时，范围 1–168 小时；降采样最多 600 点，返回 `{hours,from,to,persisted,persistDir,retentionDays,files,rawPoints,points}`） |
| GET | `/api/stats/stream` | SSE 实时指标流（`text/event-stream`，首帧 `event: stats`，每秒广播、15 秒心跳；需 Bearer 或会话鉴权） |
| POST | `/api/confirm` | `{action, payload}` → `{token, expiresAt, summary, action, digest}`（仅写模式；`action` 必须在可写动作清单内；令牌绑定目标与载荷摘要） |
| GET | `/api/files?path=` | 列出受限目录（目录在前，链接标记为 `link`） |
| GET | `/api/files/read?path=` | 读取文本（`{content, sha256, binary, tooLarge, size, ...}`） |
| GET | `/api/files/download?path=` | 下载普通文件（`Content-Disposition: attachment`） |
| PUT | `/api/files/write` | `{path, content, sha256?, createOnly?, contentSha256?}` 写入/新建（需确认 `files.write`；确认摘要绑定路径与预期内容哈希，实际内容与 `contentSha256` 不一致返回 `409 CONTENT_DIGEST_MISMATCH`） |
| POST | `/api/files/mkdir` | `{path}` 新建文件夹（需确认 `files.mkdir`） |
| POST | `/api/files/upload?path=<目录>&name=<文件名>&sha256=` | 原始字节上传（`application/octet-stream`，需确认 `files.upload`；`sha256` 绑定上传内容，不一致返回 `409 CONTENT_DIGEST_MISMATCH`） |
| POST | `/api/files/delete` | `{path}` 兼容旧语义：仅文件或空目录（非空目录 `409`），实际移入回收站并返回 `trashId`（需确认 `files.delete`） |
| POST | `/api/files/rename` | `{path, name}` 同目录重命名（需确认 `files.rename`；同名 `409`、目录/文件冲突 `409`） |
| POST | `/api/files/move` | `{path, to}` 移动到目标目录 `to`（需确认 `files.move`；目标不存在 `404`、移入自身/子目录 `400`、同名 `409`） |
| POST | `/api/files/copy` | `{path, to}` 复制文件或目录到目标目录 `to`（需确认 `files.copy`；同名 `409`，失败自动回滚已复制内容） |
| POST | `/api/files/trash` | `{path}` 递归删除文件/目录到回收站（需确认 `files.trash`；拒绝符号链接 `403`、越界 `400`） |
| GET | `/api/files/zip?path=a&path=b` | 多选文件/目录流式打包下载（`application/zip`，store 不压缩，不跟随符号链接；无参数 `400`） |
| GET | `/api/trash` | 回收站列表与容量/保留策略摘要（含 `writeEnabled`） |
| POST | `/api/trash/restore` | `{id}` 从回收站恢复到原路径（需确认 `files.restore`；原路径冲突 `409`、跨盘 `409 TRASH_CROSS_DEVICE`） |
| POST | `/api/trash/purge` | `{id}` 永久删除单条回收站条目（需确认 `files.purge`） |
| POST | `/api/trash/empty` | 清空回收站（需确认 `files.trash.empty`） |
| POST | `/api/trash/prune` | 清理超过保留期的回收站条目（需确认 `files.trash.prune`） |
| GET | `/api/backups` | `{backups, snapshots, schedule, state, writeEnabled, authMode}`；`snapshots` 为恢复前快照列表 |
| POST | `/api/backups/create` | `{kind: "files"\|"sqlite", path}`（需确认 `backup.create`） |
| POST | `/api/backups/preview` | `{id}` 恢复预演（只读，不需确认）：返回格式/完整性校验、逐文件 create/overwrite/unchanged/conflict、汇总、空间预检 |
| POST | `/api/backups/restore` | `{id}` 执行恢复并自动创建恢复前快照（需确认 `backup.restore`）；完整性校验失败 `400`、冲突 `409`、空间不足 `507` |
| POST | `/api/backups/rollback` | `{id}` 回退到快照（需确认 `backup.rollback`），回退前另存安全快照 |
| POST | `/api/backups/delete` | `{id}`（需确认 `backup.delete`） |
| GET | `/api/services` 或 `/api/systemd` | systemd 白名单状态 |
| GET | `/api/systemd/logs?unit=&lines=` | 白名单服务日志（脱敏、限长） |
| POST | `/api/systemd/restart` | `{unit}`（需确认 `systemd.restart`） |
| GET | `/api/docker` | Docker 白名单容器列表 |
| GET | `/api/docker/logs?name=&lines=` | 容器日志（脱敏、限长） |
| GET | `/api/docker/inspect?name=` | 白名单容器只读诊断：状态/健康/退出码/重启次数/镜像摘要/启停时间/最近一小时事件（事件字段同样脱敏） |
| GET | `/api/docker/stats?name=` | 白名单容器一次性资源快照（CPU/内存/网络/块 IO/PIDs） |
| GET | `/api/docker/port?name=` | 白名单容器端口映射（仅输出映射字段） |
| GET | `/api/docker/doctor` | Docker 权限自检：只读 `lstat` 套接字元数据与当前用户组，不打开套接字、不执行 sudo |
| POST | `/api/docker/action` | `{name, action: "start"\|"stop"\|"restart"}`（需确认 `docker.<action>`） |
| GET | `/api/compose` | 受信 Compose 项目列表、可用性、配置摘要与快照列表 |
| GET | `/api/compose/ps?name=` | 白名单 Compose 项目服务状态（`docker compose ... ps --format json`） |
| GET | `/api/compose/logs?name=&lines=` | Compose 项目日志（10–500 行，脱敏、尾部截断） |
| POST | `/api/compose/action` | `{name, action: "up"\|"pull"\|"stop"\|"restart"}`（需确认 `compose.<action>`；仅固定子命令） |
| POST | `/api/compose/update` | `{name}` 先记录配置与镜像快照，再 `pull` + `up -d --no-build` 并检查服务；失败自动恢复旧镜像标签/配置并返回 `COMPOSE_ROLLED_BACK`（需确认 `compose.update`） |
| POST | `/api/compose/rollback` | `{name}` 回滚最近 Compose 快照并 `up -d --no-build --force-recreate`；无快照返回 404（需确认 `compose.rollback`） |
| GET | `/api/caddy` | 托管目录信息、站点列表、系统接入状态、reload 记录与证书扫描 |
| POST | `/api/caddy/preview` | `{domain, port, tls}` → `{site, config}`（只读预览，无需确认） |
| POST | `/api/caddy/preflight` | `{domain, port, tls}` → DNS/80/443/后端端口检查结果（只读，无需确认，不写入） |
| POST | `/api/caddy/apply` | `{domain, port, tls}` 写入并校验；配置系统接入时备份并合并主配置、校验并 reload，失败回滚（需确认 `caddy.apply`） |
| POST | `/api/caddy/delete` | `{domain}` 删除站点并校验（失败恢复），同时清理该站点 WAF 片段/状态（需确认 `caddy.delete`） |
| GET | `/api/waf` | WAF 状态、CRS 配置、托管片段与各站点模式（只读） |
| POST | `/api/waf/apply` | `{domain, mode: "observe"\|"protect"}` 写入 Coraza 片段并更新站点带标记 import，校验失败回滚（需确认 `waf.observe` / `waf.protect`） |
| POST | `/api/waf/revoke` | `{domain}` 移除站点 WAF import 并删除片段，校验失败回滚（需确认 `waf.revoke`） |
| GET | `/api/sites` | 受信 Git 静态站点项目、发布历史、预览列表（只读） |
| GET | `/api/sites/preview?project=&previewId=&file=` | 只读读取隔离预览中的文件（默认 `index.html`，大文件/二进制只返回元信息） |
| POST | `/api/sites/preview` | `{project, commit}` 仅接受完整 40/64 位小写十六进制提交，`git archive` 隔离预览（需确认 `site.preview`） |
| POST | `/api/sites/publish` | `{project, previewId}` 校验预览后原子发布到项目 `deployDir`（需确认 `site.publish`） |
| POST | `/api/sites/rollback` | `{project}` 回滚到上一发布版本；无可回滚版本返回 404（需确认 `site.rollback`） |
| GET | `/api/templates` | 模板列表 |
| POST | `/api/templates/preview` | `{id}` → 模板文件内容 |
| POST | `/api/templates/apply` | `{id, path}` 写入新文件（需确认 `templates.apply`） |
| GET | `/api/audit?limit=&offset=&action=&ok=&from=&to=` | 审计分页查询（倒序，每页最多 500 条；`action` 支持精确或前缀如 `files.`；覆盖轮转归档，返回 `chain` 最近校验状态） |
| GET | `/api/audit/verify` | 重新逐文件逐行校验哈希链，返回 `{ok,total,chain,legacy,anchor,head,brokenAt,errors,files,checkedAt}` |
| GET | `/api/audit/export?format=csv\|json&action=&ok=&from=&to=` | 导出审计（附件下载；CSV 含 `time,action,target,ok,status,message,remote,prevHash,hash`；JSON 含 `schema: litepanel-audit-export/1`；最多 10 万条） |
| GET | `/api/fleet` | Fleet 聚合状态：`{enabled,intervalSec,timeoutMs,lastPollAt,polling,nodes,summary,centerVersion,writeEnabled}`（不回显节点令牌） |
| POST | `/api/fleet/refresh` | 立即轮询全部节点并返回最新聚合（只读操作，无需确认） |
| POST | `/api/fleet/node` | `{op: "add"\|"update"\|"remove", id?, name?, url?, token?}`（需确认 `fleet.add` / `fleet.update` / `fleet.remove`；更新时仅轮换/修改所填字段） |
| GET | `/api/settings` | 当前设置与加载提示 |
| PUT | `/api/settings` | `{settings: {alerts?, backupSchedule?, audit?: {retentionDays?, maxBytes?}}}`（需确认 `settings.update`；保存后审计保留策略立即生效） |
| GET | `/api/alerts` | 告警规则、进行中告警与历史 |

确认动作 `action` 取值：`files.mkdir`、`files.write`、`files.upload`、`files.delete`、`files.rename`、`files.move`、`files.copy`、`files.trash`、`files.restore`、`files.purge`、`files.trash.empty`、`files.trash.prune`、`fleet.add`、`fleet.update`、`fleet.remove`、`systemd.restart`、`docker.start`、`docker.stop`、`docker.restart`、`caddy.apply`、`caddy.delete`、`compose.up`、`compose.pull`、`compose.stop`、`compose.restart`、`compose.update`、`compose.rollback`、`waf.observe`、`waf.protect`、`waf.revoke`、`site.preview`、`site.publish`、`site.rollback`、`backup.create`、`backup.restore`、`backup.rollback`、`backup.delete`、`backup.drill`、`alerts.silence`、`notify.test`、`settings.update`、`templates.apply`。写请求缺少或错用 `X-Panel-Confirm` 返回 `403`（`code: CONFIRM_REQUIRED`），目标或载荷摘要不一致同样拒绝；只读模式返回 `403`（`code: READ_ONLY`）；会话模式缺少 CSRF 返回 `403`（`code: CSRF_FAILED`）；会话失效返回 `401`（`code: SESSION_EXPIRED`）；登录失败/锁定返回 `401`/`429`；内容类型不符 `415`；方法不符 `405`（带 `Allow`）；备份队列满 `429`（`code: BACKUP_QUEUE_FULL`）；回收站恢复冲突 `409`、跨盘 `409 TRASH_CROSS_DEVICE`、超上限 `413`。

---

## 十、测试

```bash
node --check app.js
node --check server.mjs
node --check scripts/litepanel-helper.mjs
node --check src/helper-client.mjs
node --test test/
node --test test/recovery.test.mjs test/auth.test.mjs test/release.test.mjs test/perf.test.mjs test/scripts.test.mjs
node --test test/extended.test.mjs test/helper.test.mjs
```

测试只使用 Node 内置 `node:test`/`node:assert` 与系统临时目录，不依赖本机的 `systemd`/`docker`/`caddy`/`sqlite3`（通过注入假命令执行器模拟成功、失败、超时、命令缺失），不访问网络与真实服务。覆盖：

- 路径/名称/域名/端口/备份编号校验，白名单拒绝，路径穿越与非法字符（负面用例）；
- 确认令牌一次性、过期、动作/目标绑定、重复使用与忽略尝试作废；
- 文件模块：新建/编辑/`sha256` 冲突/`createOnly`/上传上限/二进制与超限读取/删除非空目录/自动建目录/符号链接文件与目录拒绝（平台不支持创建链接时跳过）；
- tar.gz 往返（含中文与超长路径）、损坏/校验和错误/链接条目/路径穿越/重复条目/数量与大小上限；
- 备份：文件备份/子目录备份/恢复/删除/元数据篡改拒绝；SQLite 备份成功、命令缺失、超时、退出码失败、无效输出、恢复；定时调度器未到点、到点执行、保留策略、状态落盘、失败记录、关闭不执行；
- systemd/Docker：白名单状态、缓存、日志脱敏、固定参数、重启/启停成功与失败分类（502/503/504）、平台不支持；
- Caddy：三种 TLS 预览、写入校验、更新/删除、校验失败/命令缺失/超时自动回滚（新文件清除、旧文件恢复）；
- 设置校验与持久化、并发更新、损坏文件告警；告警触发/冷却提醒/恢复/关闭；审计追加/倒序/损坏行/轮转；
- HTTP 集成：静态资源与安全头、401、只读 403、方法/内容类型限制、CORS 与跨站拒绝、非法配置启动失败、确认流程、完整文件/备份/模板/设置/告警/systemd/Docker/Caddy 工作流与审计记录；
- 前端静态检查：`node --check`、无内联脚本/内联事件/`innerHTML`/`eval`、`app.js` 引用的 DOM id 均存在于 `index.html`、页签与面板一一对应、令牌只存 `sessionStorage`、响应式断点；安装脚本与服务单元的必需指令检查；
- 入口冒烟测试：在系统临时目录以子进程启动真实 `server.mjs`（动态空闲端口），校验默认只读横幅、401/令牌鉴权、`/api/meta`、只读拦截、`PANEL_TOKEN_FILE` 内容与权限（非 Windows）以及终止退出，测试结束清理临时目录与子进程；
- 3.0 恢复完整性（`test/recovery.test.mjs`）：`format: 2` 逐文件 SHA-256 清单、dry-run 预览、恢复前快照与一键回退、归档文件被篡改/归档损坏时拒绝且不写入任何文件、旧版 `format: 1` 兼容恢复、恢复中途失败自动回退已提交文件、目标冲突 409、磁盘空间不足 507 且不残留快照；
- 3.0 认证治理（`test/auth.test.mjs`）：scrypt 哈希、密码模式 5 次失败锁定与审计、锁定期间正确密码也拒绝、Cookie 属性（HttpOnly/SameSite/Path）、CSRF 双提交、跨站 `Sec-Fetch-Site`/非法 `Origin` 拒绝、旧 Bearer 在密码模式兼容、退出销毁会话、闲置/绝对过期、令牌模式登录换会话与限速、令牌文件持久化复用与 0600、缺少/非法配置拒绝启动、`hash-password.mjs` 脚本；
- 3.0 发布校验（`test/release.test.mjs`）：Ed25519/RSA 签名与校验通过、文件同长度篡改、清单篡改复用旧签名、额外文件、路径穿越条目、另一把密钥、缺失签名/清单、`--version` 不符与未签名策略；`perf-baseline.mjs` 短时集成测试（参数校验、401、报告结构、不含令牌）；运维脚本静态检查（`node --check`、LF、升级互斥/签名/健康检查/快照恢复/回退关键行）；
- 3.0 阶段二（`test/extended.test.mjs`）：确认令牌载荷摘要绑定与篡改拒绝、Caddy HTTPS 预检（命令缺失/失败/端口冲突）、Caddy 系统接入与 reload 失败自动回滚、Docker `inspect`/`stats`/`port`/`doctor` 只读诊断与脱敏、Compose 受控项目白名单/固定参数/拒绝危险指令、Compose 更新与拉取或重建失败自动回滚及快照回滚、Coraza WAF 观察/防护/撤销与校验失败回滚、Git 固定提交静态站点隔离预览/发布/回滚及不可信提交或文件篡改拒绝；
- 独立助手（`test/helper.test.mjs`）：HMAC 签名/时间窗/一次性 nonce 与重放拒绝、白名单二次校验与固定命令映射、路径白名单与符号链接拒绝、固定执行器 `shell:false`/超时/输出上限/脱敏截断、助手配置与共享密钥文件权限校验；
- 助手客户端与 Web 接入（`test/helper-client.test.mjs`）：真实 IPC 套接字 + 真实助手协议（HMAC 验签、时间窗、一次性 nonce、独立白名单、固定命令映射，命令执行器注入模拟）；客户端超时/响应过大/非法响应/错误密钥均失败关闭且不泄露密钥；`PANEL_HELPER_ENABLE=1` 显式启用与密钥文件位置约束；HTTP 级验证启用后 systemd 重启、Docker 启停、Caddy 校验/重载经助手执行，助手失败/不可用/白名单拒绝时返回错误且本机执行器零调用；未启用时保持本机执行；安装/发布脚本包含助手客户端与 `.example` 模板；
- 3.0 阶段三（`test/stage3.test.mjs`）：AES-256-GCM 备份加密往返/调包/篡改/缺密钥拒绝、新设置字段校验与凭据脱敏、配置目录保护、告警持续时长/状态落盘重启恢复/静默/恢复通知、Webhook 指数退避与去重、Telegram 固定 API（注入 fetch）、本地模拟 SMTP 投递与 AUTH PLAIN、通知测试发送、定时备份远端失败保留本地与恢复后独立保留、每周报表日桶持久化/可用率/安全统计/findings/周偏移、加密备份+异地副本校验下载回读+恢复+演练+篡改拒绝/无密钥拒绝/旧格式兼容的 HTTP 全链路、通知配置脱敏/测试发送/告警触发/静默不外发/恢复通知与静默参数拒绝；
- 3.0 阶段四（`test/stage4.test.mjs`）：Fleet 节点令牌 AES-256-GCM 加密封存（明文不落盘/不回显）、单节点离线隔离、版本偏差/活动告警/备份失败/证书到期聚合、环境变量引导、重名/重地址 409 与令牌轮换/移除、`fleet.add/update/remove` 确认与审计及只读拒绝；指标按天 JSONL 持久化、重启后历史可读、关闭持久化不落盘、请求耗时/事件循环延迟、`/api/stats/history`、SSE 首帧 `event: stats` 与断开清理；文件重命名/移动/复制冲突 409 与移入自身 400、旧 `/api/files/delete` 语义、回收站目录删除/恢复/恢复冲突/非法编号/永久删除/清空/清理、越界与符号链接拒绝、流式 ZIP 结构校验；回收站过期清理与条目上限 413；审计哈希链篡改/删行行号定位、轮转跨文件链延续、重启续链、CSV/JSON 导出与筛选、保留策略清理过期归档、旧日志无 hash 兼容续链；审计设置校验/保存/读取；
- **未在真实 Linux 环境验证**：独立助手真实 Unix 套接字监听与 systemd 启动、`litepanel-helper.service`、polkit 规则与 systemd 重启、`docker` 组权限、真实 `docker compose`/Compose 更新与回滚、真实 `caddy validate`/Coraza 模块与 `systemctl reload caddy.service`、真实 DNS/证书到期扫描。以上以注入执行器模拟测试覆盖分支逻辑（助手客户端/协议已使用真实 IPC 套接字 + 真实 HMAC 校验与独立白名单模拟），部署后需在目标 Linux 主机上按实际路径与权限进行冒烟验证。
- **未自动运行**：`scripts/e2e-linux.sh`（真实 Docker + systemd 容器验收，需 `PANEL_E2E_CONFIRM=1` 手动运行）、`scripts/release.sh` 与 `scripts/upgrade.sh`（需要 Linux 环境与签名私钥/root），以及 Bash 语法检查（本机无 bash）；这些脚本只做了静态检查，实际 Linux 执行结果尚待在有 Docker 的 Linux 主机上验证。

---

## 十一、已知限制与不可用功能（明确说明）

- **单用户单管理员**：没有多账户、角色与细粒度权限；密码模式只有一个管理员账号 `admin`。密码模式默认面向浏览器会话并保留旧 Bearer 兼容；会话保存在进程内存，面板重启后所有会话失效需重新登录。
- **不提供任意命令/终端/Web Shell**，也不支持自定义命令白名单。
- **systemd** 仅支持查看白名单服务的状态/日志与重启；不支持 start/stop、enable/disable、编辑 unit、查看任意 unit。非 root 或缺少 polkit 授权时重启会失败并如实报错。
- **Docker / Compose**：支持 Linux 下白名单容器的列表/日志/启停/重启与只读诊断（`inspect`/`stats`/`port`/事件）以及白名单 Compose 项目的 `ps`/`logs`/`up`/`pull`/`stop`/`restart`/更新/快照回滚；不支持镜像、卷、网络、删除容器或编辑 Compose 文件，不挂载 Docker 套接字（权限自检只读 `lstat`）；Windows/macOS 上面板会明确显示“不支持 Docker 管理”。Compose 更新要求镜像标签可回退且服务状态可被 `docker compose ps` 观察，不会执行 `build`、`include`、`extends` 或仓库脚本。
- **Caddy 与 WAF**：默认只写 `PANEL_CADDY_DIR` 托管目录并校验；配置 `PANEL_CADDY_SYSTEM_FILE` 后才会备份并合并系统主配置、校验并尝试 reload `caddy.service`，失败自动回滚；面板运行用户缺少主配置写权限或 reload 权限时会如实失败（显式启用 `PANEL_HELPER_ENABLE=1` 后，托管/系统配置校验与 `caddy.reload` 改由独立助手执行且失败不回退本机；需保证面板与助手的 `PANEL_CADDY_DIR`/`PANEL_CADDY_SYSTEM_FILE` 路径一致）。WAF 仅切换 Coraza `SecRuleEngine`（`DetectionOnly`/`On`）并维护片段与站点 import，不提供规则编辑、自定义规则、IP 黑名单或日志平台，且要求 Caddy 已以 Coraza 模块构建、CRS 目录已就绪；若系统 Caddy 启动时因其它配置报错，面板无法感知。
- **Git 静态站点**：只对白名单仓库的完整提交 SHA 执行 `git archive` 并隔离解包，不运行仓库脚本、构建/安装命令、Git 钩子、子模块或 LFS；需要构建的站点须预先提交构建产物；默认上限为归档 32 MiB、预览 64 MiB、2000 个文件、保留 3 个预览与 6 个发布；仅 Linux/Unix 语义，不校验发布后站点的业务可用性。
- **SQLite 备份** 需要主机安装 `sqlite3` CLI；未安装时会明确失败（不影响其他功能）。
- **定时备份** 是面板进程内定时器（最小间隔 1 小时，进程启动后按上次运行/当前时间排期），不是系统 cron；面板停止期间不会补跑，也不会在到点前精确唤醒。加密/异地仅依赖管理员预置的密钥文件与预挂载目录，面板不负责挂载、同步工具、密钥轮换或离线保管；异地目录不可用时该次任务标记失败且**不清理本地旧备份**，远端与本地保留策略分别执行。
- **备份加密与演练**：密钥文件泄露即等同于备份可解密，面板不提供密钥管理界面；`ls`/`stat` 元数据（备份编号、时间、大小）仍以明文保存在 `<id>.json`。恢复演练只验证解密/解包与逐文件 SHA-256 一致性，不校验业务可用性，也不替代独立离线备份；演练与调度状态位于本地备份目录，异地上传的是归档与元数据，不自动上传演练历史。
- **告警与外部通知**：告警依赖面板进程内每 5 秒采样与页面访问时的评估（可用率同源），面板停止期间无采样；活动告警/历史/通知投递状态落盘但仅保留有限条数（告警历史默认 60 条、通知历史 50 条、投递记录自动裁剪非重试旧项）。外部通知默认关闭，只支持固定的 Webhook/Telegram/SMTP 模板，不支持任意脚本、短信或自定义请求头；重试由进程内 5 秒定时器驱动，面板重启后待重试投递继续（超过重试上限或用户关闭/更换通道不会自动补发旧事件）。静默只阻止外部通知，不阻止本地告警横幅、历史与审计；SMTP 仅支持 `AUTH PLAIN`，不校验证书链以外的邮件服务器策略，真实投递依赖目标主机可解析/访问 SMTP 主机。
- **文件管理** 仅操作普通文本/二进制文件：在线编辑只针对非二进制且 ≤ 上限的文本；支持重命名、移动、复制、多选/目录流式 ZIP 打包下载与回收站删除/恢复，但不支持解压、权限/属主修改或跨根目录操作；旧 `/api/files/delete` 仍只接受文件/空目录（非空目录需用回收站删除）；上传/模板/备份恢复默认拒绝覆盖已有文件（备份恢复是明确的有意覆盖）。ZIP 为 store 不压缩、不加密格式，条目数与总大小有上限；回收站跨文件系统操作返回 `409 TRASH_CROSS_DEVICE`，不提供单条预览，过期清理与清空不可恢复。
- **多机聚合（Fleet）**：由中心节点按间隔主动轮询各节点的只读 HTTP API，不是实时推送，节点离线/超时会显示为离线并等待下一次轮询；节点令牌以本机 `fleet.key` 加密保存，密钥文件丢失需重新接入节点，面板不提供自动密钥轮换界面，也不通过 Fleet 远程执行任何写操作；仅在本地模拟 HTTP 中验证，未在真实多节点网络端到端验证。
- **指标持久化与 SSE**：历史为按天 JSONL 文本，最多降采样 600 点，查询范围 1–168 小时；持久化保留期外文件在采样时清理；SSE 连接为进程内内存态，面板重启即断开（前端自动重连），慢客户端会跳过部分帧；仅支持回环直连场景，未在反向代理后端到端验证。
- **回收站**：默认位于 `<PANEL_DATA_DIR>/trash`，与受限文件目录跨文件系统时删除/恢复明确失败；容量上限 200 条、单条 512 MiB 为固定内部值；清空、永久删除、过期清理不可恢复；符号链接不能移入回收站。
- **审计哈希链**：用于本机防篡改/误删检测，不是外部可信时间戳或远程存证——能改写审计目录的人可整体重写整条链，旧版无 hash 日志只做兼容计数（`legacy`）；`verify()` 最多读取 64 MiB，导出最多 10 万条；保留策略仅清理超过保留天数的已轮转归档，当前日志始终保留。
- **平台**：面板面向 Linux；在 Windows/macOS 上可运行用于开发/体验文件、备份、Caddy 等与平台无关的功能，但 systemd/Docker 显示不可用，Windows 下符号链接/联接拒绝测试可能因权限自动跳过。
- **TLS/公网**：面板自身只提供 HTTP 回环访问，不内置登录页 HTTPS；远程使用请依赖 SSH 隧道，不要直接把 8765 端口暴露公网。
- **备份恢复完整性**：`format: 2` 备份在预览与恢复时逐文件校验 SHA-256 与整体清单，可防御归档内文件被篡改/损坏；`format: 1` 旧备份仅能做结构与元数据校验（无可校验摘要）。恢复/回退只覆盖备份记录的路径及回退快照记录的路径，不删除备份之外的文件；恢复前快照保存在 `PANEL_BACKUP_DIR/snapshots/`，不会在面板内自动清理（需人工管理磁盘占用）；不校验恢复后的业务可用性。
- **每周报表**：可用率来自面板自身每 5 秒监控采样（指标可读且无活动告警视为可用），不是独立外部探针，面板停机期间无采样会降低覆盖天数；只保存约 14 天日桶，告警事件基于内存/落盘历史（有限条）与最近 500 条审计，回溯周（`offset` 1–4）可能不完整；证书与当前安全态势反映生成报表时的状态而非历史快照。

---

## 十二、目录结构

```
.
├── server.mjs              # 入口：root/Node 版本检查、启动与优雅关闭
├── package.json            # 零依赖，type=module，scripts: start/test
├── index.html              # 单页多页签骨架
├── styles.css              # 深色青绿主题与响应式样式
├── app.js                  # 前端逻辑（鉴权、多主机、页签、确认、监控、CRUD）
├── src/
│   ├── app.mjs             # createPanel：路由、鉴权、同源/CORS、写入口与审计
│   ├── config.mjs          # 环境变量与路径布局校验
│   ├── validate.mjs        # 纯函数规范化/白名单
│   ├── policy.mjs          # 敏感动作目标与确认摘要
│   ├── confirm.mjs         # 一次性确认令牌
│   ├── runner.mjs          # 固定 execFile 执行器与输出脱敏
│   ├── helper-client.mjs   # 可选独立助手客户端封装与错误映射（显式启用才注入）
│   ├── audit.mjs           # JSONL 审计与轮转
│   ├── settings.mjs        # 设置校验与原子持久化
│   ├── monitor.mjs         # CPU/内存/磁盘/负载监控
│   ├── files.mjs           # 受限目录文件操作
│   ├── tar.mjs             # 纯 Node ustar+gzip
│   ├── backup.mjs          # 备份/恢复（format 2 完整性清单、预览、快照/回退）与进程内调度器
│   ├── recovery.mjs        # 恢复事务：恢复前快照、暂存校验、原子切换、失败回滚、快照回退
│   ├── auth.mjs            # scrypt 密码、短时会话、CSRF 双提交、登录限速、Cookie
│   ├── caddy.mjs           # Caddy 配置生成/HTTPS 预检/系统接入/reload 与回滚/证书扫描
│   ├── systemd.mjs         # systemd 白名单
│   ├── docker.mjs          # Docker 白名单与只读诊断/权限自检
│   ├── compose.mjs         # 受信 Compose 项目操作、更新快照与回滚
│   ├── waf.mjs             # Coraza + OWASP CRS 片段、观察/防护/撤销状态
│   ├── staticsite.mjs      # Git 固定提交静态站点隔离预览/原子发布/回滚
│   ├── templates.mjs       # 应用模板
│   ├── alerts.mjs          # 本地阈值告警
│   ├── fleet.mjs           # 多机健康聚合（AES-256-GCM 节点令牌、轮询与下钻）
│   ├── trash.mjs           # 回收站（条目元数据、恢复/永久删除/清空/过期清理）
│   └── zip.mjs             # 纯 Node 流式 store ZIP 打包输出
├── scripts/
│   ├── install.sh          # 安装脚本（root）
│   ├── uninstall.sh        # 卸载脚本（默认保留数据；--purge 彻底清理）
│   ├── litepanel.service   # systemd 加固单元模板
│   ├── litepanel-helper.mjs                 # 独立最小权限助手（Unix 套接字 + HMAC + 白名单固定命令）
│   ├── litepanel-helper.service             # 助手 systemd 加固单元模板
│   ├── litepanel-helper.settings.example    # 助手环境变量示例（部署为 /etc/litepanel-helper/helper.env）
│   ├── litepanel-helper.polkit.rules.example # 助手最小 polkit 规则示例
│   ├── release.sh          # 离线发布包构建（release.json + 签名 + tar.gz + sha256）
│   ├── upgrade.sh          # 升级/一键回退（签名校验、数据快照、健康检查、失败自动回退）
│   ├── verify-release.mjs  # 发布包清单/逐文件 SHA-256/公钥签名校验
│   ├── sign-release.mjs    # 发布清单签名（Ed25519/RSA/ECDSA）
│   ├── hash-password.mjs   # 生成管理员密码 scrypt 哈希（标准输入读取）
│   ├── perf-baseline.mjs   # 性能基线测量与自定门禁
│   └── e2e-linux.sh        # 真实 Linux 一次性容器验收（需手动显式运行，默认不执行）
├── CHANGELOG.md            # 版本实装与限制说明
└── test/                   # node --test 测试（含负面用例；不执行真实 Linux 验收脚本）
```
