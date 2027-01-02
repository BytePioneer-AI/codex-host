# Harness 插件运行时：动态加载与预装发行

> 状态：16 个预装 Harness 和用户目录插件统一动态加载，Host 使用 Cordis 管理插件生命周期，Renderer 按目标 Host 目录展示；**完整周边去专属化及原生验收尚未完成**。本文描述当前代码，不替代[架构与迁移方案](harness-plugin-architecture.md)。

## 当前范围

当前源码启动路径可以加载原先不认识的外部 Harness ID，通过 `codexhost/harness/plugins/list` 返回描述，并通过公共 Harness 检查接口和 `thread/start` 调用该插件。

预装 Adapter 通过同样的 `manifest.json` 和 `createHarnessAdapter` 工厂加载；`adapter-composition.ts` 已删除，Host 源码、包依赖和 TypeScript references 不再直接引用具体 Adapter 包。预装集合仅由发行清单 [`scripts/release/harness-plugins.json`](../../scripts/release/harness-plugins.json) 决定。原生构造参数、预取和 Claude Code 的直接/Broker 选择仍由相应插件负责。

如果插件使用 `ClaudeCodeAdapter` 调用隔离环境里的 Claude CLI，可以传入 `openTranscript({ cwd, sessionId })`，返回该会话的 UTF-8 JSONL 可读流。找不到会话时返回 `null`。读取或传输失败时应抛出异常或使流报错，避免把截断的记录当成完整历史。Adapter 逐行解析并关闭流，复用本地历史的 UUID 去重和消息投影。未提供此选项时，从本机 Claude 配置目录读取主会话历史。

本地会话导入已使用公共 `sessionImport` 契约、Host 映射事务与动态设置页；Claude Code、Pi、Hermes 和 DSH 已提供实际实现。DSH 通过本机托管 Web 接入，只对接 V4；`0.1.7-rc.1` / `0.1.7-rc.2` / `0.2.0-rc.1` / `0.2.0-rc.2` / `0.2.1-rc.1` / `0.2.1-rc.2` / `0.2.1-rc.3` / `0.2.1-rc.4` / `0.2.1-rc.5` / `0.2.2-rc.1` / `0.2.2-rc.2` / `0.2.2-rc.3` / `0.2.2-rc.4` / `0.2.2-rc.5` / `0.3.0-rc.1` / `0.3.0-rc.2` / `0.3.0-rc.3` / `0.3.0-rc.4` / `0.3.0-rc.5` / `0.4.0-rc.1` / `0.4.0-rc.2` 已通过对应验证，低于 `0.1.7-rc.1` 的版本明确拒绝，其他 SemVer 版本可尝试连接，但仍须通过原生协议校验。Legacy 协议与 V0/V3 已移除。完整原生引用只在 Adapter 与 Host 间流转，详见[会话导入](harness-session-import.md)。普通 Agent Picker、Sidebar 和连接设置也读取同一 Host 的插件描述，不再内置外部 Harness 名单或图标。

尚未实现的目标包括：

- 清理 Pi 凭据导入等周边专属逻辑；这些仍不等同于通用插件扩展点。权限/命令文案、安装更新说明和额度展示已由插件元数据驱动，见下文。
- 完成旧协议载体迁移的原生验收。新请求统一写入共享插件载体；旧载体仍只读兼容，不能直接删除其解码器。
- 远程/Broker Session Import 接入、插件拥有的旧数据迁移，以及外部 Thread 与历史 Account/Billing Source 的精确归属。正式缓存额度接口不意味着已经实现历史计费来源绑定。
- 插件独立发布/升级/依赖安装机制，以及 Broker、远程配置和委派周边的完整去专属化。现有 npm/Installer 发行已携带独立插件 Bundle 和应用资源预装目录；Broker 协议和 CLI 入口仍保留现有 Claude Code 语义。
- 原生 Harness、历史版本、协议代际、远程执行及安装产物的完整行为验收。

因此不能据此宣称“公共层已经不认识任何外部 Harness”或“全部原有行为零回归”。

## 目录和显式信任

Host 每个连接使用同一个加载器读取两类根目录：

- **预装目录**：实际执行的 Host Runtime 文件旁的 `plugins/`，不依据当前项目 cwd 猜测。源码构建位于 `packages/host-runtime/dist/plugins/`；发行产物位于 `app/plugins/`。
- **用户目录**：选择顺序为：

1. `CODEXHOST_PLUGIN_DIRECTORY`；必须为绝对路径，否则拒绝该根目录。
2. 设置了 `CODEXHOST_DATA_DIR` 时，使用其解析后的绝对路径下的 `plugins/`。
3. 否则使用 `~/.codexhost/plugins/`。

目录结构为：

```text
plugins/
├── enabled.json
└── sample-agent/
    ├── manifest.json
    ├── dist/
    │   └── plugin.js
    ├── assets/
    │   └── icon.svg
    └── …插件自身实现和可解析的运行依赖
```

`enabled.json` 是本机管理员或用户授予的执行许可，不是发现缓存：

```json
{
  "version": 1,
  "enabled": ["sample-agent"]
}
```

默认启用配置来自每个根目录的 `enabled.json`。发行版生成预装目录的启用文件，作为对随包交付插件的显式信任；用户目录由用户配置。发现但未启用的插件不执行，也不进入目录查询结果。缺少某个根目录或其 `enabled.json` 时不加载该根目录插件；配置无效时拒绝该根目录，不回退到硬编码内置实现。不扫描项目目录，不自动安装或下载依赖，不热替换。

服务端装配的 owner 也可以通过公共 Loader 的 `enabledIds` 提供显式启用集合，替代读取这些根目录的 `enabled.json`；该集合不是浏览器参数，不写回 external 配置。此路径仍复用公共发现、校验、超时、工厂调用和 Registry 关闭机制。

用户可在 Agents / Connections 中停用已获执行许可且 ID 唯一的外部 Session 插件。偏好以 `{ "version": 1, "disabledIds": [...] }` 原子写入 `${CODEXHOST_DATA_DIR}/harness-enablement.json`。用户设置只能否决插件根目录 `enabled.json` 中的执行许可。文件缺失时沿用根目录许可，文件无效时停止加载外部 Session 插件并显示设置错误。只读统计插件仍按根目录许可加载。

启动时，Host 从 Manifest 读取设置页需要的插件信息，并在导入、创建 Adapter、预热或探测前跳过已停用的插件。运行中停用会保存设置、立即从活动目录移除 Adapter 并清除可用性与安装检查缓存。已加载的模块保留到 Host 重启，已启动的工作可继续。重新启用时再次验证执行许可，复用已加载的 Adapter，或按需加载启动时跳过的插件。Host 在活动目录变化后通知客户端刷新。共享 Host 的 Session 所有者处理写入，Web 的无认证与安全模式仅提供读取。

执行目录变更后，Host 清理旧的检查缓存并广播带 `directoryChanged: true` 的 `codexhost/harness/inspection/changed` 通知及 Client Channel 事件。客户端据此重新读取 `codexhost/harness/plugins/list`。设置接口与现有执行目录的请求和结果独立。

Desktop、Web 和在线 Console 的 Connections 页面合并这两个目录。已禁用的 Harness 置灰排在列表底部，显示 Manifest 中的名称和图标，并退出分组拖拽。禁用时停止可用性与版本检查，隐藏安装、更新和启动操作。可写 Host 在右侧 Inspector 正文内提供单个启用/禁用开关。已加载的 Harness 停用后显示重启释放提示，只读 Host 与无效设置显示相应提示。插件根目录的 `enabled.json` 执行许可独立保存。

启用许可与运行时所有权是两个条件。公共 Manifest、配置和通用描述可以使用 `codex` ID；Desktop / CH Host 加载器和 Registry 只使用 `external` 范围，在模块导入、工厂和预取之前排除 `codex`。`onlyIds`、`enabled.json` 或显式启用集合都不能扩大这个范围，也没有第二个执行范围。范围由服务端装配决定，不由浏览器请求或插件自行声明。

Desktop / CH 的公开插件目录、外部 Harness 路由、Broker 和会话导入仍拒绝 `codex`。GUI 原生 Codex 不注册成 external Thread，也不通过这个执行插件创建、恢复或操作会话；是否共用进程不改变这些边界。

用户目录不是覆盖层；两个根目录出现相同 ID 时，两份候选都拒绝加载。用户 `enabled.json` 也不用于修改预装根目录的启用集合。

**启用的插件是可信本机代码，不是沙箱代码。** 工厂在 Host 进程内运行，具有该进程的权限，并能读取传入的环境变量，包括其中可能存在的凭据。路径和元数据校验不能防止可信插件主动导入其他文件、访问网络、调用 `process.exit` 或阻塞事件循环；也不提供对本地恶意并发文件替换的隔离保证。

## Manifest 与工厂

最小完整描述示例：

```json
{
  "manifestVersion": 1,
  "id": "sample-agent",
  "name": "Sample Agent",
  "version": "1.0.0",
  "adapterApiVersion": 1,
  "entry": "dist/plugin.js",
  "icon": "assets/icon.svg",
  "links": {
    "documentation": "https://example.com/docs",
    "installation": "https://example.com/install"
  }
}
```

- ID 为最长 128 字符的小写可移植标识；通用安装身份允许 `codex`，外部 Harness 身份仍将其保留给 GUI 官方路径。
- `manifestVersion` 当前为 `1`；`adapterApiVersion` 与 Host 的整数 API 版本精确匹配。尚未采用版本范围协商。
- `entry` 是插件内的 `.js` 或 `.mjs` ESM 文件；`.js` 需要按 Node.js ESM 规则声明所属包。Manifest 不负责安装依赖。
- 资源只能是插件内部相对路径；拒绝目录遍历和解析后逃出根目录的符号链接。
- `links.website/documentation/installation` 只接受不带用户凭据的 HTTPS 地址。
- `installation` 提供展示用命令、下载链接和前后提示；`notice` 提供插件兼容性说明。文本以 `en` 为必需回退、`zh-CN` 为可选翻译。Renderer 仅展示/复制这些数据，绝不从元数据执行命令，自动安装仍走 Adapter 的公共原生能力。
- 能力继续由 `HarnessAdapter.inspect()`、Session 能力和公共可选接口提供，不在 Manifest 复制第二份运行时能力真相。
- `codexhost/harness/inspect` 可带 `purpose: "availability"`，表示调用方只使用状态和错误。Renderer 启动时对所有已注册 Harness 的后台可用性检测使用该标记；用户选中 Harness 后加载 Model 目录仍做完整 inspection。Adapter 可据此不启动原生 Session 回答，避免用户未选用的 Harness 执行 Session 启动副作用；这种结果可以缺少原生默认 Model 和 Thinking 选项，不得写入完整 inspection 的缓存。未处理该标记的 Adapter 照常做完整 inspection。旧版 Host 按未知参数以 -32602 拒绝时，Renderer 去掉该标记重试一次。目前 OMP 用 `omp models --json` 回答（不创建 Session，因此不触发 OMP 的 Provider 连接预热）；命令不可用、输出无法识别或列表为空时回到 Session inspection，由原生启动报告原因。
- 命令目录由可选的静态 `HarnessAdapter.commandCatalog` 声明，通过 `codexhost/harness/commands/inspect` 查询；读取目录不检查原生运行时、不连接原生服务、不创建或恢复 Session。未声明时返回空目录，不通过启动会话回退发现。执行仍走 `session.commands`。
- Host 按 Harness 缓存无工作目录限制的可用性检查结果，启动后可先响应 12 小时内的磁盘记录，再在后台以 Adapter `refresh` 复查（绕过 Adapter 自身缓存）；超过 12 小时的过期记录同样以 `refresh` 重新检查。探测结果在当前进程中可直接复用 5 秒。磁盘只保留就绪结果和不可重试的失败。Adapter 返回可重试的失败时，Host 移除原有磁盘记录，该失败仅在 5 秒内从内存返回；后台复查抛错时移除缓存条目。显式刷新和交互式凭据访问等待实时结果，并取代同一 Harness 的旧探测对缓存的更新权；只有最新探测可写入缓存。带工作目录的检查不缓存，但同样合并在途探测并受并发和超时约束。
- 缓存实例同时是探测的所有者，同一进程内的所有 Host 连接共用：同一 Harness 与工作目录的在途探测只运行一次，缓存答案改变或被移除时向每个连接发送 `codexhost/harness/inspection/changed`（客户端通道与 Desktop JSON-RPC 通知各一条）。比较时忽略失败结果的耗时、stderr 等易变诊断。
- 进程内同时运行最多 4 个可用性探测。Host 默认使用 15 秒，缓存实例可显式设置探测上限。Adapter 声明 `availabilityTimeoutMs` 时使用声明值，若实例也设置了上限则取两者中较短的值。broker 请求同样默认等待 15 秒，插件可为 availability inspection 单独声明请求预算，代理向 Host 声明的预算包含额外的连接时间。预算从探测取得并发名额后开始计算，排队时间不计入。超出预算时调用方得到可重试的 `timeout`，探测随即归还名额但继续运行；之后重复的请求沿用同一次探测的预算；探测结束后其结果仍按上述规则写入缓存，并且无论答案是否改变都通知客户端重新读取。
- 冷外部 Thread 的被动 `codexhost/thread/inspect` 最多等待 400 毫秒获取 Harness 历史能力。超时先返回保守的历史能力，后台获取到能力后通知客户端重新读取。Desktop 与 Web 的 Fork、Web 的编辑最后一条消息等需要确定能力的调用带 `awaitHistoryCapabilities: true`，等待实际查询结果而不使用保守回退；仅当旧版 Host 以 -32602 拒绝该参数时去掉参数重试一次，其他错误照常返回。

入口导出 [`HarnessPluginModule`](../../packages/harness-adapter/src/plugin.ts) 定义的工厂，不通过模块全局副作用注册：

```ts
import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";
import { SampleAdapter } from "./adapter.js";

export function createHarnessAdapter(context: HarnessPluginContext) {
  return new SampleAdapter({ environment: { ...context.environment } });
}
```

这里的 `SampleAdapter` 代表插件自行实现的 [`HarnessAdapter`](../../packages/harness-adapter/src/text-session.ts)，不是仓库提供的类。返回对象的 `harnessId` 必须与 Manifest 一致；工厂可异步返回，每个 Host 连接分别创建实例。Node.js 仍缓存模块，模块级可变状态不会自动按连接隔离。Claude Code 获取用户 Shell 环境使用异步子进程，保留 3 秒超时，避免同步等待阻塞 Host 事件循环。

插件可以额外导出可选的 `warmup(adapter): Promise<void>`。Host 调用它进行尽力而为的后台预取，不等待其完成后才服务请求；失败只记录稳定诊断码。当前 Claude Code 和 Antigravity 使用这个入口，其他插件无需为统一形式添加空实现。预取创建的原生资源也由 Adapter 的幂等关闭负责。专用运行时可以请求不预取的冷实例。

Context 包含环境变量快照、平台、是否为受管远程 Host，以及可选 Broker 描述符路径和本地页面服务。目录加载时环境快照被冻结；它不是凭据过滤器。`openLocalUrl` 经过 Native Launcher 的 loopback URL 校验，在系统浏览器打开页面。`openLocalPage` 通过既有认证 Controller 连接打开 Codex 内置浏览器的后台页面，返回 `show/close` 句柄；插件按请求持有并关闭它，连接断开也会释放所属页。该页面接口仅接受带显式端口的 `http://127.0.0.1/` 根地址，不向聊天页注入第三方脚本；需要当前可见的本地任务及可用的内置浏览器。受管远程 Host 不提供这两项本机服务。

## 仅提供统计能力的插件

不控制原生会话的插件可以在 Manifest 声明 `"kind": "usage"`，导出 `createUsageStatisticsAdapter(context)`，返回公共 `HarnessUsageStatisticsAdapter`：`harnessId`、`usageStatistics`、`close()`。没有 `inspect/open`，也不运行会话插件的 `warmup`。未声明 `kind` 的既有插件继续使用 `createHarnessAdapter`，无需迁移。

这类插件复用同一可信目录、显式启用、身份校验、加载超时、失败隔离和关闭流程；目录描述保留 `kind: "usage"`。Registry 将其与可创建 Session 的 Adapter 分开，Host 把统计能力接入公共全局统计，可选的 `sessionUsage` 能力接入会话浮窗，不将它加入聊天、模型选择、会话导入或委派路由。加载失败通过统计失败信息报告，不伪造空结果或 Session 方法。

预装的 `codex-usage`（显示名 Codex）是这种插件，实现在 `packages/adapters/codex-usage`。官方 `codex` 身份属于 Web 与 Desktop 共用的原生路径，不是执行插件。统计插件只读 rollout，并观察现有官方连接的会话用量与轮次通知，不改变 Codex 的聊天、分叉和恢复操作，也不读取账户配额。统计插件可以脱离 Desktop 加载，私有解析与公共 Host 汇总分离，详见[全局用量统计](../product/usage-statistics.md)。

### 接入外部用量快照

[仅统计插件示例](../examples/usage-snapshot/manifest.json)从同目录的[合成快照](../examples/usage-snapshot/usage.json)读取请求用量。复制示例目录到用户插件目录，在 `enabled.json` 中启用 `snapshot-usage-example`，再在全局用量页选择「全部」时间范围即可查看样例。接入真实来源时，在来源侧导出用量所需的字段，省略对话正文、项目路径和账号配置。[示例入口](../examples/usage-snapshot/plugin.mjs)也只向 Host 返回用量字段。

`listSources(signal)` 为每份快照提供稳定的来源 ID 和随内容变化的指纹，示例用文件元数据生成指纹。`readSource(id, signal)` 返回该来源的请求记录。记录 ID 在重复导出时保持一致，输入 Token 总数包含普通输入、缓存读取和缓存写入。指纹列出后发生变化时可抛出带 `HARNESS_USAGE_SOURCE_CHANGED` 错误码的异常，由 Host 重新列出来源。数据暂时不可读时抛出错误，空来源列表表示来源已移除。

### 可选的独立会话用量

普通 Adapter 和仅统计 Adapter 均可声明 `sessionUsage?: HarnessSessionUsageCapability`，不要求实现 `inspect/open/execute` 或创建假的 Session。类型从 `@codexhost/harness-adapter/plugin` 导出：

- `observe(message)`：同步、无 I/O 地观察现有原生连接，忽略不认识的消息；插件解析私有协议，返回归一化的 Session ID、用量快照或轮次 started/output/completed 事实。目前 Host 在官方连接输出上提供此入口，不是任意原生连接的自动发现机制。
- `read(sessionId, signal)`：返回替换式的完整请求历史、完整性标志及可选原生快照；无所属数据返回 `null`，不稳定或失败的读取拒绝。不能启动进程或写原生存储。返回的历史请求复用 `HostUsageRequest`，费用及缓存率由公共 `UsageMeter` 计算。
- `requestOptions?({ method, params, initializeParams })`：可选的原生通知订阅参数补丁，仅用于遥测/通知选择，不得改变命令、模型或用户输入。Host 保留 method、ID 及其他参数；初始化订阅协商等待仅统计插件加载阶段完成（含既有加载失败/超时隔离），不等待随后加载的聊天插件；之后的命令不等待插件。插件缺失、未加载、返回 null 或抛错时原样透传。初始化成功后的有效原生参数（含补丁）作为后续协商依据，公共层不解析 Harness 私有开关。`reset?()` 用于重新初始化连接时丢弃插件的实时计时边界。
- `shouldForwardNotification?(message)`：同步决定是否向原生客户端转发通知，只用于保持客户端原本的订阅意图。插件额外订阅的内部遥测可以返回 false，仍供 `observe` 计量；原本已订阅的通知继续转发。Host 仅对无 ID 的通知调用，不拦截 RPC 请求/响应；能力缺失或抛错时默认转发。
- 观测结果可以提供独立的 `requestTiming`（Turn/请求身份、输出 Token、起止毫秒）或 `timingUnavailable`。Host 复用统一计量器累计速度，不把这些观测重复计入费用历史；缺失/含混区间会停止本轮速度更新，但保留该会话最近有效的显示值，直到新的有效测量覆盖。原生帧进入 Host 时的观测时间传给插件，不使用插件异步加载完成的时刻计速。
- Host 按原生 Session ID 合并并发读取；同一 Session 的事实由同一个能力实例提供。实时快照优先于历史快照；跨越新用量通知的旧读取不得宣称历史完整。失败时隐藏旧总费用，不影响原生帧或已有实时 Token。TTFT 由 Host 用接收时刻计量，更新走现有会话用量通知。
- 关闭会取消读取并丢弃迟到结果。未实现能力的既有插件无需修改；外部 `HarnessSession` 的原有用量事件路径不迁移。插件加载器校验可选能力的方法形状；此接口仍是可信进程内契约，不是安全沙箱。

Codex 的会话用量解析已从公共协议层迁入 `codex-usage`，账户配额解析仍属于既有官方账户通路。具体指标和当前限制见[会话用量计量](../product/usage-metering.md#官方-codex-会话)。

插件 Bundle 保留 `/*! ... */` 等第三方许可注释。

## 自定义启动路径设置

连接设置页的本地 Host 右侧详情卡片为声明 `launchCommand` 的插件提供路径输入、保存和清除操作；不对远程/Broker 提供此入口。Manifest 可声明 `launchCommand: true`，该标记同时进入公开插件描述；Host 不维护具体 Harness 的命令变量名单。

`codexhost/harness/launch-settings/get` 接受 `{ harnessId }`，`codexhost/harness/launch-settings/set` 接受 `{ harnessId, path }`；`path: null` 清除设置。返回 `{ path, restartRequired }`。只允许已加载目录中声明该设置的本地插件。保存时校验绝对路径及安装目录存在性，兼容已保存的文件入口，不执行文件，不把保存成功等同于原生协议或认证可用。路径不包含命令行参数或包裹引号。

配置按插件保存到 `${CODEXHOST_DATA_DIR}/harness-launch-settings/<id>.json`，未设置数据目录时使用 `~/.codexhost`；采用临时文件加原子替换，不写 Renderer localStorage，不改进程全局环境。下次 Host 构造插件时，经公共 `HarnessPluginContext.launchCommand` 传给声明支持的工厂。WorkBuddy 工厂将其映射到所选发行自己的启动配置（`CODEXHOST_WORKBUDDY_COMMAND` / `CODEXHOST_WORKBUDDYCN_COMMAND`），优先于继承的命令环境变量；清除设置后恢复环境变量或自动发现。

设置文件无法读取（非 JSON、不是字符串或不是绝对路径）时，读取错误包含文件路径；Host 不回退到自动发现，而以 `launchSettingsUnreadable` 诊断将该插件标为不可用。保存或清除设置不读取旧文件，直接替换或删除它，因此损坏的文件可在连接设置页或控制台中修复，重启 codexhost 后生效。读取失败不会被永久缓存。

**修改需要重启 codexhost。** 已创建的 Adapter 与 Session 不热替换；`restartRequired` 比较当前持久化值与此 Host 构造时的值。仅刷新连接状态不会应用新路径。设置页填写应用安装目录，例如 `D:\program\WorkBuddy`，不要求用户定位 `.exe` 或脚本。WorkBuddy Adapter 定位 `WorkBuddy.exe` / `WorkBuddy AI.exe` / `WorkBuddyAI.exe` 及同目录内置脚本。目录布局不完整或属于另一发行时检查失败，不借用其他安装的文件，也不回退到 PATH 或默认安装。底层保留原有文件入口覆盖兼容能力。注册表自动发现不在本功能范围内。

## Harness CLI 版本与更新

设置 → 连接，在已安装 Harness 的右侧详情展示「Harness CLI 版本」、当前版本、最新版本与更新按钮。进入连接页或切换 Host 时，自动检查当前 Host 列表中已安装且不在安装、检测中的 Harness，无须先选择详情；诊断完成后符合条件的 Harness 也会自动检查。有新版本时，列表操作区显示灰色「有更新」小字，悬停展示当前与最新版本；支持自动更新时在小字右侧提供更新按钮，点击后才调用该 Host 的原生更新能力，更新期间禁用重复操作。仅支持手动更新的安装保留「有更新」小字及详情中的原安装方式提示。不提供手动检查更新按钮；后台诊断刷新和切换列表不会丢弃该页按 Host/Harness 保存的检查结果或重复启动更新。重新打开连接页后再次自动检查。所选 Harness 的详情卡片标题旁提供官网外链图标，列表行及详情正文不重复提供通用官网或安装说明链接。未安装且有自动安装入口时显示下载图标；点击显式发起 CLI 安装，点击行本身查看手动安装命令、复制按钮、接入提示和「重新检测」，正文不提供额外的通用安装指南跳转入口。WorkBuddy 在详情正文提供一个「下载」按钮，跳转官网首页，并提示下载安装桌面应用，不提供分系统的安装指南链接。未支持版本管理能力的插件、旧 Host 和 Broker 路径显示不可用，不回退更新本机的另一份安装。

Host 切换栏右侧提供「全部更新（数量）」，仅统计当前 Host 中检查结果已确认有新版本且支持自动更新的 Harness，包含「更多」分组；不安装缺失的 CLI，不纳入仅支持手动更新的安装。点击时固定本批次的 Host 与条目，同时调用各条目的同一更新入口，不设置并发上限，显示已完成数/总数，每项独立结算，失败不影响其他更新。单项与批量请求复用同一条目的进行中任务；存在单项更新时仍可启动批量更新。批量操作期间禁用该 Host 的重复批量操作，完成后按 Host 显示成功/失败数量，具体失败信息保留在各条目详情。切换 Host 不改变已开始批次的目标；关闭连接页停止页面反馈，Host 已接受的更新继续运行。

Desktop 的检查、更新与安装通过 `codexhost/harness/installation/start` 提交 `{ harnessId, action }`，立即取得 `{ taskId, status }`；再以 `codexhost/harness/installation/status` 和 `{ taskId }` 读取 `running`、`succeeded`（含版本结果）或 `failed`（含脱敏错误）的任务状态。任务由目标 Host 持有，同一 Harness/action 的进行中提交复用任务，不设置跨 Harness 并发上限，完成结果保留 15 分钟。Renderer 每 500ms 读取一次状态，提交与状态请求采用 background 优先级及 15 秒传输超时；原生安装器的完整运行时间不占用 Desktop 的在途请求名额，给配置读取和消息提交保留通路。任务继续运行不依赖设置页保持打开。原 `codexhost/harness/installation` 保留给旧客户端及控制台；新版 Desktop 不向缺少任务接口的旧 Host 回退到长请求，需先升级目标 Host。

可选 `HarnessAdapter.installation(action)` 接受 `check` / `update`，由所属 Adapter 决定版本来源、安装渠道和原生更新命令。公共 `codexhost/harness/installation` 只接受 `{ harnessId, action }`，返回 `{ currentVersion, latestVersion, updateAvailable, canUpdate, message?, messageCode?, notice?, latestVersionKind?, manualUpdateUrl?, versionKind? }`。`message` 保留为 Adapter 诊断文本，不在界面原样拼接；专属更新限制与渠道说明由插件通过 `notice: { en, "zh-CN"?, ... }` 提供，Renderer 按当前语言选择，缺少翻译回退到英文。`messageCode` 仅保留通用 `original-installer` 的旧客户端文案路径，不再维护 Harness 专属提示码翻译表。`latestVersionKind` 可标识 `unknown` / `tracking-branch`，避免将非版本状态当成英文版本号展示；真实版本号及提交标识保持原样。旧插件的 `Unknown` / `Tracking branch (new commits)` 仍按当前语言展示，缺少或无法识别提示码时仅显示通用本地化说明，不展示未翻译的诊断文本。Renderer 按连接页选中的 Host 发送请求，Host 等待插件加载后通过公共能力路由；不接受命令、路径、包名或下载地址，不直接依赖具体 Adapter。非法请求返回 `-32602`；单插件未支持返回 `-32078`，不使用会让浏览器缓存整个方法缺失的 `-32601`。原生失败及非法结果统一返回脱敏错误。

`versionKind` 默认为 CLI，设为 `application` 时详情页标题为「应用版本」。插件可通过 `manualUpdateUrl` 提供有新版本时的官方安装包链接，限定为不含凭据的 HTTPS URL。详情页将自动更新按钮替换为「下载更新」，只打开下载，不提交更新任务或报告安装成功；`canUpdate: false` 的条目仍不参与「全部更新」。WorkBuddy 使用此入口查询桌面应用版本和官方安装包，内置 CLI 随应用更新，详见 [WorkBuddy 应用版本与手动更新](../harnesses/workbuddy/workbuddy-harness-integration.md#应用版本与手动更新)。

DSH 的 npx 更新只在显式点击更新时执行 `npx --yes --prefer-online @deepseek-ai/dsh --version`，保留与普通离线启动相同的无版本包规格及 Host 环境（包括 npm 缓存配置），避免 `@latest` 或固定版本规格创建另一份缓存。先确认在线命令返回目标版本，再用原来的 `--offline --no-install @deepseek-ai/dsh --version` 回读，任一步失败或版本不匹配均不报告成功。版本查询失败不执行更新；普通诊断和启动仍保持离线，不改变现有会话或自动重启已运行的 Web 进程。npm 原生管理缓存，不直接编辑缓存目录，也不新增 Host 持久状态。

### 首次安装

RPC 的 `action: "install"` 调用可选 `HarnessAdapter.install()`，不会把 `install` 传给旧插件的 `installation()`。Host 先刷新检查，只有 `notInstalled` 才安装，避免把未登录或不可用误认为未安装；安装后通过 `installation("check")` 回读 CLI 版本。安装失败或版本无法确认都不报告成功，原生异常脱敏后显示在右侧详情。

- DeepSeek Harness（`@deepseek-ai/dsh@latest`，安装时跟随 npm `latest` 标签；不代表该版本已验证兼容，连接仍须通过原生协议校验）、OpenCode、Grok、CodeBuddy 使用官方 npm 包；需要已有 Node.js/npm；npm 在 PATH 未命中时继续搜索版本管理器与标准安装位置，适配 Desktop 的精简 GUI 环境。Grok 保留 npm 安装脚本允许项。
- Pi、Claude Code、OMP、Antigravity、Kiro CLI、Cursor CLI、Hermes、Qoder 两版和 Kimi Code 使用各自 Adapter 固定的官方 HTTPS 安装脚本，按 Host OS 选择 Shell/PowerShell。脚本下载到临时目录，执行后清理；安装命令最多 10 分钟，不自动提权，不自动安装系统依赖，安装器不能依赖交互输入。
- WorkBuddy 仍引导安装桌面应用。旧插件、旧 Host 和未转发能力的 Broker 返回不支持，不回退到本机安装。
- Host 按 Adapter 合并并发安装，安装期间的检查/更新等待同一结果。Renderer 按连接及 Host/Harness 保存安装状态：列表中显示安装中、检测中或错误，安装时禁用下载按钮，错误保留在右侧并允许重试。切换行、Host 或关闭再打开设置不会取消操作；Host/连接进程重启后不恢复任务。
- 成功和失败后均只重新诊断所选 Host：先等待该 Host 已有诊断结束，再发起安装完成后的新诊断，不能复用安装前的结果；普通后台刷新仍合并并发请求。CLI 安装完成不意味着登录、Provider 配置或所有 Adapter 能力可用。检测结果才决定最终连接状态：即使版本回读失败，只要同一 Host/Harness 的本次重新诊断确认 `ready`，就清除安装失败覆盖状态；其他 Host 的状态或刷新失败后的旧快照不能清除错误。版本回读还可能依赖更新源网络；版本检查失败时应先重新诊断，不盲目重装。

安装路径来自仓库维护的官方指引，并非所有系统/架构已通过真实安装验收。前置依赖、网络、官方安装器交互和平台支持仍影响结果；模拟测试不代表真实安装成功。

当前检查与更新支持：

| Harness | 检查与更新 |
| --- | --- |
| Pi | `--version` 和 `pi.dev/api/latest-version`；执行原生 `pi update`。 |
| Cursor CLI | 原生 `about --format json` / `update`，保留 Windows bundled Node 入口；macOS 受管远程 Broker 尚不转发该能力。 |
| Copilot | 原生 `--version`；仅识别的 npm 全局安装通过原 prefix 检查并显式更新，其他安装使用原包管理器；不自动下载 SDK runtime。 |
| Qoder 海外版 / 中国版 | 原生 `--version`、`update --check` / `update`；两版分别解析自己的安装入口，中国版先确认 CLI 支持 `--check`，旧版只显示已安装版本及手动更新说明。 |
| Grok | 原生 `update --check --json` / `update`；npm 安装保留原生更新路径及所需安装脚本允许项。 |
| Kimi Code | 原生 `--version` 和区域 CDN 最新版本；仅识别的全局 npm 安装或带手动更新能力的原生二进制允许更新，其他安装使用原安装方式。 |
| Antigravity CLI | 原生 `--version` 与按 OS/CPU 的官方更新清单；执行 `agy update`。Host 在 Windows 和 macOS 上为自身启动的 CLI 进程默认设置 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，更新仍通过显式 `agy update` 执行；安装器和用户已有设置不变。 |
| OMP | 原生 `update --check` / `update`，保留配置的 stable/canary 渠道；校验原生更新器在 PATH 中选择的目标与所选安装一致，Nix 和目标不一致的自定义入口保留手动更新。 |
| OpenCode | `--version`；npm 安装查询原包版本并更新其准确 prefix，标准 `~/.opencode/bin/opencode` 原生安装查询官方 GitHub Release 并执行 `upgrade <version> --method curl`。其他包管理器、自定义安装和 Windows 原生安装只检查，不进入交互式安装回退。 |
| Claude Code | `--version` 和官方 stable/latest 版本源；读取用户及本机文件型受管设置，使用原生 `claude update` 保留策略执行。识别的全局 npm 安装固定 npm prefix，标准原生 launcher 允许更新；版本限制、其他安装渠道及 macOS 受管远程 Broker 保留手动更新。 |
| CodeBuddy | `--version`；识别的 npm 安装查询 `@tencent-ai/codebuddy-code`，只有全局安装允许在原 prefix 更新。原生安装只显示已安装版本，最新版本和更新交给原安装器；macOS 受管远程 Broker 尚不转发该能力。 |
| Doubao | 原生 `--version`；识别的 npm 安装查询 `@bytedance/doubao-cli`，只有全局安装允许在原 prefix 更新，并允许其下载原生运行时的安装脚本。其他安装只显示已安装版本，提示使用 `doubao update` 或原包管理器。 |
| Command Code | 原生 `--version`；识别的全局 npm 安装查询 `command-code` 并更新原 prefix。其他安装只显示已安装版本，提示使用 `command-code update` 或原包管理器。 |
| Kiro CLI | 原生 `--version`、`update --check` / `update`；可写独立安装支持直接更新并回读版本，包管理器或只读路径回退手动更新指引，检查失败返回 `latestVersionKind: "unknown"`。 |
| DeepSeek Harness | 原生 `--version`，独立查询 npm `@deepseek-ai/dsh` 的 `latest`，不受安装渠道限制。识别的全局安装更新原 prefix；npx 安装下载明确的版本，验证离线启动后才保存该版本供后续进程使用。复用常驻进程的新会话可能继续使用旧版本，直到该进程重建。Python wheel、桌面载体及项目安装仍使用原安装方式更新，不创建或更新另一份全局安装。 |
| Hermes | 原生 `--version`、`update --plan`、`update --check`；使用原生渠道判定和提交标识而非普通 SemVer 比较。仅可原地更新且能报告提交标识、支持非交互与 Gateway 重启延后的干净 Git 安装执行 `update --yes --no-gateway-restart`；桌面包、Docker、Nix 等仍由原生安装所有者更新。 |

检查不发起 Model Turn、不安装任何内容。只有用户明确点击更新才调用原生安装器；并发更新合并为一次，检查不与更新后版本回读竞争，安装后版本未改变不报告成功。普通命令有 30 秒超时，更新命令最多 5 分钟，最新版本网络读取有 15 秒超时；失败后可重新打开连接页触发自动检查。更新的是 Harness CLI，不是 Host 插件或 codexhost 自身，不降级较新安装，不主动重启已有 Session。关闭设置只停止页面更新，不取消已接受的原生更新；现有进程的升级行为遵循 Harness 本身。

需确认的更新以 `confirmedVersion` 提交用户选择的确切版本。若执行前的预检要求确认新目标，Host 返回 `confirmationRequired` 和最新目标版本，不运行安装器；设置页立即重新确认，批量更新在用户跳过时计为跳过而非失败。

无法安全检查最新版本的安装返回 `latestVersion: "Unknown"` 和手动更新说明，而非假称与已安装版本一致；Connections 详情显示 Adapter 的说明，不将这种安装标为「已是最新」。npm 识别包含确实指向对应包入口的 Windows shim；版本比较区分预发布标识并忽略 build metadata，避免预发布间更新被漏判或发生降级。

跨包路由、Adapter 的命令映射、安装渠道限制、并发与失败、连接详情的 Host 隔离及页面生命周期有聚焦测试。模拟测试不代表所有安装渠道、平台或真实升级已经通过验收。

## Cordis 生命周期与配置恢复

`host-runtime` 内的 `HostPluginRuntime` 使用精确版本 `@deepseek-ai/cordis@4.0.4`，只负责挂载与作用域释放，不拥有 Harness 业务协议。`HarnessPluginRegistry` 将既有工厂返回的 Adapter 注册为 Cordis effect；卸载 effect 时移除目录项并关闭 Adapter。插件作者仍实现公共 `HarnessAdapter / HarnessSession`，无需依赖 Cordis 或继承 Host 类。

每个 Host 连接有独立 Registry/Runtime；没有进程单例，也不将将来的进程级服务重复实例化到每个连接。只有 Harness 桥接层在本次接入；通知、诊断等插件尚未迁移。Host 先排空请求并关闭 Session/输出消费，再释放插件作用域。关闭幂等，失败收集为 Registry 清理错误。发现、显式信任、超时、迟到资源清理仍由加载器负责，Cordis 不是安全沙箱或包管理器。安装和升级需要重启，不热替换活动 Session。

恢复时，Host 将旧映射解码为 Model、Thinking、Permission Mode 提示并传给 `open({ kind: "resume" })`。Adapter 决定恢复提示还是保留权威原生配置；Host 不再按 Harness ID 补发配置命令。OMP、DSH 在各自 Adapter 内恢复权限；OpenCode 保留原生确认的权限状态。成功读到原生配置后，Host 用共享载体保存确认值，旧映射仍可读取。

Antigravity 普通恢复只保留持久身份，查看历史通过独立原生 `session/load` 连接完成，不预先启动可写 `session/resume`。首次发送或修改配置时再恢复可写连接，并应用保存的配置提示；只读连接的配置不作为可写 Session 的确认状态返回，避免覆盖这些提示。只读进程按命令、权限与账号环境边界在 Adapter 内串行复用：每次重放后等待原生 `session/close` 确认即释放给后续读取，异常进程立即退役重建，Adapter 关闭时统一回收，不与可写连接混用，也不建立本地历史镜像。活动 Turn 的历史读取仍与写连接隔离，历史用量回放保持可用。Fork/回滚派生的 Session 在交付前确认目标目录与配置的可写恢复。

Mapping Store 允许 Thread 主记录及独立元数据文件出现未知的顶层字段：当前版本不使用它们，更新文件时原样保留，不因新增字段隔离会话。已知字段的类型、必填要求及身份和映射约束仍照常校验；已知元数据字段的清除不影响同文件中的未知字段。

启动时，Mapping Store 在持有存储锁的情况下分批读取 Thread、元数据与委派记录，同时最多执行 8 个读取。恢复、隔离和索引更新仍按目录枚举顺序执行。发生读取错误时，当前批次的读取结束后才会进入失败清理并释放锁。

主记录和备份均无法恢复时，Mapping Store 先将独立元数据原样复制到 `quarantine/<id>.json.<时间戳>.invalid.metadata`，再将主记录移到同名的 `.invalid` 文件，不覆盖已有隔离文件。任一步失败只跳过该 Thread，保留源记录及元数据供后续启动重试，并将其元数据排除在孤儿清理之外；健康 Thread 仍可访问。成功隔离后才尽力清理源元数据，清理失败会在后续启动重试。隔离文件用于人工恢复，不会自动重新导入；Harness 原生会话不受此流程删除。

Mapping Store 使用 `store.lock` 限制同一目录只有一个写入实例。Windows 发生锁冲突时，通过本机 CIM `Win32_Process` 查询进程路径和创建时间；创建时间显式转换为 UTC ISO 字符串，查询最多等待 5 秒。即使系统进程路径不可读，只要创建时间与锁中记录相差超过既有的 5 秒容差，也能识别 PID 复用并回收旧锁，不结束占用该 PID 的进程。查询失败、超时或身份信息不足时仍保留锁并报 `STORE_LOCKED`；旧锁缺少进程创建时间时，不以锁文件的创建时间代替进程身份。

Windows Shim 在启动本地 Host Runtime 前也会检查旧租约和 `store.lock` 的 PID。进程查询被拒绝时，只有 Toolhelp 快照明确显示映像名或已知父 PID 不符，才将该 PID 视为复用，不向它发送终止信号。若快照不可用或身份仍可能匹配，Shim 重试后报错，不接管该租约。终止进程仍要求校验已记录的启动时间。

锁记录先写入同目录临时文件并关闭，再通过硬链接原子发布到 `store.lock`，避免其他实例把尚未写完的记录当成失效锁。回收失效锁时，竞争者创建硬链接快照，只在内容与已检查记录一致、链接数为 2、当前路径仍指向同一 inode 时删除旧锁，并保留快照直到删除完成；并发竞争失败报 `STORE_LOCKED`。发布文件和快照带有进程身份，后续竞争者可清除已退出进程的残留链接。存储目录所在文件系统必须支持硬链接；不支持时获取锁失败。

## 加载与关闭行为

加载器先校验所有可发现的 Manifest，再导入已启用模块：

- 跨目录的重复 ID 一律拒绝，不按扫描顺序或启用优先级取胜；与显式注入的测试 Adapter 冲突时也拒绝目录候选。
- 不匹配的 API 版本不执行入口，但保留 unavailable Adapter 和公开描述。
- 单插件导入、工厂或资源错误转为 unavailable，不妨碍其他正常插件加载。
- 诊断仅包含稳定错误码和公开 ID，不透传插件抛出的路径、环境值或异常正文。
- Manifest 最大 32 KiB，图标最大 128 KiB，总候选插件最多 128；加载器 API 最多接受 8 个根目录，当前启动组合使用预装和用户两个根目录。
- 最多 4 个加载 worker；每个插件的异步导入和工厂有独立的默认 10 秒超时，后加载的插件不会分到前一个插件剩下的时间。文件系统发现、同步代码和关闭操作不保证可被超时中断。
- 插件模块导入在同步求值，worker 之间逐个执行导入，每次导入前先让出一次事件循环，使后台加载期间最长停顿限于单个插件，Host 端点仍能响应健康检查；工厂与预取仍并发。超时计时在取得导入槽位并让出一次事件循环之后才启动，排队时间不计入该插件的 10 秒预算；超时或取消会幂等释放槽位，使挂起的顶层 `await` 不会阻塞后续插件。超时/取消后迟到的 `import()` 不调用工厂，迟到的工厂实例由原尝试关闭一次；排队中被取消的插件不再执行模块。同一 Host 连接的批量加载可共享外部传入的串行导入槽位。客户端健康检查的 5 秒上限与事件通道连接期限一致：已停止的 Host 会立即拒绝连接，上限只约束仍在启动的繁忙 Host。
- `loadTimeout` 占位 Adapter 标记为 `retryable: true`，其他加载失败仍为不可重试；超时插件需重启 Host 重新加载。连接级 `loadTimeout` 占位在 `purpose: "availability"` 检查时绕过共享可用性缓存，避免污染其他连接；可用性缓存不会读写 `loadTimeout` 条目，并会淘汰 0.65.0 旧版落盘的此类缓存项。
- Host 先初始化官方 app-server，再后台整体加载已启用插件。涉及外部 Harness 的查询、创建、恢复及委派等待同一批加载完成，不采用按需加载或按 Harness 独立等待，原有同步 Adapter 注册表保持不变。
- Desktop 请求在读取循环之外派发，同 Thread 的请求路由和 Session 打开按接收顺序执行；不同 Thread 及无 Thread 的请求独立处理。命令列表、创建或恢复等待插件时，不阻塞后续官方请求。官方初始化仍在读取循环内完成；运行中 Turn、命令及中断维持原有异步处理方式，不把整个 Turn 串行排队。
- 关闭或 Desktop 输入 EOF 时先取消插件加载，再等待已接收的路由和 Session 打开任务完成，最后取 Session 快照并关闭资源，避免遗漏迟到的 Session。取消后迟到的 Adapter 仍会关闭；未加载或不可用的外部 Harness 不回退到官方 Codex。
- 超时后才返回的 Adapter 会尝试关闭；未返回实例前创建的资源仍须由插件自行负责清理。
- Host 退出时关闭已加载 Adapter；Registry 自身的 `close()` 幂等，并尝试关闭所有实例，即使某个实例同步抛错。
- 外部 Session 输出消费或投影抛错时，Host 关闭该 Session，并用投影器已接受的 Item 状态取消未决交互、收尾活动 Item、将未结束的 Turn 标为失败。非法完成事件不能改变已有 Item 类型，也不能让 Desktop 永久保留运行状态；不伪造原生成功或 Checkpoint，不重写已完成 Turn 的结果。Desktop 已断开时通知只能尽力发送，关闭或通知失败保留诊断。

### 外部 Thread 预热

本机与远程均保留 Desktop 原生的草稿预热；它只提前创建 Session，不发送用户消息。Desktop Control 只给外部、非 ephemeral 的预热 `thread/start` 加上 `codexhostPrewarm: true`，正式创建与官方 Codex 请求不加此标记。配置变更、策略清理或退役时，已返回的外部预热与之后迟到的结果通过 `codexhost/thread/prewarm/discard { threadId }` 请求释放，不能只在前端丢弃结果。

未提交的外部预热不进入侧栏：即使 Harness 已返回 Native Session 身份，Host 也只在当前 Session 状态中保留它，映射仍为 `creating`，不发出 `thread/started`，普通与分区会话列表均不展示。单纯读取、恢复或配置选择不发布草稿；重启时沿用 Mapping Store 对无原生身份的 provisional 记录的清理规则。

首次提交消息或执行原生命令时，Host 先提交已知身份再执行；真实原生自主 Turn 也会接管预热。如果首个 Turn 事件先于 Native Session 身份到达，Host 会先发 `thread/started`，再转发 Turn 事件。后续原生状态事件仍提交身份，但不重复公告，也不改变 Host Thread ID。首轮已提交但原生身份尚未就绪的当前运行时 Thread 会进入目录与会话列表，包括初始化失败后保留的首轮。挂靠 Side Chat 不发 `thread/started`；删除成功才清除公告记录，归档和闲置卸载均保留。普通非预热 Thread 的创建行为不变。

Host 在现有每 Thread 请求队列内裁决接管与释放：Turn、原生命令、恢复、Fork/回退等操作接管预热后，迟到清理返回 `discarded: false`，不关闭 Session；普通空 Thread 也不能被此接口删除。草稿上的配置选择（`model/select`、`thinking/select`、`permission-mode/select`）在关闭中或故障时受保护，但不撤回预热租约，切换配置后的未提交预热仍可按显式清理或 2 分钟未提交草稿空闲策略回收。未接管且没有活动工作或历史的预热先关闭 Session、等待输出结束，再移除 Host 映射；重复清理无副作用，关闭报告失败时保留映射并阻止继续使用这个未确认关闭的预热。按 2 分钟空闲策略回收的未提交预热会在内存中保留轻量蓝图（Host Thread ID 与已选 Model / Thinking / Permission Mode，不占子进程也不留存盘记录）；客户端继续使用该 ID 检查、配置或提交首条 Turn 时，Host 保持只读检查不拉起进程，并在需要执行时按原 ID 与已选配置平滑重建，保证首条 Turn 不失败。该标记只是当前 Host 的内存所有权，不把预分配身份持久化为原生历史。

清理是尽力发送的维护请求，传输已断开时不重放用户操作，也不因界面断开而取消已经接管的远程工作。清理成功不是其他独立会话得以创建的前提：Claude Code 的 Broker 按预留的原生写入身份隔离会话，见 [Aqua Broker](../platforms/macos/native-aqua-broker.md)。旧 Host/Broker 需要一并更新才能获得完整修复。

图标只接受识别出的 PNG、JPEG、WebP 或受限 SVG，由 Host 转成数据 URL。SVG 拒绝脚本、事件属性及部分外部资源构造。图片资源通过 `img` 渲染，不得把 SVG 或描述字段当作 HTML 注入。`iconStyle.vector` 只接受受限的 viewBox、颜色和 path 数据，使用主分支原有的 DOM SVG 工厂构造固定的 `svg`/`path` 元素；不接收 SVG 文本、事件属性或任意元素。原有 inline SVG 的路径、尺寸和颜色不变，只移入插件 Manifest；底色、圆角和内边距仍按原有样式显示。

Qoder 以两个独立预装插件展示：`qoder`（海外版，保留原 ID）和 `qoder-cn`（中国版）。两者共用 `packages/adapters/qoder` 的 Adapter/Session 实现，中国版包只提供独立 Manifest 和工厂入口。插件固定选择各自的 SDK `1.0.58`：海外版 `@qoder-ai/qoder-agent-sdk`，中国版 `@qodercn-ai/qodercn-agent-sdk`；查询、认证、历史读取与 Fork 均使用同一版本对应的 SDK，不自动切换版本。SDK `1.0.58` 起，Qoder CLI `1.1.81+` 通过其 `--sdk` 工作进程协议执行会话（旧版 SDK worker 子进程协议已被 CLI 移除），SDK 在随包 worker runtime 不可用时自动回退到该协议。海外版发现 `qodercli` / `qoder`，中国版发现 `qoderclicn` / `qodercn`，显式命令覆盖分别为 `CODEXHOST_QODER_COMMAND` / `CODEXHOST_QODERCN_COMMAND`。SDK 默认用户目录分别是 `~/.qoder` / `~/.qoder-cn`，PAT 环境变量分别是 `QODER_PERSONAL_ACCESS_TOKEN` / `QODERCN_PERSONAL_ACCESS_TOKEN`；凭据和历史由各自原生 SDK 管理。Native Ref 使用对应 Harness ID，拒绝跨版本 Resume/Fork/Rollback；Desktop 的模型、Thinking、权限和偏好按两个 Agent 分别保存。公共 Adapter 契约和路由格式不变。

Qoder 的启动认证失败或消息流意外结束会终结活动 Turn、发布 `session.faulted` 并关闭 Session，后续请求返回 `invalidState`。取消回执只表示受理；收到原生 Turn 结果前仍保持忙碌，迟到输出归属原 Turn。无人值守创建策略 `unattended-full-access` 映射为原生 `bypassPermissions`，与显式非 bypass 权限冲突时拒绝创建。

Qoder 动态切换模型和 Thinking 要求 SDK 支持 `request`，设置前读取原生配置，设置后通过 `get_settings` 确认；快照缺少模型名时，通过 `getContextUsage()` 获取模型。模型选择未发送思考强度时不比较该值；单独切换 Thinking 时保持读回的原生模型，并按原生模型校验可用选项、同步会话和用量状态。配置切换期间新 Turn 等待切换结束，取消等待中的 Turn 或关闭 Session 会立即结束等待；其他模型、Thinking 切换返回繁忙。请求或确认失败时回滚并读回旧配置；回滚无法确认时清除有效配置、发布 `session.faulted` 并关闭 Session，避免继续使用未知配置。失败恢复保留用户选择的思考偏好，后续切换到兼容模型时继续使用该偏好。

Qoder 沿用现有公共 Model Catalog 和工具投影契约，不增加专用分组、禁用状态或文件全文字段。模型目录保留 SDK 返回的模型及顺序，不因 `isEnabled` 字段过滤模型；模型选择是否成功由原生接口决定。两版 Adapter 均按工作目录缓存成功目录，不设时间有效期，显式 `refresh` 清除对应缓存；被替代的旧检查不能覆盖新缓存。未指定 `cwd` 的检查使用 Host 当前目录启动探测，但其缓存与显式项目目录分开；`open()` 始终读取或检查 `input.cwd` 对应的目录，不借用 Host 或其他项目的结果。首次检查和显式刷新均先等待 SDK Query 初始化完成，再通过一次 `fetchStrategy: "live"` 获取原生模型目录，不轮询或重试。初始化与模型查询共用 30 秒预算。超时返回可重试的不可用状态，不缓存失败结果，取消并释放探测资源。Qoder 向 Host 声明 60 秒的可用性检查预算，为冷启动和连接中断后的原生登录诊断留出时间。关闭 Adapter 会取消并等待全部在途检查（包括被刷新替代的旧检查），随后不会发布或缓存迟到结果。普通读取命中 Adapter 缓存时不启动 SDK 查询。不显式选择 Model 时，Session 的 `effectiveModel` 取项目目录的原生默认 Model，目录无默认值时才回落到 `auto`；启动 CLI 时仍省略 `model`，由 CLI 自己决定实际默认配置。Write/Edit 沿用 Pi/OMP 已使用的公共工具投影兼容路径，不增加 namespace 开关或原生 patch 门槛，也不改变其他 Harness 的历史状态投影。

WorkBuddy 以两个独立预装插件接入应用随附的 CLI：`workbuddy`（国际版 WorkBuddy AI，保留原 ID 与设置含义）和 `workbuddy-cn`（国内版 WorkBuddy）。两者共用 `packages/adapters/workbuddy` 的 Adapter，国内版包只提供 Manifest 与工厂入口；发现、显式路径校验、数据根、产品快照、模型目录、历史与 Native Ref 均按发行区分，跨发行 Resume/Fork/Rollback 被拒绝。普通 Session 使用该 CLI 公开的标准 `--acp` stdio 接口；精确 Fork 与修订组合公开 CLI 管理参数、原生命令和公开 rollback 扩展，跨目录时使用受来源与目标校验的临时历史桥接。它可以复用 CodeBuddy ACP 的协议实现，但拥有独立的 Harness ID 和固定安全命令目录；数据根覆盖分别为 `WORKBUDDY_CONFIG_DIR` / `WORKBUDDYCN_CONFIG_DIR`，未配置时在各平台分别注入 `~/.workbuddy-ai` / `~/.workbuddy`，启动时再映射为原生单产品变量；声明另一发行的继承产品配置在启动前被拒绝，避免内置 CLI 回退到 `~/.codebuddy`。插件不会自动改用 PATH 中的独立 CodeBuddy。它不连接 WorkBuddy Desktop 私有 owner runtime，不调用私有激活、admission 或 grant 接口，也不能接管 Desktop 已有任务、连接器或登录态。macOS App 已包含所需 CLI；首次 ACP 认证仍按需在 Host 外通过该内置 CLI 完成。详细能力和验证边界见 [WorkBuddy Harness 集成](../harnesses/workbuddy/workbuddy-harness-integration.md)。

## 公共查询和路由

目录请求在被请求的 Host 连接内处理，不接受客户端提供文件系统路径：

```json
{
  "id": 1,
  "method": "codexhost/harness/plugins/list",
  "params": {}
}
```

结果中的 `plugins` 包含该连接加载的所有插件描述，包括当前启用的预装 Harness：`id`、`name`、`version`、可选数据 URL `icon`、`iconStyle`、`links`、`installation`、`notice` 和 `launchCommand`。查询结果没有后端入口、文件路径、环境变量或 SDK 对象；是否可用和能力仍通过 `codexhost/harness/inspect` 获取。

Renderer 的 `listHarnessPlugins()` 使用绑定的 RequestManager 发送此固定请求并校验结果；路由代理使用当前目标 Host，显式 `clientForHost` 使用对应 Host 的客户端。旧 Host 不支持此方法时，错误会传回调用者，不伪装成空目录。目录、可用性、名称和图标按 Host 隔离；连接替换后丢弃旧响应。没有插件时仍保留官方 Codex。缺失插件的已保存 Thread/偏好保留其身份并阻止误发，不静默改为 Codex。

Composer 配置按动态插件 ID 存储，不再为每个 Harness 增加字段。新 Thread 偏好按 Host 保存，本地保留 v1 键与旧 Claude 权限偏好的读取兼容；远端不读取本地偏好，草稿切换 Host 时清除上一 Host 的内存配置。插件不注入 SVG 文本或脚本；图标保留主分支原有的图片或安全 path 原语渲染。侧栏已识别的远程 Thread 会主动加载所属 Host 的插件目录，无须先打开该 Thread；不使用本地图片覆盖远端插件资源。旧远端未提供 `iconStyle` 时，仅当插件身份和图片数据与本地插件完全一致，才复用该相同资源的显示元数据；远端名称、版本、图片和显式样式仍保留。图片或身份不匹配时不补充样式。

新 ID 使用共享的 `encodeHarnessPluginRoute` / `decodeHarnessPluginRoute`，保留 Harness ID、Model Ref、Thinking 和 Permission Mode；结果是 `codexhost/plugin-v1@` 加规范 JSON 的 UTF-8 字节小写十六进制编码，可放入 `thread/start.params.model`。这是运输编码，**不是加密，不能放入凭据**。载体、Mapping Store 的 `transportModelId` 和 Thread Inspection 共用同一长度上限（`HARNESS_TRANSPORT_MODEL_ID_MAX_LENGTH`），能容纳最长的 Model Ref 加其他字段。

此前缀下的非法数据直接报错，不回落到官方 Codex。有效但未安装的插件路由同样不会交给官方 app-server。普通官方模型路由不受影响。所有新写入都使用这一载体；既有七种按 `@` 拼接的专用编码只保留读取，用于旧 Thread 和计划任务。

### Model Ref

- Model Ref 的 `id` 接受任何非空、无控制字符、最长 512 个 UTF-16 单元的字符串。原生用一个值标识 Model 的 Harness，`id` 直接等于原生 Model ID，不裁剪、不编码。Pi、OMP、OpenCode、DeepSeek、ZCode 由 Provider 和 Model 两部分确定身份，`id` 是 `<provider>/<model>`；两部分都可能含 `/`，所以 Adapter 用 `harness-adapter` 的 `compositeModelRefIds` 按原生模型列表整串查找，不切分字符串。两个身份拼出同一字符串时，只有这几个条目改用 Adapter 的编码 ID。
- 同一 Model 的速度档位放在可选的 `serviceTier` 字段，`fastModel` 与普通条目共用 `id`。目录匹配、收藏、偏好和委派去重比较完整的 Ref（`sameHarnessModelRef`、`catalogModelForRef`），不只比较 `id`。
- 旧版本保存的编码 Ref 不在当前目录时，Host 调用该 Adapter 的 `normalizeStoredModelRef(ref, catalog)`（Codex 用内置转换）。
  - 偏好文件 `harness-preferences-v1.json` 在 `model-ref-migration-v1` 中分开记录 `<harnessId>:model:<版本>` 和 `<harnessId>:thinking:<版本>`，旧的裸 Harness ID 仅代表 Model v1。Host 的 `stored-harness-preferences.ts` 默认启用 Model v1，Thinking 默认关闭。Adapter 切换输出时，在对应版本表登记版本号。导入旧偏好会清除该 Harness 的迁移标记。
  - 先核对收藏及新会话、委派默认值的完整 Model Ref，再用目标模型验证 Thinking。只有该类别全部匹配时才记录完成。目录不可用、无法匹配或仅观测到其他模型的 Thinking 时保留原值，下次读取重试。
  - 转换后仍不能唯一对应目录中 Model 的值保留在文件里，使用方按 Harness 默认 Model 处理。前缀加 base64url 的旧编码共用 `harness-adapter` 的 `normalizeLegacyBase64ModelRef`。

### Thinking ID

Thinking ID 最长 128 个 UTF-16 单元，须含非空白字符，禁止控制字符与孤立代理项。保留空格、大小写和 Unicode 原文。新路由使用通用插件载体，旧的分隔符载体仅供读取。

Host 优先采用目标 Model 目录中的原值，再调用 Adapter 的 `normalizeStoredThinkingOptionId(id, catalog, model)`，包括通过 Broker 运行的 Adapter。只有缺少独立 Thinking 时才从已迁移的历史 Model 通过 `recoverStoredThinkingOption` 恢复。Thread 迁移分别跟踪尚未确认的 Model 和 Thinking。仅保存 Thinking 的 Thread 在恢复前无法确定实际 Model，保留档位并交给原生 Session 确认。只修改权限时保留未确认的选择。只读历史投影仅使用缓存目录。Role 在使用时解析，Web 草稿通过 `codexhost/harness/selection/normalize` 向目标 Host 查询，远端选择遵循 Peer 目录。Group 切换 Model 后由所属 Session 校验显式 Thinking，不支持时返回错误。

多机环境先升级读取端再切换输出。新 ID 写入后，降级版本也须支持这些值。

### 只读账号额度

可选 `HarnessAdapter.inspectAccount()` 主动返回当前原生认证的 `HarnessAccountSnapshot`，无真实额度时返回 `null`；不得把会话花费当成账号额度、返回旧认证缓存或为查询发起模型 Turn。原生 SDK、认证和额度解析属于插件；实现负责限制查询耗时及关闭检查资源。该可选扩展兼容未实现能力的插件。

`codexhost/harness/accounts/sources` 先返回当前连接中实现该能力的 Harness ID 与 Manifest 名称，Renderer 再为每个来源并行调用 `codexhost/harness/accounts/inspect`。Host 分别校验快照并隔离失败和超时，不透传原生错误或凭据；任一有效结果可立即显示，不等待其他 Harness。未实现、无数据或返回非法快照的插件不产生账号行。`codexhost/harness/accounts/list` 保留为旧 Renderer 的聚合兼容接口，新 Renderer 连接旧 Host 时也回退使用它。Renderer 在账号设置页只读展示，不注册 Codex 账号或参与多账号路由。Claude Code 的 Aqua Broker 转发 `adapter.inspectAccount`；旧 Broker 不支持时无数据。产品说明见[账号设置](../product/codex-accounts.md)。

账号查询缓存归当前 Host 实例所有，按 Harness 隔离；普通 `accounts/inspect` / `accounts/list` 查询可复用 15 秒内的结果并合并同一 Harness 的在途查询。显式 `refresh: true` 跳过已完成缓存及既有在途查询，启动新的原生账号检查；被替代的查询仍可回应其原调用方，但不能覆盖新查询的缓存或清除其在途记录。

## 插件拥有的展示元数据

权限模式和命令目录可提供 `localizations: { [locale]: { label?, description? } }`。公共 `localizeHarnessPresentation` 按精确 locale、语言、原文逐字段回退；不根据模式 ID、英文文案或 `/compact` 推断语义。插件拥有翻译、原生动态目录的已知文案映射及版本兼容，未知原生文案保留原样。元数据不允许覆盖 ID、危险标记、参数或执行行为，限制 locale 数量、键和文本长度。`atCreate` 的锁定提示属于通用能力说明，不点名某个 Harness。

Thread 用量快照可选提供 `composerIndicators`（最多 2 个、ID 唯一），目前只支持 `{ kind: "countdown", id, expiresAtUnix, label?, tooltip? }`。文本复用 `HarnessLocalizedText`（英文回退；标签最多 256 字符、提示最多 1024 字符），仅供安全展示，不含动作或回调。Desktop Renderer 在外部 Harness 的权限控件旁、Standalone Web 在输入框下方状态栏（`HostUsageDock`）中以时钟和剩余分钟显示，本地定时刷新，过期隐藏，空间不足时优先让位于公共控件；官方 Codex Thread 不显示。Claude Code 仅在原生账号额度可用时提供提示词缓存倒计时，采用 Host 侧主会话最近一次 assistant 响应时间加固定一小时；恢复 Session 时读取原生历史时间，不从页面加载时重新计时。

Desktop 使用同一浏览器安全的解析函数展示菜单、当前选择和命令。Web 等客户端需要在各自展示入口使用该函数，不能继续只读取 `label`；本主线不包含独立 Web UI 的适配。安装更新的专属说明使用 `localizeHarnessText`，安全展示文本与诊断错误分开，不能以原始 `message` 替代 `notice`。

额度主窗口及 `productUsage` 可提供原生 `scope: { id, label, localizations? }`；每个附加窗口可提供自己的 `periodType`。客户端按 scope 的稳定 ID 分组，通过 `accountCreditsWindowLabel` 展示本地化范围与公共周期，不解析产品名称中的 `7-day` 等字符串。缺少新元数据的旧插件仍显示原文和数值，不猜周期；未知或自定义的主窗口标签不会被公共周期覆盖。Grok 账号概览由插件只提供共享套餐额度，产品细分仍保留在会话额度浮窗，不再由 Renderer 根据 Grok ID 过滤。

`HarnessAdapter.credits?()` / `refreshCredits?()` 是正式可选接口：前者无 I/O 地同步读取账号级缓存，后者异步刷新同一缓存，原生认证、有效期、并发合并及失效策略仍归插件。Host 不等待刷新，读取后校验公开结构，隔离同步读取异常与刷新拒绝；旧缓存的私有 `fetchedAt` 不传给客户端。`inspectAccount(s)` 继续负责设置页的新鲜账号查询，不用当前账号额度替代历史 Thread 的实际计费事实。

`HarnessSession.readAccountCredits?()` 是会话级可选接口，用于按当前 Session 实际归属账号读取额度。当 Session 实现该接口时，`thread/usage/inspect` 优先使用它而非 `Adapter.credits()`，不触发 `Adapter.refreshCredits()`，并将 `accountCreditsSupported` 标为 `true`。Session 可在 `outputs` 发出 `session.accountCredits.changed` 事件以失效额度投影而不改动 Token 用量；Host 收到后发出 `thread/usage/updated` 通知并广播客户端失效事件。

`HarnessAdapter.balance?()` / `refreshBalance?()` 是同样语义的预付费余额缓存，用于只报告金额、没有百分比额度的 Billing Source（当前为 DeepSeek Harness 与 WorkBuddy 国际版/国内版）。只在 `credits()` 没有有效快照时读取；Host 用 `accountBalanceSnapshotSchema` 校验并以可选 `accountBalance` 返回，异常与刷新拒绝同样隔离。`accountBalanceSnapshotSchema` 以 `currency: "credits"` 表示原生积分数而非法币（不新增协议字段，旧版严格 schema 仍可解析），展示层使用 `formatAccountBalance` / `formatAccountBalanceAmount` 输出 `355.14 积分` / `355.14 credits` 而不带货币符号；WorkBuddy 企业版无限额度仍通过 `credits()` 的 `creditBalance.unlimited` 投影。

`thread/usage/inspect` 的结果通过可选 `accountCreditsSupported` 告诉客户端是否应在会话用量已到达后继续等待额度（百分比额度或预付费余额任一到达即停止等待；会话用量已到达而两者都没有返回时，只按退避节奏重试一轮，不持续轮询）；无需 Harness 名单。停止定时重试不影响用量更新通知触发的读取。旧 Host 未给此字段时不额外等待账号额度。Broker 插件通过构造选项 `accountCredits` 声明是否暴露缓存能力，不支持的 CodeBuddy/WorkBuddy/Cursor 路径不会假报可用；为兼容既有调用方该选项默认 true。Broker 的 Credits 转发保留刷新合并、无数据清空、失败保留最近值的既有行为，不等于其他可选能力已经全部转发。

Codex Desktop 按 Host 订阅用量通知。只有该 Host 仍有挂载的输入框对应目标 Thread 时，才会因通知读取用量。切换 Thread 后，旧请求的迟到结果和排队的补查都要重新核对归属。窗口可见时，隐藏但仍挂载的输入框继续接收更新。整个窗口隐藏时，通知触发的读取按 Host 和 Thread 合并，恢复可见后只为仍挂载且收到过通知的 Thread 补查。显式打开浮窗和初始加载不经过此队列。最后一个输入框移除后释放该 Host 的订阅和待补查记录。用量、额度和余额都未变化时，保留当前控件，只刷新已打开额度浮窗的倒计时，原有的额度重试仍然生效。权限模式控件暂时移除时，保留最近一次待展示的额度或余额，重新定位后恢复显示。若暂时无法识别输入框归属，待确认为 Codex 输入框后再显示最新状态，期间已清空的额度不会重新出现。带角色的草稿转为 Thread 后，即使首次或恢复后的归属查询失败，也会独立读取新 Thread 的用量，发送仍受归属检查约束。

以上字段对新 Host 是可选扩展，旧插件仍可加载。新增元数据须配合同版本 Host/客户端共享 schema 部署；旧版严格 schema 不保证接受新字段。本阶段没有引入 API 版本范围协商、插件热替换或原生会话迁移。安装未知 ID 的插件，经真实 Loader、Host RPC 和共享展示函数的测试覆盖权限、命令、更新说明、额度，以及缺失/失败能力；模拟验收不等于所有 Harness 的原生或 GUI 验收。

## 运行中切换 Model / Thinking

支持配置选择的 Adapter 不因已有活动 Turn 而拒绝 `model.select` / `thinking.select`；通过原生配置接口执行，或更新供下一次原生调用使用的配置。生效时机由 Harness 决定，Host 不承诺当前 Turn 中途换模型，也不统一排队到 Turn 结束。原生拒绝仍作为失败返回，配置成功后发布已确认的 `session.state.changed`。

第二个 Turn、历史变更、关闭/故障和 Permission Mode 的既有约束不变。Antigravity 按会话串行处理配置选择；冷态会话在已有可用模型目录缓存时先按缓存目录校验 Model / Thinking 选择而不提前拉起原生进程，无缓存目录（或目标 Model 不在缓存目录中）时仍按实时原生 ACP 会话校验，不把未校验选项盲目记为已生效状态。冷态首个 Model 选择在打开会话时以新 Model 打开，不重放已被替换的旧 Model 或 Thinking；显式选择的 Thinking 同样在首轮 `initialize()` 发首个 prompt 前严格应用与校验，不支持时明确报错而不静默跳过。如果打开已经在进行，选择等待打开结果，期间不发布中间配置。Model 和 Thinking 以 ACP `session/set_config_option` 的响应为准。已经完成的请求仍按原生 `transcript.jsonl` 每条 `PLANNER_RESPONSE` 记录的实际 `model` 计费。

Host 按 Thread 串行处理配置 RPC（包括观察确认状态和写入映射）。切换 Model 后，映射保存当前确认的 Thinking；原生未报告 Thinking 时清除旧值。Model 或 Thinking 已生效但映射写入失败时，RPC 返回错误，不承诺重启后能恢复这次选择。

## 已结算的自主 Turn

原生只在提交后才能确认边界的 Adapter，可以在 `outputs` 上发送 `turn.autonomous.completed`，携带与原生 `readSnapshot()` 一致的 `HostTurnSnapshot`（无用户输入用 `[]`）。同一个原生 Turn 不应再发送流式自主 Turn 生命周期。Host 按 `nativeTurnRef` 对齐和去重，把快照作为独立历史 Turn 追加，不占用前台执行位，也不改写前一轮的回答。自主快照无法写入映射或投影时记录诊断，可由后续历史读取恢复，不终止输出流或结算前台 Turn。能观测完整实时生命周期的插件继续使用 `turn.autonomous.started` 和普通 Item/终态事件。

## 运行中调整方向

外部 Thread 的「调整方向」使用公共 `turn.cancel` → 等待旧轮终态 → `turn.start`，不要求插件新增 steer 命令。Host 负责替换协调，Renderer 复用正常发送展示；官方 Codex Thread 保留原生 steer。执行、版本化绑定、输入限制和验证边界见[外部 Thread 调整方向](external-thread-steering.md)。

## 输入框下一步建议

能自行预测用户下一条消息的 Harness，在 Session 能力中声明 `composerSuggestions: true`。Host 只向声明了该能力的 Session 在 `turn.start` 和命令调用中传入可选的 `composerSuggestions`：`true` 表示发送消息的页面会显示建议，`false` 表示不要生成；省略表示沿用上次的选择。Adapter 在 Turn 成功结束后发送 `turn.suggestion`，携带该 Turn 的 ID 和文本。Host 仅在线程空闲、没有排队消息且仍有页面订阅时转发，不写入历史。

自身不做预测的 Harness 可以改为实现 `HarnessSession.sample(request)`：用 Session 的账号和模型单独回答一次请求，不使用工具，不改变也不显示在原生会话中，`request.signal` 取消或 Session 关闭时停止原生请求并拒绝，Session 关闭时等清理完成。提示词、触发时机、取消、超时和结果解析由 Host 负责。Broker 不转发此方法。

产品行为见[下一步建议](../product/standalone-web.md#下一步建议)。

## 无状态冷读历史

`HarnessAdapter.readSnapshot?(input)` 是可选的无状态只读入口，允许支持本地历史解析的 Adapter（如 Pi、OMP、Antigravity、Claude Code、CodeBuddy、WorkBuddy 国际版与国内版、Kiro 等）直接从原生历史文件/数据库投影 `HostThreadSnapshot`，无需 `open({ kind: "resume" })` 或拉起 Harness 子进程；Broker 通过 `adapter.readSnapshot` 转发该方法，未实现时返回 `unsupported`。Host 在 `thread/read`、`thread/turns/list`、`thread/items/list`、`ClientChannelHost.clientSnapshot` 以及委派 `/v1/thread/read`、`exportThread` 中对未加载（或已故障空闲）的外部 Thread 优先走冷读（未运行的 Subagent Thread 同样优先走 `adapter.subagents.readSnapshot` 无状态冷读，不常驻 `ReadonlySnapshotSession`），且只读路径不重置已加载会话的 `idleRelease` 空闲计时器、不因补齐历史 Turn 映射或迁移 `transportModelId` 而改写 `updatedAt`。当 Adapter 返回 `unsupported` 时：委派 `/v1/thread/read` 与 `exportThread` 走受并发上限约束的临时恢复-读取-释放回退（经 `ExternalThreadLifecycle.release()` 确认关闭，不注册进常驻 `#threads`）；Desktop/Web 交互式读取（`thread/read`、`thread/turns/list`、`clientSnapshot`）则回退到热恢复以便复用会话。父会话空闲释放时同步回收其已加载的子 Agent 会话。冷读返回 `persistentPlan: true` 的快照在 `thread/read` 时同样重放 `turn/plan/updated`，挂靠 Side Chat 仍按 `ownTurns` 裁剪父会话历史。

Broker 打开会话时通过 `supportsIndependentSnapshotRead` 报告独立读取能力。底层 Adapter 提供独立读取方法且 Session 未显式禁用时，此字段为 `true`。旧 Broker 省略此字段时，Host 在启动新 Turn 前通过已打开的 Session 恢复历史。

Web 右栏读取未加载的原生 Subagent 时，只有声明 `subagents.supportsAvailableOnly: true` 的 Adapter 才会收到 `readSnapshot({ ..., availableOnly: true })`。无论子任务是否仍在运行，Adapter 都只能读取已有的父进程或持久化记录；若需新建、恢复进程或写入状态，必须返回 `unsupported`，右栏仅显示摘要。旧版插件和未声明此能力的 Broker 不会被调用。子任务尚未映射的尾部 Turn 按子 Thread 和 Native Turn 身份在内存中生成稳定 ID；后续常规读取沿用相同 ID，已有 Host ID 不变。此规则不适用于 Side Chat 的继承边界。


## 共享 ACP 积木

`@codexhost/adapter-acp` 为 ACP 插件提供进程生命周期、会话通知路由、Turn 输出投影、交互注册和回放分组。插件直接使用 SDK 的 `ClientSideConnection`，负责原生初始化、认证、会话能力、工具归类及 Native Turn Ref。共享包通过插件构建进入发行产物，测试用内存 Agent 从 `@codexhost/adapter-acp/testing` 导入。

`AcpProcess` 在 SDK 收到 RPC 响应前按线序投递同一流中先到达的会话更新。插件应在 Turn 的全部工作完成后将 `AcpSessionRouter` 切回 idle，并在取消、故障或关闭时调用 `AcpInteractions.cancelAll()` 结束待决交互。启用退出排空窗口时，进程退出后仍可投递已写入的更新，新的交互请求会返回取消。回放完成后，插件须检查 `replayOverflow`，并以原生身份规则核对 `groupReplayTurns` 产生的分组。

## 构建、发行与远程路径

`npm run build:typescript` 在 TypeScript 编译后执行 `npm run build:plugins`，按发行清单生成 Host 的相邻插件目录。`npm start` 沿用这个构建路径；`--no-build` 需要之前已生成插件产物。根目录普通发行构建包含预装插件，核心 Host 自身则不依赖这些 Adapter 包。

[`build-plugin.mjs`](../../packages/harness-adapter/scripts/build-plugin.mjs) 提供两种构建形态：独立插件通过 `buildHarnessPlugin` 打成自包含的单文件 `plugin.mjs`；发行预装集合通过 `buildSharedHarnessPlugins` 以多入口 ESM 代码分割（`splitting: true` + `minify`）将各插件的公共运行依赖（如 `zod`、`@agentclientprotocol/sdk` 等）提取到相邻 `_shared/*.mjs`，同时各自保留 `<id>/plugin.mjs`、Manifest 和图标，不打包原生 Harness 可执行文件或登录态。[`harness-plugins.mjs`](../../scripts/release/harness-plugins.mjs) 负责发行集合编排、共享块引用闭包校验与启用配置。构建输出是可重建的产物目录，不应指向用户插件目录；单独复制或搬移预装插件时必须一并携带 `_shared/` 目录。

`_shared` 仅在显式标记为共享块根的预装/打包插件根目录保留为共享模块目录（加载前在 `importGate` 内复核无符号链接逃逸）；用户自定义插件根目录保持既有发现规则，允许普通目录名与 Manifest ID 不同（包括名为 `_shared` 且含有效 `manifest.json` 的普通插件目录）。Host release Bundle 不包含 Adapter 或 Harness SDK；Bundle 审计拒绝它们泄漏进核心。npm 和 Installer 的文件白名单包含每个插件的入口、Manifest、图标、根目录启用文件以及经入口静态/动态导入闭包核验的 `_shared/*.mjs`（拒绝缺失或孤立文件），现有第三方许可声明继续随发行版交付。

DeepSeek 插件通过自身的 HTTP/WebSocket 实现连接受支持的本机 DSH，不打包 DSH CLI。Legacy 专用的 `@deepseek-ai/dsh-apiproxy`、`@deepseek-ai/dsh-session` SDK 及其打包项已移除；只有 V0/V3 `settings/describe` 权限解析使用的 `schemastery` 也随这两个 profile 移除，插件运行依赖只剩 `diff`、`ws` 和 `zod`。V4 profile 和 Assistant 流解析属于插件，不进入 Host 或 Renderer；V4 的 `developer/message`、surface 引用和 Fork closer 也不会泄漏到公共契约。

普通 Host、Remote Control 和 SSH listener 的每个连接都从该连接实际使用的 Runtime 旁查找插件。SSH 安装继续引用远端包中的 Host Runtime，不需要回退本机目录。手动复制 Runtime 时必须同时携带同目录的 `host-chunk-*.mjs` 及相邻 `plugins/`；仅复制 `host-runtime.mjs` 与同目录 `host-chunk-*.mjs` 将得到没有预装 Harness 的核心，而不是隐式加载本机源码。macOS Aqua Broker 也经同一个 Loader 只创建其需要的插件，并使用直接模式和冷实例，避免递归创建 Broker 客户端。

## 已执行验证与剩余验收

本阶段有针对以下行为的自动化测试：

- 新 ID 的加载、描述克隆、显式启用、重复 ID、保留 ID、版本不兼容、坏模块隔离。
- Manifest/入口/图标 symlink 逃逸、大小限制、主动 SVG 拒绝、工厂身份不符、超时返回清理与幂等关闭。
- Host 中未知插件的目录查询、检查、Thread 创建、持久化身份、关闭；未安装和非法路由不泄漏到官方流；官方请求继续转发。
- 共享路由的配置往返、规范性、长度及输入验证；Renderer 目录结果校验和不同客户端隔离；共享契约 browser bundle。
- 预装插件的真实工厂加载、独立实例、显式 CLI 参数、后台预取和 macOS Broker 无直接回退；通用会话导入入口在动态加载后绑定 Adapter，旧 DSH RPC 复用同一事务。
- 分离构建并搬移到仓库外的 Host/插件产物：加载完整预装集合、额外用户插件，以及移除所有插件后官方请求继续转发。
- 恢复、Pi/DeepSeek 导入、委派、协议路由和 Renderer 的定向回归。

这些是合成测试、构建和分离 Bundle 冒烟检查，不等同于真实 Codex Desktop、所有原生 Harness、macOS Broker、SSH 远端或完整安装/升级验收。后续仍须按架构方案的能力基线和发布 Gate 完成迁移与验证。

官方 Codex 通过 Host 的原生通道接入，不使用 Adapter 工厂；宿主的来源隔离与会话存储职责不进入插件。
