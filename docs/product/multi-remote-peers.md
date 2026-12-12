# 多远端主机聚合（Peer Hub）

`codexhost web` 支持在同一个 Web / 桌面壳界面内连接并聚合多台运行 `codexhost web` 的远端主机（Peer），让用户在一个统一侧栏与新建会话入口中查看、发起和续跑多台机器上的会话，无需在浏览器标签页之间切换，也不依赖官方 Codex Desktop 的 SSH 连接。

## 架构与命名空间

- **命名空间隔离**：Peer 聚合主机使用 `remote-peer:<peerId>` 作为 `hostId`，与 Codex Desktop 现有的 `remote-ssh*` / `remote-control:*` 远程主机完全隔离。两类远程主机通过 `createCompositeRemoteCall` 并存，Codex Desktop 未启动时不影响 Peer 聚合。
- **单跳聚合、防环路**：被连接节点通过 `GET /api/peer/v1/manifest` 仅导出其本机非远端工作区（`!w.remote`），因此两台主机之间可以双向互连而不产生递归环路。
- **分层复用读路径与事件驱动同步**：每个启用的 Peer 由 `PeerChHostClient`（实现 `ChHostClient` 接口，底层走版本化 `/api/ch/v1/*`）与 `PeerThreadSource` 组合直连同款的 `ChRealtime`、`ChThreadHistory`（`hostThreadId` 隔离原生与展示 ID、`knownTurns` 指纹增量、首屏 5 个 Turn 与按需翻页）、`ChInteractions`（统一承接同步/异步提问、外部 Harness 审批、原生审批动作与 `nativeInteractionError` 投影，断线或换代时及时清理）、`ChHarnessCatalog`（按节点与 epoch 隔离缓存，收到 `harness-inspection-changed` 或 `hello` 才失效）、`readSessionPage`（`codexhost/thread/catalog/read`，旧远端 `-32601` 时回退 `thread/list`）与 `ChThreadTree`（同节点委派树与归档级联，`tree/read` 失败时静默降级）；同时支持远端会话置顶双向同步（`workspace/pinSession` / `unpinSession` 透传到远端 `codexhost/thread/pins/set`，远端 `pins/list` 与 `codexhost/thread/pins/changed` 聚合进 Hub 置顶区，旧 Peer 读路径静默降级、离线返回 `remote/offline`；Codex Desktop 远程会话与所有远程会话的 Fork 入口在前端隐藏）、`codexhost/turnDiffs`、`session/search` 全局搜索合流与 `thread://<id>?hostId=remote-peer:...` 引用跳转。
  - 事件流直接驱动会话内容、用量与目录刷新，取消周期性全量轮询；流式文本与工具增量帧不触发目录刷新。
  - 为事件流读取设置 45 秒空闲读超时（服务端每 15 秒发送心跳换行），半开断连时自动中止并走指数退避重连。
- **节点作用域 Harness 图标**：本机新增 `GET /harness-icons/peer/<peerId>/<harnessId>` 与 `GET /harness-icons/peer/<peerId>/presentation.json`（从对应 Peer 缓存目录提供并设置 `Content-Security-Policy: sandbox; default-src 'none'`），Codex 始终使用本机图标，远端离线或缺失时退回通用图标。
- **同节点委派树**：侧栏按 `threadReference.hostId` 对同一 Peer 内的父子委派建树（含祖先补齐与归档级联），跨主机关系保持顶层平铺；Codex Desktop 远程会话保持原有兼容路径。

## 接口与持久化

### Peer 节点端点（`/api/peer/v1/*`）

所有端点受 `web-server` 既有认证（Bearer Token / Session Cookie）与同源校验保护；异常统一映射为安全的客户端错误信息，不透传宿主绝对路径或内部错误栈：

- `GET /api/peer/v1/manifest`：返回服务端版本、宿主实时通道真实 `epoch`（未就绪前返回 `503`）、平台、主机名、主目录、本机持久化稳定节点标识 `nodeId`（保存在数据目录 `node-identity-v1.json`，权限 `0600`）、本机已启用 Peer 的匿名节点映射 `peerNodes`（`remote-peer:<peerId> -> nodeId`，最多 128 项，不含名称、URL 或 Token；与旧版无此字段的 Peer 向后兼容）、本机当前可对外分享的规范化地址列表 `shareOrigins`（按 `public > relay > tailscale-funnel > tailscale-https > lan` 顺序去重，仅含 HTTP/HTTPS 裸 origin，不含回环地址、路径、查询串或 Token，最多 16 项）、本机工作区清单，以及按实际可用性声明的 `capabilities`（如 `attachments: 1`、`workspaceFiles: 1`、`officePreview: 1`、`delegation: 1`、`peerPairing: 1`、`sshPeerPairing: 1`、`selfUpdate: 1`；其中 `delegation: 1` 仅在底层 Host Runtime 支持且未设置 `CODEXHOST_DISABLE_PEER_DELEGATION=1` 时声明，`peerPairing: 1` 与 `sshPeerPairing: 1` 在未设置 `CODEXHOST_DISABLE_PEER_PAIRING=1` 时声明，`selfUpdate: 1` 在底层 Host Runtime 实时通道可用时声明）。探测到对方 `nodeId` 与本机相同时拒绝自我配对。
- `POST /api/peer/v1/peers` 与 `POST /api/peer/v1/peers/ssh-prepare`：远端互配引入端点。地址形态接收已认证 Hub 推送的对端连接信息（`origin`、`token`、`name` 及可选 `color`、`expectedNodeId`），执行含 DNS 解析地址校验与固定 IP 连接的 SSRF 防护、回连探测、防自配对与 `expectedNodeId` 一致性校验后，按稳定 `nodeId` 或规范化 `origin` 幂等写入或按同地址同凭据重新启用（返回 `added` / `updated` / `existing`；若已有记录存在但 `origin`、`token` 或 `nodeId` 冲突则返回 `409` 拒绝静默替换）。SSH 形态走两阶段自动授权：目标主机经 `peers/ssh-prepare` 在本地生成受 TTL（2 分钟）与上限（32 个）约束、绑定调用凭据与目标节点的临时 `0600` Ed25519 密钥对并仅回传单行公钥（私钥绝不离开目标主机），Hub 校验公钥格式并串行写入 SSH 主机的 `~/.ssh/authorized_keys` 后，再调用 `peers` 消费一次性 `keyId` 完成非交互 SSH 握手、建隧道与落盘（失败或过期自动清理本地密钥）。均可通过 `CODEXHOST_DISABLE_PEER_PAIRING=1` 关闭（返回 `503`）。
- `GET /api/peer/v1/dirs?path=...`：列出远端目录子文件夹（保留目录名中的空格；空参数回退到远端主目录）。
- `POST /api/peer/v1/dirs`：在指定父目录下创建新子目录。
- `POST | PATCH | DELETE /api/peer/v1/workspaces`：在远端节点新增、重命名或移除工作区注册，并返回最新 `manifest`。
- `POST /api/peer/v1/uploads`：接收 `application/octet-stream` 原始字节流（`threadId` 归属已有远端会话，`scope` 为 UUID v4 供草稿上传暂存），委托远端 `ChSessions.uploadFile` / `WebFiles.upload` 返回上传凭据。
- `POST /api/peer/v1/prompt`：接收带文件凭据的提交请求；携带 `scope` 时先幂等绑定凭据到目标 `threadId`，再转发远端 `session/prompt`。
- `GET | HEAD /api/peer/v1/file?threadId=...&path=...`：校验 `threadId` 为已知本机会话，放行该会话工作目录（固定根目录与无符号链接组件校验）、远端 Web 附件存储或工作区外绝对路径指向的常规位图文件（与本机 `/api/file` 及远端工作区常规文件预览语义一致），并校验图片字节与 50 MiB 上限后返回图片内容；拒绝未知会话、`..` 越界、UNC/控制字符、符号链接及非图片请求且不回显宿主路径。
- `POST /api/peer/v1/workspace-files/rpc`：只读白名单端点，仅放行 `workspaceFiles/read`、`workspaceFiles/readBytes`、`workspaceFiles/stat`、`workspaceFiles/list` 与 `officeToPdf/render`；所有文件访问均经统一受限文件访问层（`O_NOFOLLOW`、`realpath` 与 `dev/ino` 二次校验）直接执行实际 I/O，拒绝工作区外路径、控制字符/NUL、UNC、`..` 越界与符号链接 TOCTOU 逃逸；`officeToPdf/render` 通过同一受限句柄读取字节（50 MiB 上限）送入本地 `OfficeToPdf` 转换引擎，不向 DSH 回传裸路径字符串；入口即绑定连接取消信号并透传至工作区解析、文件读取与 Office 转换。
- `GET | HEAD /api/peer/v1/workspace-files/download?threadId=...&path=...`：经同一受限文件描述符访问层流式传输原文件（不受 `readBytes` 32 MiB 限制），客户端断开时立即关闭文件句柄。
- `POST /api/peer/v1/delegation`：跨机委派白名单端点，仅接受 `read`、`send`、`cancel`、`answer`、`start`、`threadList`、`harnessList`、`harnessInspect` 及 `hopCount === 1` 请求，支持在远端本地创建 `--worktree` / `--base` 并结合 `requestId` 持久幂等与 worktree 归属核验；可通过 `CODEXHOST_DISABLE_PEER_DELEGATION=1` 关闭；`/api/ch/v1/rpc` 拒绝直接调用内部 `codexhost/peer/delegation` 方法。
- `GET | POST /api/peer/v1/update`：受 Peer Token 鉴权与同源校验保护的远端自更新端点，严格委托本机 Host Runtime 的 `codexhost/update/status`、`codexhost/update/check` 与 `codexhost/update/start`（不接受任意命令、URL 或包名，仅接受可选 `confirmRunningTasks` 布尔值，对运行中任务返回 `409 running-tasks` 要求二次确认，并发启动幂等返回 `in-progress` 或 `409 busy`，不支持自更新的安装形态返回 `422 unsupported`）。
- `WS /api/peer/v1/port-forward`：受控回环 TCP 转发端点（`manifest.capabilities.portForward: 1`），复用既有 Bearer Token 认证与同源校验；`host` 仅允许 `127.0.0.1`、`::1` 或 `localhost`（不走任意 DNS，`localhost` 固定按 `127.0.0.1` → `::1` 顺序尝试回环连接），`port` 拒绝远端 CodexHost 自身服务与内部运行时/桥接端口，并对单 Peer 并发连接数、握手/空闲超时、TCP 半关闭与发送缓冲背压进行约束。

### 跨机委派与本机私有桥接

- **本机私有回环桥接**：运行 Peer Hub 的每个 `web-server` 实例在 Host 数据目录 `peer-delegation-bridges/` 下写入各自独立的 `0600` 描述文件，并在退出时仅清理自身文件，避免多实例并发覆盖或误删。桥接仅监听回环地址 `127.0.0.1`，强制 64 字符 Bearer Token 鉴权、拒绝任意 `Origin` 请求头并限制 2 MiB 请求体；转发失败时写操作不自动重试，且对远端错误信封执行独立二次脱敏与凭据擦除（日志仅输出白名单归一化错误码）。
- **跨机发现与操作范围**：本机 CLI（`codexhost host list` 以及各委派与 Thread 命令的 `--host remote-peer:<peerId>` / `thread://<id>?hostId=...`）、控制 HTTP 路由与 MCP（`host_list` 与各 Thread 工具）支持对已声明 `capabilities.delegation: 1` 的 Peer 执行跨机发现（摘要含可选 `nodeId`）、读取、发送（含 `steer`/`interrupt` 与 `--watch true`）、取消、答题、发起委派（远端本地 worktree，受管会话默认自动监听，可用 `--watch false` 关闭）、跨机监听（`thread watch` / `thread watches` 与外部客户端事件）与受总期限约束的分段轮询 `wait`。跨机 watch 由发起方 Host 持有状态机与持久化，经发起方 `web-server` 消费 Peer 实时事件流触发本机 `codexhost/peer/watch-nudge` 近实时唤醒，并配合低频轮询兜底（无需改动远端 Peer 协议）；通知链接与外部事件均携带 `hostId`（Web 通知卡片直达对应远端会话）。所有返回链接与提示均保留 `hostId`；远端失败绝不回退本机，且不向远端转发 `callerThreadId`。
- **跨节点 `@` 引用视角翻译**：Hub 发往 `remote-peer:*` 的用户消息（含首轮草稿、续聊、排队/插话与带附件消息）及经桥接转发的跨机委派 `start` / `send` 正文，在发出前将 `thread://<id>?hostId=...` 翻译为目标 Peer 视角——指向目标节点自身（按 `targetHostId` 或相同 `nodeId`）的链接改写为 `hostId=local`，指向 Hub 本机或第三台互配节点的链接依据目标 Peer 的 `manifest.peerNodes` 改写为对方侧的 `remote-peer:<id>`；Codex Desktop 远程连接及未互配节点保持原样。Peer 会话历史回显到 Hub 时，仅对能经 `peerNodes` 无歧义映射回 Hub 已知节点的 `remote-peer:*` 链接执行反向还原，`hostId=local` 保持原样以避免误伤未互配场景。
- **一跳防环路与边界**：在同 OS 用户（同 UID）信任边界内，远端 Peer 委派创建的 Thread 及其本机后代严格限制为 1 跳（外部 Harness 使用每 Thread HMAC 绑定令牌；原生 Codex 使用仅限活跃原生 Thread 的共享令牌并配合持久化祖先链，祖先查询异常或超深时 fail-closed 拒绝），跨机 `watch` 同样受 1-hop 鉴权约束。跨机 `watch` 的 `--notify` 目标严格限定为发起方本机 Thread 或本机外部客户端，拒绝跨机 `--notify`；跨机 `mailbox`、`export`、`file` 及非 `remote-peer:*`（如 `remote-ssh*` / `remote-control:*`）的跨机 `watch` 均明确拒绝；`/api/ch/v1/rpc` 拦截外部调用内部 `codexhost/peer/watch-nudge` 方法（返回 `403`）；Codex Desktop 的 `remote-ssh*` / `remote-control:*` 主机保持原有只读 `thread read` 兼容。

### Hub 侧附件、工作区文件代理与安全边界

- **能力门控**：
  - 仅当 Peer 已连接且 `manifest.capabilities.attachments === 1` 时开启 Peer 会话与草稿的 `attachmentInput`、`imageLimits` 与 `remoteHost.filePreview`。
  - 仅当 Peer 已连接且 `manifest.capabilities.workspaceFiles === 1`（Office 转换另需 `officePreview === 1`）时放行远端工作区文件预览与下载，并在 `remoteHost` 上分别投影 `workspaceFiles` 与 `officePreview`（前端文件预览面板与文件侧栏在发请求前即按该能力门控，远端会话同时禁用 `@` 文件补全）；旧版 Peer、未提交草稿、离线/禁用 Peer 以及 Codex Desktop 远程会话均返回明确提示，绝不回落到 Hub 本机路径，也不会为读文件创建远端 Thread。
- **远端路径与渲染隔离**：
  - 浏览器图片预览走 `GET | HEAD /api/remote-peer/file?sessionId=...&path=...`，远端路径不进入本机 `/api/file` 或文件系统。Hub 和 Peer 均对通过校验的图片响应设置 `sandbox; default-src 'none'`、`nosniff` 和 `private, max-age=300, must-revalidate`，并通过 `ETag` / `If-None-Match` 支持 `304`；错误响应不缓存。Hub 对长度已知且头部通过校验的大图流式转发；无法提前安全校验时保留有大小上限的缓冲读取。
  - `/api/session/uploadFileBinary` 直接向 Peer 流式转发上传，保留已知合法的 `Content-Length`。单次 Peer 请求超时返回 `remote/timeout`；历史读取失败可单独重试，Peer 在线状态由事件流维护。
  - Hub 拦截远程会话的 `workspaceFiles/*`、`officeToPdf/render`（独立 65s 长超时、JSON 8 MiB 响应上限、上游 `rpcId` 一致性校验、单 Peer / 全局并发限流、流空闲超时与 `AbortSignal` 取消透传）及 `/api/workspace-file/download`、`/api/workspace-file/download-ticket`（签发期 `HEAD` 校验同样绑定浏览器取消信号，ticket 仅绑定 `{ sessionId, path }`、不含 Peer Token，并在实际下载时重验 Peer 状态）；WebSocket `workspaceFiles/changes` 对远程会话返回 `workspace-file/watch-unsupported`，由前端自动降级为静态 `stat` / 手动刷新。
  - 前端 Office 预览对远程会话跳过 Hub 本机 `officeToPdf/generation` 与跨次打开持久化缓存（仅保留同路径并发去重并彻底隔离本机 `local` 缓存），避免 Peer 重启或字体变更后命中旧 PDF；远程会话隐藏「在主机默认应用中打开」「打开所在文件夹」等本机打开入口，且服务端 `session/openWorkspacePath` 强制要求并校验已注册的真实本机会话，拒绝缺失、未知或远程 `sessionId`。
- **侧边栏浏览器本地回环端口转发**：当本机直连客户端（回环源、`!trust.relaySockets.has(request.socket)` 且 `isLocalConnection` 成立）在已连接且声明 `portForward: 1` 的 `remote-peer:<id>` 会话或普通本机会话右侧栏浏览器访问 `http(s)://localhost:<port>`、`127.0.0.1:<port>` 或 `[::1]:<port>` 时，Hub 通过 `POST /api/sidebar-browser/forward` 按 `(hostId, remoteHost, remotePort)` 在本机 `127.0.0.1`（`exclusive: true`）建立或复用监听（远端 Peer 会话对非特权非保留端口先探测 `127.0.0.1` 与 `::1` 空闲再绑定同名端口，冲突回退随机端口，并经直连、Relay 或 SSH 托管回环隧道连接远端 `WS /api/peer/v1/port-forward`；本机会话固定绑定随机端口 `127.0.0.1:0` 直拨本机回环地址且显式拒绝 CodexHost 自身监听端口、Host Runtime、delegation bridge、SSH 托管隧道端口与转发器自身监听端口），由流式 HTTP/1.x 改写器维护端口映射 Header、剥离 `X-Frame-Options` 与 CSP `frame-ancestors` 并在 `Upgrade`/`101`/`CONNECT` 或非 HTTP 流量时切换纯字节透传；侧边栏直接渲染原生 `<iframe>`（地址栏保留目标回环地址，远端 Peer 外部打开指向本机转发地址、本机会话外部打开直接使用原始回环地址，并提供一键切回画面流）。Relay 或非本机连接（手机、跨机 Web）、普通外网 URL、非 Peer 远程会话或不支持该能力的 Peer 均直接返回 `stream` 回退到既有 Screencast 推流且不在服务端开启本地监听。

### Hub 管理 RPC（`codexhost/remote-peers/*`）与安全边界

- **本地配置持久化**：保存在当前 `web-server` 数据目录（`--data` / `CODEXHOST_WEB_DATA`）下的 `remote-peers-v1.json`（POSIX 权限 `0600`）；读取时做 Schema 校验，文件损坏时记录告警并回退为空列表，不阻塞服务启动。Access Token 永远不会通过任何 list/summary RPC 返回给前端。
- **重复 Peer**：`add` 和 `update` 不会覆盖其他记录。规范化 `origin` 或已知 `nodeId` 与另一条 Peer 记录相同时，返回 `remote/duplicate-peer`，不修改已保存的配置。
- **权限分级**：所有 `codexhost/remote-peers/*` RPC 均要求已认证会话（`ctx.auth` 存在，未认证返回 `auth/required`），本机与已登录的手机/远程 Web 会话均可管理远端主机、发起配对互通与远程开启中转。
- **用量统计转发**：`codexhost/remote-peers/usage`（`{ peerId, method, params }`）把设置页“用量统计”的请求经该 Peer 已有的 `/api/ch/v1/rpc` 通道转给对端 Host，只放行 `REMOTE_PEER_USAGE_FORWARDED_METHODS` 中的统计读取、Harness 插件列表与模型价格读写，参数由对端 Host 自行校验；对端离线时返回 `remote/offline`。统计口径与“全部机器”汇总见[全局用量统计](usage-statistics.md)。
- **双向与多机网格互配**：
  - `add` 支持可选 `pairBack`、`meshPeerIds` 与 `selfOrigin`，在主添加完成后由当前 Hub 作为介绍人并发向目标节点与所选已有节点调用 `POST /api/peer/v1/peers`（按 `public > relay > tailscale-funnel > tailscale-https > lan` 优先级解析本机可共享地址并校验自定义 `selfOrigin` 属于本机已公布地址），互配部分跳过或失败不回滚主添加，结果以凭据脱敏后的逐项 `pairing` 报告返回。
  - `syncLinks` 按显式定向连线列表 `links`（每批最多 256 条，每项指定 `targetPeerId`、`introducedHost` 及可选单线 `mode`（`address` / `ssh`）与 `origin`）精准建立指定连接，使用独立 RPC 方法以确保旧版 Hub 安全拒绝而不回退为全网同步；`syncMesh` 继续保持对既有 `peerIds` / `includeSelf` / `includeMesh` / `peerModes` / `peerOrigins` 参数的向后兼容。每条连线在 `address` 模式下均严格校验命中目标主机的 `manifest.shareOrigins`（引入本机时命中本机已公布地址，引入非 SSH 主机时还包含其已配置 `origin`）白名单，拒绝未授权地址且不回显输入；SSH 节点可通过现有隧道接收配对推送以连向本机与其他主机，被介绍给其他主机时可按连线选择 `address`（仅用其 `manifest.shareOrigins`，未公布地址时返回 `skipped`）或 `ssh`（Hub 经 `ssh -G` 解析具体目标并编排目标主机本地生成专用密钥与公钥授权，绝不复制本机个人私钥）。配套的 `enableRelay` RPC 支持经现有认证连接调用远端 `codexhost/relaySet` 开启官方中转并轮询刷新 `manifest.shareOrigins`。`list` 摘要包含可选 `shareOrigins`、`supportsPeerPairing`、`supportsSshPeerPairing`、`pairedBack` 与 `linkedPeerIds`（基于对方 `manifest.peerNodes` 与本机已配置远端主机求交得到的跨机出边，不暴露第三方节点信息），`test` 摘要包含 `supportsPeerPairing` 与 `pairedBack`。
- **远程主机版本检测与分层一键升级**：`codexhost/remote-peers/list` 附带缓存的最新正式发布版本 `latestVersion`（复用本机 `codexhost/update/check` 与带 ETag 的 GitHub Releases 查询，同步等待有界、异步解析完成后通过 `codexhost/remote-peers/changed` 通知前端刷新）及每个 Peer 的 `version`、`supportsSelfUpdate` 与实时 `upgrade` 进度；严格 SemVer 比较仅对已连接且落后的正式版本主机提示更新，忽略 `0.0.0`、`-dev`/`-local` 或非 SemVer 版本。`codexhost/remote-peers/upgrade` 按三条路径分层执行：路径 A 调用对端 `POST/GET /api/peer/v1/update` 并跨重启容忍断连直至重连后确认版本升级；路径 B 对返回 `404` 的旧版 SSH 主机通过托管 SSH 通道安装 `@codexhost/cli@latest` 并执行 `codexhost web --background` 重启，重连后核验实际运行版本；路径 C 对返回 `404` 的旧版非 SSH 主机返回结构化 `unsupported-legacy` 指引与可复制的官方升级命令。
- **SSRF 防护与用户代理遵循**：默认拒绝回连本机回环地址（`localhost`、`127.0.0.0/8`、`[::1]`）、未指定地址（`0.0.0.0/8`、`::`）以及常见链路本地 / 云元数据地址（`169.254.0.0/16`、`fe80::/10`、`metadata.google.internal`、`metadata.goog`、`fd00:ec2::254`）；仅在显式配置 `CODEXHOST_ALLOW_LOOPBACK_PEERS=1`（本地双节点开发/测试）或针对 `SshTunnel` 当前存活的托管回环端口（精准白名单，不全局放开 loopback）时放行回环地址。在通过上述主机与解析策略校验后，Hub 发往远端 Peer 的所有出站请求（含 `manifest` 周期探测、实时事件流、RPC、附件与工作区文件转发）统一遵循用户的 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 及系统代理配置（支持 `NO_PROXY` 中的 CIDR 网段规则如 `192.168.0.0/16`、`10.0.0.0/8`，并对回环、`*.local` 与 Tailscale `100.64.0.0/10` 地址保持直连；无协议前缀的 `host:port` 默认按 HTTP 代理处理（HTTP Peer 走代理转发，HTTPS Peer 走 CONNECT 隧道），配置了无效或不支持协议的代理 URL 时 fail-closed 拒绝而不静默直连，仅在本机 DNS 解析失败且已配置有效代理时交由代理侧解析；`NODE_USE_ENV_PROXY=0` 可显式关闭环境变量代理）。

### 自研 SSH 传输（`transportKind: "ssh"`）

除 HTTPS / HTTP 直连外，Peer Hub 支持直接通过本机 OpenSSH 隧道连接运行 `codexhost` 的远端主机，无需暴露远端公网端口，也无需依赖 Codex Desktop 的 SSH 连接；底层复用全部 `remote-peer:<peerId>` 业务链路（会话、实时流、工作区文件、附件、跨机委派与监听）：

- **传输与握手流程**：
  - 本地通过 `codexhost/remote-peers/ssh/listConfigHosts` 读取 `~/.ssh/config`（含递归 `Include`）提供主机快捷选择，并通过 `testSsh` / `addSsh` 发起连接。
  - 连接前通过系统 `ssh` 在远端执行 `codexhost web ssh-handshake --json`（由原生 Rust `launcher` 提供）：若远端尚未运行 `codexhost web` 则先尝试拉起，调用本机 `/api/codexhost/accessTokenGet` 读取远端访问令牌，校验 `/api/peer/v1/manifest` 后向 stdout 输出单行 `__CODEXHOST_SSH_HANDSHAKE__={...}`（仅包含远端回环端口、令牌与节点元数据）。若远端未安装或版本过旧，分别返回 `remote/ssh-codexhost-missing` / `remote/ssh-codexhost-outdated`。
  - 随后由 `SshTunnel` 启动托管进程 `ssh -N -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort>` 将远端回环端口映射至本机随机空闲回环端口，并仅将该托管端口注册进出站回环白名单；Peer 持久化记录仍保存逻辑 `origin`（`ssh://[user@]host[:port]`），不把临时本地端口写入配置。
  - 远端 `web-server` 仅当请求同时满足本机连接且携带 `LOCAL_CREDENTIAL` 时授予 `local: true`，因此经 SSH 隧道转发的远端 Token 访问始终保持 `local: false`，不具备远端本机高危管理权限。
- **公钥与密码双认证（零明文落盘）**：
  - 默认支持 `auto` / `key`（复用 `~/.ssh/config`、`ssh-agent` 或指定私钥）与 `password`（密码登录），并统一经由本机 `SshAskpassBroker` + 原生 `codexhost internal ssh-askpass`（仅接受本机回环一次性 Token 请求）配合 `SSH_ASKPASS` / `SSH_ASKPASS_REQUIRE=force` 处理交互式认证。
  - 若需要密码、私钥口令、2FA 验证码或首次连接主机指纹确认，后端经实时事件流下发 `codexhost/remote-peers/ssh/authPrompt`，前端全局浮层弹窗承接并通过 `codexhost/remote-peers/ssh/respondAuth` 一次性回传；单次连接中交互确认的新密码仅在内存中以可清零 `Buffer` 供本次握手后续步骤复用并在 `finally` 立即清零，绝不写入配置文件、命令行参数或日志。
  - 密码登录支持可选「连接成功后自动配置专用免密密钥」（`installAuthorizedKey`）：本地自动生成 `0600` 权限的专用 `ed25519` 密钥对并安全写入远端 `~/.ssh/authorized_keys`，后续重连自动切换为免密公钥模式；移除该 SSH 主机时自动停止托管隧道进程并清理其专用密钥对。
- **权限边界**：`listConfigHosts`、`testSsh`、`addSsh`、`installSsh` 与 `respondAuth` 均要求已认证会话（含本机与已登录的手机/远程 Web）；`respondAuth` 同时校验 `promptId` 与 `sessionId` 归属。

## Web 界面入口

- **设置 → 远程访问**：提供「共享本机」与「远程主机」双标签，支持「连接链接 / 手动」与「SSH 连接」两种添加方式（SSH 表单支持 `~/.ssh/config` 快捷选择、主机/用户名/端口、留空密码自动走本机公钥或填写密码并按需自动配置专用免密密钥、默认折叠的高级选项指定自定义私钥路径，以及实时弹窗承接密码/口令/2FA/主机指纹确认）、测试连接、编辑、重连与移除；SSH 主机在列表中显示带锁图标的 `SSH` 徽标，同样支持快捷「开启双向互通」、显示「⇄ 双向」标识并参与「一键互通」。「添加远程主机」弹窗提供默认不勾选的「双向互通」区块，可按需开启双向互配（支持切换本机共享地址，未开启远程共享时引导前往「共享本机」）及勾选已有主机两两互通；「一键互通」弹窗以显式定向连线（`A → B`）为核心：默认零预选，上半区拓扑图先干净展示当前已连通实线，支持点选两台主机快速切换缺失连线、点击已选虚线取消、顶部一键「全选可连 / 清空」，以及悬停下方某条连线时仅高亮该单向箭头并淡化其余线条；下半区「待建立的连接」直接列出尚未连通的 `发起方 → 目标方` 清单，每行独立勾选并在右侧单控件中切换通道（多地址或 SSH+地址走 `SelectField`，未开对外地址的 SSH 目标默认 `SSH 互通` 并支持同行一键「开启官方中转」刷新全部指向该目标的行），提交仅发送所选 `links`，执行后在拓扑连线上反馈成功/跳过/失败状态并提供汇总与可展开明细；列表页下方保留交互式「连接拓扑」有向图（直观展示本机与各远端主机之间的双向/单向及跨机连通关系，支持节点拖动排版与本地持久化、按需重置、悬停聚焦与流光连线动效）。
- **新建会话凹陷顶轨**：在空白会话输入框上方提供「工作位置 → 项目」两级搜索选择器，切换远端主机后按该主机过滤项目，并支持直接通过远程目录选择器新建远端项目；若未选项目直接关闭弹窗，自动恢复为当前会话实际所属主机。
- **远端无项目对话**：Peer 在 manifest 声明 `capabilities.projectlessWorkspaces === 1` 时，「创建工作区」弹窗对该 Peer 提供「不选文件夹直接开始」。它不注册项目，也不调用 `/api/peer/v1/workspaces`：Hub 在该主机的未归类工作区（`remoteWorkspaceId(hostId, null)`）打开内存草稿，首条消息以 `startSelected` 携带 `projectlessWorkspace: { prompt }`（不带 `cwd`），由 Peer Host 的 `thread/start` 按本机无项目规则分配日期目录，且不写入远端项目列表或 Peer 的 `workspaces.json`。Hub 把该会话记为显式无项目，分组时不按 `cwd` 归入路径包含它的项目（例如 Peer 登记了 `~/Documents`），会话落在该 Peer 的「未归类」与「最近」中。Peer Host 确认目录分配失败时没有创建 Thread，Hub 会释放草稿的提交栅栏，用户可以重发同一条消息。旧版 Peer 未声明该能力时不显示入口，直接请求会以 `remote/unsupported` 拒绝；Codex Desktop 远程连接只支持在已登记项目中新建。
- **侧栏主机筛选、跨主机工作区排序与会话标识**：工作区区头提供按主机与按工作区子集的持久化筛选器；从全局搜索打开位于筛选范围外的远端会话时自动放宽筛选使其可见。侧栏顶层工作区支持跨本机与多个远端主机自由拖拽混排，统一保存在当前 Hub 的 `workspaces.json`（`displayOrder`）而不修改远端节点配置；Peer 断线或禁用时保留原槽位，重连后自动归位，仅在永久移除 Peer 时清理。已开始的远端会话在输入框底栏显示只读主机与工作区标识，断连时展示内联重连条。在已连接的远端 Peer 会话及新建草稿输入框中键入 `@` 时，按该 Peer 自身的 `ChHarnessCatalog` 展示其已就绪的委派 Harness 列表与节点图标（不回落到 Hub 本机目录），选中后按既有 `subagent://codexhost.<harnessId>` 载体发往目标 Peer 并由对端 `host-runtime` 改写为对端本地委派指令。
- **跨主机 `@` 两级委派菜单**：在支持委派的本机或远端 Peer 会话中输入 `@` / `#` 时，「远程主机」分组列出当前会话所在主机真正可达的其他已配对节点（本机视图列出所有在线且支持委派的 Peer；远端 Peer 会话视图按其 `manifest.peerNodes` 仅列出该 Peer 已互配的本机或其他 Peer）。直接点击或回车选中主机生成 `subagent://codexhost-remote/<hostId>`（仅锁定 `--host`，不限定 Harness）；按 `Tab` / `→` 或点击行尾展开按钮进入二级视图按需查看该主机已就绪的 Harness，选中后生成 `subagent://codexhost-remote/<hostId>/<harnessId>`（同时锁定 `--host` 与 `--harness`）。发往远端 Peer 的消息会在 Hub 出站前按目标 Peer 视角自动翻译 `hostId`，由目标节点的 `host-runtime` 改写为对应跨机委派指令。
