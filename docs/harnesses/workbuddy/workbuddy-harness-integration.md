# WorkBuddy native Harness plugin

WorkBuddy 以两个独立 Harness 运行应用随附的原生 CLI：`workbuddy` 对应国际版 WorkBuddy AI，`workbuddy-cn` 对应国内版 WorkBuddy。插件选择 CLI 公开的标准 ACP stdio 接口，而不是控制 WorkBuddy Desktop、模拟它的私有身份，或把独立 CodeBuddy 安装重命名为 WorkBuddy。

## 国际版与国内版

两个发行是不同产品：各自拥有产品元数据、认证端点、服务和原生数据根。同一份内置 CLI 配上另一发行的数据根与产品快照时，ACP `session/new` 返回 `Authentication required`，因此不能用一个 Harness 按目录自适应切换。

| | `workbuddy` | `workbuddy-cn` |
| --- | --- | --- |
| 产品 | WorkBuddy AI（`workbuddy.ai`） | WorkBuddy（`workbuddy.cn`） |
| 内置 `cli/product.json` 的 `dataFolderName` | `.workbuddy-ai` | `.workbuddy` |
| 默认原生数据根 | `~/.workbuddy-ai` | `~/.workbuddy` |
| 启动覆盖 | `CODEXHOST_WORKBUDDY_COMMAND` | `CODEXHOST_WORKBUDDYCN_COMMAND` |
| 数据根覆盖（Host 环境） | `WORKBUDDY_CONFIG_DIR` | `WORKBUDDYCN_CONFIG_DIR` |
| 已核对的安装 | macOS WorkBuddy AI 5.5.2 / 内置 CLI 2.137.1 | macOS WorkBuddy 5.6.2 / 内置 CLI 2.147.0 |

现有 `workbuddy` 的 ID、启动设置与 Thread 含义保持为国际版；国内版 Thread 通过 `workbuddy-cn` 新建，不提供地区切换或历史迁移，也不按目录扫描猜测旧 Thread 的地区。两者共用 `packages/adapters/workbuddy` 中语义相同的 CodeBuddy ACP Session、历史与派生实现，按发行参数选择身份、启动覆盖和默认数据根。

发行识别集中在安装边界：CLI 包内 `product.json`（`bin/codebuddy` 的上两级目录，按真实路径解析）声明的 `dataFolderName`、`endpoint`（按 URL origin 比较）或 `authentication.id` 任一已知身份字段声明本发行即可识别；三个字段都未声明，或声明了多个互相矛盾的发行时，不归入任一发行。安装目录或可执行文件名不作为地区依据，因为两版的 Windows 布局名称并不可靠区分。

- 自动发现遍历两版共有的 macOS/Windows 安装布局，只接受声明本发行的安装；两版同装时各选各的，只装一版时另一 Harness 如实报告未安装，不借用该程序、认证或快照。
- 显式安装目录、Desktop 入口或独立 CLI 必须声明本发行；指向另一发行时明确报错并提示选择对应 Harness，元数据缺失或属于普通 CodeBuddy（`.codebuddy`）时同样拒绝，不静默换版。
- 两个 Harness 只读取自己的启动覆盖与数据根覆盖。原生 CLI 每次只运行一个产品，`WORKBUDDY_CONFIG_DIR` 是它的单产品变量；Host 同时驱动两个身份，因此国际版沿用 `WORKBUDDY_CONFIG_DIR`，国内版使用独立的 `WORKBUDDYCN_CONFIG_DIR`。所选根经 profile 供历史、子 Agent 与派生读取，并在启动子进程时才映射为原生需要的 `WORKBUDDY_CONFIG_DIR` 与 `CODEBUDDY_CONFIG_DIR`。只设置国际版覆盖时国内版仍使用 `~/.workbuddy`；普通 CodeBuddy 的 `CODEBUDDY_CONFIG_DIR` 不会进入任一发行。
- 产品配置同样按发行校验：继承的 `ACC_PRODUCT_CONFIG_PATH`、`ACC_PRODUCT_CONFIG_V3`、`ACC_PRODUCT_CONFIG_V2`、`ACC_PRODUCT_CONFIG` 及所选根下 App 写入的快照，若通过 `dataFolderName`、`endpoint`（按 URL origin 比较，主机名大小写和尾斜杠不影响结果）或 `authentication.id`（国际版 `workbuddy-desktop-ai`，国内版 `workbuddy-desktop`）声明另一发行，启动前明确拒绝并提示选择对应 Harness；声明普通 CodeBuddy（`.codebuddy`）等非本发行的数据根同样拒绝。未声明这些身份字段的局部配置照常保留，未知自定义服务不会被推断为任一发行。显式配置无法读取或解析时拒绝，因为无法证明其发行；错误信息只给出变量名，不回显配置内容。
- 上述身份规则及根快照读取由 `distribution.ts` 统一拥有。自动发现、显式应用目录/Desktop、独立 CLI，以及历史、子 Agent、派生、会话导入和用量统计，都在数据访问前调用同一根身份校验。非启动能力经 profile 的 `validateConfigRoot` 在公共根解析边界接入；统计直接读取不依赖预先枚举，持久化 source ID 的真实路径须位于所选根的 projects 内。显式配置的优先级、快照权限或符号链接不跳过身份检查。权限与链接检查只决定打包 CLI 能否自动转发快照；独立 CLI 不自动转发。读取快照前先确认最终目标为普通文件，FIFO 等节点明确拒绝；指向普通文件的符号链接仍检查身份。根快照真正缺失、不可读或不可解析时沿用原生内置配置，不按根目录名猜测发行。
- Native Ref、启动设置与 Desktop 的 Model/Thinking/Permission 选择都按 Harness ID 分开保存；跨身份 Resume、Fork 与修订沿既有身份校验被拒绝。

能力声明按发行分别给出。Fork 与修订依赖的公开 `--fork-session` 管理模式和 `_codebuddy.ai/session/rollback` 扩展已在国际版 2.137.1 在线验证；国内版 2.147.0 内置 CLI 静态包含同样的入口，在线完整生命周期验收见文末验证状态。

## 接口选择与已确认版本

本集成在 macOS 上检查了 **WorkBuddy AI 5.5.2**（内置 CodeBuddy 2.137.1）和 **WorkBuddy AI 5.8.4**（内置 CodeBuddy 2.161.0，仅精简包），并在 Linux 上检查了 **WorkBuddy 5.6.2**（内置 CodeBuddy 2.147.0）。应用内置 CLI 的入口路径为：

```text
/Applications/WorkBuddy AI.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy
/opt/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy
```

内置 `product.json` 将产品、认证端点和应用数据目录配置为 WorkBuddy；内部 CLI 入口仍名为 `codebuddy`，不表示它应被发现为独立的 `codebuddy` Harness。插件自动发现应用与其同一安装目录中的内置 CLI，不回退到 PATH 中的独立 CodeBuddy：

- macOS：依次检查 `/Applications`、`~/Applications` 下的 `WorkBuddy AI.app` 和 `WorkBuddy.app`，按上节的产品元数据只保留本发行，使用 `Contents/MacOS/Electron` 与 `Contents/Resources/app.asar.unpacked/cli/bin/codebuddy`。
- Windows：检查 PATH 及 `%LOCALAPPDATA%/Programs`、`%ProgramFiles%` 下的 `WorkBuddy AI`、`WorkBuddy`、`WorkBuddyAI`，匹配 `WorkBuddy AI.exe`、`WorkBuddy.exe` 或新版安装器使用的 `WorkBuddyAI.exe`，并配对同目录 `resources/app.asar.unpacked/cli/bin/codebuddy`；不混用不同安装的可执行文件与 CLI。用户标准安装根依据[官方常见问题](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/FAQ)。路径发现和启动参数已通过模拟 Windows 文件布局测试。
- Linux：依次检查 `/opt/WorkBuddy`、`/opt/WorkBuddy AI`、`/opt/WorkBuddyAI` 下的 `workbuddy`（国内版）与 `workbuddyai`（国际版），并配对同目录 `resources/app.asar.unpacked/cli/bin/codebuddy`。Linux 自动发现只接受这些安装根，不把 PATH 上的包装脚本当作应用；其他布局通过安装目录或对应发行的启动覆盖显式指定。官方 Linux 包的产品元数据同样分离：WorkBuddy AI 声明 `.workbuddy-ai` 并使用 `/opt/WorkBuddy AI/workbuddyai`，WorkBuddy 声明 `.workbuddy` 并使用 `/opt/WorkBuddy/workbuddy`。

标准布局下只需安装 WorkBuddy App，不需要另外全局安装 CLI，也不要求 App 窗口保持运行；应用内部打包路径并非 WorkBuddy 对外承诺的稳定接口。`CODEXHOST_WORKBUDDY_COMMAND`（国内版为 `CODEXHOST_WORKBUDDYCN_COMMAND`）支持应用安装目录，也可显式选择支持 `--acp` 且随包声明本发行 `product.json` 的原生 CLI，或 Windows `WorkBuddy.exe` / `WorkBuddy AI.exe` / `WorkBuddyAI.exe`、macOS WorkBuddy 应用内的 `Contents/MacOS/Electron`、Linux 应用内的 `workbuddy` 或 `workbuddyai`。明确指定 Desktop 入口时仍校验并使用同安装目录的内置 CLI，缺失时检查失败，不把 EXE 或包装脚本当裸 CLI 启动，也不静默换用其他安装。

连接设置页的本地 WorkBuddy 与 WorkBuddy CN 右侧详情卡片分别填写各自的应用安装目录，例如 `D:\program\WorkBuddy` 或 `/opt/WorkBuddy`，无需填写 `.exe`、可执行文件或脚本。Adapter 自动校验该目录内的应用与内置脚本；目录不完整时不回退到其他安装。支持保存和清除；设置优先于命令环境变量，清除后恢复环境变量或自动发现。路径保存在 Host 数据目录，重启 codexhost 后应用，不切换运行中的 Session。详见[自定义启动路径设置](../../architecture/harness-plugin-runtime.md#自定义启动路径设置)。

WorkBuddy 的[快速开始](https://www.workbuddy.ai/docs/workbuddy/Quickstart)描述产品安装与登录，[官方 ACP 文档](https://www.workbuddy.ai/docs/zh/cli/acp)明确以 `codebuddy --acp` 启动协议服务。CLI 的 ACP `initialize` 已在无提示、无模型请求的探测中成功，并声明 Session load 与委派相关能力；配置、取消、权限和问题流程也存在于该 CLI 的公开 ACP 接口与文档中。因此选择：

```sh
ELECTRON_RUN_AS_NODE=1 "/Applications/WorkBuddy AI.app/Contents/MacOS/Electron" \
  "/Applications/WorkBuddy AI.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy" \
  --acp
```

这是 macOS 应用内置入口的运行时与脚本配对；Linux 按发行使用 `/opt/WorkBuddy AI/workbuddyai`（国际版）或 `/opt/WorkBuddy/workbuddy`（国内版）作为 Electron 运行时。插件在加载内置脚本前通过 Electron 的 `--eval` 执行下述凭据引导，保持原生 CLI 的 `process.argv` 与参数。显式原生 CLI 覆盖直接追加公开的 `--acp` 参数，不注入应用内置引导；显式 Desktop 入口沿用内置启动路径。每个可写 Host Session 拥有一个 stdio ACP 子进程。普通 Prompt 不进入 Shell 参数，Host 只通过 ACP 请求发送内容。

### 仅包含精简 CLI 的发行

WorkBuddy AI 5.8.4 的 macOS 安装包仅包含 `dist/codebuddy-lite-wb.mjs`，不包含完整的 `codebuddy.js` 或 `codebuddy-headless.js`。插件按所选安装的实际文件选择原生精简入口，通过 `CODEBUDDY_FORCE_LITE_WB_BUNDLE=1` 交给内置 `bin/codebuddy` 分派；不会复制其他产品的 CLI。包含完整 Bundle 的安装仍使用原有独立 `--acp` 入口。

精简入口通过 `--acp --serve --host 127.0.0.1 --port 0 --auth password` 启动 stdio ACP。原生 Server 同时拥有随机本地 HTTP 端口，插件为每次启动生成独立密码，仅通过子进程环境传递；普通对话仍走 stdio，不开放远程监听。临时历史清理进程已拥有自己的端口和密码时保留该进程的参数与凭据。原生启动 Banner 含密码，由共享 CodeBuddy Transport 过滤，只将 JSON 帧传给 ACP SDK，不保存或转发 Banner。进程关闭沿用现有的 EOF、进程组终止与超时清理。

`--serve` 的原生启动还要求 `session.ready` 通知。凭据引导为同一子进程保留随机本地就绪通道，校验协议版本、随机 Token、Session ID、PID 与端口范围，确认后回复 `{ ok: true }`。凭据引导和就绪通知均完成后清理通道；就绪超时停止启动。该通知仅确认本次子进程已启动，不激活 Desktop owner runtime、签发任务准入或接管 Desktop Session。这些打包与就绪接口不属于 ACP 标准，WorkBuddy 升级后仍需复核。

## 认证与数据隔离

WorkBuddy 与 WorkBuddy CN 内置 CLI 在未登录时仍能完成 ACP `initialize` 握手，仅在 `session/new` 阶段返回 `authenticationRequired`。因此 `WorkBuddyAdapter.inspect({ purpose: "availability" })` 与完整检查共用同一次临时 `--no-session-persistence` ACP 会话探测（不发送 Prompt、不持久化会话），由原生 CLI 直接校验登录态并按 cwd 共享缓存，避免未登录时误报可用。

直接运行内置 CLI 时，其内部默认值可能回退到 `~/.codebuddy`。插件不会沿用这一跨产品默认值：它只把所选发行的数据根覆盖（`WORKBUDDY_CONFIG_DIR` / `WORKBUDDYCN_CONFIG_DIR`）视为用户选择；没有该值时，各平台都使用所选发行的根（国际版 `~/.workbuddy-ai`，国内版 `~/.workbuddy`），随后强制传给子进程的 `WORKBUDDY_CONFIG_DIR` 与 `CODEBUDDY_CONFIG_DIR` 指向同一 WorkBuddy 根。这样即使普通 CodeBuddy 配置了自己的 `CODEBUDDY_CONFIG_DIR`，WorkBuddy 的历史、认证和设置也不会泄漏到该目录。WorkBuddy CLI 负责认证、原生设置、工具和 MCP 配置；codexhost 不保存、复制或推断其凭据。

WorkBuddy CN 5.13.1 将登录文件迁移到国内版数据根下的 `auth/workbuddy-desktop.info`，WorkBuddy AI 5.13.4 同样迁移到国际版数据根下的 `auth/workbuddy-desktop-ai.info`。启动任一版本的内置 CLI 时，若调用方没有指定 `CODEBUDDY_AUTH_FILE_PATH`，插件按产品快照相同的目录、文件类型和权限规则检查登录文件，仅向子进程传入路径。登录文件缺失但同名的 `.migrated` 或 `.logged-out` 标记通过检查时，仍传入新路径，避免退出登录后重新读取旧目录。没有迁移迹象时保留 CLI 默认行为。独立 CLI 不自动设置此变量。

新版内置 CLI 的独立 ACP 启动不会自行初始化加密凭据读取能力。对于应用内置入口，插件先在同一个 WorkBuddy Electron 进程中调用其 `electron_browser_workbuddy_storage` 原生绑定，再通过内置 CLI 的 credential bootstrap 接收器初始化字段加密。密钥按原生 `normalizeAtRestKeyPayload` 规则规范化，只在该进程内存与本次随机管道中传递；不写入参数、环境变量或文件，也不由 Host 解密、复制登录 Token。CLI 随后按自己的认证逻辑读取已有登录文件。完整的受管 bootstrap 环境保持原样；已有 socket、Token 或 Session ID 配置时，要求加密策略与四项通信配置均非空，否则在加载 CLI 前明确报错。`disabled` 策略交给原生 CLI；`fields`、`required` 或空策略执行字段加密引导；旧应用没有该原生绑定时继续原有启动流程。

内置 CLI 的接收器存在两种线格式，插件读取 CLI 自身 `package.json` 的发布版本选择：真实版本在 `publishConfig.customPackage.version`，顶层 `version` 固定为 `0.0.0`。不能在同一次启动中试错重发，接收器只接受一次连接：

| CLI 版本 | 引导键 | 确认帧 |
| --- | --- | --- |
| `< 2.156` | `bootstrap.mode: "required"` | `{ok,mode}` + 空格，无换行 |
| `>= 2.156` | `bootstrap.policy: "fields"` | `{ok,policy}` + 换行 |

此接入使用 WorkBuddy 自带的实现接口，不属于 ACP 标准：字段加密策略已在 Windows WorkBuddy AI 5.7.6 / CLI 2.156.0、macOS WorkBuddy AI 5.8.4 / CLI 2.161.0、Linux WorkBuddy 5.11.3 / CLI 2.176.0 与 Windows WorkBuddy 5.5.6 / CLI 2.137.1（旧版 `mode` 协议）上验证；2.138–2.155 未逐版验证，2.156 阈值由 2.137.1 与 2.156.0/2.161.0 的实测界定。升级后须复核原生绑定、密钥格式和接收器。失败时停止启动，不关闭加密或写回明文凭据。POSIX 临时 socket 使用独立的 `0700` 目录，Windows 使用随机命名管道；收到原生确认后清理引导资源。若独立 CLI 仍要求认证，包含 TUI 的发行可在 Host 外启动相同产品配置和数据根的内置 TUI，然后执行官方 [`/login`](https://cloud.tencent.com/document/product/1831/137046)：

```sh
CODEBUDDY_CONFIG_DIR="$HOME/.workbuddy-ai" \
WORKBUDDY_CONFIG_DIR="$HOME/.workbuddy-ai" \
ELECTRON_RUN_AS_NODE=1 \
"/Applications/WorkBuddy AI.app/Contents/MacOS/Electron" \
"/Applications/WorkBuddy AI.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy"
```

仅包含精简 CLI 的发行不提供该 TUI 入口，应通过 WorkBuddy 应用自身的官方登录流程完成认证。包含 TUI 的发行进入后输入 `/login`，完成浏览器认证再重试 Harness。国内版把上例的两处根换成 `$HOME/.workbuddy`（或 `WORKBUDDYCN_CONFIG_DIR` 指定的根），并改用 `/Applications/WorkBuddy.app` 的同名入口；Linux 国际版把应用路径替换为 `/opt/WorkBuddy AI/workbuddyai` 与 `/opt/WorkBuddy AI/resources/app.asar.unpacked/cli/bin/codebuddy`，配置根使用 `$HOME/.workbuddy-ai`，国内版替换为 `/opt/WorkBuddy/workbuddy` 与 `/opt/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy`，配置根使用 `$HOME/.workbuddy`；不要在另一发行的根上登录。这里使用的仍是 App 内置 CLI，不表示需要另装一个 CLI。不要使用 Desktop owner runtime 的凭据，也不要发明 `codebuddy auth login` 命令。

若 `session/new` 成功而首个 Turn 返回 `refusal`，应检查 ACP 终态 `_meta["codebuddy.ai/errorMessage"]`。共享 CodeBuddy Session 会提取其中的 `data.details` 或 `message`，经诊断脱敏后显示；`data.category="auth"` 映射为 `authenticationRequired`，而不是仅显示 `FAILED_MODEL_REQUEST`。JSON-RPC `-32000` 本身不区分认证与其他原生拒绝。缺少可读诊断时保留原有的 stop reason / outcome 提示。

若引导未生效，独立 CLI 可能记录 `AtRestEncryption ... category=missing-key`，并在恢复登录时显示 `hasSession=true hasAccessToken=false`。此时桌面已登录、模型目录可读取或 Thread 标题已生成，都不能证明当前 ACP 进程可以完成认证。此兼容问题见 [Issue #464](https://github.com/BytePioneer-AI/codex-host/issues/464)。引导只初始化 CLI 自己的凭据读取能力，仍遵守下述私有运行时边界，不激活 Desktop owner runtime 或接管已有 Desktop 任务。

## 工作目录与原生历史定位

Session 的执行工作目录始终来自 Codex Desktop 传入的 `cwd`，包括 Desktop 选择的 worktree；配置根（国际版 `~/.workbuddy-ai`，国内版 `~/.workbuddy`）只是原生状态目录，不替代执行目录。历史文件使用 WorkBuddy 内置 CLI 的 `PathUtils.canonicalizeStorePath` / `compressPath` 规则：先解析工作目录的真实路径，再将 `/`、`\`、`:` 转为连字符、去除首尾连字符并合并连续连字符，保留大小写、点号、空格、下划线及 Unicode 字符。

WorkBuddy Profile 声明该目录编码；历史读取、跨目录 Fork 的临时桥接和派生 locator 校验均使用同一规则。普通会话仍拒绝只存在于其他项目目录的文件，并逐条验证历史中的 cwd 和 Session 身份；不以全局搜索结果或跳过归属校验来容错。此规则来自原生文件存储实现，不是 ACP 承诺的存储协议，升级时应以原生目录样本回归验证。测试使用独立目录样本覆盖首条 Turn、恢复、路径别名、跨目录 Fork 和错误归属，避免用被测路径函数生成全部输入。

Adapter 级 `readSnapshot(input)` 复用同一无状态 JSONL 投影直接冷读本地历史（按发行 profile 解析数据根、校验产品根与 `harnessId`），不启动 ACP 会话，供 Host 冷读与侧边会话只读历史使用。

## 动态产品快照与模型目录

WorkBuddy App 会把账号、版本和服务可用性共同解析出的产品快照交给其 Hosted CLI。小快照使用 `ACC_PRODUCT_CONFIG_V3`，较大的快照原子写入 WorkBuddy 配置根下的 `cache/acc-product-config-v3.json`，再通过 `ACC_PRODUCT_CONFIG_PATH` 传给子进程。若没有这份上下文，内置 CLI 会回退到随安装包发布的 `product.json`；WorkBuddy AI 5.5.2 内置的默认 `cli` Agent 在该回退配置中只暴露 Fast、Balanced、Primary 和 Deep。

对于自动发现或显式 Desktop 入口配对的内置 CLI，插件会沿用现有的 WorkBuddy 产品快照文件。调用方没有显式设置路径或任一内联产品配置环境变量时，插件检查 WorkBuddy 根目录及其 `cache` 均为非符号链接目录、快照为非符号链接且非空的普通文件，再传递 `ACC_PRODUCT_CONFIG_PATH`。POSIX 平台还校验当前用户所有权、目录不可由其他用户写入、文件不可由组或其他用户读取；Windows 文件隔离依赖原生目录 ACL，插件不以 POSIX mode/uid 判断 ACL。真正缺失、不可读或无法解析的根快照保留内置配置；非普通节点在读取前拒绝。可读普通快照始终验证身份，声明另一发行时明确失败；权限、所有者或链接不适合自动转发时只禁止转发。显式指定独立 CLI 不自动转发私有缓存，调用方显式提供的产品配置仍校验并保留。

ACP 的 `configOptions` 决定原生可选目录。Windows 还会从传给当前 CLI 的产品配置补入 `agents[name="cli"].models` 明列的项，只关联顶层 `models` 中对应项的 ID、名称和倍率。macOS 与 Linux 通常沿用 ACP 原生目录。合并时保留 ACP 顺序和默认项，按原生 ID 去重。

国际版存在一种特殊情况。WorkBuddy AI 5.12.4 的内置 CLI 2.181.0 在缺少动态配置时可能只列出 Fast、Balanced、Primary、Deep。Windows、macOS 和 Linux 在以下条件同时满足时补充安装包中的对话模型候选。

- 当前使用国际版内置 CLI，未使用显式或自动转发的产品配置，且安装包声明国际版身份。
- ACP 和内置 `product.json` 的 CLI 目录去除自定义项后都恰好为上述四档。
- 候选有名称、有效 ID、输入输出长度、工具调用能力和倍率字段。排除默认占位、隐藏、禁用、其他 Agent 明列的依赖和媒体等非对话标签。

补充项标为 `Bundled`，同名候选按 ID 区分。安装包无法证明当前账号权益、价格或请求可用性，因此候选不展示静态倍率或免费标记。国内版、已有更完整原生目录的会话及动态配置不会触发这项推断。

ACP 模型标签使用 `models.availableModels[*]._meta.credits` 的倍率，缺失时读取该模型 `configOptions` 选项的 `description`；只识别 `x数字`（可带 `credits` 后缀），零值显示 `Free`，非零值显示倍率。它们是原生产品的消耗倍率，不是美元价格或可用性承诺。每模型 `_meta.effortOptions` 限定其 Thinking 档位，`supportsReasoning: false` 的模型不展示 Thinking。原生 `thought_level` 提供的 `enabled` 作为 `On (default)` 保留，并通过已有默认项契约传递，避免额外的合成 Default；缺少每模型元数据时沿用 ACP 当前会话的选项。配置回复或通知未重复发送模型元数据时，复用该原生会话已收到的目录。追加的产品模型缺少可靠的 Thinking 选项，目录以 `activeModel` 范围交由 Adapter 在选择后校验；原生模型已知的支持或不支持信息保持明确，未追加模型时保留原目录范围。Web 的外部模型选择始终等待 Host 确认保存成功；模型与原生已确认状态相同时，Host 跳过原生模型重选，仍保存当前配置。仅切换 Thinking 不会重选原生模型，保存失败后重试同一模型也会再次尝试落盘。

选择原生列表之外的模型前，插件依据当前会话的环境重新核对补充目录，并等待 ACP 返回相同 ID 的 `currentValue`。如果国际版在确认时同时更新了选项列表，已通过校验且回显一致的 ID 仍是当前模型。后续选择按新目录校验。回显不匹配时返回协议错误。

真正的模型请求、账号授权、服务可用性和计费由原生 Turn 决定。Host 不重写路由。WorkBuddy 升级后需复核上述兼容行为，尤其是 App 只在进程内传递小快照时，独立启动的 CodexHost 无法取得 App 的完整动态目录。

## Desktop 私有运行时边界

WorkBuddy Desktop 还包含面向官方应用的 owner runtime、签名身份、租约和 Session admission/grant 流程。这些不是第三方 Harness 的公共认证接口。本插件明确不会：

- 调用 `_codebuddy.ai/activateWorkbuddyOwnerRuntime` 或构造私有 admission、grant、签名和租约元数据；
- 接管或恢复 WorkBuddy Desktop 已存在的任务；
- 冒充 Desktop 以访问 Office 能力、连接器、官方自动化或其他 owner-only 服务；
- 将 Desktop 私有登录态复制到 ACP 子进程。

公开的 `_codebuddy.ai` ACP 扩展并不都属于 owner runtime。例如问题响应使用 CLI 支持的公开 interruption 扩展；扩展命名空间及其兼容规则以[官方 ACP 扩展参考](https://cloud.tencent.com/document/product/1831/137025)为依据。插件只调用已由公开 ACP 会话声明、且为当前 Harness 行为所必需的扩展。

## 能力边界

WorkBuddy 插件复用经过验证的 CodeBuddy ACP Session 语义，但保持独立身份、命令发现和原生数据目录。能力声明只覆盖公开 ACP 进程可以表达的行为：

| 能力 | 当前行为 |
| --- | --- |
| Inspect、Create、多个 Turn、可写 Resume | 已实现。创建和恢复使用 WorkBuddy ACP Session；恢复校验 Harness 身份、cwd 与原生 Session 身份。 |
| 流式文本、Reasoning 与工具 | 按 ACP 事件投影为公共 Item；工具调用、结果和原生权限请求保持同一调用身份。 |
| 原生自动标题 | 共享 Session 把原生 `session_info_update` 标题发布为 `session.title.changed`，适配器声明 `nativeAutoTitle`。内置 CLI 只在 TTY 或 `CODEBUDDY_INCLUDE_TOPIC_MESSAGE` 下生成标题，插件为应用内置 CLI 传入该变量，见下节。 |
| Cancel | 使用原生取消；取消后的连接恢复沿用 ACP Session 的进程重建与状态恢复约束，不能把仅收到取消回执当作新 Turn 已可用。 |
| Model、Thinking、Permission Mode | 三个平台均保留 ACP 原生目录和自定义项。国际版仅有四档时按上文条件补入安装包候选，Windows 另合并产品配置明列的 CLI 模型。若 ACP 回显省略 `custom-local:` 前缀，切换时按所选 ID 区分同名自定义项和安装包模型。Thinking 和 Permission Mode 仍只使用 ACP 原生选项。 |
| Question | 使用原生 interruption/question 流程映射到 Host Question；只调用公开会话支持的扩展。 |
| Usage | 读取原生模型请求用量，上下文窗口沿用 ACP 当前会话预算，不替换为模型最大支持值。确认模型改变时旧上下文失效，累计用量保留；重复确认同一模型不清除其新用量。会话累计 `totalCredits` 对齐原生 CLI 的积分归属规则：原生模型请求与一跳挂在活动链上的 `model-usage` 镜像按 `conversationRequestId`（缺失时回退 `requestId`/`messageId`）和 `messageId` 去重，`credit-usage` 团队/工具行按请求 ID 与 `stageId` 去重并分别累加后保留两位小数；缺少 `credit` 的 BYOK 行不会清空已记录的积分，全链没有任何积分记录时不伪造 `0`。携带积分元数据（`codebuddy.ai/requestCredits` 或非美元 `cost.amount > 0`）的 `size: 0` `usage_update` 也会触发后台历史重读，且不覆盖已知上下文窗口。账号剩余 Credits 余额通过只读查询原生 `.info` 与 Billing 接口提供：个人版按原生 `getPersonalUsage` 拉取资源摘要、付费包与免费包三源（任一源请求失败或缺少 `data` 即整体失败；摘要缺少 `Packages` 时与原生一致按空包列表处理），余额取资源摘要 `Packages` 中正数 `CycleRemainCapacity` 之和，国内版纯免费账号跳过付费包查询（显式刷新仍核对），企业版查询 `/v2` 用量并支持 `limitNum: -1` 无限额度；余额以 `currency: "credits"` 表示原生积分数（不新增协议字段），不把 credits 推断为美元。不刷新 Token、不改写本地凭据，只向固定官方 origin 发送且不跟随重定向。 |
| Native history | 从隔离的 WorkBuddy 原生历史读取当前父链，保留持久化用户消息 ID；缺失、歧义、损坏或不完整状态不会伪装成成功。只读展示与用量读取在同一段内跳过悬空父链接与自父/环重复记录（保证旧压缩或重试写入的自父行不会导致会话无法打开或被截成末尾几行）；Fork/修订派生、来源校验与回退校验仍对悬空父链接和父链环严格失败关闭。 |
| Native subagents | 投影原生 Agent 子任务状态，并从同一 WorkBuddy 数据根读取受约束的只读子 Thread；派生 Session 会固定并复制已保留 Agent 结果引用的子 Transcript 前缀。这不等于获得 Desktop 私有任务或连接器。 |
| Autonomous Turn | 国内 CLI 2.176.0 静态包含无需外部 Prompt 的后台 drain 与自主 Turn 开始/结束通知；共用 Session 已声明 `autonomousTurns.observe`，按受限实时观测接入：同一连接的公告至 `session_end` 为一轮，不分配 `nativeTurnRef`，不从历史推断终态或分组，重开后的历史可能与实时分组不同。仅静态核对内置 CLI，未真实触发后台任务。详见[能力清单](../../../packages/adapters/workbuddy-cn/CAPABILITIES.md#b12-原生依据与接入核对)。 |
| Slash commands | 暴露固定且可安全映射的 `/compact` 与 `/init`。命令目录在 Adapter 与 Session 之间保持一致；会切换 Session、脱离当前 Thread 或依赖原生 UI 的命令不通过 Host 暴露。 |
| Context compaction | `/compact` 交给原生 WorkBuddy 执行；只有原生历史持久化了成功的压缩记录才投影成功的 `contextCompaction` Item。自动压缩保留在触发它的原 Turn 内。 |
| Fork | 创建独立、可继续写入的 WorkBuddy Native Session，精确保留所选 checkpoint 及以前的完整 Turn。支持同目录和跨目录，来源 Session 不被修改。 |
| Revise previous message | 通过 `rollbackLastTurn` 创建独立、可写的新 Session，并精确移除一个完整的最后 Turn；源 Session 保持不变，Model、Thinking 和 Permission Mode 会继承或采用显式修订设置。 |
| Cross-Harness delegation | 普通持久化 WorkBuddy Thread 的委派 CLI 发现、凭据传递以及创建、读取、等待、继续、取消路径已接线；这与 WorkBuddy 自身的 Agent 子任务是两套独立能力。由于尚未完成已登录 WorkBuddy 的递归调用验收，README 暂不标记支持。 |
| Images | 当前公共 Turn 输入仍为文本；CLI 声明图像能力不等于 Host 已提供图片输入。 |

上述“已实现”表示 Adapter 的协议和公共契约路径已接线，不表示本轮完成了认证后的付费在线验收。尤其是 Model 目录、权限名称、历史格式和子 Agent 事件仍须在已登录的目标账号与实际 WorkBuddy 版本上复核；运行时以原生响应为准，不把 2.137.1 的观察结果硬编码为永久产品能力。

### 原生自动标题

共享 CodeBuddy Session 收到带 `title` 的 `session_info_update` 时发布 `session.title.changed`，WorkBuddy 适配器随之声明 `nativeAutoTitle`，Web 等调用方据此跳过额外的 Codex 标题请求。内置 CLI 的 `SessionTitleService` 只在 `process.stdout.isTTY` 为真或设置了 `CODEBUDDY_INCLUDE_TOPIC_MESSAGE` 时才生成 `ai-title`；ACP 运行在管道上，所以插件为应用内置 CLI 传入 WorkBuddy Desktop 启动同一 CLI 时使用的 `CODEBUDDY_INCLUDE_TOPIC_MESSAGE=1`。显式覆盖的独立 CLI 不自动追加该变量。缺少该变量时 CLI 仍通过 `session_info_update` 上报标题，但内容只是首条用户 Prompt 原文，原生 jsonl 也没有 `ai-title` 记录。

该变量在本版本同时启用 `TerminalTitleUpdater`；它在非 TTY 下不写入终端转义序列，精简包中也没有 `topic` 分析的调用点。旧版内置 CLI 未逐一复核；WorkBuddy 升级后若改变变量语义，需按“验证状态”中的方法复测。

### 原生自主 Turn

WorkBuddy 内置 CLI 支持 unsolicited drain：原生空闲时因后台任务、cron 或协调者结果开始执行，先发 `session_info_update`，其 `_meta["codebuddy.ai/unsolicitedTurn"]` 带 `requestId` 与 `reason: "background_drain"`，最后以 `session_end` 结束。共享 Session 声明 `autonomousTurns.observe`，但 B12 仅受限支持实时观测：同一连接上的公告至终态区间归入一个 `input: []` 的公共自主 Turn。requestId 可复用或在 admission 中改变，不作为区间身份。原生区间已经结束、公共 Turn 仍在收尾时，后续区间独立暂存；真正未结束的区间再次收到公告才 fault。自主 Turn 占用 Session 时，新的 Host Turn 以 `sessionBusy` 拒绝；前台取消后的连接重建期间同样区分普通历史回放与显式公告的实时区间，开放区间在继续准入前登记并阻止新 prompt 下发，重建失败时清理候选连接的缓冲与交互等待。Host Runtime 区分前台准入中与已接纳的活动 Turn：自动出队因自主 Turn 占位收到明确 `sessionBusy` 拒绝时，保留队首不暂停并在自主 Turn 成功结束后自动推进一次，其余真实启动失败仍暂停队列。

`session_end` 发出唯一实时终态：已请求取消则为 cancelled，否则以 succeeded 表示区间完成，不证明原生业务成功。自主 Turn 不读取历史来推断成功、身份或分组，也不分配 `nativeTurnRef`。这些终态带 `ephemeral: true`，由 Host 临时投影完成实时收尾和队列推进，不写入 Host Turn 身份映射；原生 Session 记录仍由原生存储保留。发送仅带 Session ID 的原生 `session/cancel` 前先验证目标 Turn 仍拥有原生执行权；已结算或已让位给自主区间的前台 Turn 返回 `invalidState`，不误取消下一自主轮。取消等待 `session_end` 以及取消后的连接重建均受 30 秒上限约束，超时或失败时按故障释放 Session，不长期停留在 `sessionBusy`。close/fault 沿用共享生命周期。已公告未结束的区间拥有 permission/question，等待自身公共 turnId 后发出交互；旧 Host prompt 的 finally 是否执行不改变归属。取消后到达的请求，以及等待公共身份时被取消的请求，都返回原生 cancelled，不重新发布交互。全部未释放区间、帧和等待交互元数据共享 2048 帧 / 4 MiB UTF-8 总额度，空区间也占额度。

只读历史按原生记录展示自主输出，不恢复实时区间，分组和终态可能与实时不同。只有含输入的新增 Turn 才能匹配前台请求。观察到 drain 交叠时，前台 Turn 禁用无 `userMessageId` 的单轮回退，压缩确认也只使用可归属该前台 Turn 自身的落盘证据（含其前置压缩边、排除 drain 压缩）。

静态证据覆盖 WorkBuddy AI App 5.7.6（完整 bundle SHA-256 `76b75e8513c70f696148278cf5621cd0a9bc9a8105318a451fbed7e63bae38c5`）和 WorkBuddy App 5.11.3（`c4f1e9d05a51e1bc2e7db20cdcfb4b42875676dd5f8f9a701b4c40e8d458f5cf`）：均有公告/drain/终态路径，但隐藏通知复用 conversationRequestId、输入帧被省略，不足以可靠恢复每轮身份。没有启动 WorkBuddy 或真实触发后台任务、cron、取消；在线表现尚未验证。

### 原生历史续行

共享历史投影以 `providerData.__codebuddyInteractionType: "notification"` 识别原生通知。独立通知以 `input: []` 开轮，保留原生 Turn ID、checkpoint、工具和后续回复。用户粘贴相同的 `<task-notification>` 文本仍按普通输入展示。仅有 `isMeta: true` 的独立用户行也保留原文。

普通消息中，`startsNewUserRequest: false` 表示当前 Turn 的续行。通知、`isMeta: true` 的内部续行，以及仅含 `<system-reminder data-role="user-context">…</system-reminder>` 包装块和空白的续行不进入用户输入。其他续行文本（包括原生 steer 追加）保留在当前 Turn 的 input 中，不改变原生 Turn ID、checkpoint 或待完成工具的关联。`startsNewUserRequest: true` 仍创建新 Turn，正文中的 `<user_query>` 不覆盖续行元数据。本地命令与压缩记录继续使用各自的专用投影。这一历史读取行为不表示 Host 已支持发送 `turn.steer`。

取消生成可能留下参数尚未闭合的 `function_call`。同时标记 `status: incomplete`、`providerData.isPartialAborted: true` 和 `providerData.discard: true` 的调用仅作为原生父链节点保留，不解析参数，也不投影为已启动的工具；后续 Turn 仍可读取。缺少上述丢弃证据的无效参数仍按协议错误处理，不将损坏历史伪装为成功。

Fork 的子 Transcript 收集沿用上述丢弃判定，不将已丢弃的 Agent 调用视为待完成委派；保留前缀与父链节点不变。没有完整丢弃证据的未完成 Agent 委派仍拒绝 Fork，不跳过真实子任务的身份和范围验证。

### 流式消息身份与显示边界

WorkBuddy 原生 ACP 可以在同一次 Prompt 的多次模型回复间复用顶层 `messageId`；单次模型回复的身份由 `_meta["codebuddy.ai/llmMessageId"]` 提供。共用的 CodeBuddy Adapter 优先使用后者划分回复，旧运行时依次回退到顶层 `messageId` 与 `_meta["codebuddy.ai/messageId"]`。新回复、普通工具、原生 Agent 子任务启动和原生压缩会结束前一段文本与 Reasoning；子任务内部通知、重复工具通知和已有工具的完成通知不会切断父消息。每段分配独立的公共 Item 身份，即使原生 ID 缺失或在工具前后复用，也不会把最终回答追加到已完成的过程消息中。

最终回答仍由公共投影按成功回合的末尾消息识别，不强制展开 Desktop，也不把失败或取消时的部分输出标为最终回答。Reasoning 在这些已确认边界结束，而不是一律计时到整个 Turn 完成。流式与历史投影通过相同的最终回答规则，普通工具与 Agent 子任务路径均有聚焦回归测试；这不替代目标版本的真实 Desktop 在线验收。

### Fork、跨目录 Fork 与修订边界

WorkBuddy 2.137.1 对标准 ACP `session/fork` 返回 `Method not found`，所以本集成不会虚构一个标准 ACP Fork。派生流程组合该版本公开 CLI 的 `--resume ... --fork-session` 管理模式、原生 `/fork` 和公开 `_codebuddy.ai/session/rollback` 扩展：先生成不调用模型的临时原生副本，再由目标目录中的 WorkBuddy ACP Session 执行原生 Fork，最后回滚到请求的精确 Turn 边界。所有模型工作仍由最终的 WorkBuddy Native Session 承担。

回滚通知已落盘不代表新进程已经恢复了分支指针：内置 CLI 的 `resend_edit` 会修改当前进程的 `lastMessageId`，但新进程 `session/load` 可能忽略 `resend-fork-notice`，重新选中被丢弃的分支末尾。因此，最终可写 Session 在加载后、接受 Prompt 前会检查已经校验的原生历史：最后一个消息／回滚记录若仍为回滚通知，就在该进程重新执行原生 rollback 并确认目标位置（空前缀为 `null`）。普通恢复和取消后的进程重建共用此路径。标题、摘要和文件快照不改变该判断；一旦已有新的消息、Reasoning 或工具记录接续分支，就不再回滚，保留后续有效对话。恢复失败时关闭 Session，不返回可写成功。此逻辑不增加持久化状态、不改写 Transcript，也不按操作系统分叉；已经错误续写的旧会话不自动修剪，应从正确 checkpoint 重新派生。

无模型复制阶段（`--print --fork-session`，stdin 直接 EOF）在自动发现的 App 内置 CLI 上默认设置 `DISABLE_TELEMETRY=1`，避免在复制前等待原生遥测通道初始化。该设置仅传给临时复制进程；调用方显式设置的同名环境变量保留，显式覆盖的自定义 CLI 不自动应用。正常 ACP、原生 `/fork`、rollback、源历史校验和临时副本删除流程保持原有语义；仍等待复制进程正常退出后再验证落盘结果。

原生 `session/load` 只在当前项目存储中按 Session ID 查找，不能直接跨项目加载来源 Session。跨目录 Fork 因此把上述原生临时副本的完整字节，以排他创建和仅当前用户可读写权限桥接到目标项目；目标 `/fork` 成功后，只在文件仍与适配器创建内容完全一致时删除这份桥接文件。原生 CLI 在来源项目创建的临时副本没有公开删除 API，可能保留在 WorkBuddy 数据目录中；适配器不会绕过原生所有权直接删除它。

`--fork-session` 和原生 `/fork` 都不会复制 `<sessionId>/subagents/*.jsonl`。对于保留前缀中的 Agent 结果，适配器按 `callId` 关联调用，通过结构化的 `subAgent.sessionId` 与包含式 `lastId` 确定子 Transcript 边界，再把精确前缀以排他创建和 `0600` 权限复制到最终 Session。它不会依赖跨 Session 全局扫描到来源 sidecar；来源删除后派生 Session 仍可独立读取。源文件、目标文件、内部 Session 身份、字节数、行数、SHA-256 与历史 cwd 均被复验，符号链接、歧义、越界范围、并发变化或非精确的已存在目标会使派生失败。桥接清理和子 Transcript 复制的 POSIX 权限位检查仅用于 POSIX 平台；Windows 依赖原生目录 ACL，不用合成的 mode 位判断隔离性，路径、文件类型和内容校验仍然保留。

最终 Native Ref 记录目标 cwd、目标项目 slug、继承主历史前缀，以及每个继承子 Transcript 的 provenance 和原生目标绑定记录。Resume 和后续历史读取都会重新验证这些约束；继承前缀变化、派生后的追加内容来自其他 cwd、来源在派生期间变化、checkpoint 不存在或原生回滚未精确落盘时，操作失败关闭而不是返回近似 Session。工具历史继续使用其原始 cwd 投影，因此跨目录 Fork 不会把旧命令伪装成在目标目录执行。

### 跨 Harness 委派与原生子 Agent

普通非临时 WorkBuddy ACP 进程仅在 CodexHost 已提供完整的 `CODEXHOST_CLI_PATH`、`CODEXHOST_RUNTIME_ENDPOINT`、`CODEXHOST_RUNTIME_TOKEN` 和 `CODEXHOST_THREAD_ID` 时，通过公开 `--append-system-prompt` 获得固定的 CLI 发现说明。敏感值只保留在子进程环境中，不进入参数或 Prompt 文本。WorkBuddy 调用现有 CodexHost 委派协调器后，子任务仍是普通、持久化、可恢复的 Harness Thread；Host 没有 WorkBuddy 专用委派分支。

WorkBuddy 原生 Agent 工具创建的是同一 Native Session 体系内的子 Agent，Adapter 只读投影它们的状态和 Transcript。它们不是 CodexHost 跨 Harness Thread，也不会自动获得其他 Harness 的身份或能力。

子 Agent observer 可以缓存父/子 Transcript 和投影结果；每次 `read` / `locate` 的父历史缓存命中仍经过公共根解析和同一发行身份校验。即使父历史文件版本未变，根快照改为外版后也不会继续读取新追加的子消息；缓存保留文件读取优化，不保存长期有效的根身份判断。

## 应用版本与手动更新

WorkBuddy 插件通过公共 `installation("check")` 能力查询所选安装的版本，不依赖 ACP 连接成功或登录状态。应用内置 CLI 的 `product.json` 中 `genieVersion` 为桌面应用版本；更新查询复用启动时的安装选择规则，保存的安装路径优先于环境变量与自动发现，不检查另一份默认安装。

标准 WorkBuddy AI 与 WorkBuddy 中国版分别使用其产品元数据声明的官方公共站点 `/v2/update?platform=workbuddy-<target>` 查询发布版本。支持 macOS arm64/x64 和 Windows x64 用户安装包；不发送账号、租户或凭据。Linux 没有已确认的公共更新目标，只显示应用内 `product.json` 的版本并把最新版本标为未知。公开 Feed 版本末尾的第四段数字是构建标识，显示与比较使用桌面应用的三段版本；同一应用版本的构建差异不提示升级。私有/企业更新渠道、其他平台与无法查询的 Feed 保留当前版本、将最新版本标为未知，并提示使用应用内更新器。自定义独立 CLI 仅查询其 `--version`，不把桌面发布版本视为该 CLI 的最新版本。

有新版本时，详情卡片提供「下载更新」，使用 Feed 指向的同产品、同平台、同发行区域的官方安装包。macOS 按官网下载逻辑将 ZIP 地址切换为 DMG；Windows 使用 EXE。该入口只打开官方安装包下载，不执行安装器、不替换文件、不关闭 WorkBuddy，也不报告更新成功。用户完成安装后重新打开连接页回读版本；已有会话保持原进程，新会话使用更新后的内置 CLI。插件保持 `canUpdate: false`，不参与「全部更新」，显式调用 `installation("update")` 会返回手动安装提示。Broker 路径不提供本机版本管理能力。

## 插件、路由与发行

插件源码位于 `packages/adapters/workbuddy`（国际版 Manifest 与共用 Adapter）和 `packages/adapters/workbuddy-cn`（国内版 Manifest 与工厂入口）；各自的 Manifest、Adapter、Session 和 Native Ref 使用 `workbuddy` 或 `workbuddy-cn` 身份。新 Thread 使用共享 `encodeHarnessPluginRoute` 路由，不新增 WorkBuddy 专用 Host codec 或回退分支。

插件通过 `scripts/release/harness-plugins.json` 预装。构建产物只包含 Adapter Bundle、Manifest 和资源，不包含 WorkBuddy AI 应用、CLI 二进制或登录态。macOS 与 Linux 用户安装 WorkBuddy App 即获得本集成使用的内置 CLI，但仍须按需完成该 CLI 配置根的首次认证；独立插件根目录也可通过自己的 `enabled.json` 显式启用，但不能与同 ID 的预装副本同时存在。

受管 macOS Remote/SSH Host 与 CodeBuddy 一样必须先在目标 Mac 的 Aqua 登录会话安装并检查 Broker；插件不会退回 SSH 后台进程：

```sh
codexhost broker install --harness workbuddy      # 国内版使用 --harness workbuddy-cn
codexhost broker status --harness workbuddy
```

两个发行各自拥有独立的 Broker LaunchAgent、descriptor 与 socket，Broker 内同样按发行加载插件。

本集成的产品身份不改变原生所有权：WorkBuddy 认证、数据保留、网络访问和计费仍由 WorkBuddy CLI 负责，codexhost 负责 Thread 映射、公共事件投影和插件生命周期。

## 验证状态

2026-11-25 在 Linux WorkBuddy 5.11.3（内置 CLI 2.176.0，lite-wb 单包）上通过真实 Adapter 启动路径验证：插件自动发现 `/opt/WorkBuddy/workbuddy`、以 `ELECTRON_RUN_AS_NODE` 加载内置 CLI、通过应用原生绑定完成 `fields` 凭据引导并收到原生确认；ACP `initialize`、`session/new` 与 `session/set_config_option` 均成功。模型目录返回 80 项，包含 `~/.workbuddy/models.json` 中全部 62 个自定义模型（原生 ID 形如 `custom-local:gpt-6.1-sol`），选择自定义模型后 `currentValue` 正确确认。全程未发送模型请求，未使用工具或修改项目文件。此前同一安装的 5.6.2 / CLI 2.147.0 也完成了 ACP `initialize` 探测，随后应用自动更新到上述版本。

2026-10-22 在 macOS WorkBuddy AI 5.8.4 的精简 CLI 上验证了真实 ACP initialize、临时 Session 检查、创建会话、Auto 模型的流式回复，以及关闭进程后恢复同一 Session 并继续对话。测试只请求复述随机字符串，没有使用工具或修改项目文件；恢复后的回复正确保留前一轮字符串，两个 Turn 均成功并持久化原生身份。本次覆盖连接与基本对话/恢复；Fork、修订、工具交互和 Windows 精简包尚未完成真实在线回归，Windows 启动参数与就绪校验仅通过模拟验证。

初始接入完成了以下无模型请求探测：

- 读取 WorkBuddy AI 5.5.2 内置产品元数据及 CodeBuddy 2.137.1 CLI 包版本；
- 通过内置 CLI 启动 `--acp` 并成功完成 `initialize`；
- 确认本机独立 ACP `session/new` 返回认证要求，集成不依赖 Desktop 私有登录态；
- 确认标准 ACP `session/fork` 不存在，并核对公开 CLI Fork、原生 `/fork` 与 rollback 扩展；
- 核对公开 ACP 能力与私有 owner runtime/admission 的边界。

2026-10-22 在 Windows WorkBuddy 5.5.6 / CLI 2.137.1 上验证了旧版 `bootstrap.mode` 引导：独立 ACP 启动后 CLI 日志出现 `stage=afterRestore hasSession=true hasAccessToken=true`，未执行手动 `/login`。

2026-09-18 在本机 macOS 的 WorkBuddy App 内置 CLI 上，以现有原生认证和 Auto 模型完成了真实 create → 空历史读取 → 首条 Turn → close → 同 Session resume → 第二条 Turn → 两轮历史读取。执行目录包含大小写、点号、中文和空格；两个 Turn 都成功，没有请求工具或文件修改。另验证了真实跨目录 Fork 到第一轮：派生会话恰好保留一轮，源会话仍保留两轮，派生会话关闭后可在目标 cwd 恢复。此前失败任务的原生空历史也已通过修正后的只读目录校验。

2026-09-18 的性能复测确认，无模型复制阶段跳过遥测通道等待后，本机两轮历史的 Fork 从约 6.7–7.5 秒降至 5.3–5.6 秒；精确保留前缀、修订及关闭后恢复通过。但历史 Fork 恢复后继续对话报 `Could not identify exactly one persisted Native Turn`，关闭该优化的对照路径同样复现。其根因是管理进程中的回滚指针未在最终可写进程加载后恢复，而不仅是历史显示或遥测问题；当前实现按上述规则恢复尚未接续的分支指针。

修复后的 Windows WorkBuddy 5.5.6（内置 CLI 2.137.1、Auto）通过真实 Adapter 验证了中间／末尾 checkpoint Fork、跨目录 Fork、修订最后一轮、单轮修订为空，以及首次 Prompt 前关闭恢复和续写后再次恢复。验收同时检查新增消息父节点、Turn 数量、终态身份、模型可见的保留／排除标记及源历史字节不变，而不只检查打开成功。取消后继续对话和递归 Fork 的首条续写也通过；但“取消 → 继续 → 递归 Fork → 关闭恢复原分支”的组合出现回复已落盘、Host Turn 仍未在 60 秒内结束的情况，该组合仍待定位，不宣称所有组合已稳定。修复后的 macOS 在线路径尚未复测。

危险权限、真实跨 Harness 委派、压缩及子 Agent 的在线行为尚未在本轮验收。Fork、修订、命令、委派、Adapter、插件加载、发行 Bundle、Host 路由和 Desktop 的自动化验证使用受控 fixture；实际结果以对应验证报告为准，不能由本文替代。

2026-11-14 在 macOS 27.2 上只做静态核对：本机安装的 WorkBuddy AI 5.7.6（内置 CLI 2.168.0）与 WorkBuddy 5.6.2（内置 CLI 2.147.0）的 `product.json` 分别声明各自发行，两个 Harness 的发现各自解析到对应应用、内置 CLI 与数据根；没有启动 CLI、创建会话或使用真实账号，国内版在线能力仍以前述未验证范围为限。

2026-10-01 拆分国内版身份时，以受控 fixture 覆盖 macOS/Windows 仅装一版、两版同装、显式目录/Desktop/独立 CLI 的正确与错误发行、普通 CodeBuddy 拒绝、数据根在子进程/产品快照/历史间一致、跨身份 Native Ref 拒绝、插件加载与发行预装、Renderer 路由与按 Agent 的选择状态；同一批受控 fixture 另覆盖两版数据根覆盖同时或单独存在、继承的文件/内联产品配置与根下快照声明另一发行时拒绝、无身份字段的局部配置保留。国内版 5.11.3（内置 CLI 2.176.0）的真实对话、历史、Fork/修订与 Windows 安装布局尚未在线验收；受控 fixture 不代表真实产品验收。

2026-11-15，`bc441fa0f` 已包含显式局部/空配置叠加错误数据根的拒绝断言；这些新增回归不属于 10 月 1 日的历史记录。在该 HEAD 上增加真实文件回归，确认独立 CLI 两种配置、快照 `0644`、根 `0775`、根/cache/快照符号链接仍可绕过，两版共 14 条失败。对应回归保存在 `packages/adapters/workbuddy/test/root-isolation.test.ts`，同时覆盖自动发现、显式应用目录/Desktop、各显式配置来源和有效对照；修订采用独立于转发资格的根身份校验。最终提交与逐项执行结果随交付记录，不作为国内版在线验收证据。

2026-11-16，在 `0a673d3e8` 上通过真实插件工厂复现两版导入列表/解析、统计枚举/直接读取的外版根泄漏，以及持久化统计 source ID 越出所选根，共 10 条失败；FIFO 快照在有界子进程中超时。回归位于国内版 `test/data-consumers.test.ts` 与共用 WorkBuddy `test/nonregular-snapshot.test.ts`。修订将这些能力接到同一根校验，并在快照读取前确认普通文件；启动矩阵扩展到两版共 54 种，含 ephemeral、原生管理参数、独立 CLI 链接和同版不转发对照。上述均为受控文件验证，没有启动真实 CLI。

2026-11-16，在 `3acf888f7` 上预热同一 observer 的父/子缓存，保持父历史不变，把根快照改为外版并追加子消息，两版的 `read` / `locate` 共 4 条拒绝断言失败。回归位于 `packages/adapters/codebuddy/test/workbuddy-root-cache.test.ts`；修订让缓存命中继续调用现有公共根解析，不增加身份规则、监听或缓存失效机制。该验证没有启动 CLI 或 Host。

2026-12-25 在 Windows WorkBuddy AI 5.13.4（内置 CLI 2.185.0，lite-wb 单包，国际版）上通过真实 Adapter 启动路径验证原生自动标题：以 `hy4.1-flash` 创建 ACP Session 并发送只要求两字回复的 Prompt，CLI 日志依次出现 `[SessionTitleService] generating title`、`addHistory ... types=[ai-title]` 和 `AcpBroadcastService.broadcastSessionTitle`（connections=1），适配器收到 `session.title.changed`（`Request two-character acknowledgment`），原生 jsonl 新增对应 `ai-title` 记录，Turn 正常成功。同版本经 CodexHost 启动、未带该变量的会话没有 `ai-title` 记录，`session_info_update` 在 Turn 完成时上报的是首条 Prompt 原文。本次测试只使用免费模型、未使用工具或修改项目文件；旧版内置 CLI 与其他平台未复核。
