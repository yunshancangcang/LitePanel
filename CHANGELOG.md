# 更新日志

## 3.1.0-rc.2

- 安装后显示 SSH 转发命令和浏览器地址，支持自定义本机转发端口以及 Xshell 本地转发。
- 新增 litepanel 管理菜单、账号密码设置、独立 HTTPS 安全入口、证书部署与配置自检。默认仅本机访问。
- 修复密码登录时概览轮询和手动刷新被令牌条件拦截的问题。
- 运行中的商店应用支持按实际映射端口检测 HTTP 响应或数据库 TCP 连通性。
- 真实 VPS 上的 RC2 升级、证书申请续期和 Docker 完整安装仍待验收。

## 3.1.0-rc.1

- 采用侧边导航和浅色工作台，新增运行环境、快捷操作和分类筛选。
- 一键入口自动补齐独立 Node.js，支持 Debian 13 通过面板安装独立 Docker。
- 商店由 8 款扩展至 20 款，加入 Nginx 单页发布、PostgreSQL、Redis、停止后保留卷移除和独立权限。
- 修正公开仓库同步及商店权限提示。实机验收清单见 README。

## 3.0.0-rc.2

- 应用商店和 Docker 商店共用 8 个经过 GitHub Releases 与 GHCR 清单核验的配方。新增独立 Rootless Docker 商店服务、端口预检、启停、摘要固定和二次确认。
- 新增 GitHub 私有仓库同步、签名升级与部署自检。修复持久令牌出现在启动日志、会话模式切换页签不加载、Git Bash 版本读取及发布目录权限问题。
- 仅提供候选版。Docker 执行、Linux 安装升级、回退和 GitHub 升级链路仍需 Linux 实机验收。

## 3.0.0-rc.1（验收修复：独立特权助手客户端接入 Web）

仅补齐独立特权助手的可选客户端与 Web 接入，保持零第三方依赖（Node.js 22+）、默认只读、回环 SSH、旧 Bearer 与既有功能不变；`package.json` 版本仍为 `3.0.0-rc.1`。

### 实装内容

- **助手客户端**：`scripts/litepanel-helper.mjs` 新增并导出 `createHelperClient`（`src/helper-client.mjs` 为面板侧封装与错误映射）。每次执行重新生成时间戳与一次性随机 nonce，按现有协议签名 HMAC-SHA256，经 Unix 套接字发送单行 JSON；校验响应结构并把助手错误映射为面板 `PanelError`。客户端自带总超时（默认 35 秒）、请求 16 KiB 与响应 64 KiB 大小上限，超时、响应过大、非法响应、断连与不可达均失败关闭。
- **显式启用与密钥保护**：`src/config.mjs` 新增 `PANEL_HELPER_ENABLE=1`（默认关闭；仅配置套接字/密钥文件不启用）、`PANEL_HELPER_SOCKET`（绝对路径，默认 `/run/litepanel-helper/helper.sock`）、`PANEL_HELPER_SECRET_FILE`（启用时必填）、`PANEL_HELPER_CLIENT_TIMEOUT_MS`（1000–120000，默认 35000）。密钥只从文件读取并复用符号链接/权限/大小校验；禁止位于 `PANEL_FILES_ROOT`、`PANEL_DATA_DIR`、`PANEL_BACKUP_DIR` 内；启动时密钥缺失/非法直接拒绝启动；密钥不进入 `/api/meta`、日志、错误消息或客户端公开对象，`/api/meta` 仅增加 `helper.enabled` 布尔值。
- **Web 接入（启用后失败绝不回退本机直调）**：`src/systemd.mjs` 重启、`src/docker.mjs` 启停与重启、`src/caddy.mjs` 托管/系统配置校验与 `caddy.reload` 在启用时全部经助手执行；助手独立再次校验其白名单/路径并映射固定命令参数，白名单拒绝返回 403，助手不可用/密钥或协议错误返回 503，超时返回 504，命令失败返回 502；失败直接终止，不回退本机 `runner`。未启用时保持原有本机执行路径。systemd 状态/日志、Docker 列表/日志/诊断/统计与 Compose 不在助手动作范围内，仍由本机只读/原有路径执行。
- **安装/发布脚本完整性**：`scripts/install.sh` 与 `scripts/release.sh` 的必需文件清单加入 `src/helper-client.mjs` 与助手脚本/服务/示例模板，复制脚本目录时纳入 `scripts/*.example`，确保部署后的 `litepanel-helper.settings.example`、`litepanel-helper.polkit.rules.example` 随安装包与发布包存在；安装生成的默认环境文件补充助手启用注释。
- **文档**：`README.md` 更新助手部署步骤（可选启用环境变量）、接入范围与失败语义、密钥位置约束、安全摘要、测试说明、已知限制（仅启用后接管且需面板/助手 Caddy 路径一致）与目录结构；`scripts/litepanel-helper.settings.example` 补充 Web 面板侧环境变量注释。

### 验证结果

- `node --check app.js` / `node --check server.mjs` / `node --check scripts/litepanel-helper.mjs` / `node --check src/helper-client.mjs`：通过。
- `node --test test/`：`tests 101 / pass 101 / fail 0`（Node v26.13.1，Windows；原有 95 项全部保持通过，新增 `test/helper-client.test.mjs` 6 项）。
- `test/helper-client.test.mjs`（6 项，全部通过）：真实 IPC 套接字模拟助手服务端并复用真实 `createHelper` 校验（HMAC 签名、时间窗、一次性 nonce、独立白名单、固定命令参数，命令执行器注入模拟）；客户端超时/响应超限/非法响应/错误密钥均失败关闭且不泄露密钥；显式启用及密钥文件位置约束；HTTP 级验证启用后 systemd/Docker/Caddy 经助手执行，助手失败、不可用或独立白名单拒绝时返回错误且本机执行器零调用，未启用时本机执行；安装/发布脚本包含助手客户端与模板文件。
- 未运行（环境限制）：真实 Linux Unix 套接字 + systemd 启动助手、polkit 规则、真实 `docker`/`systemctl`/`caddy` 命令；协议与接入使用真实 IPC 套接字 + 注入命令执行器覆盖。

### 已知限制

- 助手客户端仅接管助手已支持的写动作（`systemd.restart`、`docker.start|stop|restart`、`caddy.validate`、`caddy.reload`）；只读状态/日志/诊断与 Compose 仍走面板本机执行器。
- 启用助手后，面板与助手的 `PANEL_CADDY_DIR`/`PANEL_CADDY_SYSTEM_FILE` 必须指向一致路径，且助手 `PANEL_SYSTEMD_SERVICES`/`PANEL_DOCKER_CONTAINERS` 白名单需覆盖面板目标，否则按助手独立校验失败关闭。
- 面板与助手共享 HMAC 密钥（`root:litepanel 0640`），面板被攻破时可提交白名单动作；边界仍是“仅白名单固定动作/参数 + 时间窗 + 一次性 nonce”，不是防面板自身完全被攻破；轮换密钥需重启双方。
- 客户端单次请求超时默认 35 秒（可配置至 120 秒），超时不会取消助手端已开始的系统命令，只会失败关闭客户端；响应上限 64 KiB，助手本身已截断输出。

## 3.0.0-rc.1（阶段四 / 任务 10–13：多机聚合、可观测性、流式文件与审计链）

在阶段三源码上继续增量演进：仍为零第三方依赖（Node.js 22+）、默认只读、保留回环 SSH 与旧 Bearer 兼容、页面仍为 9 个页签；`package.json` 版本保持 `3.0.0-rc.1`。

### 实装内容

**多机健康聚合（任务 10）**
- 新增 `src/fleet.mjs`：中心节点保存被管理节点名称/地址与 **AES-256-GCM 加密令牌**（密钥文件默认 `<PANEL_DATA_DIR>/fleet.key`，以 0600 创建；节点配置默认 `<PANEL_DATA_DIR>/fleet.json`；状态/展示接口均不回显明文或密文）；支持 `PANEL_FLEET_NODES="名称=地址|令牌,..."` 一次性引导（只补充新节点并加密落盘，不覆盖已有节点）。
- 按 `PANEL_FLEET_INTERVAL_SEC`（默认 60 秒，10–3600）轮询各节点 `/api/meta`、`/api/stats`、`/api/alerts`、`/api/caddy`、`/api/backups`（默认 5 秒超时）；单个节点离线/超时/非 JSON 仅标记该节点 `issues`/`error`，不影响其他节点；聚合结果包含在线/离线、延迟、CPU/内存/磁盘、版本偏差（对比中心 `VERSION`）、活动告警、最近备份状态（失败即告警）、证书到期（≤14 天）与 `sourceUrl` 下钻地址。
- 写动作（需确认 + 审计）：`fleet.add`、`fleet.update`（改名/改地址/轮换令牌）、`fleet.remove`；`POST /api/fleet/refresh` 手动刷新只读免确认；`GET /api/fleet` 返回聚合状态；`init()`/`start()` 不阻塞启动，首次后台轮询按间隔进行，手动刷新或定时器触发。

**指标持久化、趋势历史与 SSE（任务 11）**
- `src/monitor.mjs`：每秒采样同时按 UTC 自然日追加 JSONL 到 `<PANEL_DATA_DIR>/metrics/<YYYY-MM-DD>.jsonl`（含 `t/cpu/mem/loop/req`），默认保留 7 天（`PANEL_METRICS_DAYS` 1–31），可用 `PANEL_METRICS_PERSIST=0` 关闭；新增 `readHistory(hours)`（默认 24 小时，最多 600 点均匀降采样）；新增事件循环延迟（`perf_hooks.monitorEventLoopDelay`）与请求耗时统计 `recordRequest`（计数/均值/最大/P95，`/api/stats.perf` 暴露）。
- 新增只读接口 `GET /api/stats/history?hours=` 与 `GET /api/stats/stream`（SSE 标准 `text/event-stream`：首帧 `event: stats`、每秒广播最新指标、15 秒 `: ping` 心跳、慢客户端跳过、`req/res close` 与面板关闭时清理，`X-Accel-Buffering: no`，需正常鉴权）；概览页优先使用 SSE 增量刷新，断线 5 秒重连并回退到原有 5 秒轮询，切换主机/暂停/离开页面时关闭连接。
- `src/backup.mjs`：文件备份未加密路径改为流式写入 tar.gz（内存占用不随文件体积增长；SQLite 与加密备份沿用原路径）；备份任务通过并发队列执行（`PANEL_BACKUP_CONCURRENCY` 1–8，默认 1；等待队列上限 20，队列满返回 `429 BACKUP_QUEUE_FULL`）；支持 `PANEL_BACKUP_RATE_KBPS` 限速（默认 0 不限速）。

**回收站、文件管理补全与流式 ZIP（任务 12）**
- 新增 `src/trash.mjs`：回收站位于 `<PANEL_DATA_DIR>/trash`（`PANEL_TRASH_DIR` 可改，禁止与受限文件目录重叠），每条目目录 `tr-YYYYMMDD-HHMMSS-hex6` 含 `meta.json` 与 `data/`；支持移动到回收站（普通文件/目录，递归收集，拒绝符号链接与越界）、恢复（原路径冲突 `409`，跨盘恢复明确报错 `409 TRASH_CROSS_DEVICE`，不回退部分写入）、永久删除、清空、按保留期清理（`PANEL_TRASH_RETENTION_DAYS`，默认 7 天，1–365；超出天数在下一次操作/启动时自动清除）；容量上限单条 512 MiB 与 200 条（超限 `413`）。
- `src/files.mjs`：新增 `resolveExisting/prepareNewTarget/rename/move/copy/collectForZip`，目录移动不能移入自身/子目录（400），同名冲突 `409`，复制支持文件与目录并在失败时回滚已创建内容；`/api/files/delete` 保持旧语义（仅文件/空目录，非空目录 `409`）但改为移入回收站并返回 `trashId`；新增确认动作 `files.rename`、`files.move`、`files.copy`、`files.trash`、`files.restore`、`files.purge`、`files.trash.empty`、`files.trash.prune`。
- 新增 `src/zip.mjs`：纯 Node 流式 store（不压缩）ZIP 打包与响应输出，用于 `GET /api/files/zip?path=a&path=dir` 多选/目录打包下载（不跟随符号链接，条目数与总大小有上限，客户端断开时停止读取）。
- 前端文件页新增复选框多选、全选、重命名/移动/复制/打包下载/批量删除到回收站，以及回收站列表（恢复、永久删除、清空、清理过期）。

**审计哈希链、查询导出与保留策略（任务 13）**
- `src/audit.mjs`：每条记录新增 `prevHash/hash`（`sha256(prevHash + "\n" + 稳定字段 JSON)`，创世哈希为 64 个 `0`）；`verify()` 逐文件逐行校验并定位首个断链/篡改（`brokenAt{file,line,index,action,time,reason}`），旧日志（无 hash 字段）标记 `legacy` 并兼容校验，新记录在旧日志之后从创世哈希续链；`init()` 恢复链头（当前文件 → `.1` → 最新归档）并校验、清理过期归档；轮转同秒多次时使用零填充递增后缀保持归档顺序；`query()`（分页 + 动作/成功与否/起止时间筛选）与 `exportData()`（CSV/JSON，最多 10 万条）覆盖当前文件与归档；`list()` 保持仅读当前文件兼容旧调用。
- `src/settings.mjs`：新增 `audit: { retentionDays: 30, maxBytes: 5MB }`（保留 1–3650 天、单文件 64 KB–100 MB），保存设置后同时调用 `audit.configure()` 生效。
- 新增只读接口 `GET /api/audit?limit=&offset=&action=&ok=&from=&to=`（返回 `chain` 最近校验状态）、`GET /api/audit/verify`、`GET /api/audit/export?format=csv|json&...`（附件下载）；`/api/meta` 增加 `auditChain`、`fleet`、`trash`、`metrics`、`paths` 摘要。审计页新增筛选、分页、哈希链校验、CSV/JSON 导出与链状态提示；设置页新增审计保留天数/单文件上限/立即校验。

### 验证结果

- `node --check`：`app.js` 与 `src/` 全部 `.mjs` 通过。
- `node --test test/`：`tests 95 / pass 95 / fail 0`（Node v26.13.1，Windows；原有 87 项全部保持通过，新增 `test/stage4.test.mjs` 8 项）。
- `test/stage4.test.mjs`（8 项，全部通过）：Fleet 令牌加密封存/明文不落盘/不泄露、单节点离线隔离、版本偏差/活动告警/备份失败/证书到期聚合、环境变量引导、重名/重地址 409、令牌轮换与移除；Fleet API 只读拒绝、`fleet.add/update/remove` 二次确认与审计、未确认 403；指标按天 JSONL 落盘、重启后 `readHistory` 可读、关闭持久化不落盘、请求耗时与事件循环统计；`/api/stats/history`、`/api/meta` 新字段、SSE 首帧 `event: stats` 与断开后服务正常；文件 rename/copy/move 冲突 409 与移入自身 400、旧 `/api/files/delete` 语义、回收站目录删除/恢复/恢复冲突 409/非法编号/永久删除/清空/清理、越界与符号链接拒绝、流式 ZIP 结构与条目校验；回收站保留期过期自动清理、恢复冲突、条目上限 413；审计哈希链篡改与删行定位到行、轮转跨文件链延续、重启续链、CSV/JSON 导出与筛选、保留策略清理过期归档且保留当前日志、旧日志无 hash 兼容并在其后续链；审计设置校验/保存/重载。

### 已知限制

- **Fleet**：聚合为面板主动轮询各节点 HTTP API（需节点地址可达且中心持有对应节点令牌），不是实时推送；令牌以本机密钥文件加密，密钥文件泄露即等同节点令牌泄露，中心不提供自动密钥轮换界面（可直接删除/轮换节点令牌）；一次轮询按节点串行/固定超时，节点较多或离线时刷新耗时相应增加；不代管节点、不远程执行写操作，仅展示与下钻。
- **指标与 SSE**：持久化为按天 JSONL 文本，降采样最多 600 点，历史精度随查询小时数下降；`PANEL_METRICS_DAYS` 之外的旧文件在下次采样清理；SSE 为单进程内存连接，面板重启即断线（前端自动重连），慢客户端会被跳过部分帧；未在反向代理后做端到端验证（已设置 `X-Accel-Buffering: no`，回环直连无需代理）。
- **备份流式/队列/限速**：加密备份与 SQLite 备份不走向量流式路径；限速为进程内节流（按写入字节块休眠），不能约束底层磁盘/异地网络实际带宽；队列仅进程内有效，面板重启会丢失排队任务；限速/并发为全局启动配置，界面不可修改。
- **回收站与文件**：回收站与文件目录位于同一数据盘时使用 rename，跨文件系统时明确报错 `TRASH_CROSS_DEVICE`（可通过 `PANEL_TRASH_DIR` 指向同盘目录）；回收站不提供单文件预览或选择性保留，过期清理不可恢复；容量上限（200 条 / 512 MiB）为固定内部值；Windows 下符号链接/联接拒绝测试可能因权限跳过；ZIP 为 store 不压缩格式，不加密，受条目数与总大小上限约束，大目录下载依赖客户端持续读取。
- **审计哈希链**：哈希链用于本机防篡改/误删检测，不是外部可信时间戳或远程存证：拥有审计目录写权限的人可整体重写整条链（面板只能发现断链或与启动校验状态不一致）；旧版无 hash 日志只做兼容计数（`legacy`），其内容本身不参与验链；`verify()` 读取上限 64 MiB，导出上限 10 万条；归档清理按轮转文件名时间戳/修改时间判断，保留策略只清理已轮转归档，不删除当前日志；审计配置保存后立即生效但不回写历史。

## 3.0.0-rc.1（阶段三 / 任务 7–9 与每周可用性/安全报表）

在阶段二源码上继续增量演进：仍为零第三方依赖（Node.js 22+）、默认只读（`PANEL_ENABLE_WRITES=1` 才可写）、保留回环 SSH 与旧 Bearer 兼容、不改变 9 个页签；新增设置字段全部有默认值并兼容旧 `settings.json`（`sanitizeLoaded` 合并补齐）。

### 实装内容

**备份加密、异地副本与恢复演练（任务 7）**
- 新增 `src/backupcrypto.mjs`：AES-256-GCM 认证加密（归档布局 `LPBK1\0` + 12 字节随机 IV + 16 字节认证标签 + 密文，AAD 绑定备份编号防调包）；密钥只从 `PANEL_BACKUP_KEY_FILE` 读取（32 字节原始/64 位 hex/32 字节 Base64，拒绝符号链接，非 Windows 要求 0600、最大 4096 字节），密钥与指纹不写入设置、元数据或归档。
- `src/backup.mjs`：`backup.create` 支持 `encrypt`（加密后仍存 `<id>.tar.gz`，内层 `format: 2` 清单不变；元数据记录 `encrypted/encryption{alg,keyFingerprint}/sha256`；缺密钥 409 `BACKUP_KEY_REQUIRED`）；`loadArchive` 检测 `LPBK1` 封装并校验“元数据加密标记 ↔ 封装”一致性，缺密钥 409、密钥指纹不匹配 409 `BACKUP_KEY_MISMATCH`、密文被篡改/密钥错误 400 `BACKUP_DECRYPT_FAILED`；旧未加密备份与 `format: 1` 继续兼容；预览返回 `encrypted`。
- 新增 `src/offsite.mjs`：`PANEL_BACKUP_REMOTE_DIR` 必须为管理员预挂载的普通目录（不自动创建、拒绝符号链接、不能位于受限文件目录内或与备份目录重叠）；上传 `<id>.tar.gz` + `<id>.json`（临时文件 + 原子 rename），写入后回读校验大小与 SHA-256，失败时清理本次临时产物并报错而上报本地备份保留；远端保留策略独立执行。
- 新增恢复演练：`backup.drill`（`POST /api/backups/drill`，确认动作 `backup.drill`）在备份目录下独立 `mkdtemp(.drill-)` 沙箱解密/解包并逐文件回读复核 SHA-256，不改动现有文件、结束后清理沙箱；成功/失败记录写入 `<PANEL_BACKUP_DIR>/drills.json`（最多 20 条）。
- 定时备份计划扩展 `encrypt`、`remote`、`remoteRetention`（1–30）；远端同步/远端保留失败时任务标记 `error`，**不清理本地旧备份**，记录 `lastRemoteStatus/lastRemoteError`，保留 `lastId` 并触发调度事件供审计与通知；远端恢复后分别执行远端与本地保留策略。`GET /api/backups` 返回 `drills`、`encryption.configured`、`remote{configured,retention,backups,error}`；`/api/meta` 返回 `backupProtection`。

**告警持久化、静默、恢复通知与受限外部通知（任务 8–9）**
- `src/alerts.mjs`：活动告警、待定告警与历史原子落盘到 `<PANEL_DATA_DIR>/alerts-state.json`（重启恢复活动/待定告警和历史）；`alerts` 设置新增 `sustainSeconds`（0–3600，持续满足才触发）、`resumeNotify`（恢复是否外发，默认 true）、`muteUntil`（ISO 静默截止时间）；静默期内事件仍记录历史/活动告警并审计，但标记 `muted: true` 且不外部通知；`summary()` 增加 `muted/muteUntil/pending/sustainSeconds/resumeNotify`；无 `stateFile` 时保持纯内存行为兼容旧测试。
- 告警静默：`POST /api/alerts/silence {minutes}`（0–10080 整数，0 取消），确认动作 `alerts.silence`，写入设置 `alerts.muteUntil`。
- 新增 `src/notify.mjs`：通知默认关闭；设置新增 `notifications`（通道 `webhook`/`telegram`/`email` 与对应字段、`retryBaseSeconds`）。Webhook 仅允许 `https`（仅本机回环允许 `http`，拒绝 URL 内账号密码）；Telegram 固定 `https://api.telegram.org/bot<token>/sendMessage` 与固定字段；邮件使用 `node:net`/`node:tls` 实现最小 SMTP（`smtpSecure` 隐式 TLS 或 STARTTLS，远端不允许明文与 `AUTH PLAIN`，固定模板，超时中止）。所有通道只发送固定模板，不接受任意通知请求体/请求头；失败按 `retryBaseSeconds` 指数退避（封顶 3600 秒）、默认最多 5 次，同一事件键去重，投递/历史状态原子落盘 `<PANEL_DATA_DIR>/notify-state.json`，5 秒定时器重试；`test()` 发送固定测试通知（需 `POST /api/notifications/test`，确认动作 `notify.test`）；`GET /api/notifications` 返回脱敏摘要与历史。
- 设置脱敏：`GET /api/settings` 与 `PUT /api/settings` 响应中 `notifications.webhookUrl/telegramToken/smtpPass` 不回显，仅返回 `secretsSet` 布尔；前端保存时敏感输入留空则保持已保存值。备份/调度失败与恢复也会通过通知模块按同一去重/静默规则外发。
- 新增确认动作：`backup.drill`、`alerts.silence`、`notify.test`（`src/policy.mjs` 与审计标签同步）；`config.mjs` 增加 `PANEL_BACKUP_KEY_FILE`、`PANEL_BACKUP_REMOTE_DIR` 校验与状态文件路径。

**每周可用性/安全报表（3.0）**
- 新增 `src/report.mjs`：按 UTC 自然日持久化监控采样桶（`<PANEL_DATA_DIR>/report-state.json`，约 14 天；指标可读且无活动告警视为可用，另记告警采样），`/api/stats` 与 5 秒评估定时器调用 `record()`；`weekly({offset})` 计算最近 7 个自然日（`offset` 0–4 回溯周，夹紧超范围）：调度采样可用率/覆盖天数、窗口内告警事件、审计统计（最近 500 条中窗口内失败操作/登录失败/备份失败/告警事件与最近失败）、备份态势（最新时间与 24h RPO、加密数、异地同步数、最近演练）、TLS 证书到期与当前安全态势（只读/写入、通知开关、静默），并生成 `findings` 风险提示；`GET /api/reports/weekly?offset=` 只读接口。
- 前端（`index.html`/`app.js`）：概览新增每周报表卡片与刷新；备份页新增加密/异地勾选、列表加密/异地标记、恢复演练按钮与演练历史、异地/加密状态提示、定时计划加密/异地/异地保留字段；设置页新增告警持续时长/恢复通知/静默操作与通知通道配置/保存/测试发送/发送历史；审计动作标签同步；保持 9 个页签、无内联脚本/事件/`innerHTML`、DOM id 与 API/动作字面量全部通过静态约束。

### 验证结果

- `node --check`：`app.js` 与 `src/` 下 `app.mjs`、`backup.mjs`、`backupcrypto.mjs`、`offsite.mjs`、`alerts.mjs`、`notify.mjs`、`report.mjs`、`settings.mjs`、`config.mjs`、`policy.mjs` 均通过。
- `node --test test/`：`tests 87 / pass 87 / fail 0`（Node v26.13.1，Windows；原 79 项全部保持通过，新增 `test/stage3.test.mjs` 8 项；`test/settings.test.mjs` 默认值断言已同步新字段）。
- `test/stage3.test.mjs`（8 项，全部通过）：AES-256-GCM 往返/调包/篡改/换密钥/缺密钥拒绝；设置新字段校验、凭据脱敏与旧文件合并；`loadConfig` 拒绝未挂载异地目录与位于受限文件目录内的密钥文件；告警持续时长、状态落盘重启恢复、静默标记与恢复通知开关；Webhook 首次失败→指数退避（10s→20s）→成功/最终失败停止、同一事件去重、静默与关闭恢复跳过；Telegram 注入 fetch 校验固定 URL/字段；本地模拟 SMTP（127.0.0.1）验证 AUTH PLAIN、邮件模板与测试发送；调度器远端失败保留本地备份与恢复后独立保留；周报日桶落盘重载、可用率、审计/证书/备份统计、findings、回溯周；HTTP 全链路加密备份+异地副本回读校验+SHA-256、预览/恢复、演练沙箱清理与历史、本地归档篡改 400 拒绝并记录失败演练、无密钥实例 409 拒绝与旧未加密备份兼容恢复、`/api/reports/weekly`；通知 API 配置脱敏（GET/PUT 与摘要均不回显完整 Webhook 地址）、测试发送、告警触发外发、静默期间记录但不外发、取消静默后恢复通知外发、非法静默参数 400；`test/frontend.test.mjs` 4 项静态约束通过。

### 已知限制

- 备份加密不提供密钥托管/轮换界面；密钥文件与备份需分开保管，`<id>.json` 中的编号/时间/大小等元数据仍为明文；无密钥实例无法解密或演练加密备份（旧未加密备份仍可恢复），换密钥后旧加密备份无法解密。
- 恢复演练验证解密/解包与逐文件 SHA-256，不验证业务可用性；`drills.json` 与调度状态仅保存在本地备份目录，不随异地上传；异地上传/保留依赖管理员预挂载目录，面板不负责挂载、同步与离线保管；远端失败时本次任务标记失败并跳过本地保留清理，需下次成功任务再清理。
- 外部通知仅支持固定 Webhook/Telegram/SMTP 模板与固定字段，不支持任意脚本、短信、自定义请求头或自定义正文；SMTP 仅实现 `AUTH PLAIN`，不支持 OAuth/其他认证机制，STARTTLS/隐式 TLS 路径依赖 Node 默认证书链校验（未在真实外部邮件服务器与本机证书环境验证）；重试由进程内 5 秒定时器驱动，面板停机期间不重试；通知历史/投递记录会裁剪旧项。
- 每周报表可用率来自面板自身 5 秒采样（非外部探针），面板停机无采样；日桶仅保留约 14 天，回溯周与告警事件受历史条数/最近 500 条审计限制；证书与安全态势为报表生成时的当前值；未在真实 Linux VPS、真实挂载存储、真实 Telegram/SMTP 服务器上做端到端验证（测试使用本地回环 HTTP 与模拟 SMTP）。

## 3.0.0-rc.1（阶段二 / 任务 4–6 与 3.0 增强）

在阶段一源码上继续增量演进：保持零第三方依赖（Node.js 22+）、默认只读（`PANEL_ENABLE_WRITES=1` 才可写）、旧 Bearer 与 `PANEL_AUTH_MODE=token` 兼容；不改变现有页签数量（仍为 9 个）与既有 `systemd`/`docker` 元数据对象结构。

### 实装内容

**Caddy HTTPS 预检、系统接入与回滚（任务 4）**
- `src/caddy.mjs` 新增 `preflight`：固定命令 `getent ahosts <domain>`、`ss -ltnH`、后端端口探测；命令缺失时标记“未知/跳过”，不伪造通过，不修改配置。
- 新增 `PANEL_CADDY_SYSTEM_FILE` 系统接入：把带标记的 `import <托管 Caddyfile>` 块并入系统主配置（首次修改前备份为 `<文件>.litepanel.bak`），执行 `caddy validate` 与 `systemctl reload caddy.service`；校验/reload 失败或异常自动恢复系统主配置、站点文件并再次 reload 旧配置，返回 `CADDY_ROLLED_BACK`。
- 新增 `PANEL_CADDY_CERT_DIR` 证书到期只读扫描（最多 100 个、深度 6 层，展示剩余天数与最近错误）；`POST /api/caddy/preflight`；`GET /api/caddy` 增加系统接入与证书信息。

**Docker 诊断与受控 Compose 项目（任务 5）**
- `src/docker.mjs` 新增只读 `inspect` / `stats` / `port` 与 `doctor` 权限自检（只读 `lstat` 套接字元数据与用户组，不打开套接字、不执行 sudo）；新增 `PANEL_DOCKER_SOCK`（默认 `/var/run/docker.sock`）与 `GET /api/docker/inspect|stats|port|doctor`。
- 新增 `src/compose.mjs`：仅操作 `PANEL_COMPOSE_PROJECTS`（`名称=目录`）白名单项目，固定 `docker compose --project-name ... --project-directory ... -f <显式文件>` 与子命令 `ps`/`logs`/`up`/`pull`/`stop`/`restart`，拒绝 `build`/`include`/`extends` 与符号链接/越界文件。
- Compose `update` 先记录配置与镜像摘要快照，再 `pull` + `up -d --no-build` 并检查服务，失败自动恢复旧镜像标签与配置并返回 `COMPOSE_ROLLED_BACK`；`rollback` 回滚最近快照（`up -d --no-build --force-recreate`）。新增 `/api/compose`、`/api/compose/ps|logs|action|update|rollback`。

**Coraza WAF 与 Git 固定提交静态站点（3.0 要求）**
- 新增 `src/waf.mjs`：`PANEL_WAF_CRS_DIR` 校验（`crs-setup.conf` 与 `rules/*.conf` 且非符号链接），生成带标记的 Coraza 片段 `<PANEL_CADDY_DIR>/waf/<domain>.waf.caddy`，观察（`SecRuleEngine DetectionOnly`）/防护（`On`）/撤销（移除 import 并删除片段），状态落盘 `<PANEL_DATA_DIR>/waf/state.json`；任一步校验失败自动恢复旧片段与旧站点配置。新增 `GET /api/waf`、`POST /api/waf/apply|revoke`；删除站点时同步清理 WAF 记录。
- 新增 `src/staticsite.mjs`：`PANEL_GIT_PROJECTS`（`名称=仓库目录[|发布目录]`）白名单，仅接受完整 40/64 位小写十六进制提交 SHA；固定 `git archive` 导出到 `PANEL_SITE_PREVIEW_DIR` 隔离解包（拒绝链接/越界/特殊文件，限制归档 32 MiB、预览 64 MiB、2000 文件），**不运行仓库脚本/构建/钩子/子模块**；发布前复核预览清单与哈希，暂存后原子切换 `deployDir` 并保留上一版本（最多 6 个发布、3 个预览），回滚原子切回上一版本。新增 `GET /api/sites`、`GET|POST /api/sites/preview`、`POST /api/sites/publish|rollback`。
- 新增 `src/tar.mjs`：纯 Node ustar+gzip 解包校验（支持 `pax_global_header` 元数据头，拒绝链接/特殊文件/重复/越界/超限条目）。

**确认令牌摘要绑定与前端扩展**
- `src/policy.mjs` 新增 `payloadDigest`（稳定序列化 SHA-256），`canonicalTarget` 返回 `{target, summary, digest}`；`src/confirm.mjs` 签发的令牌绑定载荷摘要并在消费时常量时间比较，`/api/confirm` 返回 `digest`；`/api/files/write` 支持 `contentSha256`、`/api/files/upload` 支持查询参数 `sha256`，不一致返回 `409 CONTENT_DIGEST_MISMATCH`，未带摘要的旧调用保持兼容。
- `index.html` / `app.js` / `styles.css`：Docker 页新增权限自检、容器诊断与受控 Compose 项目卡片；网站页新增 HTTPS 预检、系统接入/reload 信息、证书到期、Coraza WAF 观察/防护/撤销卡片与 Git 静态站点（预览/发布/回滚）卡片；全部写操作经 `runMutation` 与二次确认，保持 9 个页签且无内联事件或 HTML 注入。

**独立最小权限特权助手（任务 6）**
- 新增 `scripts/litepanel-helper.mjs`：仅支持 Linux/Unix，拒绝 root 启动；默认监听 `/run/litepanel-helper/helper.sock`（0660）。单行 JSON 请求 `{version:1, action, target, timestamp, nonce, signature}`，`signature` 为 `HMAC-SHA256(secret, "litepanel-helper-v1\n<version>\n<action>\n<target>\n<timestamp>\n<nonce>")`；校验签名、±时间窗（默认 30 秒，`PANEL_HELPER_WINDOW_SECONDS` 5–120）与一次性 nonce（重放返回 `REPLAY`）。
- 助手独立二次校验白名单：`systemd.restart`、`docker.start|stop|restart`、`caddy.validate`（`system`/`managed`）、`caddy.reload`（仅 `caddy.service`）；映射到固定命令与固定参数数组，拒绝未知动作、白名单外目标、任意路径、符号链接/非普通文件或不可执行命令；固定执行器 `execFile` + `shell:false` + 最小环境 + 超时/输出上限 + 脱敏截断。
- 新增部署模板：`scripts/litepanel-helper.service`（专用 `litepanel-helper` 用户、`NoNewPrivileges`、空 capability、`ProtectSystem=strict`）、`scripts/litepanel-helper.settings.example`（部署为 `/etc/litepanel-helper/helper.env`）、`scripts/litepanel-helper.polkit.rules.example`（最小 polkit 规则）；密钥文件校验要求绝对路径、非符号链接、非组/其他可写、非其他可读、32–4096 字节。权限模型与部署命令见 `README.md`。

### 验证结果

- `node --check app.js` / `node --check server.mjs` / `node --check scripts/litepanel-helper.mjs`：通过。
- `node --test test/`：`tests 79 / pass 79 / fail 0`（在阶段一 65 项基础上新增 `test/extended.test.mjs` 9 项与 `test/helper.test.mjs` 5 项；全部原有用例保持通过）。
- `test/frontend.test.mjs`（4 项）：`node --check app.js`、无内联脚本/事件/`innerHTML`/`eval`、新 DOM id 与页签/面板计数（9 个）检查通过。
- `test/extended.test.mjs`（9 项）：确认摘要绑定、Caddy 预检、Caddy 系统接入与 reload 失败回滚、Docker 诊断、Docker 权限自检、Compose 受控项目、Compose 更新与失败回滚、WAF 观察/防护/撤销/回滚、Git 固定提交静态站点预览/发布/回滚/篡改拒绝，全部通过（注入执行器模拟）。
- `test/helper.test.mjs`（5 项）：签名/时间窗/重放、白名单二次校验与固定命令、路径白名单与符号链接拒绝、固定执行器选项/超时/输出上限/脱敏截断、配置与密钥文件校验，全部通过（注入执行器与本地文件，含真实 `execFile` 超时/输出上限测试）。
- 未运行（环境限制）：真实 Unix 域套接字监听与 systemd 启动、polkit 规则与 systemd 重启、`docker` 组授权、真实 `docker compose` 更新/回滚、真实 `caddy validate` + Coraza 模块 + `systemctl reload caddy.service`、真实 DNS 预检/证书目录扫描；GNU/Linux 专属行为（Docker/Compose 在非 Linux 返回 501）以模拟执行器测试。本机无 `openssl` 命令，文档中以 `node` + `crypto.randomBytes` 生成共享密钥。

### 已知限制

- 独立助手本阶段仅交付源码、协议与部署示例，**尚未自动接管** `server.mjs`/面板进程的 Docker、systemd、Caddy reload 调用；面板默认仍按自身运行用户权限执行命令。需要助手承载特权操作时须按协议接入客户端或后续扩展，不要把 `litepanel` 用户加入 `docker` 组或改为 root。
- 面板与助手共享 HMAC 密钥（建议 `root:litepanel 0640`），面板被攻破时可提交白名单动作；边界是“仅白名单动作 + 固定命令参数 + 一次性 nonce/摘要”，不是防面板自身被完全攻破；密钥轮换需重启双方。
- Compose 更新/回滚依赖 `docker compose` v2 与可拉取/可回退的镜像标签，并假定 `docker compose ps` 能反映服务状态；不执行 `build`，不编辑 Compose 文件，不管理卷/网络/镜像清理。
- WAF 依赖 Caddy 以 Coraza 模块构建且 CRS 目录就绪；只切换引擎模式，不提供规则编辑或自定义响应；Caddy 是否成功重载由 `systemctl reload` 返回码决定，不探测实际站点流量。
- Git 静态站点只导出固定提交归档、不运行构建；预览文件读取上限 256 KiB，非文本/超限仅返回元信息；发布后不验证业务可用性；回滚仅支持上一发布版本。
- 新增 `/api/*` 路由主要通过与既有集成测试相同的方式经模块测试与前端静态检查覆盖，未新增逐路由的 HTTP 级集成测试文件；真实 Linux 环境下的路径/权限/工具存在性需部署后冒烟确认。

## 3.0.0-rc.1（阶段一 / 里程碑 2.1）

本版本在 2.0 源码上直接演进，保持零第三方依赖（Node.js 22+）与回环 SSH 使用方式；默认行为兼容旧版（`PANEL_AUTH_MODE=token`、默认只读、旧 Bearer 鉴权继续可用）。

### 实装内容

**认证与会话治理（任务 3）**
- 新增 `src/auth.mjs`：scrypt 管理员密码哈希（`scrypt$N$r$p$salt$hash` 或 JSON 记录）、内存短时会话（默认 30 分钟、闲置 15 分钟失效，可配置）、`HttpOnly` + `SameSite=Strict` 的 `lp_session` Cookie 与双提交 `lp_csrf` / `X-CSRF-Token`。
- 新增 `GET /api/auth/session`、`POST /api/auth/login`、`POST /api/auth/logout`；会话 Cookie 下的非只读请求必须通过 CSRF 校验，跨站与非白名单 `Origin` 请求被拒绝。
- 登录失败按“来源 IP + 账号”限速（默认 5 次 / 15 分钟窗口锁定 15 分钟，返回 `429` 与 `Retry-After`），成功/失败/退出均写入审计。
- 新增 `PANEL_AUTH_MODE`（`token` 默认 / `password`）、`PANEL_PASSWORD_FILE`、`PANEL_PASSWORD_HASH`、`PANEL_SESSION_MINUTES`、`PANEL_SESSION_IDLE_MINUTES`、`PANEL_LOGIN_MAX_FAILURES`、`PANEL_LOGIN_WINDOW_MINUTES`、`PANEL_LOGIN_LOCK_MINUTES`。
- `PANEL_TOKEN_FILE` 改为持久化复用：已有非空令牌则重启后继续使用（0600，删除文件并重启可强制轮换）；密码模式下旧 Bearer 令牌仍然兼容。
- 新增 `scripts/hash-password.mjs`：从标准输入读取密码生成哈希，可写入 0600 文件，避免密码进入命令行参数或 shell 历史。

**备份完整性、恢复预览、快照与回退（任务 7/8 提前实现）**
- 新备份写入 `format: 2` 清单：逐文件 `size` / `sha256` 与整体 `contentSha256`；预览与恢复时逐文件校验，归档被篡改或损坏立即以 `400` 拒绝且不写入任何文件。
- 兼容读取旧版 `format: 1` 备份（标记 `legacy: true` / `verified: false`，仅结构校验）。
- 新增 `POST /api/backups/preview`：只读恢复预演，返回每个文件的 `create` / `overwrite` / `unchanged` / `conflict`、汇总、目标冲突原因与磁盘空间预检。
- 恢复流程升级为：预览检查 → 冲突/空间预检 → 自动创建恢复前快照（`PANEL_BACKUP_DIR/snapshots/rs-...`）→ 暂存并校验 → 逐个原子切换 → 失败自动回退到操作前状态。
- 新增 `POST /api/backups/rollback`（确认动作 `backup.rollback`）一键回退到快照；回退前另存“回退前安全快照”。`GET /api/backups` 返回 `snapshots` 与 `authMode`。
- 前端：备份页展示恢复前预览摘要，新增“恢复前快照”列表与回退入口；门禁支持令牌 / 管理员密码模式、会话探测、退出登录（调用 `/api/auth/logout`）。
- `src/files.mjs` 新增只读 `inspect` 与 `prepareRestore`（逐级创建父目录，拒绝链接/非普通文件覆盖）；`src/recovery.mjs` 独立承载恢复事务、快照、暂存校验与回滚；`src/validate.mjs` 新增快照编号规范化。

**隔离验收、发布升级与性能基线脚本（任务 1/2/11 的脚本部分，仅编写与静态检查）**
- `scripts/release.sh` + `scripts/sign-release.mjs` + `scripts/verify-release.mjs`：离线发布包（`release.json` 逐文件 SHA-256、Ed25519/RSA/ECDSA 签名、`tar.gz`、外部 `.sig` 与 `.sha256`），校验拒绝清单外文件、路径穿越、链接/特殊文件与签名不匹配。
- `scripts/upgrade.sh`：root + systemd + 互斥锁；升级前强制校验包与签名 → 校验通过后创建数据与 unit 快照 → 解包到 `.next` → 切换并保留 `.previous` → 重启并等待 `/api/meta` 返回新版本 → 失败自动切回旧版本、恢复数据快照并保留失败目录；支持 `--rollback` 一键回退与 `--keep-data`。不修改 `/etc/litepanel/litepanel.env`。
- `scripts/e2e-linux.sh`：在一次性 systemd 容器（Debian 12 / Ubuntu 24.04）中验证安装、只读/写模式、二次确认、Caddy 校验、重复安装、发布包构建、连续升级、篡改包拒绝、坏版本自动回退、一键回退与卸载保留数据；必须设置 `PANEL_E2E_CONFIRM=1` 才会运行。
- `scripts/perf-baseline.mjs`：预热后测量 RSS、CPU 与 `/api/stats` 延迟，输出 JSON 报告与自定基线门禁（RSS < 80 MiB、空闲 CPU 均值 < 单核 1%、监控 API P95 < 200 ms）；仅 Linux 读取 `/proc`。
- `scripts/install.sh`：首次安装即复制 `scripts/`（含升级/校验/密码工具），环境模板补充认证相关注释项；保留原有只读默认与令牌文件设置。

### 验证结果

- `node --test test/`：通过（新增 `recovery`、`auth`、`release`、`perf`、`scripts` 测试；原有 2.0 测试保持通过；版本断言更新为 `3.0.0-rc.1`）。
- `node --check`：`src/*.mjs`、`server.mjs`、`app.js`、`scripts/*.mjs` 通过。
- 未运行（环境限制）：`scripts/e2e-linux.sh`（需 Docker + 联网的一次性容器；只做了静态检查与人为审阅，未实际执行）；`scripts/release.sh`、`scripts/upgrade.sh`、`scripts/install.sh` 等 Bash 脚本未在本机执行（本机没有 bash/WSL 发行版），未能做 `bash -n` 语法检查；`perf-baseline.mjs` 仅做了 1 秒本地短测（Windows 下不读取 `/proc`，资源项未测量），未做 Linux 长时间基线测量。

### 已知限制

- 密码模式为单管理员账号（`admin`）；会话只保存在进程内存，重启后需重新登录；无多账户、角色、记住我、密码找回或在线改密。修改密码需重新生成 `PANEL_PASSWORD_FILE` 并重启。
- 恢复前快照与备份保存在 `PANEL_BACKUP_DIR/snapshots/`，不会自动清理；快照只记录本次恢复涉及的路径，不覆盖业务验证。
- `format: 1` 旧备份没有逐文件摘要校验，只能做结构与元数据校验。
- 升级/回退需要 root 与 systemd，依赖外部公钥；不自动合并环境变量或做跨大版本数据迁移；数据快照位于 `/var/lib/litepanel-upgrade-snapshots/`，不自动清理。
- 性能基线的 80 MiB / 1% / 200 ms 为本项目自定门禁，不是竞品对比；非 Linux 平台不读取 `/proc`，资源项标记为未测量。
- 任务 7/8 仅提前实现完整性校验、恢复预览、恢复前快照与一键回退；**未实现** AES-256-GCM 备份加密、rclone/S3 远端容灾、远端保留策略、恢复演练记录与整机灾难恢复手册。任务 11 仅新增性能基线测量脚本，**未实现**指标落盘/SSE、审计分块读取、tar 流式与备份任务队列。
- 仍不提供任意命令/终端/Web Shell；systemd 仅白名单状态/日志/重启；Docker 仅白名单容器列表/日志/启停重启；Caddy 只写托管目录并校验，不自动 reload 系统 Caddy。
- 真实 Linux 隔离验收结果、Bash 脚本实际执行结果与 Linux 长时间性能数据仍待在有 Docker 的 Linux 主机上验证（本阶段未运行）；当前目录不是 git 仓库，未创建 CI 配置，发布门禁需在接入 CI 后用 `PANEL_E2E_CONFIRM=1 bash scripts/e2e-linux.sh` 触发。
