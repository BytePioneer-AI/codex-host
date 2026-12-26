# Web 远程访问

用手机或其他设备访问这台电脑上的 codexhost Web。

使用前提：电脑开机并保持联网，Web 正在运行。关闭 Web 后手机无法访问，但共享 Host 上的任务不会停止。

## 选择连接方式

| 方式 | 适合场景 | 需要准备 | 加密 | 谁能打开登录页 | 配置 |
| --- | --- | --- | --- | --- | --- |
| [同一 Wi-Fi](#同一-wi-fi) | 在家或办公室，临时连接 | 无 | 否（HTTP） | 同一网络的设备 | 页面点击启用 |
| [Tailscale HTTPS](#tailscale-https推荐) | 只有自己的设备，跨网络使用（推荐） | 手机和电脑都装 Tailscale | 是 | tailnet 策略允许的设备 | 页面点击启用 |
| [Tailscale IP](#tailscale-ip) | 已有 Tailscale，暂未开启 HTTPS | 手机和电脑都装 Tailscale | Tailscale 网络加密，Web 本身是 HTTP | tailnet 策略允许的设备 | 页面点击启用 |
| [Relay 中转](#relay-中转) | 跨网络使用，手机不装 App | 官方中转，或自建 Relay v2（支持域名或纯 IP，无需独占 443） | 是，端到端加密，仅在电脑解密 | 互联网上的任何人 | 远程访问页选择官方或自建中转并启用 |
| [Cloudflare Tunnel](#cloudflare-tunnel) | 有 Cloudflare 域名，手机不想装 App | 域名、`cloudflared` | 是 | 互联网上的任何人 | 命令行 |
| [Tailscale Funnel](#tailscale-funnel) | 手机不装 Tailscale，也没有域名 | 电脑装 Tailscale，策略允许 Funnel | 是 | 互联网上的任何人 | 命令行 |
| [nginx](#nginx) | 已有证书和反向代理 | nginx、域名、证书 | 是 | 取决于 DNS 和防火墙 | 配置文件 |
| [frp + nginx](#frp--nginx) | 有公网服务器，电脑没有公网入口 | 公网服务器、frp、nginx、证书 | 是 | 互联网上的任何人 | 配置文件 |

**不管用哪种方式，其他设备都必须有访问令牌才能进入。** 令牌持有者可以操作这台电脑，登录链接和二维码要按密码一样保管。不要向网络开放 `--no-auth`。

完整认证规则见[访问认证](standalone-web.md#访问认证)。

## 启动 Web

| 操作 | 安装包或 npm | 源码开发 |
| --- | --- | --- |
| 启动 | `codexhost web`（后台运行，终端可关闭） | `npm start web`（前台运行） |
| 默认监听 | `127.0.0.1:4400`（仅本机） | `0.0.0.0`（对外） |
| 查看状态 | `codexhost status` | — |
| 登录后自动启动 | `codexhost autostart on`，关闭用 `off` | — |
| 停止 | `codexhost stop` | 在独立终端运行 `npm stop` |

安装包的完整命令路径见[独立 Web 应用](standalone-web.md#安装版后台-web)。

- `codexhost stop` 会停止 codexhost 管理的独立桌面壳、GUI、Web、Host、远程服务、Broker 和 Console，并中断任务；不删除会话，也不修改自启和 Serve 配置。
- `npm stop` 也会停止已识别的后台 Web。
- 后台 Web 占用端口时，`npm start web` 启动失败且不结束后台 Web，可改用 `npm start web -- --port 4401`。

## 终端配对

在运行 codexhost 的主机上执行，SSH 终端和无头服务器均可使用。

```sh
# 交互终端下启动双语远程配对向导（支持官方中转 / 自建中转 / 局域网 / 自定义公网地址）
codexhost web pair
codexhost web pair --lang zh

# 非交互 / 脚本模式
codexhost web --pair --json
codexhost web pair --relay relay.example.com --json
codexhost web pair --lan --json
codexhost web pair --public-url https://code.example.com --trusted-proxy 127.0.0.1 --json
```

命令确保后台 Web 和共享 Host 已运行，并通过仅当前用户可读的一次性临时文件（Unix `0600`，读取后立即删除）传递本机凭据，从而保留交互终端的 `stdin`。无图形会话（含 SSH 连接的 macOS、Linux、Windows）下执行普通 `codexhost web` 时，终端会提示 `codexhost web pair` 入口，并在交互 TTY 下支持直接按回车进入配对向导。

- **交互向导：** 当标准输入/输出均为 TTY，且未指定 `--json`、`--non-interactive`、`--yes`、目标连接方式或 `CI=true` 时，首屏提供中/英文语言选择（默认跟随 `CODEXHOST_UI_LOCALE` / `LC_ALL` / `LC_MESSAGES` / `LANG`，可用 `--lang zh|en` 跳过首屏），随后进入 4 选 1 连接方式菜单（含实时状态与预估地址预览）：
  1. **官方加密中转（推荐）：** 预览已分配地址并等待连通和证书签发（最长 60 秒）；遇到官方中转要求邀请码（`invite`）或地址名被占用（`name-taken`）时，可直接按提示输入并重试。
  2. **自建加密中转：** 回显已保存控制主机名（回车复用），与当前启用中转冲突时先确认再关闭旧中转并切换。
  3. **局域网直连 (LAN)：** 当前仅监听本机（`127.0.0.1`）时，说明将开启全网卡监听并尽量在进程内热切换保留既有连接（旧服务或回退路径会原位重启 Web 约 1–2 秒，均不影响共享 Host 正在运行的任务），确认后调用 `codexhost/lanSet` 并在需要重启时等待重连；多张非虚拟内网网卡可供挑选，输出附 HTTP 明文内网提示。
  4. **自定义公网地址 (Public URL)：** 回显已有公网地址与可信代理 IP，通过仅限本机凭据（`LOCAL_CREDENTIAL`）调用的 `codexhost/publicUrlSet` 保存配置并在变更时原位重启 Web（不影响 Host 任务）。
- **冲突与非交互模式：** 交互 TTY 下传入 `--relay <host>` 且已存在不同中转配置时，提供「复用当前配置 / 关闭旧配置并切换 / 取消」选项；非交互或 `--json` 下保持严格报错，不自动修改已有配置。`--relay`、`--lan` 与 `--public-url` 互斥；`--trusted-proxy` 需配合 `--public-url` 使用。
- **后台版本不一致：** 检测到运行中的后台 Web 与当前安装版本或运行时不一致时，命令先释放生命周期锁再询问处理：仅 Web 不一致（共享 Host 一致）时默认提供原位重启 Web（不中断 Host 运行中的任务）、沿用运行中 Web 或取消；若共享 Host 也不一致，默认选中取消，选择重启两者须经二次明确确认并警示将中断运行中的任务。非交互或 `--json` 下直接报错提示，不重启任何服务。
- **凭据输出：** 就绪后生成或复用托管远程访问令牌。将终端显示的 URL 和 Token 填入另一台设备的「添加远程主机」，也可在手机浏览器打开直连链接（`#token=`），或直接扫描交互终端中的二维码。`--json` 输出单行 `{ "url", "token" }` JSON；输出只包含远程访问凭据，后台服务日志不包含配对输出。

## 在连接设备页连接

在这台电脑上点击 Web 侧栏“导入会话”下方的“远程访问”，或打开“设置 → 连接设备”，在主连接卡片的 2×2 网格中可直接选用「官方加密中转」「自建加密中转」「同一 Wi-Fi」「Tailscale」，其余公开地址或虚拟网络地址收纳在底部“其他连接方式”折叠项中；选定方式后用手机相机扫码，或点“复制链接”发到手机。两个入口打开同一个连接设备页，侧栏入口不切换当前主栏会话。二维码和复制的链接都包含令牌，页面上不显示完整令牌。二维码默认模糊显示，并提示“包含访问令牌，请勿泄露”；点击“点击查看二维码”直接在原位置清晰展示，点击二维码或“隐藏二维码”后恢复遮挡，查看状态不跨页面保留。

主卡片下方展示“手机端使用方式”，提供统一移动端下载入口 `https://chost.dev/m`（按设备自动跳转 iOS TestFlight 或 Android 原生 APK，构建与安全说明见 [`apps/android-shell/README.md`](../../apps/android-shell/README.md) 与 [`apps/ios-shell/README.md`](../../apps/ios-shell/README.md)）。

使用 [iOS 原生应用](../../apps/ios-shell/README.md) 时，无需注册账号。首次启动且没有已配对电脑时，应用先展示欢迎页，再说明如何从电脑端「远程访问」获取二维码及所需权限。可直接扫码或手动输入连接链接。扫码时才需要相机权限，直连局域网时才需要本地网络权限。通知可在引导中主动开启，未操作时沿用首次进入会话的授权提示。跳过引导或进入配对后，引导不再自动出现，空电脑列表提供“重看引导”入口。

侧栏“远程访问”仅在服务端 `/api/auth/status` 确认本机访问（`local: true`）时显示，不按视口宽度或设备类型区分；远程访问、判定未完成或读取失败时隐藏。本机窄屏仍可使用此入口。通过整机链接登录的远程用户仍可在设置中打开“连接设备”，管理连接入口和访问令牌，或使用当前浏览器的退出登录。

选择方式、选择已有访问地址、打开页面和刷新状态都不会改变网络配置。IP / Tailscale HTTPS 通过“启用并显示二维码”开启；“官方加密中转”在选中后点击“启用中转”开启，并可在同一处单独关闭。

### 单项目共享

1. 在本机打开“远程访问 → 共享本机”，先配置一种接收方能访问的连接方式，再打开“单项目共享”。开关默认关闭。
2. 右键点击侧栏中的本机项目，选择“复制本项目远程访问地址”。链接优先使用已配置的公开地址，其次是已连通的中转、Tailscale Serve 和可用的直连地址。发送前确认接收方能访问该地址。
3. 接收方在浏览器中打开链接，可以查看该项目的会话、继续聊天或新建会话，使用本机的模型和 Harness。服务端按项目筛选会话列表、搜索结果和实时更新。接收方不能用项目链接管理整机共享或生成其他项目的链接。

项目链接只加载内置 Web 界面，不加载本机安装的界面扩展。会话移出共享项目后，访客对该会话的终端连接和文件订阅会断开。

每个项目使用独立的访问令牌。重复复制同一项目的地址会复用令牌。本机的“共享本机”页面在开关下列出已生成的项目链接，可再次复制或单独撤销。撤销会断开使用该链接的设备，中止进行中的下载，并让已签发的下载票据失效。多个 Web 进程共用同一数据目录时，兑换票据前会先同步撤销状态，其他进程已建立的连接会在下次同步时断开（默认每 5 秒同步一次）。其他项目和整机连接不受影响。下次分享这个项目会生成新链接。

页面显示每条链接最近一次成功连接的时间和来源 IP，点击“刷新状态”即可更新。未使用的链接显示“尚未连接”。直连时使用连接地址，配置了受信任代理时可显示代理提供的来源 IP。

使用带访问密钥的自建加密中转 v2 时，请同时更新本机和中转，再用原链接重新连接。配对消息不包含 IP。本机在项目链接验证通过或恢复连接后，才向中转查询这次连接的对端 IP。整机连接和未通过验证的连接不会触发查询。经过 NAT、VPN 或反向代理时，看到的可能是出口或代理地址。官方中转、开放注册的中转和不支持查询的旧版中转仍显示“IP 不可用”。升级前的连接无法补录 IP。

关闭开关会断开项目连接并撤销所有项目链接，整机链接保持有效。重新生成整机访问令牌也会撤销所有项目链接。已收到整机链接的人仍拥有整机访问权限。

**仅向可信用户发送链接。** 项目共享限制 codexhost 中的项目和会话可见范围。终端、模型工具和文件操作仍使用本机权限，可能访问其他目录。

### 同一 Wi-Fi

手机和电脑连接同一网络，选择“同一 Wi-Fi”。后台 Web 首次使用时：

1. 点击“启用并显示二维码”。Web 会保存全网卡 HTTP 监听并在进程内热切换，既有连接与本机 Web 终端通常保持不断开（旧服务或回退路径可能短暂重启）；Host 任务不受影响。
2. 等待二维码出现后扫码。之后再进入页面会直接显示。

也可以用命令开启，配置同样会保存：`codexhost web --host 0.0.0.0`。

> **HTTP 不加密。** 内容以明文传输，只在你信任的网络中使用。

**只接受本地网络。** 监听所有网卡时，Web 只接受来自本机、局域网（`10/8`、`172.16/12`、`192.168/16`、链路本地）、经本机 Tailscale 地址到达的 Tailscale 设备，以及 IPv6 唯一本地 / 链路本地地址的直连；其他公网地址在认证前即返回 403，说明改用加密中转、Tailscale 或 `--public-url`。`100.64.0.0/10` 同时被 Tailscale 和运营商级 NAT 使用，只有在 `tailscale status` 报告的本机 Tailscale 地址上收到的连接才算 Tailscale；网卡上的其他 `100.64.0.0/10` 地址和公网 IP 都不出现在连接地址中。codexhost 中转、`--trusted-proxy` 列出的代理和本机回环上的隧道不受影响。确需让公网设备直连时，配置 `--public-url`。该选项只影响链接、二维码和公网直连准入，不会启用 TLS：使用 `https://` 地址时，须在 Web 前部署 TLS 终止的反向代理或隧道（见下文[使用自己的域名或隧道](#使用自己的域名或隧道)），否则该地址无法连接；同时 Web 的 HTTP 端口会接受公网设备并以明文传输令牌，应只对代理开放该端口（例如让 Web 只监听 `127.0.0.1`）。

前台 Web 不能在页面上更改监听地址，可以使用已有地址或 Tailscale HTTPS。

### Tailscale HTTPS（推荐）

只有 tailnet 内被允许的设备能访问。对应 Tailscale Serve。

**准备：**

1. 电脑和手机都安装并登录 Tailscale，tailnet 访问策略允许手机连接电脑。
2. 在 Tailscale 管理后台开启 HTTPS 证书。

**连接：** 选择“Tailscale → HTTPS”。页面会按当前状态提示下一步（未安装、未运行、未登录、未开启 HTTPS、未转发、根路径被占用或读取错误）。可以转发时，点击“启用并显示二维码”；已配置则直接显示二维码。

也可以自己运行命令，端口要和 Web 的 `--port` 一致：

```sh
tailscale serve --bg http://127.0.0.1:4400
```

macOS 只安装了 App 时，命令位于 `/Applications/Tailscale.app/Contents/MacOS/Tailscale`。Web 会先查找 `tailscale`，找不到再尝试这个路径。

> **转发配置不会随 Web 退出。** `--bg` 配置在 Web 退出、`codexhost stop` 和更新后都保留，之后占用同一端口的其他程序也会被转发。不再需要时用下面的“停止设备访问”关闭，或在 Tailscale 中管理。

**常见问题：**

- **443 根路径已被占用：** 页面显示当前目标，不提供启用按钮，因为上面的命令会替换现有转发。请先在 Tailscale 中调整。
- **监听具体网卡：** 启动输出不含 `?token=` 自动本机登录链接，Serve 也无法转发。如需自动本机登录或 Serve 转发，请监听回环或通配地址，后台 Web 可用 `codexhost web --host 127.0.0.1` 保存，源码用 `npm start web -- --host 127.0.0.1`。

### Tailscale IP

选中 Tailscale 且检测到 Tailscale IP 时，可以切换到“IP”。地址形如 `100.x.x.x:4400`，手机同样要开着 Tailscale。首次使用的启用步骤和同一 Wi-Fi 相同。

Web 本身走 HTTP，由 Tailscale 网络加密传输。能开启 HTTPS 时优先用 HTTPS。

### Relay 中转

codexhost 当前支持 **Relay v2（轻量端到端加密，推荐）** 与 **Relay v1（TLS 透传，兼容旧版）** 双轨并存：

#### Relay v2（单域名 E2EE + 按版本加载，推荐）

- **零电脑证书、任意小机可自建**：电脑通过单个固定 WebSocket 入口注册（Ed25519 挑战签名），不再为每台电脑申请独立子域和公网 TLS 证书，开启后立即就绪；支持挂在 Cloudflare、现有 Nginx/Caddy 或非 443 端口后。自建部署见 [自建中转（Relay v2）](self-hosted-relay.md#relay-v2-部署go-单二进制推荐)。
- **固定入口与防白屏加载**：手机扫码链接格式为 `https://<入口域名>/#v=2&relay=<中转地址>&host=<电脑ID>&key=<访问令牌>`，`#` 后参数仅保留在浏览器本地、不会发给中转服务器，并在读取后立即从地址栏清除。浏览器与电脑完成 1-RTT 端到端加密握手（P-256 ECDH + PSK HKDF-SHA256 + AES-256-GCM）并拿到电脑版本号后，优先按版本号从 CDN 秒拉匹配的前端静态资源并缓存；若该版本未发布（如本地开发版）或未配置 CDN，则透明回退经加密隧道从电脑拉取并缓存，确保前后端始终同版本且消除拉包白屏。
- **跨电脑 Peer 互联**：添加远程主机时可直接粘贴 Relay v2 连接链接（`transportKind: "relay-v2"`），本机通过本地环回桥接透明走端到端加密隧道，无需远端主机具备公网子域证书。
- **本地 / 内网 / Tailscale 独立不变**：本地、局域网与 Tailscale 访问仍直接加载本机页面与原生 HTTP，不经过任何中转或外部入口。
- **官方多节点自动优选与故障切换**：官方 Relay v2 通过固定 HTTPS 入口（`https://app.chost.dev/v2/nodes.json`）下发官方节点目录。电脑端仅在新注册或确需迁移时探测官方节点健康状态与连接容量，从最快可靠节点起取 30 ms 速度梯队并按连接占容量比（`activeConns / capacity`）自动择优（同分按主机与节点 ID 稳定分散），不提供手动选点，健康长连不因微小波动迁移；遇到月配额 90% 软排空或节点不可达时，先在新节点完成注册再停止旧节点接新会话，已有加密数据隧道继续保持至自然结束或触达硬上限。手机端与跨机 Peer 在原官方节点离线、排空或触发月配额拒绝时，仅在官方信任域内自动寻回主机并在端到端握手就绪后原子更新已保存卡片，无需重扫二维码。首次建连或重连尚未完成 WebSocket 升级时，超时仍可触发换点。若原隧道可续接且原节点已完成升级，手机保留该连接直到收到回复或用完从掉线起算的 60 秒续接期，让原节点有机会恢复连接或报告拒绝。原节点始终沉默时，续接期结束后才按超时尝试其他官方节点；此后才到达的旧拒绝不能撤销已接管的新隧道。在续接期内已有的候选须通过端到端认证后才可接管，候选认证失败不会中断原连接的续接。切换节点会建立新隧道，未完成的请求不会跨节点重发。收到密钥被拒绝、主机被禁用或日配额用尽的关闭原因时，不以该拒绝为由换节点重试。自建与固定证书配对严格不查询官方目录、不支持跨自建节点自动寻址。当官方目录包含多个节点时，连接设备页展示精简只读状态行（点击可展开查看各节点状态、本地测速延迟、按需加载的 24 小时健康条与「重新测速」按钮）。

#### Relay v1（兼容旧版，TLS 透传）

已认证访问统计与原始网络连接分开：Web 在访问令牌/登录 Cookie 校验通过或已认证 WebSocket 升级时，才通过签名控制连接向 Relay 确认对应的转发连接；同一连接每个 UTC 日最多确认一次，跨日须再次出现已认证请求。Relay 使用自身观测的来源 IP，不信任浏览器的转发头；报告不包含令牌、Cookie、请求路径或内容。未认证的扫描和 ACME 验证不计入已认证访问，旧版本及历史连接不作认证推断。没有报告能力的旧 Relay 仍能连接，报告失败也不阻断登录；总流量继续包含所有转发字节。已认证连接数不等于用户数或登录操作次数。

电脑主动连接 Relay，手机通过 `https://<地址名>.<中转域名>/` 访问，不需要安装额外 App。Relay 转发加密字节，TLS 在电脑上的 Web 进程解开，不新开本地监听端口。公网 443 上的 Let's Encrypt 证书签发已验证可用。用自己的域名和服务器部署中转，见[自建中转](self-hosted-relay.md)。示例从源码通过 `docker compose up -d --build` 部署，只需一条 `*.example.com` 通配 DNS 指向服务器和公网可直达的 TCP 443，无需开放 80 或额外证书工具。控制地址默认 `relay.example.com`，由中转自动申请及续期 Let's Encrypt 证书；账户密钥、证书私钥和证书保存在容器 `/data` 的持久卷中，重启复用。Let's Encrypt 有频率限制，不要反复删除卷；已有证书时可选成对提供 `--cert/--key`。电脑地址可自选为 `<name>.example.com`，留空时使用 `<id>.example.com`。已有记录（如 `www`、根域）照常使用，通配只覆盖没有单独记录的子域；默认电脑地址使用 26 位公钥派生 ID；自选名称时需避开已有的独立 DNS 记录。Cloudflare 必须选“仅 DNS”；只在 IPv6 同样可达时添加 AAAA 记录。

- 本机“连接设备”页按“官方加密中转”“自建加密中转”、Tailscale、“同一 Wi-Fi”的顺序展示常用方式，“官方加密中转”和 Tailscale 均带“推荐”标识。全新配置默认使用 Relay v2（页面不再提供协议切换器）；仅已保存的 v1 配置或通过 `codexhost web --relay <控制地址>` 预填的旧版自建地址保留 v1 表单与重新启用路径。官方 v1 固定使用 `relay.chost.dev`；自建 v1 卡片在关闭时依次用“中转域名”和“设备名称”两个带说明的输入框填写（如 `example.com` 和 `mycomputer`），下方预览框实时显示“启用后，手机将通过 `https://mycomputer.example.com` 访问这台电脑”，并标出各段来自哪个输入框；中转服务器地址随域名显示为 `relay.example.com`。点击“启用中转”同时保存并连接，前后端均校验，无单独保存按钮；已有非默认控制地址在未编辑基础域名时保持不变。开启后只读显示控制地址，访问地址和复制链接紧跟状态与开关。自建详情含从准备域名和服务器、获取源码开始的简短双语教程和[完整部署说明](self-hosted-relay.md)：默认收起为可展开的一行，点击后显示教程；没有域名时建议官方中转或 Tailscale。
- 中转默认关闭，选择卡片只预览；点击“启用中转”才注册和申请证书，启用状态保存在 `service.json` 的 `relayEnabled`，当前类型为 `relayKind`。同一时间只启用一个中转，当前卡片显示“当前使用”；切换类型或控制地址前必须先关闭，不会自动断开另一中转。页面保存与启停即时生效，不重启 Web 或 Host；“停止设备访问”也会关闭中转。`--no-auth` 时不会连接，也不能开启。
- 官方还未取得地址时，启用按钮前显示地址名（可选）。中转要求时才需要邀请码：默认不显示邀请码输入框和内测加群提示，仅在官方中转以 `invite` 原因拒绝后显示，填写后可再次启用。地址名接受 4–20 位小写字母和数字；留空由中转分配。点击启用时，两项保存为 `relayRegistrations[控制地址].name`、`relayRegistrations[控制地址].invite`，每次官方注册时提交；空项不发送对应头。官方按先到先得分配名字，同一身份沿用原名，不支持改名。自建卡片不显示邀请码，注册时只提交地址名，不发送官方邀请码。自建 CLI 在 `/data/names.json` 持久保存名称与电脑身份的绑定，名称被占用时拒绝；名称留空使用公钥派生 ID。
- 注册信息、证书文件和签发记录按控制地址分别保存；更换当前中转类型或有效控制地址不删除，切回来直接复用，只清除内存额度提示。不同控制地址不共用地址和证书，即使新服务分配相同的域名。身份密钥、ACME 账户和证书私钥不变。只关闭后重开同一中转不清除分配地址与证书。
- 开发兼容入口 `codexhost web --relay <控制地址>` 仅预填或覆盖自建地址 `relayHost`，保留 `localhost:端口`；`--relay ""` 清除自建地址。它不改变官方卡片的固定地址，也不覆盖显式保存的 `relayKind`。旧配置没有 `relayKind` 时，`relayHost` 为 `relay.chost.dev`（或未配置）按官方类型读取，其他地址按自建类型读取；识别旧官方配置不会清除分配地址、证书或注册字段，无需手动重新注册。CLI 变更仍按启动选项重启 Web；中转开启时拒绝改址，须先在页面关闭。普通用户无需命令行。
- 注册成功后保存 `relayRegistrations[控制地址].hostname`；官方已有地址时，选中官方卡片即不再显示地址名和邀请码输入框，不受当前中转类型影响。关闭后重新启用、切回该中转、Web 重启和更新都沿用已取得地址。名字和邀请码不会因普通开关操作丢失。`service.json` 含邀请码，请勿分享。
- 状态按手机能否访问显示：关闭、准备中（连接、注册和首次申请证书，通常一分钟内完成，页面自动刷新）、已开启（附地址）、暂时无法使用（附自动重试时间）、需要处理（证书申请暂停，附证书机构的说明）和已停止。证书有效期与后台续期不显示。也可手动“刷新状态”；只有已开启的地址参与二维码选择。
- 注册被拒时按原因处理：`4410` 自动关闭中转，显示“邀请码无效或已被使用”；`4411` 自动关闭，显示“这个名字已被占用，请换一个”；`4412` 自动关闭，显示“此电脑已被停止使用该中转”。关闭开关保存到 `service.json`，不自动重连；收到 `4410` 或 `4411` 还会清除当前控制地址的 `relayRegistrations[控制地址].hostname`，重新显示地址名输入框；仅 `4410`（`invite`）拒绝时还显示邀请码输入框和内测加群提示，以便填写后再次启用。原因只保留在当前 Web 进程内，直到下次启用。拒绝原因显示在输入框上方，用户修改后可重新启用。`4413` 不关闭开关，显示“中转已满，正在自动重试”，沿用断线退避。
- 中转通过 `POST /v1/notice` 告知当天额度用完时，页面显示“今日流量已用完”和恢复时间（下一个 UTC 日，以本地时间显示）。Web 保留提示到恢复时间并自动清除，页面在打开或手动刷新时读取，普通断线重连不清除；控制连接保持。局域网、Tailscale 和电脑上的任务不受影响。打开的连接设备页仅在准备期间每 2 秒刷新。
- 首次开启生成 `<web-data>/remote-relay/identity.pem`（Ed25519 PKCS#8，权限 0600）。身份与公钥派生 ID 由此文件确定，重启、更新沿用同一文件；官方中转据此沿用分配的地址名。页面仅简述本机数据目录中的 `remote-relay/identity.pem`，不显示完整本机绝对路径。不要分享私钥；丢失或删除后可能无法找回旧地址。
- 注册成功后，电脑自动向中转下发的证书机构申请证书，用经 Relay 转发的 TLS-ALPN-01 连接验证；不需要向电脑开放入站端口。验证时出示的临时证书是自签的普通（非 CA）证书，只含主机名和验证值，有效期覆盖当前时间；Google Trust Services 会拒绝 CA 证书或有效期为零的证书。中转未下发时（旧中转）直连 Let's Encrypt 生产环境。账户私钥 `acme-account.pem`、证书私钥 `certificate-key.pem` 保存在 `remote-relay/`，证书 `certificate.pem` 和签发记录 `certificate-state.json` 按控制地址保存在 `remote-relay/endpoints/<encodeURIComponent(控制地址)>/`，权限 0600；私钥不离开电脑。账户与证书私钥首次生成后沿用，续期只原子替换证书，立即生效，不重启 Web。
- 中转下发证书机构时，电脑的全部 ACME 请求经中转控制地址上的 CONNECT 通道发出，用本次注册的凭证认证；电脑在通道内与证书机构完成 TLS 并校验其证书，中转只看到目标主机，不能读取或修改请求，所以电脑连不到证书机构（例如中国大陆网络连不到 Google Trust Services）也能签发。电脑在该证书机构还没有账户时，向中转领取一次性外部账户凭据（EAB）用于注册；中转表示不提供时不带凭据注册，已有账户不领取。
- 运营方切换证书机构后，中转通知在线电脑，连接不中断。电脑作废进行中的申请并按新证书机构重新判断：仍可用且未到续期时间的证书继续使用，否则立即申请，新证书机构不沿用旧的退避和暂停。账户私钥和证书私钥不因切换而更换。
- 可用证书必须覆盖当前主机名、处于有效期内、与证书私钥匹配并能构造 TLS 上下文。注册成功和注册期间每小时检查，在实际有效期的 2/3 处续期。续期失败不影响仍可用的旧证书，到期则撤下。没有可用证书时保持注册，只应答本轮证书验证，关闭普通手机连接。
- 失败按 10 分钟、1 小时、6 小时、之后 24 小时的基准退避，每次再加 0–10% 的延迟，并遵守证书机构的 `Retry-After`。等待时间保存在 `certificate-state.json`，重启或断线重连不会提前重试。连续两次验证失败或 CAA 拒绝时暂停；请根据页面的证书机构说明修复后关闭中转再重新启用。重新打开会清除本地失败计数与暂停，但仍遵守 `Retry-After`；Web 重启只解除暂停。
- `CODEXHOST_RELAY_ACME_DIRECTORY` 优先于中转下发的证书机构，并直连该目录，例如使用 staging 或本地测试 CA。更换目录后沿用账户私钥，旧目录的失败记录不适用；不会因此替换仍可用且未到续期时间的证书。staging 证书不被真实手机信任，切到生产前需要移除 staging 证书和失败记录。
- **证书透明日志会公开中转地址。** 不要把地址当作秘密；访问安全依赖令牌。实现采用 TLS-ALPN-01，不做 DNS-01；证书机构由中转运营方选择，电脑不自动改用其他证书机构。
- 控制连接出站默认为 WSS 443。`HTTPS_PROXY`（或 `https_proxy`）为 `http://` 代理时使用 CONNECT，仍校验控制地址的 TLS 证书；控制连接暂不支持 `NO_PROXY`、SOCKS 和代理认证。证书请求经中转时同样先经该代理 CONNECT 到控制地址；直连证书机构时使用 axios 的 `HTTPS_PROXY` / `NO_PROXY` 支持，HTTPS 目标走 CONNECT。
- 连接尝试（含 DNS、CONNECT、TLS、升级及注册）限时 30 秒；30 秒无入站活动时客户端主动发送 WebSocket ping 探活，5 秒内无回应立即断开重连；60 秒未收到服务端 WebSocket ping 同样断开重连。退避从 1 秒倍增到 60 秒，每次随机取上限的 50%–100%；注册稳定 60 秒后重置退避。被替换、签名被拒、版本不支持时停止，不自动争抢身份；处理原因后关闭再打开开关或重启 Web。
- 经中转（以及 Funnel、cloudflared 等隧道或可信代理）访问时，侧栏浏览器画面会在后台尝试 WebRTC 直连，打不通或断开时自动留在中转，用户无感；局域网、Tailscale 与本机访问不尝试。直连期间双方会看到对方的公网地址，内置 STUN 服务商会看到查询方地址。细节见[服务器浏览器推流](standalone-web.md#服务器浏览器推流)。
- 中转请求始终是非本机 HTTPS；忽略 `x-forwarded-*`，按 Relay 告知的手机 IP 限速。Origin 必须完整匹配该电脑的 HTTPS 来源。响应含 `Strict-Transport-Security: max-age=31536000`，不包含子域。中转 TLS 优先协商 HTTP/2，多路复用同一条连接上的 HTTP 请求；兼容 HTTP/1.1。TLS 内的 HTTP/2 自行设置接收窗口（流 2 MiB、连接 8 MiB，与外层隧道相同）：外层隧道窗口不作用于内层，按默认 64 KiB 时高延迟链路上的手机上传会被反复等待窗口更新拖慢。WebSocket 使用独立的 HTTP/1.1 连接，不启用 HTTP/2 扩展 CONNECT。不宣告 HTTP/3 或 ECH。本机、局域网、Tailscale 与反向代理连接 Web 的 HTTP 端口仍使用 HTTP/1.1。

## 使用自己的域名或隧道

以下方式都需要在命令行配置，配好后页面不提供编辑入口。下面的例子用 `code.example.com`，请替换成你的域名。示例中的 DNS、证书、WebSocket 和事件流需按实际部署环境验证。

三个参数的作用：

| 参数 | 作用 | 注意 |
| --- | --- | --- |
| `--host 127.0.0.1` | Web 只监听本机，由代理转发 | Web 的 HTTP 端口不要对公网开放 |
| `--public-url https://code.example.com` | 让链接和二维码使用这个地址，并允许公网设备直连 | 不会自动信任代理；未配置时公网直连在认证前被拒绝 |
| `--trusted-proxy 127.0.0.1` | 指定**直接连接 Web 的代理 IP** | 不要填浏览器、域名或上游 CDN 的地址 |

`codexhost web` 会把这些参数保存到 Web 数据目录的 `service.json`，后续启动沿用。配置后，页面在“其他连接方式”中显示“公开地址”，并优先选中它。

### Cloudflare Tunnel

浏览器到 Cloudflare 是 HTTPS，电脑不需要开放入站端口。

**1. 创建 Tunnel 并绑定域名**（域名需托管在 Cloudflare）：

```sh
cloudflared tunnel login
cloudflared tunnel create codexhost
cloudflared tunnel route dns codexhost code.example.com
```

**2. 写入 `cloudflared` 配置：**

```yaml
tunnel: YOUR-TUNNEL-ID
credentials-file: /path/to/YOUR-TUNNEL-ID.json
ingress:
  - hostname: code.example.com
    service: http://127.0.0.1:4400
    originRequest:
      httpHostHeader: code.example.com
  - service: http_status:404
```

**3. 启动 Tunnel 和 Web：**

```sh
cloudflared tunnel --config /path/to/config.yml run codexhost

codexhost web --host 127.0.0.1 --port 4400 \
  --public-url https://code.example.com --trusted-proxy 127.0.0.1
```

**注意：**

- 要允许 WebSocket，不要为应用流量开启会缓冲事件流的代理规则。
- 这个例子明确保留外部 Host；可信代理设置用于接受 HTTPS 协议和客户端地址头。
- 互联网上的任何人都能打开登录页。Cloudflare Access 可以额外限制访问，但不能代替 Web 令牌。
- 这不是端到端加密，见[谁能看到内容](#谁能看到内容)。

### Tailscale Funnel

手机不用加入 tailnet，但互联网上的任何人都能打开登录页。需要 Tailscale 账号，且 tailnet 策略允许 Funnel。

先确认 HTTPS 根路径没有其他用途，再运行：

```sh
tailscale funnel --bg http://127.0.0.1:4400
```

Web 不会替你开启 Funnel，只读取 `AllowFunnel`，把对应地址标为“Funnel · 公开”。和 Serve 一样，配置在 Web 退出后仍保留。

### nginx

以下片段放在 nginx 的 `http` 上下文，假设 Web 和 nginx 在同一台电脑。替换域名和证书路径：

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    '' close;
}
server {
    listen 443 ssl;
    server_name code.example.com;
    ssl_certificate /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:4400;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }
}
```

启动 Web：

```sh
codexhost web --host 127.0.0.1 --port 4400 \
  --public-url https://code.example.com --trusted-proxy 127.0.0.1
```

源码 packed 目录可将 `codexhost web` 换成 `node preview.mjs`，参数只对该次前台运行生效。

入口能被谁访问取决于 DNS、防火墙和监听网络；公网 nginx 的登录页任何人都能打开。如果 nginx 在其他机器上，`--trusted-proxy` 要改成它的直连 IP，并单独保护 nginx 到 Web 的传输。

### frp + nginx

把公网服务器的 TCP 入口转到电脑上的 nginx，HTTPS 一直到电脑才解开，公网服务器看不到内容。DNS 把 `code.example.com` 指向公网服务器。

**1. 公网服务器 `frps.toml`：**

```toml
bindPort = 7000
auth.method = "token"
auth.token = "replace-with-a-private-frp-token"
```

**2. 电脑 `frpc.toml`：**

```toml
serverAddr = "relay.example.com"
serverPort = 7000
auth.method = "token"
auth.token = "replace-with-a-private-frp-token"
transport.tls.enable = true

[[proxies]]
name = "codexhost-web"
type = "tcp"
localIP = "127.0.0.1"
localPort = 8443
remotePort = 443
```

**3. 电脑上的 nginx：** 使用上一节的配置，把 `listen 443 ssl;` 改成 `listen 127.0.0.1:8443 ssl;`，证书仍用 `code.example.com`。

**4. 启动 Web：** 参数和 nginx 相同。

**注意：**

- 互联网上的任何人都能打开登录页。
- frp token 和 Web 访问令牌是两份不同的凭据。
- nginx 只能看到 frpc 的回环来源，无法按手机的真实 IP 分别限速。不要伪造或凭空信任客户端地址。
- 不要把 TCP 通道直接接到 Web 的明文 HTTP 端口。如果改为在公网 nginx 解开 TLS，那台 nginx 就能看到内容，后续传输也要单独保护。

### 自备代理的要求

使用其他代理时，也要满足以下要求：

- **转发 WebSocket Upgrade**，禁用事件流缓冲，允许长连接。不能只转发普通页面请求。
- **挂在站点根路径**，不支持子路径。
- **保留原始 `Host`。** 如需改写，必须配置可信代理并写入外部 `X-Forwarded-Host`。
- **覆盖转发头。** 终止 HTTPS 的代理应覆盖 `X-Forwarded-Proto: https` 和客户端 `X-Forwarded-For`，不要透传浏览器伪造的值。

Web 只取可信直连代理写入的最右侧值，用于同源校验、Secure Cookie 和按客户端地址限速。

## 谁能看到内容

| 方式 | TLS 在哪里解开 | 能接触内容的一方 |
| --- | --- | --- |
| 同一 Wi-Fi | 不使用 TLS | 电脑；同一网络中的其他设备也可能截获 |
| Tailscale IP | 不使用 TLS，由 Tailscale 网络加密 | 电脑 |
| Tailscale HTTPS | 电脑上的 Tailscale Serve，再经回环 HTTP 到 Web | 电脑 |
| Tailscale Funnel | 电脑上的 Tailscale；公网中继只转发加密流量 | 电脑 |
| Relay 中转 | 电脑上的 Web；中转只转发加密字节 | 电脑；中转方的能力边界见下文 |
| Cloudflare Tunnel | Cloudflare 边缘；之后经加密 Tunnel 到 `cloudflared`，再经回环 HTTP 到 Web | **Cloudflare** 和电脑 |
| nginx | nginx | nginx 管理者和电脑 |
| frp + nginx | 电脑上的 nginx；frps 和 frpc 只转发密文 | 电脑 |

Serve 生效期间，其他回环代理也会被信任，不要把它当成隧道身份认证。

### 中转的信任边界

- 正常转发时，中转方能看到电脑和手机的 IP、子域名、连接时间及流量大小，不能解密内容或替换 TLS 内的页面；电脑的证书请求经中转时，中转方还能看到申请时间和证书机构主机，看不到请求内容。官方中转为电脑生成外部账户凭据，但账户私钥和证书私钥只在电脑上。
- 控制 DNS 或中转公网 443 入口的一方，有能力自行应答证书验证、为子域申请另一张证书并实施中间人攻击。证书会进入公开的证书透明日志，日志可用于发现冒签，不能事先阻止。因此只能说“中转服务不解密内容”，不能保证“中转方绝对无法读取”。
- 中转地址会进入证书透明日志，不是秘密，也不是访问凭据。访问安全依赖令牌；令牌持有者可以通过终端或 Agent 在电脑上执行命令，本机管理入口不构成对令牌持有者的严格权限隔离。取得电脑控制权后的访问不在此防御范围内。

## 管理访问

这些操作在连接设备页的地址下方，所有已认证的本机和远程会话都可使用；非本机页面额外显示“当前设备 → 退出登录…”。

| 操作 | 说明 |
| --- | --- |
| 复制令牌 | 用于在其他设备的登录页手动输入 |
| 重新生成 | 旧令牌立即失效，需要确认 |
| 登录后自动启动 | 仅后台模式显示，失败原因显示在开关旁 |
| 停止设备访问 | 有可停止的入口时显示，需要确认 |

“连接遇到问题？”里有网络提示、Tailscale 下载，以及自备隧道或代理（frp、Cloudflare Tunnel、nginx）的说明和本文链接。

### 停止设备访问

确认后：

1. 逐个移除指向当前 Web 的 Tailscale HTTPS 根路径，保留其他服务的根路径和其他路径。
2. 关闭后台 Web 的全网卡监听，重启为仅本机监听。

运行中的任务不受影响。任何一步失败，都会重新读取实际状态并显示错误。多个 HTTPS 根路径最多连续处理 16 个，还有剩余时提示重试。

**不受影响的入口：** 自备的外部代理和前台监听不由这个操作管理，确认弹窗会说明，页面也仍显示它们。比如 `npm start web` 下停止后，Wi-Fi 地址依然可用。

### 卸载前清理

1. **停止服务：** Windows 卸载程序会停止服务、关闭自启并提醒 Serve 配置保留，覆盖安装不关闭自启。macOS 删除应用或 npm 用户执行 `npm uninstall -g @codexhost/cli` 前，先运行 `codexhost stop` 和 `codexhost autostart off`。回退到不支持后台 Web 的旧版前也要这样做。
2. **移除 Serve：** 它不会随卸载撤销。Web 运行时可以用“停止设备访问”；否则先确认根路径仍指向此 Web，再移除：

   ```sh
   tailscale serve status
   tailscale serve --https=443 --set-path=/ off
   ```

   非 443 的 HTTPS 转发换成实际端口。不要移除属于其他服务的根路径，也不要省略 `--set-path=/`，否则会删除该端口的其他路径。

## 手机上的连接提示

| 提示 | 含义 | 处理 |
| --- | --- | --- |
| 网络断开 | 手机浏览器没有网络 | 检查手机网络 |
| 连接中 / 正在重连 | 正在首次连接或恢复长连接 | 等待 |
| 回到登录页并提示登录失效 | 令牌已失效，比如被重新生成 | 重新扫码或输入新令牌 |
| 确认电脑开机且 Web 正在运行 | 连续约 10 秒无法连接 | 检查电脑后重试 |
| Host 不可用 | Web 可达，但 Host 未就绪 | 等待恢复或检查 Host |

中断不会清空已有内容或未发送的草稿，也不会重发结果不明的操作。恢复后提示自动消失。

## 电脑离线时打开页面

在 HTTPS 入口登录并打开过界面、Service Worker 已安装的浏览器，之后新开标签页或刷新时，如果网络请求失败、10 秒内没有收到响应头，或网关返回 502/503/504，会显示“正在连接…”加载状态并自动恢复，不把短暂故障显示为电脑不可用。已打开的应用内重连保留现有内容与未发送输入，不由此导航恢复页接管。

- 加载状态提示正在自动重连；浏览器报告断网时提示等待网络恢复。持续 30 秒后补充网络、Web 运行状态的排查提示和当前地址，始终提供“重试”按钮。连接着没有互联网的 Wi-Fi 时，浏览器也可能报告在线，探测仍会继续。
- 立即探测当前页面地址，每次与正常导航一样最多等待 10 秒。失败后按 1、2、4、8、10 秒的间隔重试，之后保持 10 秒；回到前台、网络恢复或点击重试时重置间隔并立即探测。同一时间只保留一个探测，不打断仍在等待的请求。收到非 502/503/504 响应后重新加载，登录失效则进入登录页。后台计时器可能被浏览器放慢。
- 加载期间收到通知的会话跳转消息后，会保留对应的 `?session=` 地址，连接恢复后打开该会话。
- 导航恢复页不加载外部资源，也不缓存会话列表或历史，不能离线浏览会话。Service Worker 仅在当前 App Shell 引用的全部内容哈希静态资源（`/assets/*` 与带 `rev` 的 `/plugins/*`）都已写入缓存时才提供缓存壳，并在后台重验证新版本时原子预缓存新壳依赖后再替换；当前激活壳与待提交新壳引用的入口资源受淘汰保护，不会被 `MAX_ASSET_ENTRIES` 误删。若已有缓存壳缺失入口资源，导航会直接回退网络或此离线页；入口资源遇到 401 始终清理缓存壳，遇到 404 仅在命中当前缓存壳所需资源时清理缓存壳。
- 页面 `<head>` 内联的启动恢复看门狗兜底缓存失效或无 Service Worker（如 HTTP 局域网）时的启动脚本失败：在 `#root` 挂载前捕获入口脚本错误时清理 `codexhost-shell-v1` 并最多自动刷新一次（直到成功挂载才重置），再次失败或 15 秒仍未挂载时展示带「重新加载」按钮的覆盖层（超时不自动打断慢速下载，挂载成功后自动消失）。macOS WKWebView / Windows WebView2 桌面壳同样启用此看门狗：它的原生窗口没有地址栏与重新加载按钮，入口脚本加载失败时与 PWA 一样只能停留在空白页。Android 等其他原生壳，以及 Codex Desktop 官方界面，仍不启用。

**首次访问时电脑必须在线。** 只打开过登录页还不够，需要登录进入界面。局域网或 Tailscale IP 的普通 HTTP 地址不是安全上下文，没有此离线页；本机 `localhost` / `127.0.0.1` 是例外。

**iOS 限制：** Safari 网站连续七天没有用户交互，Service Worker 注册可能被清除。添加到主屏幕的 Web App 不受这个七天限制，但用户清除数据或存储空间不足仍可能清除它。主屏幕 App 与 Safari 标签页的数据分开，需要各自在线打开并登录一次。Worker 被清除后会显示浏览器自己的错误页，需要联网重新打开界面。

## 技术参考

### HTTP 连接复用

Web 的 HTTP/1.1 空闲保持时间为 120 秒，本机、局域网、Tailscale、反向代理上游和中转共用。该值为 Chrome、Safari 等浏览器的分钟级空闲复用留出时间，同时限制闲置连接占用；浏览器也可能提前回收。HTTP/1.1 请求头与请求体接收期限保持 Node 默认值，不随空闲保持时间延长。中转 HTTP/2 会话在 120 秒无活动后优雅关闭，不中断正在处理的流。

### 地址规则

- **`--public-url`：** 只接受 `http`、`https` 的根地址（可带端口和结尾 `/`），不允许用户信息、路径、查询或片段，无效值使启动失败。HTTP 可用，但以明文传输。它用于链接和二维码，并允许公网设备直连（未配置时公网直连在认证前被拒绝）；不会成为可信代理、同源白名单或本机访问。
- **参数来源：** 后台 Web 读取保存的设置，不沿用 Web 环境变量。源码入口 `npm start web -- --public-url ...`、`node preview.mjs --public-url ...` 和直接入口 `node app/server.mjs --public-url ...` 支持参数或 `CODEXHOST_WEB_PUBLIC_URL`，命令行优先；preview 在清理环境前把环境变量转成参数。`--trusted-proxy` 接受逗号分隔的多个 IP；直接入口也接受 `CODEXHOST_WEB_TRUSTED_PROXIES`，preview 使用命令行参数。
- **页面默认选择：** 公开地址、已启用的官方或自建中转（准备中也选中对应卡片以显示状态）、Funnel、Serve HTTPS、Tailscale IP、局域网、虚拟网卡。没有可用入口时优先预览局域网候选地址，否则显示 HTTPS 设置。同一方式有多个地址时提供下拉选择。
- **终端地址顺序：** 公开地址、启动输出时已连接的中转地址、Funnel、Serve HTTPS、Tailscale IP、局域网；只有没有其他地址时才显示虚拟网卡。
- **候选地址：** 后台 Web 首次只监听本机，`directCandidates` 提供网卡候选地址供预览，与已配置入口 `networkUrls` 分开。

### 启动输出

`codexhost web` 输出本机登录链接和后台运行提示。前台 preview 输出 `codexhost web: http://.../?token=...` 后检测 Tailscale，最多等待 3 秒，失败不阻止启动或其他地址使用。前台终端二维码不含访问令牌，登录二维码在连接设备页查看。

### Tailscale 检测与信任

- **检测命令：** 只调用 `tailscale status --json` 和 `tailscale serve status --json`。`--no-auth` 或监听具体网卡时不运行。
- **开启：** 点击启用时重新读取状态，根路径已被占用则不写入。开启成功后页面默认选中 Tailscale HTTPS。
- **关闭：** 明确使用 `--https=<检测到的端口> --set-path=/ off`，只移除指向当前 Web 的根路径；根路径指向别处时不提供关闭操作。
- **结果确认：** 每次操作后重新读取状态，命令退出 0 但配置未生效也显示失败。
- **信任：** 检测到 HTTPS 根路径指向当前 Web 后，自动信任回环代理头，登录 Cookie 带 Secure，失败按手机的 tailnet IP 分别限速。启动和读取连接设备页时更新，并每 30 秒读取一次 Serve 状态；撤销转发后约 30 秒恢复不信任。
- **本机判断：** 经 Serve 的请求在 `/api/auth/status` 中仍报告 `local: false`，不能使用本机 `?token=` 自动登录；已认证的远程请求可以查看连接设备及开关 Serve。
- **端口：** 非 443 HTTPS 端口也会识别，例如 `https://host:8443/`；443 地址省略端口。

### 浏览器隔离

所有入口的页面带 `Content-Security-Policy: frame-ancestors 'self'`，拒绝跨来源嵌入。HTTPS 登录使用 `__Host-codexhost_token`，属性为 Secure、HttpOnly、SameSite=Lax、Path=/，不设置 Domain；HTTP 使用 `codexhost_token`。读取时只认对应协议的名字，不兼容旧 HTTPS Cookie，升级后 HTTPS 入口需重新登录一次。

### 重连探测

重连期间探测 `/api/auth/status`，每次最多 5 秒。401 回登录页；200 清除“电脑离线”；连续两个失败的探测窗口（约 10 秒，包括网络错误、超时和 502 等非 200/401 状态）后提示电脑离线并提供重试。
