# Harness 可执行文件发现与历史分析归档

> 状态：当前实现说明
> 实现基线：`2df7058 feat: unify harness executable discovery`

## 目的

codexhost 从桌面环境启动时，进程拿到的 `PATH` 往往不同于用户的交互式 Shell。与此同时，外部 Harness 可能安装在 npm 用户目录、Homebrew、另一个 Node.js 版本，或 Windows 的 npm shim 目录中。

`@codexhost/harness-discovery` 用于统一解决这类“Harness 已安装，但 codexhost 找不到可执行文件”的问题。

它不负责发现或安装 codexhost 自身，也不负责发现 Codex Desktop 应用包。codexhost/Codex Desktop 的原生安装发现和启动仍由 Launcher、发布包与 Rust 平台层负责。

## 包边界

公共实现位于：

```text
packages/harness-discovery/
```

它是 monorepo 内部的私有 npm Workspace 包：

```json
{
  "name": "@codexhost/harness-discovery",
  "private": true
}
```

该包参与 TypeScript 构建，但不会作为独立 npm 包发布。正式 npm 发布物仍是 `@codexhost/cli` 及对应的平台包；发现代码随 Host Runtime 和 Adapter 的发布产物一起交付。

## 公共能力

### 可执行文件解析

`resolveHarnessExecutable()` 按以下顺序探测候选项：

1. 调用方显式传入的命令；
2. Harness 声明的命令环境变量；
3. 当前进程的 `PATH`；
4. Harness 声明的常见安装目录；
5. Node.js 版本管理器维护的二进制目录。

用户显式配置命令后，如果该命令无法解析，不会静默回退到机器上的另一份安装。

### 跨平台路径处理

公共实现统一处理：

- Windows 环境变量名大小写不敏感；
- Windows `PATHEXT`；
- Windows 与 POSIX 的路径和分隔符语义；
- `~` 与 `${APPDATA}` 等安装目录模板；
- POSIX 执行权限和 Windows 文件存在性检查；
- 带引号的 `PATH` 目录。

### Node.js 版本管理器目录

macOS/Linux 当前覆盖常见的：

- NVM；
- fnm；
- Volta；
- asdf；
- nodenv；
- `n`；
- Bun；
- pnpm；
- Homebrew keg-only Node，例如 `node@22` 和 `node@24`。

Windows 当前覆盖常见的：

- nvm-windows；
- fnm；
- Volta；
- Bun；
- pnpm。

具体版本目录按数字感知的版本号倒序搜索，以便在多个 Node.js 版本都安装了同一 Harness 时得到可预测结果。

### 子进程启动辅助

公共包还提供：

- `commandInvocation()`：封装 Windows `.cmd`/`.bat` 的 `cmd.exe` 调用和参数转义；
- `withNodeRuntimeOnPath()`：把 codexhost 当前 Node Runtime 所在目录加入 Harness 子进程的 `PATH`。

### Pi 的 Windows UNC 工作目录

Pi RPC 在 Windows UNC 工作目录（例如 `\\wsl.localhost\Ubuntu\home\user\project`）下不能经过 `cmd.exe`：CMD 会把不支持的当前目录替换为 Windows 目录。Pi Adapter 仅在 UNC 目录与 batch 入口同时出现时处理此边界：标准 npm `pi.cmd` 直接执行所选安装声明的 JavaScript 入口；官方 managed `releases-v1` 安装执行同一安装的 `pi-launcher.js`，由原生 launcher 选择当前版本并设置 managed 环境。

识别同时核对启动脚本与安装元数据，保留相邻 Node、managed 专用 Node 或 PATH Node 的选择。无法识别、被修改的 Pi batch launcher，以及 PATH/PATHEXT 优先选中的 Node batch shim 或文件关联入口，均明确拒绝；不擅自跳过用户脚本，也不尝试另一份 Pi 或 PATH 中更靠后的 Node。普通盘符目录、原生可执行文件和 macOS/Linux 的启动方式不变。此处理只保证 Windows Pi 的启动目录，不会把执行环境自动切换到 WSL，也不改写既有 Native Session 的目录。

## 当前接入情况

| Harness | 公共可执行文件发现 | 公共 Windows invocation | Node Runtime PATH 补全 | 说明 |
|---|---:|---:|---:|---|
| Claude Code | 是 | 不需要通用 shim 路径 | 是 | Windows 优先把 `claude.cmd` 改写为 npm 包内原生 `claude.exe` |
| Pi | 是 | 否，仍保留 Adapter 内实现 | 是 | 找不到时保留原有延迟失败语义 |
| OMP | 是 | 否，仍保留 Adapter 内实现 | 是 | 找不到时保留原有延迟失败语义 |
| Grok | 是 | 是 | 否 | GUI 精简 `PATH` 下仍应补齐 Node Runtime PATH |
| Qwen Code | 是 | 不需要通用 shim 路径 | 不需要 | Windows 将 `qwen.cmd` 改写为 npm 包内 JavaScript 入口，由官方 SDK 使用 codexhost Node Runtime 启动 |
| DeepSeek Harness | 是 | 否，仍保留 Adapter 内实现 | 是 | 按连接设置 `launchCommand` / 环境变量 → 本地 `dsh` → 官方桌面端内置 CLI → 离线 `npx` 发现，按来源区分更新检查，校验版本格式后启动托管 Web |

因此，当前准确结论是：

> Claude Code、Pi、OMP、Grok、Qwen Code 和 DeepSeek Harness 共用可执行文件发现引擎。进程 invocation 和 Node Runtime PATH 补全还没有在所有 Adapter 中完全统一。

## DeepSeek Harness 的特殊性

DeepSeek Adapter 只对接写 Session Format V4 的 DSH，已在 `0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.0-rc.2`、`0.2.1-rc.1`、`0.2.1-rc.2`、`0.2.1-rc.3`、`0.2.1-rc.4`、`0.2.1-rc.5`、`0.2.2-rc.1`、`0.2.2-rc.2`、`0.2.2-rc.3`、`0.2.2-rc.4`、`0.2.2-rc.5`、`0.3.0-rc.1`、`0.3.0-rc.2` 和 `0.3.0-rc.3` 验证。低于最低版本 `0.1.7-rc.1` 的 CLI 在启动托管 Web 前被拒绝；不低于门槛的其他 SemVer 版本不会只因版本不同被拒绝，但不代表已验证兼容。Legacy 协议及外部 Host attach/fallback 已移除。默认诊断端点为：

```text
http://127.0.0.1:3080/
```

本地 Host 的「高级设置」可指定桌面端安装目录或 CLI 文件，清除后恢复环境变量配置或自动发现。版本卡片显示安装来源与当前版本的验证状态。桌面端内置 CLI 隐藏未知的最新版和不可用的更新按钮。更新桌面应用前应退出 CodexHost 并结束其他 DSH 命令，更新后重新打开 CodexHost。

连接流程是：

1. 校验诊断端点只包含无凭据的 loopback HTTP 根地址，拒绝 bootstrap URL 和查询参数。
2. 显式配置命令（优先读取连接设置的 `launchCommand`，其次 `CODEXHOST_DEEPSEEK_HARNESS_COMMAND`）时只解析指定路径（缺失时返回未安装，不回退到其他来源），同时支持可执行文件路径与桌面端安装目录（macOS `.app` 拼接 `Contents/Resources/runtime/cli/bin/dsh`，Windows 拼接 `resources\runtime\cli\bin\dsh.cmd`，Linux 拼接 `resources/runtime/cli/bin/dsh`；目录缺失 CLI 时严格返回未安装）。默认依次在 `PATH`、Node 版本管理器目录和 POSIX 常见安装目录中查找 `dsh`（若 `PATH` 中符号链接指向桌面端内置 shim，也识别为桌面端来源）；未命中时再探测官方 DSH 桌面端内置 CLI：Windows 通过绝对路径 `%SystemRoot%\System32\cmd.exe` 在单次有限时隐藏子控制台中先切至 UTF-8（`chcp.com 65001`）再调用 `%SystemRoot%\System32\reg.exe` 批量查询 `HKCU\Software\DeepSeekHarness\Command`（`Directory` → `<Directory>\dsh.cmd`）、`HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\1bf39983-50d0-5fe0-9ef4-cece76f67c5e`、`HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall\1bf39983-50d0-5fe0-9ef4-cece76f67c5e` 与 `HKLM\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\1bf39983-50d0-5fe0-9ef4-cece76f67c5e`（`InstallLocation` → `<InstallLocation>\resources\runtime\cli\bin\dsh.cmd`），依次失效、缺失或超时时再回退 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd` 与 `%ProgramFiles%\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`；macOS 检查 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh` 与 `~/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`。仍未命中时才使用本地 `npx --offline --no-install @deepseek-ai/dsh` 回退。桌面端内置 CLI 在版本检查时返回 `versionKind: "application"`、`latestVersion: "Unknown"`、`canUpdate: false`，不请求 npm registry，引导在 DeepSeek Harness 桌面应用内检查更新；独立 CLI 与离线 `npx` 仍查询 npm `latest`。启动时补齐所选命令目录与 Host Node 目录。POSIX 下，如果 `dsh` 指向另一目录里的符号链接目标，而且目标旁有可执行的 `node`，子进程优先使用该 Node.js。
3. 执行 `--version`，要求输出单行规范 SemVer。低于 `0.1.7-rc.1` 时返回 `unsupported`（stage `version`，不可重试），不启动托管 Web；中英文提示列出已验证版本，说明高于最新已验证版本的版本可以尝试连接但适配度可能有限，桌面端来源引导更新 DeepSeek Harness 桌面应用，独立 CLI 来源给出 npm 升级命令。其余版本一律按 V4 profile 尝试，不因版本较新而被拒绝。实际 Web Remote、日志及流式事件仍按 V4 协议严格验证，不兼容时返回真实启动或协议错误。
4. 对诊断端点做无凭据指纹检查。若已有 DSH Web 返回已识别的认证要求，提示关闭该实例后重新诊断；不会接管其凭据或停止它。端点属于其他服务时不向其发送会话内容。
5. 启动 `web --no-open --host 127.0.0.1 --port 0`，等待原生 bootstrap，完成认证，再建立 HTTP/WebSocket 通信。托管进程使用自己的临时端口。

正常使用无需手动启动 `dsh web`。版本探测结果在 Adapter 首次连接后沿用，升级 DSH 后需重新启动 codexhost，托管 Web 和 checkpoint locator 才会使用新版本。DSH 打开旧 Session 时自行迁移到 V4，历史与 checkpoint 边界见[消息修订与恢复](../harnesses/deepseek/dsh-edit-recovery.md)。

DeepSeek 的 endpoint 校验、Host 启动、就绪等待和 HTTP/WebSocket 生命周期属于 Adapter 专用语义，应继续留在 `packages/adapters/deepseek-harness`。

它的 `dsh`/`npx` 可执行文件发现使用 `@codexhost/harness-discovery`，Windows `.cmd` 调用仍由 Adapter 处理。

## 连接页的手动安装指引

连接检查返回明确的 `authenticationRequired` 时，Desktop 与 Web 的列表、详情统一显示「需要登录」，并提示在所选 Host 完成登录或认证配置后重新检测；不把一般网络或进程错误推断为未登录。Kiro 启动检查会结合原生 stderr 识别明确的未登录提示，并提示 `kiro-cli login`；普通启动失败不变。Oh My Pi 在原生明确提示「无可用模型，请 /login 或配置 API Key」时返回 `configurationRequired`，显示「需要配置」，提示配置 Provider、API Key 或 `models.yml`，再运行 `omp` 用 `/model` 选择模型。`/login` 是部分 Provider 的认证配置入口，不是登录 OMP 账号；不将这个场景显示为「需要登录」，也不把单纯空模型或超时视为配置错误。RPC 就绪前进程退出会及时报告原生故障，不再等满就绪超时。Qoder/Qoder CN 检查会识别原生 stderr 中的明确认证提示；仅在复用 CLI 登录且 SDK 返回 `Transport closed` 时，补跑所选 CLI 的 `--list-models`（最多 10 秒）确认是否明确未登录。确认后提示对应的 `qodercli login` 或 `qoderclicn login`，不转发原始输出；无法确认则保留原连接错误。

所选 Harness 的详情卡片标题旁显示一个官网外链图标，列表行不重复展示，地址由目标 Host 插件 Manifest 的 `links.website` 提供；未安装时，详情正文保留手动安装命令、复制按钮及前后置提示，但不重复展示通用安装指南跳转链接。WorkBuddy 显示一个「下载」按钮，跳转官网首页，并提示下载安装桌面应用，不提供分系统的安装指南链接。命令与提示由插件 Manifest 的 `installation` 提供，`settings/harness-installation-guides.ts` 只选择当前语言，`harness-installation-panel.ts` 仅负责展示和复制，不执行命令。未安装且支持自动安装时，下载图标显式请求所选 Host 安装 CLI；WorkBuddy 无自动安装按钮，用户通过官网下载安装。右侧保留必要的接入提示、远程 Host 提示与「重新检测」。安装中及检测中状态显示在列表中，失败信息显示在右侧，详见[首次安装与版本管理](harness-plugin-runtime.md#首次安装)。实际安装来源由各 Adapter 定义，通过公共安装能力执行。

- 命令明确区分 macOS/Linux 终端与 Windows PowerShell；npm 安装提示 Node.js 前置依赖。页面列出系统选项，不根据本机系统推断远程 Host 的系统。
- 远程 Host 必须在目标机器操作；Windows 原生 Host 不会自动使用 WSL 中的安装。
- DeepSeek 独立 CLI 的安装指引与“更新 CLI”跟随 npm `latest`；桌面端内置 CLI 无需 Node.js，版本卡片显示应用版本并引导在桌面端内检查更新；已验证版本列表不是连接白名单。更新验证结果时应同步维护设置页的支持版本说明、插件 notice，以及 Adapter `generation-selector.ts` 中的已验证版本列表（低版本提示使用此列表，独立 CLI 升级命令跟随 npm `latest`），参见[版本验证记录](../harnesses/deepseek/dsh-version-validation.md)。通常无需手动运行 `dsh web`；DSH 桌面端与托管 Web 的 profile Provider 配置相互独立，Web profile 无可用 Provider 时需打开 Web UI 完成配置。`dsh --version` 成功不代表 Web 插件可启动；诊断报插件加载错误时应核对实际依赖树，放开版本范围不能修复 DSH CLI 自身的启动故障。
- WorkBuddy 与 WorkBuddy CN 分别引导从 workbuddy.ai / workbuddy.cn 官网下载桌面应用，不冒充 CLI npm 包、不提供未经确认的 Linux 安装命令。桌面登录态与内置 CLI 认证不能混为一谈。
- Qoder 与 Qoder CN 使用各自安装源和启动命令。
- 完成安装及原生认证/配置后，用户手动重新检测。复制失败显示反馈；诊断失败仍沿用现有连接错误详情。自定义 WorkBuddy 路径和环境变量变更可能需要重启 codexhost。

面板文案仅保留安装命令、必要依赖、安装后操作与远程 Host 提醒；系统限制和 PATH/WSL 等排障说明不在安装面板展开，用户可查阅官方安装说明。

命令来源以数据项中的官方链接为准；Grok 使用官网公开的 `@xai-official/grok` 包名及 npm 包元数据，DeepSeek 的全局安装形式根据官方发布包的 `dsh` 入口和 Host 发现约束选择。安装成功不承诺任意新版本与 Adapter 兼容，最终以连接诊断为准。

## 已解决的问题

当前实现主要解决：

- macOS Finder 或 Windows 桌面启动导致 Shell `PATH` 缺失；
- codexhost 与 Harness 安装在不同 Node.js 版本下；
- npm 用户目录、Homebrew 和常见用户二进制目录未进入 `PATH`；
- Windows npm `.cmd` shim 的发现与调用；
- Harness 使用 `#!/usr/bin/env node`，但 GUI 环境找不到 `node`（已接入 PATH 补全的 Adapter）。

## 仍存在的限制

1. **Grok 未补充 Node Runtime PATH。** 可以找到 Grok 入口文件，但 GUI 的精简 `PATH` 仍可能让 Node shebang 启动失败。
2. **任意自定义目录不会自动遍历。** 非常规安装位置应通过对应 `CODEXHOST_*_COMMAND` 显式配置。
3. **Windows 自定义版本管理器根目录没有全部覆盖。** 例如自定义 `NVM_HOME`、`VOLTA_HOME` 仍可能需要显式命令。
4. **发现成功不代表运行时兼容。** 找到安装在 Node 24 下的 Harness 后，仍需保证实际用于启动它的 Node Runtime 满足该 Harness 的版本要求。

## 后续建议

按优先级建议：

1. 将 DeepSeek 的 Windows invocation 接入公共包，同时保留其 loopback Host 生命周期；
2. 为 Grok 子进程环境调用 `withNodeRuntimeOnPath()`；
3. 视需要让 Pi、OMP 复用公共 `commandInvocation()`；
4. 增加 Windows 自定义版本管理器根目录支持；
5. 为诊断界面使用 `harnessCandidates()` 输出完整探测路径和来源。

## 历史分析

本次实现前生成的探索性文档混淆了“Codex Desktop/codexhost 原生安装发现”和“外部 Harness CLI 发现”，且包含与当前代码不一致的结论。它们已移入：

```text
docs/archive/harness-discovery-pre-2df7058/
```

归档内容只用于理解决策过程，不应作为当前行为或运维配置依据。
