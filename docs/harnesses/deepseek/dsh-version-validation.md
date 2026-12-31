# DSH 版本对接验证

本文记录 codexhost 支持哪些 DSH（`@deepseek-ai/dsh`）版本、每个版本的验证证据，以及尚未验证的边界。协议与显示行为见[消息修订、恢复与原生停止确认](dsh-edit-recovery.md)。

## 验证新版本

普通用户无需运行以下命令。达到最低版本的 CLI 可以尝试连接，实际使用仍须通过 Adapter 的协议校验。

维护者在仓库根目录安装依赖后，指定要核对的精确版本和已安装的 DSH CLI 绝对路径：

```bash
npm run gate:dsh -- 0.4.0-rc.2 /path/to/node_modules/.bin/dsh
```

Windows 可传入桌面端内置的 `dsh.cmd`。命令构建相关包，运行版本选择、Remote、V4 历史和会话回归测试，并用真实 CLI、临时 `DSH_HOME` 和本地 SSE 模型桩验证生命周期。新建、空历史冷恢复和保留历史冷恢复都核对原生会话引用里的 CLI 版本。任何必测文件缺失、用例跳过、失败或版本不符都会以非零状态退出。只想单跑生命周期时仍可使用[原命令](#生命周期-gate)。

全部通过后，终端输出可复制的 Markdown 草稿。对照上一个已验证版本和目标版本的固定 tag，补上提交号，核查托管 Web 启动与认证、Remote 方法与事件、会话格式等实际对接点的变化。协议变化时先补对应的 Adapter 适配和回归用例，再运行验证。按需另测真实模型、委派或 Desktop，并标明未覆盖的范围。审查完成后再更新本文和 Adapter 的验证名单，命令不会自动修改支持范围或安装渠道。

## 自动压缩链路

自动压缩的阈值、工具结果修剪、摘要、上下文替换和溢出重试由 DSH 原生 `compaction-basic` 所有，Host 不发送额外 `/compact`，也不调用 Codex 的远程压缩接口。

Adapter 将同一原生 Turn 的 `compaction/start` / `compaction/end` 按 `compactionId` 投影为稳定 ID 的 `contextCompaction` Item；成功、原生错误和 Turn 提前终止均收敛 Item。压缩错误只结束该 Item，不强制结束原生 Turn。原生日志只有错误文本、没有独立取消标签时，不通过文本猜测取消。历史读取和恢复沿用相同 ID 与结果；手动命令仍使用命令结果链路，带 `sourceCommandId` 或 `turn: null` 的事件不重复生成自动压缩 Item。`compaction/prune` 不伪装成一次摘要压缩。

上下文占用订阅原生 `contextPressure`，优先使用 `projectedTokens`（包含原生 surface 替换影响），旧投影退回 `pressureTokens`；缺失或无有效窗口时不报告占用，不沿用旧窗口。累计消费取原生 `tokenUsage`，占用变化不扣减累计消费计数，控制投影更新不重新扫描完整日志。初始化、缺失和异常语义见[用量与投影恢复](dsh-edit-recovery.md#用量与投影恢复)。

DSH 可以在 pre-step、持久化带 requestId 的用户消息之前压缩。已确认接收的 prompt 在该原生压缩期间暂停等待关联的超时，结束后重新计时；Host 仍等待真实 requestId 关联才发布该 Turn 的缓冲事件，不猜测原生 Turn 身份，也不放宽请求结果不确定时的恢复规则。

定向回归覆盖 V4 自动压缩、重复压缩、错误后 Turn 继续、历史恢复、取消收敛、手动命令去重、仅修剪的占用更新及 pre-step 关联超时。此链路的协议依据为 DSH upstream `639ed015` 的 `compaction-basic/src/index.ts`、`region.ts` 与 `token-meter/src/usage-projection.ts`；模拟协议测试不等于真实模型或 Desktop 验证。

## 支持范围与版本策略

codexhost 只对接写 Session Format V4 的 DSH，最低版本为 `0.1.7-rc.1`（首个 V4 版本）。已验证版本：

| 版本 | DSH tag commit | 备注 |
| --- | --- | --- |
| `0.1.7-rc.1` | `46a7f68b0922371ce7144b668b90e377d8e799f4` | 最低支持版本 |
| `0.1.7-rc.2` | `477b4f420553e8a52c2fbccc464d7561b239c443` | |
| `0.2.0-rc.1` | `4878cdabd87d4041bdaff61d04c966883b9fd07a` | 失败的 step 开始补写工具结果 |
| `0.2.0-rc.2` | `639ed015397290b3745d163aafe02ffee4aa3f84` | 新增限时提问 |
| `0.2.1-rc.1` | `1600d8a1e140dcde43a1a0941940a0480712c011` | 新增 job 生命周期、工作目录、标题推理等级等日志记录 |
| `0.2.1-rc.2` | `687f282e8625c6b8d11ff58211a90524be2e4317` | 辅助搜索请求新增 `thinking` |
| `0.2.1-rc.3` | `1f81c047fc48fa190a683e469daa699857e9afe8` | 官方 API key 路由跟随 `/models` 列表 |
| `0.2.1-rc.4` | `504a01a9578abc2c6f1fb896b1dc322c9fe24f66` | |
| `0.2.1-rc.5` | `b830ec950faba0a46dda564be3e2d854afed94f1` | |
| `0.2.2-rc.1` | `66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db` | 多键投影帧、分页回显截止点、普通 Fork 不记来源、follow 显式激活、模型 badge、授权提问 |
| `0.2.2-rc.2` | `ddac96760b6edf8fa0fe17cbdcf0b512f4c12b2c` | 子代理目录第 3 版带名称、Team 模式记录 `team/mode`、Team 任务记录 `ownerName` |
| `0.2.2-rc.3` | `38a6a5c965aa99ab525161efb7cc5cf1fe62fced` | |
| `0.2.2-rc.4` | `3f321d32bfe382212a8ed8785c1d47a5a300aa23` | |
| `0.2.2-rc.5` | `9c2670d3bce5275e0d1610272958121af87787bb` | Thread 委派凭据桥接的最低版本 |
| `0.3.0-rc.1` | `bb6cdc38265d7e445b9ae6e18ff025cc918a9b87` | 登录 cookie 带设备信息、`models/catalog`、会话目录记真实路径、`workspace-root/change` 与 `action-cards/decision`、会话来源 `side` 与 `rewind`、授权提问的 `remember` |
| `0.3.0-rc.2` | `3c8592f5417a5cb74e52832ac656260f3a3b58ee` | |
| `0.3.0-rc.3` | `181d6850adc0aee018af2e4d66def7f42f23e3be` | Computer use 默认开启，其提问带由 DSH 执行的截止时间 `timeout` |
| `0.3.0-rc.4` | `22a53e17f6b4c38096bfa655da76c46f2f9887b3` | [#2580](https://github.com/BytePioneer-AI/codex-host/pull/2580) 记录了真实 DSH 委派与适配器回归验证。 |
| `0.3.0-rc.5` | `42235f1263a2e7bd2e07617d27f498dcbb77a261` | Windows 桌面端内置 CLI 会话生命周期、真实模型流式回复和冷恢复。 |
| `0.4.0-rc.1` | `a27af8b2726eccfcbdbffc1c79b5100248bb81bc` | 辅助模型目录、历史分页、响应标识、工作区环境和摘要请求裁剪。 |
| `0.4.0-rc.2` | `29eacede0b60be1d4943f53ab40854d55a207ffd` | 与 `0.4.0-rc.1` 共享同一 V4 持久化 schema；新增 `GET /` HTML 401 时回退探测 `GET /connect` 纯文本指纹。 |

- 版本门槛只拦低版本，不拦高版本。
- `dsh --version` 必须输出单行规范 SemVer。低于 `0.1.7-rc.1` 的版本（包括 `0.1.7-alpha.*` 等更早的预发布）在启动托管 Web 前返回 `unsupported`：stage 为 `version`，不可重试。提示给出当前版本、最低版本和升级方式。桌面端内置 CLI 通过桌面应用升级，独立 CLI 沿用 npm `latest`。
- 不低于门槛但未验证的版本（例如 `0.4.0-alpha.3`）按 V4 尝试。托管 Web、Remote、历史和流式数据仍逐项严格校验，不符合就明确失败。插件说明只显示最低版本、最近验证版本和会话格式，完整验证名单见上表。`0.2.0-rc.2` 与 `0.2.1-rc.1` 之间的 `0.2.1-alpha.*`、`0.2.1-rc.5` 与 `0.2.2-rc.1` 之间的 `0.2.2-alpha.*`，以及 `0.2.2-rc.5` 与 `0.3.0-rc.1` 之间的 `0.2.3-alpha.*`、`0.3.0-alpha.*` 不低于门槛，会按 V4 尝试，但未经验证。
- 首次安装、安装指引及连接页的“更新 CLI”均跟随 npm `latest`；保留既有安装管理策略，不因协议合并重新固定版本。安装最新版不代表已验证兼容，连接仍须通过 V4 协议校验。截至 2026-12-30（北京时间），`latest` 与 `next` 均为 `0.4.0-rc.2`，`alpha` 为 `0.4.1-alpha.1`。
- 旧 Session Ref 没有 locator（V0 时期）或带任意合法 SemVer locator（V3/V4 时期）时，都可以尝试恢复。Fork checkpoint 必须带 `v4-turn-end:` 前缀，且 locator 与当前 CLI 版本一致。

**回退注意事项。** 从 `0.3.0-rc.5` 试用 `0.4.0-rc.1` 时，建议先隔离 `DSH_HOME`。新版启动可能将工作区和计划任务存储迁移到版本 3，即使连接检查随后失败也可能已经写盘。需要回退的用户应在首次启动前备份 `storages/workspace.json`、`storages/schedule.json`（使用 SQLite 时备份相应数据库）及会话数据。旧版无法读取含 `environment/change` 的日志。参见上游[工作区迁移](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/docs/upgrade-guide/v0.4.0-alpha.1/workspace-environment/guide.md)与[计划任务迁移](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/docs/upgrade-guide/v0.4.0-alpha.1/workspace-identity-by-id/guide.md)。

## Thread 委派凭据桥接（0.2.2-rc.5 起）

Thread 委派凭据桥接要求 DSH `0.2.2-rc.5` 或更高版本，与 Session Format V4 的最低连接版本 `0.1.7-rc.1` 分开判断。低于桥接门槛的版本继续走原有 V4 对接，不加载桥接插件，也不自动恢复被 DSH 子进程清理规则移除的 Thread 凭据。高版本满足启用门槛，不代表已经逐版验证兼容性。

托管 `dsh web` 可以承载多个 Session。Adapter 使用 DSH 原生 `shellEnv` 扩展，按原生 Session ID 在插件内存中绑定当前 Thread 的 Runtime endpoint、Thread token、Thread ID 和 CLI 路径。命令执行时只恢复对应 Session 的 `DSH_CODEXHOST_*` 环境变量，保留 DSH 原有的全局凭据清理规则；凭据不写入生成的插件或 patch 文件。

CLI 在缺少显式 Runtime token 时扫描带前缀的环境变量，仅在恰好一个非空前缀提供完整的 Runtime endpoint、token、Thread ID 和 CLI 路径时恢复普通 `CODEXHOST_*` 环境，并据此认证及推断父 Thread。没有完整来源或存在多个完整来源时保留原环境，不拼接不同来源的字段。DSH 的 `DSH_CODEXHOST_*` 使用此通用回退，无需在 Host Runtime 中识别 DSH 执行标识。Host Runtime 和 CLI 必须配套更新；旧 CLI 不识别桥接变量，仅更新 Host Runtime 不能恢复完整链路。

桥接将 Runtime token 作为不透明凭据传递，不解析 Host 私有 token 格式。下文的绑定撤销仅指清除插件内存中的 Session 环境，阻止后续命令继续注入旧凭据；它不使已发给 Bash 子进程的 token 失效，也不删除子进程已持有的环境。token 的有效性遵循 Host Runtime 既有生命周期，Session 关闭不提供单独的 token 吊销或过期机制。

桥接已加载时，每次打开或恢复 Session，完整环境替换旧绑定，缺失或不完整环境显式清除旧绑定；更新或清除请求失败时，打开操作返回错误，不交付可用的 Session。关闭时等待绑定清除请求；清除失败会使关闭操作返回错误，Session 仍完成本地终态收敛，Adapter 保留待清除的 Session ID。同 ID 再次打开须先确认旧绑定清除成功，再安装新身份。Adapter 正常或故障关闭时排空正在打开的 Session，重试待清除绑定，保留晚到的清理错误；重试失败仍继续停止连接。

Session 自发故障时，后台清理立即接收 Promise 拒绝，保留绑定清除错误供后续关闭调用返回。代际替换单独确认旧进程树停止，确认后允许按需启动新代际，不因 socket 或临时文件清理失败阻塞恢复；清理诊断仍由关闭调用报告，旧进程树停止未确认时禁止替换。插件释放时通过 Cordis effect 注销 HTTP 路由并清空全部内存绑定；连接关闭时删除临时插件和 patch 文件。

### 验证范围

- 2026-12-01 在 macOS arm64、DSH `0.2.2-rc.5` 上完成真实模型自动验收：自定义 Provider 的 `gpt-6.1-sol`、`low`，约 80 秒完成 seed 历史读取、恰好一个子 Thread 的创建、自动父子关联及子结果读回。断言同时核对 DSH 压缩原生日志中的实际 Bash 调用与成功工具结果、Host 持久化父子关系以及父子最终状态；未显式指定父 Thread 或绕过当前 Thread 认证。该轮 14 次真实 Provider 请求均返回 200（包含标题生成），未使用模型 Fixture；未覆盖跨平台和 Desktop 壳内回归。
- DSH `0.2.2-rc.5` 已用独立 Host 数据目录和配套 CLI 构建验证：真实 DSH 命令通过普通 CLI 读取其他 Thread 历史，以自定义 Provider 的 `gpt-6.1-sol`、`high` 创建子 Thread，省略 `--parent-thread` 后自动关联到正确父 Thread，并在子 Thread 完成后读回结果。DSH 内部命令未清理 Runtime 环境变量，也未使用 local-cli 凭据发现绕过。此结果不代表所有 Fork 或故障恢复场景已经真实验证。
- DSH `0.2.2-rc.5`、Node.js `v26.13.1` 的隔离回归使用本地 Messages SSE 模型桩，实际运行 Host、DSH、Shell 和配套 CLI，不调用计费模型。`HEAD` 版 Adapter 搭配当前 Host Runtime / CLI 可复现 Shell 调用 CLI 时的 `missing_runtime_environment`；当前 Adapter 下，两个并发父 Thread 均能读取其他 Thread 历史、在不传 `--parent-thread` 时创建子 Thread、等待完成并读回结果，Host 持久化的父子关系分别正确。
- 同一轮以真实 DSH Session 和测试身份验证：并发 Session 的 Shell 环境分别匹配各自绑定；关闭后以相同原生 Session ID、不传环境重开时，四个桥接变量均不存在；再次以新 Thread 身份恢复时，Shell 获得新绑定。Adapter 关闭后临时桥接文件已删除。此验证不覆盖撤销失败、进程终止失败或全部 Fork 路径。
- 插件定向测试覆盖请求鉴权、Session 间凭据隔离、无绑定时无环境、显式撤销、卸载时路由注销与绑定清理、重载成功及临时文件清理。
- Remote 定向回归覆盖撤销失败后以不完整环境复用 Session 时再次发送清除请求、清除失败向上传播，以及服务恢复后的清除成功；Adapter 生命周期测试确认撤销失败使关闭操作拒绝，清理失败的恢复操作不会交付 Session。局部日志故障与撤销失败同时发生时，延迟关闭不会产生未处理的 Promise 拒绝，重复关闭仍报告原撤销错误。
- 真实 DSH 的故障注入在 Adapter HTTP 边界阻断撤销并返回 503：撤销未完成时，同 ID 恢复返回 sessionBusy；撤销失败使关闭操作拒绝；持续清除失败时不交付恢复的 Session；恢复 HTTP 后可重新绑定同一原生 Session 并关闭。
- 真实 DSH 进程已启动的情况下，在进程管理依赖边界模拟 SIGTERM 无效和进程树终止 EPERM，确认连接关闭返回错误、进程仍存活且临时桥接文件已删除，再由探针直接终止隔离进程。此测试没有制造操作系统实际拒绝 kill 的权限条件，也不覆盖全部 Fork 路径。

## 0.4.0-rc.2 验证记录

- 2026-12-30 UTC，macOS arm64，Node.js `v24.18.0`，固定标签 `dsh-v0.4.0-rc.2`（`29eacede0b60be1d4943f53ab40854d55a207ffd`）。
- 与 `0.4.0-rc.1` 对比共 27 个提交，`docs/persistence-schema.json` 无变更，Web Remote / 认证 / 会话契约无新增破坏性变化；外部手动运行的 `dsh web` 在 `0.4.0+` 根路径 `GET /` 挂载匿名登录页（返回 `401` + `text/html; charset=utf-8`），`hasDeepSeekModernAuthenticationFingerprint` 已补充同源 `GET /connect` 回退校验以保持外部实例冲突识别。
- `npm run gate:dsh -- 0.4.0-rc.2` 共 6 个文件、482 项测试通过（含真实 CLI 隔离 `DSH_HOME` 与本地 SSE 模型桩的流式输出、取消、回退、冷恢复、继续对话与活动关闭）；另实测真实 `dsh web` 的未认证指纹探测返回 `true`。未验证 Windows、Linux、真实计费模型或 Desktop 壳。

## 0.4.0-rc.1 源码审计

[固定标签对比](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.3.0-rc.5...dsh-v0.4.0-rc.1)共 1,125 个提交，其中 892 个非合并提交，旧标签是新标签的祖先。`session-format-catalog` 仍为 V4，迁移链未变。按 `key` 和 `kind` 比较 `docs/persistence-schema.json` 的摘要，持久化根从 68 个增至 69 个，新增 `environment/change`，13 个已有根发生变化，没有删除。

| 对接点 | 上游变化 | codexhost 处理 |
| --- | --- | --- |
| 模型目录 | `models/catalog` 在辅助模型服务启用时返回 `auxiliarySlots` 和 `auxiliaryAutomatic`。默认 Web 配置包含该服务 | 校验任务描述和自动选择，允许具体模型、`primary` 或 `null`。对话仍使用原来的默认模型和推理选项 |
| 历史分页 | 移除 `session/page`，`session/events` 回显固定截止点 | 从 `0.2.2-rc.1` 起用 `session/events` 并要求 `cursor` 匹配 `throughSeq`。更早版本继续用 `session/page`，允许不回显截止点 |
| 响应标识 | `assistant/message`、`assistant/attempt` 的 `finish` 可带 `requestId`、`traceId`。失败对象新增 `traceId`，涉及尝试、`llm/retry` 和 `turn/end` | 实时流和历史共用非空字符串校验，两个标识可以单独出现，不改变回合结果或重试策略 |
| 工作区环境 | 工作区会话在首次跟随已保存环境时写入必读事件 `environment/change` | 只接受非空 `id`，不生成 Item，不更改目录和授权。工作目录仍以原有目录事件为准 |
| 摘要请求 | `compaction/summary` 记录省略节点 `omittedSeqs` 和工具结果裁剪预算 `toolResultLimits` | 省略节点须来自 `shadowedSeqs` 且不重复。头尾保留长度与原生裁剪标记必须放得进预算。摘要请求的裁剪不改变历史替换范围 |
| 图片与输出上限 | 图片引用可带 `coordinateSpace`，影响 11 个持久化根。助手 `max-tokens` 结束原因可带实际降低后的 `maxTokens` | 现有解析已兼容。各项持久化变化涉及的根有重叠 |
| 启动与凭据 | npm 包、`dsh web` 参数、就绪行与登录 cookie 保持兼容。凭据服务加载失败时 Web 直接启动失败 | 沿用托管启动与鉴权。有效的 `.credentials.yaml` 仍为版本 1，账号余额读取无需改动 |
| Remote 与消息来源 | `$events` 增加 `auxiliary-model/changed` 通知，搜索切到 `searchStream`，新增 `resumeQueue`。普通 Fork 只接受已存储的切点，不再通过 `origin` 创建旁支 | 通知走已有 emit 路径。Adapter 不调用搜索或 `resumeQueue`，Fork 传明确的 `atSeq`。新建、列表、跟随、控制、提示、取消、改模型、权限目录、命令与问答的现用参数保持兼容。用户输入仍按原生来源投影 |

## 0.4.0-rc.1 真实 CLI 验证

macOS 27.3.1 arm64、Node.js `v24.23.0`、npm `11.21.3`。两版均从 npm 按精确版本隔离安装，核对 `dsh --version` 和包版本（含 CLI，新版 381 个、旧版 378 个）。使用临时 `DSH_HOME` 和本地 Messages SSE 模型桩。生命周期命令见下文“生命周期 Gate”。

修复前，原版 Adapter 的版本探测正常，完整连接、新建、列出导入候选与恢复都在模型目录检查处失败。为单独验证后续路径，修复前的专项探针只在测试连接中滤掉两个辅助模型字段。连接、升级和生命周期对照均保留原始响应。修复后全部使用原始响应。

| 场景 | 修复前 | 修复后 |
| --- | --- | --- |
| 新版生命周期 Gate | 1 次在 `model-catalog` 失败 | 连续 10 次通过，单次约 5.23–5.59 秒，涵盖流式输出、取消、两种回退、冷恢复和活动关闭 |
| 旧版回归与升级 | 旧版创建后换新版，恢复被模型目录阻断 | 旧版 Gate 连续 3 次通过，约 5.15–5.53 秒。旧版创建后新版冷恢复，带两种响应标识继续对话成功 |
| 长历史 | 将分页窗口设为 1，`session/page` 返回 HTTP 404 | 相同探针成功。另用默认窗口创建 101 轮，冷恢复时调用 `session/events`，读回全部历史并继续到第 102 轮 |
| `x-ds-request-id` 或 `x-ds-trace-id` | 分别触发实时协议故障，冷恢复失败 | 两种情况均完成对话，冷恢复后继续成功 |
| HTTP 400 带追踪标识 | 报协议错误，历史无法打开 | 正确报告原生失败，冷恢复后继续成功 |
| 原生工作区会话 | 日志中的 `environment/change` 被当作未知必读事件 | 通过导入候选解析引用，读回原有回合并继续成功 |
| `/compact` 后首次摘要请求返回上下文超限 | 长工具结果与长输入两种会话均在压缩后冷恢复失败 | DSH 重试分别写入 `toolResultLimits` 和 `omittedSeqs`。两种会话都成功恢复并续聊 |

用 Adapter 的 V4 历史投影回放两版全部 `*.v4.jsonl`，按 fixture 约定补齐工具声明。旧版修复前后均为 393/395。新版从 337/371 提升到 369/371，新增的 31 份环境事件失败和 1 份摘要失败全部消失。两版剩余的 `web-search-account-billing` 和 `web-search-account-signout` 均使用非原生的 `tool-use` 结束原因，校验仍拒绝它们。

## 0.3.0-rc.5 源码审计与真实 CLI 验证

对照 [RC4 到 RC5 的固定标签](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.3.0-rc.4...dsh-v0.3.0-rc.5)，主要行为变化涉及 PowerShell 工具执行时缺省的 `description` 和转入后台的命令结果展示。未发现此次更新改变托管 Web 认证、Remote 接口或 V4 会话格式。

Windows x64、Node.js 24.19.0、桌面端内置 `dsh.cmd`，使用隔离的 `DSH_HOME`。

- `tools/gate-dsh/lifecycle.real.test.mjs` 使用本地 SSE 模型。保留历史回退后，原适配器在关闭时将短命子进程退出引发的 `taskkill` 128 视为清理失败。修复后实测再次出现 128，确认根进程已终止且报错的后代均已退出，完整通过流式输出、取消、空历史及保留历史回退、冷恢复、继续对话与活动关闭。
- 另用自定义 Provider 和真实模型完成一轮流式对话。核对原生 V4 日志中的模型选择、思考强度及回复，关闭后新建适配器，恢复同一原生 Session 并读回历史。
- 此次未覆盖其他平台、完整 Desktop 壳内交互或全部工具行为。

## 0.3.0-rc.2 至 rc.3 源码审计

审计按固定 tag 进行。`dsh-v0.3.0-rc.1` → `dsh-v0.3.0-rc.3` 共 166 个提交（127 个非合并提交），其中到 `rc.2` 为 68 个，前一个 tag 都是后一个的祖先。`docs/persistence-schema.json` 的 68 个持久化根在三个版本间完全相同，`session-format-catalog` 仍为 `currentVersion: 4`；持久化变更记录只改了文档链接。

括号中先写变化首次出现的预发布版本，再写 DSH 升级指南的条目；条目目录名是升级前的版本。

| 对接点 | 0.3.0-rc.1 → rc.3 | codexhost 处理 |
| --- | --- | --- |
| 提问请求 | `user-questions/request` 增加可选的 `timeout: {id}`，与 `wait` 二选一；配套新增 Remote `userQuestions/watchTimeout`（剩余时间流）与 `holdTimeout`（永久取消截止）。到期时 DSH 以 `ASK_TIMED_OUT` 拒绝提问并取消事件（`rc.3`，DSH `c79e59dc25`，升级指南没有提到） | **需要**：按形状接受，只含非空 `id`，不与 `wait` 同时出现，授权提问也可携带。截止交给 DSH，不设置 Host `expiresAt`：Host 到期会回答 `ASK_CANCELLED`，CUA 会把它记为用户已关闭首次使用说明，之后的应用授权就不再限时。不调用 `watchTimeout` 与 `holdTimeout` |
| Computer use | `rc.2` 起改为内置插件，开关 `ui-cua.enabled`，默认关闭（`v0.3.0-rc.1/cua-bundle-retired`）；`rc.3` 起在 macOS 与 Windows 默认开启（`v0.3.0-rc.2/cua-default-enabled`），并默认提供 `computer-use` skill（`v0.3.0-rc.2/computer-use-skill`）。首次使用说明、应用访问授权与系统输入授权默认带 30 秒截止时间，只有同一次调用里刚关闭首次说明后的应用授权不限时（`rc.3`） | 无单独改动：托管的 `dsh web` 使用默认 `web` profile，`rc.3` 起会话默认带 `cua_run_code`，依赖上一行。三种提问的其他字段 `0.3.0-rc.1` 已接受 |
| Chat 预设 | 只提供 `web_search` 与 `web_fetch`，省略工作目录行（`rc.3`，`v0.3.0-rc.2/chat-tools`） | 无：codexhost 不选择 agent preset |
| `agent-loop.agents` 旧配置 | 不再导致启动失败，改为忽略并警告（`rc.2`） | 无 |
| `dsh web` 启动参数、就绪行、登录 cookie、`$events` 转发事件清单、`session/*`、`models/catalog`、`commands/execute`、`userQuestions/answer`、`permissionPresets/catalog` | 不变 | 无 |
| `$DSH_HOME` 下的 `.credentials.yaml`、`.env` 与 `cordis.patch.yml`（应用内登录与余额查询读取） | 凭据包无改动；关闭 CUA 时写入的 `ui-cua` 条目不含 Provider 或凭据关键词 | 无：余额查询不会因此跳过 |

## 0.3.0-rc.2 至 rc.3 真实 CLI 验证

环境：macOS 27.2（arm64）、Node.js `v24.23.0`、npm `11.21.3`、Vitest `4.1.10`。三个版本都从 npm 隔离安装，`dsh --version` 与目标版本一致，`dsh-*` 子包各为同一版本（`0.3.0-rc.2`、`rc.3` 各 378 个）。`0.3.0-rc.3` 在审计当天发布到 npm `next`，发布前用 tag 源码打包安装做过同样的探测，结果一致；源码打包不含 CUA 原生 helper，需在本机另行构建，否则不会注册 `cua_run_code`。全部验证都用本地 Messages SSE 模型桩和隔离的 `DSH_HOME`，不调用真实计费模型。

| 生命周期 Gate | 修复前 Adapter（upstream main `483ea507`） | 修复后 Adapter |
| --- | --- | --- |
| `0.3.0-rc.1` | 见上一版本的验证 | 连续 3 次通过，约 3.8–4.6 秒 |
| `0.3.0-rc.2` | 连续 3 次通过，约 4.0–4.2 秒 | 连续 3 次通过，约 3.9–4.3 秒 |
| `0.3.0-rc.3` | 1 次通过，约 4.1 秒 | 连续 10 次通过，约 4.2–4.7 秒 |

Gate 不触发 Computer use，所以修复前也能通过。另用一次性探测触发 CUA 提问：模型桩第一步返回 `cua_run_code`（代码为 `cua.getApp("Calculator")`），收到工具结果后回复；`$DSH_HOME/cordis.patch.yml` 把 `cua-macos` 的 `approvalTimeoutMs` 缩短为 5 秒。授权只拒绝或等待超时，没有实际操作应用。

| 场景（`0.3.0-rc.3`） | 修复前 | 修复后 |
| --- | --- | --- |
| 默认配置下模型可用的工具 | 含 `cua_run_code` | 同左 |
| 不作答 | 回合约 1.6 秒失败：`protocolError`，“DeepSeek Harness sent an invalid user question request”，Host 看不到提问；随后关闭 Adapter 报 “cleanup did not complete” | 首次使用说明与应用授权依次投影为提问，各自到期后由 DSH 关闭，Host 交互以 `cancelled` 结束；模型收到 `APP_ACCESS_TIMED_OUT`，回合成功 |
| 首次说明选 “Got it”，应用授权选 “Deny” | 同上 | 两个交互都以 `responded` 结束，应用授权不再限时；模型收到 `APP_ACCESS_DENIED`，回合成功 |
| 关闭后冷恢复，再继续一个不调用 CUA 的回合 | 历史 1 个回合，继续成功 | 同左 |
| 在 `0.3.0-rc.2` 开启 CUA 建会话并拒绝应用授权，换 `0.3.0-rc.3` 冷恢复后再调用 | 未运行 | `rc.2` 的提问不带截止时间，作答正常；`rc.3` 上首次说明与应用授权都由 DSH 到期关闭，回合成功 |

探测是一次性脚本，没有纳入仓库。另外用 codexhost 的 V4 历史投影回放 DSH 自带的全部 `*.v4.jsonl`，口径同上一版本：

| 快照 | 修复前 | 修复后 |
| --- | --- | --- |
| `0.3.0-rc.1` | 391/393 | 391/393 |
| `0.3.0-rc.2` | 391/393 | 391/393 |
| `0.3.0-rc.3` | 392/394 | 392/394 |

剩下的失败是两个手写快照 `session/web-search-account-billing` 与 `session/web-search-account-signout`，原因同上一版本。提问不写入会话日志，新增的 `session/cua-approval-timeout` 快照修复前也能回放，回放覆盖不到本次的问题。

## 0.2.2-rc.3 至 0.3.0-rc.1 源码审计

审计按固定 tag 进行。`dsh-v0.2.2-rc.2` → `dsh-v0.3.0-rc.1` 共 5019 个提交（3767 个非合并提交），其中 `0.2.2-rc.2` → `0.2.2-rc.5` 只有 19 个，前一个 tag 都是后一个的祖先。四个版本的 `session-format-catalog` 仍为 `currentVersion: 4`，迁移链没有新增版本。

### 0.2.2-rc.3 至 rc.5

`docs/persistence-schema.json` 的 66 个持久化根与 `0.2.2-rc.2` 完全相同，codexhost 使用的接口没有变化，三个版本都不需要改动：

- `0.2.2-rc.3`：新增导入 DeepSeek 官网对话的实验插件，调整网页端工作区选择与会话导出归档。
- `0.2.2-rc.4`：模型因内容安全拒答时，请求以 `CONTENT_REFUSED` 失败，并带上拒答说明。codexhost 按普通模型失败处理。
- `0.2.2-rc.5`：未指定搜索提供方时，DeepSeek 模型路由上的会话改用 Messages 搜索，多写一条 `web/deepseek-search-llm-request`；该事件 Adapter 早已接受。

### 0.3.0-rc.1

持久化根由 66 个变为 68 个：新增 `action-cards/decision` 与 `workspace-root/change`；`JsonlHeaderLine`、`SessionHeader`、`agent/inbox/spliced`、`developer/message`、`session/title-llm-request`、`system/message`、`user/message` 七条变化，没有删除。对应 DSH `docs/persistence-changes/` 中 16 条同版本变更。

括号中先写变化首次出现的预发布版本，再写 DSH 升级指南的条目；条目目录名是升级前的版本，所以可能早于前者。

| 对接点 | 0.2.2-rc.5 → 0.3.0-rc.1 | codexhost 处理 |
| --- | --- | --- |
| token 换 cookie | cookie 名、前缀 `v1` 与签名内容的 `version: 1` 不变，签名内容新增 `deviceKind`、`nonce`、`loginAt`（`0.3.0-alpha.1`，DSH `ebc989b996`，升级指南没有提到） | **需要**：仍校验版本、授权地址与有效期，不再因其他成员拒绝。DSH 自己的解码器也把它们当作可选 |
| 模型目录 | `session/modelCatalog` 删除，改为 `models/catalog`，返回结构不变（`0.2.3-alpha.4`，`v0.2.3-alpha.3/models-remote`） | **需要**：按 `dsh --version` 选择端点 |
| 会话 header 的 `cwd` | 新建会话记录 `realpath` 后的目录，以前记录请求中的原样路径；旧会话不改写，Fork 沿用源会话的值（`0.2.3-alpha.2`） | **需要**：header 等于请求的目录或其真实路径都接受，其他值仍拒绝；Fork 子会话的目录与源会话比较 |
| `workspace-root/change` | 新增的必需事件 `{cwd, host?: {id, cwd}}`，记录进出 worktree 等 Host 操作对会话目录的改动；模型工具 `working_directory` 移除（`0.2.3-alpha.2`，`v0.2.2-rc.3/working-directory-tool-removed`）。`0.2.3-alpha.*` 曾把 `host` 写作 `environment`，DSH 仍能读 | **需要**：按形状接受，两种写法都认，不生成 Item；之后的相对媒体路径按新目录解析 |
| `action-cards/decision` | 新增的必需事件 `{cardId, action, phase, data?}`，记录推荐卡片的忽略与进度；所属插件在 Web 默认组合中（`0.2.3-alpha.2`） | **需要**：按形状接受，不生成 Item |
| 会话 `origin` | 除 `subagent` 外新增 `side`（旁支对话，`0.2.3-alpha.3`）与 `rewind`（回退产生的替代会话，`0.3.0-alpha.1`），出现在 header 与 `session/list` | **需要**：三种都接受，其他值仍拒绝。导入列表不列 `side`，与 `subagent` 相同，也与 DSH 侧栏一致；`rewind` 按普通会话列出 |
| 授权提问 | intent 用可选的 `remember: {approve, reject}` 取代 `always`，选项随之多出一对（`0.3.0-alpha.1`，DSH `6b3127bf88`）；目前只由 CUA 插件发出 | **需要**：接受 `remember`，选项必须与动作一一对应；`always` 保留给旧版本 |
| `dsh web` 启动参数、就绪行、401 指纹、`HEAD /api/session.export` flush、`/api/remote.mux` 帧格式、`$events` 的转发事件清单 | 不变；mux 的写入改为按连接排队 | 无 |
| `session/create`、`follow`、`page`、`control`、`prompt`、`selectModel`、`commands/execute`、`userQuestions/answer` | codexhost 使用的参数与返回值不变 | 无 |
| `session/fork` | 新增可选 `origin: "side"` | 无：codexhost 不传 |
| `permissionPresets` | 新增 `set` | 无：继续用 `/permission` 命令 |
| `session/control` 投影 | 一批追加的事件合并为一帧，新增 `workingDirectory`、`actionCards` 等投影 | 无：按通用键值保存 |
| 消息来源 | 新增插件引用、IM、CUA、自动恢复、待办提醒等来源 | 无：来源只要求非空且不是 `plugin` 的 kind，只有 `kind: "user"` 投影为用户输入 |
| Thread 委派凭据桥接 | `shellEnv` 扩展不变；插件路由默认要求登录 | 无：Adapter 的请求本来就带登录 cookie |
| Node.js | `engines` 提高到 `^24.22.3 \|\| >=26.13.1` | 无：由安装 DSH 的用户满足 |

## 0.2.2-rc.3 至 0.3.0-rc.1 真实 CLI 验证

环境：macOS 27.2（arm64）、Node.js `v24.23.0`、npm `11.21.3`、Vitest `4.1.10`。五个版本都从 npm 隔离安装，`dsh --version` 与目标版本一致，`dsh-*` 子包各为同一版本（`0.3.0-rc.1` 为 379 个）。`0.3.0-rc.1` 在审计时尚未发布到 npm，单项对照用的是从 tag 源码构建打包安装的版本，方法同 `0.2.2-rc.2`，另需给 `scripts/build.ts` 加 `--stage-dsh-docs`，否则 `release:pack` 拒绝打包。npm 11 安装脚本的处理同 `0.2.1-rc.1`。全部验证都用本地 Messages SSE 模型桩和隔离的 `DSH_HOME`，不调用真实计费模型。

| 生命周期 Gate | 修复前 Adapter（upstream main `d835e16d`） | 修复后 Adapter |
| --- | --- | --- |
| `0.2.2-rc.2` | 1 次通过，约 7.0 秒 | 连续 3 次通过，约 5.6–5.7 秒 |
| `0.2.2-rc.3` | 1 次通过，约 7.0 秒 | 连续 3 次通过，约 5.7 秒 |
| `0.2.2-rc.4` | 1 次通过，约 7.1 秒 | 连续 3 次通过，约 5.7 秒 |
| `0.2.2-rc.5` | 1 次通过，约 7.1 秒 | 连续 3 次通过，约 5.7–5.9 秒 |
| `0.3.0-rc.1` | 连接诊断即失败：`protocolError`，“Modern DSH Web returned an invalid session cookie”，stage 为 `startup` | 连续 10 次通过，约 3.9–4.0 秒 |

`0.3.0-rc.1` 的第一处不兼容会挡住后面的，所以另用逐项加上修复的 Adapter 副本对照，右栏是最终代码在 npm 包上的结果：

| 场景（DSH `0.3.0-rc.1`） | 缺少对应修复 | 完整修复 |
| --- | --- | --- |
| 只修 cookie，跑 Gate | 连接诊断失败：`unavailable`，`session/modelCatalog` 返回 HTTP 404，stage 为 `model-catalog` | 通过 |
| 项目路径经过符号链接 | 新建即失败：“journal opening snapshot failed: DSH V4 journal header is malformed”。`0.2.2-rc.2` 上正常 | 新建、回合、冷恢复都成功 |
| 项目路径的大小写与磁盘不一致（默认的 macOS 卷） | 同上 | 新建、回合、最后回合回滚、冷恢复都成功 |
| 启用实验插件 `experimental-worktree` 与 `experimental-tool-worktree`，模型调用 `enter_worktree` | 回合中途故障：“Modern history contains an unknown required event”，冷恢复同样失败 | 回合、冷恢复与继续的回合都成功 |
| 用原生 `session/fork` 建一个 `side` 会话 | 导入列表整个失败：“returned an invalid Session origin” | 列表正常，不含 `side` 会话；直接打开它成功 |

修复后在 `0.3.0-rc.1` 上另外确认：子代理回合、冷恢复与继续；提问投影为选择题并可取消；委派桥接注入四个 `DSH_CODEXHOST_*` 变量，Thread ID 正确；在 `0.2.2-rc.2`、`0.2.2-rc.5` 上建的会话换到 `0.3.0-rc.1` 后冷恢复并继续。

探测是一次性脚本，没有纳入仓库。另外用 codexhost 的 V4 历史投影回放 DSH 自带的全部 `*.v4.jsonl`，口径同 `0.2.2-rc.2` 一节；那一节失败的 2 个 `offloadImages` 快照已由 #1993 修复：

| 快照 | 修复前 | 修复后 |
| --- | --- | --- |
| `0.2.2-rc.2` | 294/295 | 294/295 |
| `0.2.2-rc.3` | 295/296 | 295/296 |
| `0.2.2-rc.4`、`0.2.2-rc.5` | 296/297 | 296/297 |
| `0.3.0-rc.1` | 379/393：8 个卡在 `workspace-root/change`，3 个卡在 `action-cards/decision`，1 个卡在 `side` header | 391/393 |

剩下的失败是手写快照（`recording: authored`）`session/web-search-account-billing`，`0.3.0-rc.1` 另有 `session/web-search-account-signout`。两者的 finish reason 都不在 DSH 的 `FinishReasonMap` 中，不是兼容问题。

## 0.2.2-rc.2 源码审计

审计按固定 tag 进行：`dsh-v0.2.2-rc.1` → `dsh-v0.2.2-rc.2`（1568 个提交，其中 1105 个非合并提交，`0.2.2-rc.1` 是其祖先）。`session-format-catalog` 仍为 `currentVersion: 4`，迁移链没有新增版本。

`docs/persistence-schema.json` 的持久化根由 65 个变为 66 个：新增 `team/mode`；`subagent/catalog`、`team/task`，以及共用消息来源的 `user/message`、`developer/message`、`agent/inbox/spliced`、`session/title-llm-request` 共六条 digest 变化，没有删除。对应五条同版本持久化变更：`2026-10-19-session-team-mode`、`2026-10-27-retry-control-input`、`2026-10-27-subagent-settlement-attribution`、`2026-11-02-subagent-catalog-names`、`2026-11-02-team-task-owner-names`。Agent Team 由实验包改为 base 组合中的 `@deepseek-ai/dsh-agent-team`，新 Session 默认关闭。

| 对接点 | 0.2.2-rc.1 → 0.2.2-rc.2 | codexhost 处理 |
| --- | --- | --- |
| npm 包、`dsh` 命令、`--version`、`dsh web` 启动参数、就绪行、token 换 cookie、401 指纹、`HEAD /api/session.export` flush、`/api/remote.mux` | 不变：`apps/cli` 只新增安装入口并在 User-Agent 中带 profile 名；`bundle/web-app`、`client/connection` 的 `browser-auth.ts`、`api/gateway` 与导出路由源码没有改动 | 无 |
| `session/follow`、`session/page`、`session/control`、`session/fork`、`session/list`、`session/modelCatalog`、`session/selectModel`、`session/updateQueue`、`userQuestions/answer`、`permissionPresets/catalog`、`commands/execute` | 控制器与所属插件的源码不变；session-controller 只改了 prompt、子代理归属判断，并新增一个投影 | 无 |
| `$events` | 转发事件新增 `web/providers-changed`（emit），帧格式不变 | 无：emit 帧不按事件名处理 |
| `session/prompt` | 空 `content` 表示“继续生成”：只在最近一个回合以可继续的模型错误结束、且没有待处理输入时接受，写入 `source.kind: "retry"`、内容为空的 `user/message`。接受判定改为从日志找回已接受的 requestId，包括已被移出队列的输入 | 无：codexhost 不发送空 prompt，也不复用 requestId；`retry` 来源通过校验，不投影为用户输入 |
| 新增投影 `conversationContinuation` | 值为可继续的 `turn/end` 序号或 `null` | 无：control store 按通用键值保存，远低于每个 Session 256 个键的上限 |
| 子代理归属与用户提问 | 只按 header 的 `origin: "subagent"` 判断，不再看运行时归属 | 无 |
| 子代理工具 | `send_message`、`interrupt_agent` 的 `agent_id` 改为 `agent`，`list_agents` 的行格式改变，回执与署名使用名称 | 无：codexhost 不解析这些工具的参数与结果 |
| `subagent/catalog` | 新建的本地与外部子代理都写第 3 版，带同级唯一的 `name`（以小写字母开头、最多 32 个字符、不能是 `lead`），mode 只有 `continuable` 与 `external`（DSH 升级指南 `v0.2.2-alpha.3/subagent-names`）。修复前模型一创建子代理，Session 就在回合中途故障 | **需要**：接受第 3 版；`name` 必填并按同一规则校验，`continuable` 必须带 `label` |
| `team/mode` | 新增的必需日志事件 `{enabled}`，记录按 Session 保存的 Team 选择；`agent-team` 配置 `defaultEnabled: true` 时在 Agent 创建时写入（`v0.2.1-rc.2/session-team-mode`） | **需要**：列入已知事件，只允许布尔 `enabled`，不生成 Item |
| `team/task` | 任务快照新增可选 `ownerName`，与 `ownerId` 一起记录（`v0.2.2-alpha.3/subagent-names`） | **需要**：接受 `ownerName`，必须同时带 `ownerId` 且为非空字符串 |
| 消息来源 | 新增 `retry`；子代理结算通知新增 `stopReason`；运行时上下文的文本包在 `<system-reminder>` 中 | 无：来源只要求非空且不是 `plugin` 的 kind，只有 `kind: "user"` 投影为用户输入 |

第 1 版目录项不是 rc.2 新增的：v3 → v4 会话格式迁移遇到无法还原描述的子会话时，写入 `{version: 1, mode: "unknown"}`（`session-format-v3-to-v4/src/migration.ts`），DSH 的 schema 允许第 1 版的 mode 为 `one-shot`、`continuable` 或 `unknown`。Adapter 以前只接受第 0、2 版，带这类子会话的旧会话迁移后打不开；现在按 DSH 的 schema 接受第 1 版，`continuable` 仍必须带 `label`。没有用真实 CLI 触发（需要旧版本写出、子会话描述无法还原的会话），由单元测试覆盖。

## 0.2.2-rc.2 真实 CLI 验证

环境同 `0.2.2-rc.1`：macOS 27.0.1（arm64）、Node.js `v24.21.0`、npm `11.19.0`、Vitest `4.1.10`。`0.2.2-rc.2` 尚未发布到 npm，GitHub Release 也没有附件，因此从 tag 源码构建：`pnpm install --frozen-lockfile`，按 official 配置构建产物（`scripts/build.ts --scope artifacts --profile official`），`pnpm run release:pack --family dsh` 打出 374 个 tarball，再参照 DSH 的 `verify-packed-install` 以 `file:` 依赖隔离安装。`dsh --version` 为 `0.2.2-rc.2`，`@deepseek-ai/dsh` 及 373 个 `dsh-*` 子包版本一致。`0.2.2-rc.1` 从 npm 隔离安装（319 个子包）。npm 11 安装脚本的处理同 `0.2.1-rc.1`；另外不能加 `--omit=optional`，否则 koffi 缺少平台预编译包，改为从源码编译并失败。全部验证都用本地 Messages SSE 模型桩和隔离的 `DSH_HOME`，不调用真实计费模型。

| 验证 | 修复前 Adapter（upstream main `67a18a4f`） | 修复后 Adapter |
| --- | --- | --- |
| 生命周期 Gate，`0.2.2-rc.2` | 1 次通过，约 6.5 秒（Gate 不创建子代理，也不开启 Team） | 连续 10 次通过，记录耗时的 5 次约 6.5–6.7 秒 |
| 子代理：模型调用 `subagent`（`name: "checker"`），DSH 在父会话写入第 3 版目录项 | 回合中途 Session 故障：`protocolError`，“Modern history known event has an incompatible schema”。故障后 DSH 继续执行：父回合收到工具结果并回复、子代理运行、结果投递触发下一个父回合，共 3 次模型请求；关闭 Session 报 “native execution stop was not confirmed before the Session fault”；冷恢复失败，错误同上 | 回合成功；冷恢复后有 2 个回合（第 2 个由子代理结果投递触发），之后的回合成功 |
| Team 默认开启：`$DSH_HOME/cordis.patch.yml` 设 `agent-team` 的 `defaultEnabled: true` | 新建会话即失败：`protocolError`，“Modern history contains an unknown required event”，没有发出模型请求 | 日志首部为 `team/mode {enabled: true}`；新建、冷恢复与继续的回合都成功 |
| 升级：在 `0.2.2-rc.1` 上委派一次（v0 目录项），换到 `0.2.2-rc.2` 冷恢复后再委派（第 3 版目录项） | — | 同一日志中两版目录项并存，冷恢复与继续委派都成功 |
| 生命周期 Gate，`0.2.2-rc.1` | — | 连续 3 次通过，每次约 5.6–5.9 秒 |

`team/task` 的 `ownerName` 没有用真实 CLI 触发（需要 Team 模式下由模型把任务分配给有名字的成员）；mode 为 `external` 的第 3 版目录项也没有。两者由单元测试与快照回放覆盖。

探测是一次性脚本，没有纳入仓库：模型桩实现 Messages SSE，父回合的首个请求返回 `subagent` 工具调用；`DSH_HOME` 中的 `session.v4.jsonl.zstd` 由多个 zstd 帧组成，用 `zstd -dc` 读取。

另外用 codexhost 的 V4 历史投影回放 DSH 自带的全部 `*.v4.jsonl`（包括子会话文件，所以数量与 `0.2.2-rc.1` 一节的口径不同），工具目录的占位符与工具名列表换成最小声明，补回连续序号和固定时间：

- `0.2.2-rc.2`：修复前 252/295 通过，32 个卡在第 3 版目录项，8 个卡在 `team/mode`。修复后 292/295：`acp` 7/7、`web` 34/34、`session` 203/204、`sdk` 48/50。`sdk` 的 2 个是已知的 `offloadImages`；`session/web-search-account-billing` 是 `recording: authored` 的手写快照，finish reason 为 `tool-use`，DSH 的 `FinishReasonMap` 没有这个值，源码也不会写出。
- 只绕过第 3 版目录项与 `team/mode` 时，`session/team-task-inbox` 还会卡在 `ownerName`；修复后通过。
- `0.2.2-rc.1`：修复前后都是 265/267，另外 2 个是 `offloadImages`。

## 0.2.2-rc.1 源码审计

审计按固定 tag 进行：`dsh-v0.2.1-rc.5` → `dsh-v0.2.2-rc.1`（2623 个提交，`0.2.1-rc.5` 是其祖先）。`session-format-catalog` 仍为 `currentVersion: 4`，迁移链没有新增版本。

逐条比对两个 tag 的 `docs/persistence-schema.json`（65 个持久化根）：只有 `user/message`、`developer/message`、`agent/inbox/spliced` 与 `session/title-llm-request` 四条的 digest 变化，没有新增或删除。四条共用消息来源类型，变化来自三条同版本变更：`2026-10-13-liveshare-share-viewer-principal`、`2026-10-22-action-card-status`、`2026-10-25-skill-catalog-incomplete`。`0.2.2-rc.1` 的 schema 文件新增了结构节点，`0.2.1-rc.5` 只有 digest 与类型名，因此另按类型名比对：真正变化的只有 `MessageSource`、`SkillCatalogSource`，以及 `Principal` 换成 `ShareViewerPrincipal`；其余是内嵌消息的父类型。标题请求源码只多了类型声明。

日志格式之外，session-controller 经过重构，codexhost 使用的几个 Remote 接口随之变化：

| 对接点 | 0.2.1-rc.5 → 0.2.2-rc.1 | codexhost 处理 |
| --- | --- | --- |
| npm 包、`dsh` 命令、`--version`、`dsh web` 启动参数、就绪行、token 换 cookie、401 指纹、`HEAD /api/session.export` flush | 不变：`apps/cli` 只改 import，`browser-auth.ts` 没有改动；导出另增 `/api/session.markdown` | 无 |
| `/api/remote.mux` | 默认协商 `permessage-deflate`，不少于 1024 字符的帧压缩发送 | 无：`ws` 客户端默认协商并解压，`maxPayload` 按解压后计算 |
| `$events` | 转发事件新增 `llm/models-updated`、`plugin-manager/update-state`（emit），帧格式不变 | 无：emit 帧不按事件名处理 |
| `session/control` 的 `projection` 帧 | 由每个键一帧 `{sessionId, key, value, seq}` 改为每个已提交事件一帧 `{sessionId, seq, changes: [{key, val}]}`（DSH 升级指南 `v0.2.2-alpha.2/projection-event-frames`） | **需要**：两种格式都接受。`changes` 非空、键不重复、不超过每个 Session 的键数上限，每项正好是 `{key, val}`；逐项沿用原有的过期、同序号与冲突规则 |
| `session/page` | 返回值多了 `cursor`（本页的截止点），`throughSeq` 改为可选，`page` 成为 `events` 的弃用别名 | **需要**：接受带 `cursor` 的页面，`cursor` 必须等于请求的 `throughSeq` |
| `session/follow` | 新增可选 `activate`；省略时不再自动恢复冷 Agent（`v0.2.1-rc.3/session-follow-activation`）。首帧结构不变 | **需要**：始终发送 `activate: true`。旧版本 schemastery 的对象解析会丢弃未声明字段，`0.1.7-rc.1`、`0.2.0-rc.2` 实测接受 |
| `session/fork` 与子会话 header | 普通 Fork 的子会话不再写 `parentSession`（`v0.2.1-rc.3/independent-session-forks`），`isSeeded` 与 `session/end-seed` 不变 | **需要**：`parentSession` 存在时仍须等于源会话；缺失时照常逐条比对继承前缀 |
| `session/modelCatalog` | 模型条目新增可选 `badge`：`text` 为字符串或含 `en` 的翻译，`tone` 为 `neutral` / `info` / `success` / `warning`。只来自 DeepSeek 官方 `/models` 列表的声明 | **需要**：按形状校验后丢弃，不改模型标签 |
| `user-questions/request` | intent 新增 `kind: "approval"`：固定的允许、拒绝及可选的始终允许动作，必须带 `detail`、单个问题、不带 `wait`。目前只由实验性 CUA 插件发出 | **需要**：按同样的约束接受，投影为不允许自由输入的选择题；`subject` 与 `display` 只校验不下传。修复前 codexhost 会让该 Session 以 `protocolError` 故障 |
| `modelSelection` 投影 | 改由 AgentLoop 在 Host 级注册，键名与 `{lastUsed, next}` 视图不变 | 无 |
| `session/selectModel` | 未传推理强度时不再写入适配器默认值 | 无：codexhost 对有推理档位的模型总是显式传值 |
| `session/list` | 行结构不变；摘要不再带 `imageLimits`、`contextBreakdown`、`contextPressure` | 无：列表只读 `title`，上下文占用来自已打开 Session 的投影 |
| 其他 Remote 方法 | 新增 `events`、`observeEvent`、`observeProjections`、`state`、`observeState`、`wait`，没有删除 | 无 |
| 消息来源：`action-cards`、`skill-catalog` 的 `incomplete`、share-viewer `principal` | 见上文三条持久化变更 | 无：来源只要求非空且不是 `plugin` 的 `kind`，只有 `kind: "user"` 投影为用户输入；补定向测试 |
| `permissions` 投影 | 初始权限改在 Agent 创建时写入 | 无 |

## 0.2.1-rc.3 至 rc.5 源码审计

`dsh-v0.2.1-rc.2` → `dsh-v0.2.1-rc.5` 共 19 个提交（13 个非合并提交）。`docs/persistence-schema.json` 以及 `session`、`sdk`、`acp` 快照均无变化，`packages/session`、`packages/core`、网关与 remotes 的源码无变化，`apps/cli` 只改了测试。

- `0.2.1-rc.3`：官方 API key 路由在模型目录未自定义时跟随 `GET https://api.deepseek.com/models`，首次访问最多等待 5 秒（codexhost 的单次调用超时为 10 秒）。`session/modelCatalog` 只取 `id`、`name`、`description`、`reasoning`，空分组由 DSH 过滤，推理档位来自内置模型信息，所以结构不变。其余是网页端导航自定义与统计。
- `0.2.1-rc.4`：ACP 与 MCP 诊断不再写入 ACP stdout；codexhost 使用 `dsh web`。
- `0.2.1-rc.5`：网页端思考块渲染。

三个版本 codexhost 都无需改动。`0.2.1-rc.3` 引入的模型列表到 `0.2.2-rc.1` 可能带 badge，见上节。

## 0.2.2-rc.1 真实 CLI 验证

环境：macOS 27.0.1（arm64）、Node.js `v24.21.0`、npm `11.19.0`、Vitest `4.1.10`。`0.2.2-rc.1`、`0.2.1-rc.5`、`0.2.1-rc.4`、`0.2.1-rc.3`、`0.2.1-rc.2`、`0.2.0-rc.2`、`0.1.7-rc.1` 分别用 `npm install --prefix <临时目录>` 隔离安装，`dsh --version` 与目标版本一致，`@deepseek-ai/dsh-*` 子包依次为 319、295、295、295、294、277、266 个且均为同一版本；安装脚本的处理同 `0.2.1-rc.1`。全部验证都用本地 SSE 模型桩和隔离的 `DSH_HOME`，不调用真实计费模型。

| 验证 | 修复前 Adapter（upstream main `ca4bfafb`） | 修复后 Adapter |
| --- | --- | --- |
| 生命周期 Gate，`0.2.2-rc.1` | 新建会话即失败：`protocolError`，“DeepSeek Harness control stream emitted an invalid frame”。连接诊断仍为 `ready`，没有发出模型请求 | 连续 5 次通过，每次约 5.4–5.7 秒 |
| 升级探测：在 `0.2.1-rc.5` 上建会话，换到 `0.2.2-rc.1` 继续 | 能打开，历史完整；下一条消息启动失败，错误同上，没有发出模型请求 | 继续的回合成功 |
| 生命周期 Gate，`0.2.1-rc.3`、`rc.4`、`rc.5` | — | 各连续 3 次通过，每次约 5.3–6.2 秒 |
| 生命周期 Gate，`0.2.1-rc.2`、`0.2.0-rc.2`、`0.1.7-rc.1` | — | 各 1 次通过，分别约 6.6、3.5、3.7 秒 |

单项对照：在修复后的源码上分别去掉一项修复、重新构建，DSH 为 `0.2.2-rc.1`。

| 探测 | 去掉该项修复 | 完整修复 |
| --- | --- | --- |
| 分页：建 110 个回合（220 条消息，超过 follow 首屏的 200 条），换新 Adapter 冷恢复 | 恢复失败：`protocolError`，“session/page returned an invalid page” | 110 个回合完整，之后的回合成功；`0.2.1-rc.5`、`0.1.7-rc.1` 上同样成功 |
| Fork：两个回合后在第一个回合的 checkpoint Fork | 失败：DSH 已创建子会话，codexhost 校验失败、未接纳 | 子会话有 1 个回合。`DSH_HOME` 中子会话 header 为 `isSeeded: true`、没有 `parentSession`；`0.2.1-rc.5`、`0.1.7-rc.1` 的子会话仍带 `parentSession`，同样接纳 |
| 崩溃恢复：无人值守完全访问模式下，bash 执行 `sleep 30` 时 SIGKILL 托管的 `dsh web`，用新 Adapter 恢复 | 与完整修复相同 | 约 1.6 秒恢复。回合以 `nativeFailure`（“DeepSeek Harness Turn ended with 'interrupted'”）结束，bash Tool Item 为 failed，内容为 DSH 补写的“结果未知”说明；下一个回合成功，模型收到补写的 `tool_result`。与 `0.2.1-rc.5` 相同 |

去掉 `activate` 后，崩溃恢复没有观察到差别：DSH 读取会话时已经补写中断的工具结果，下一次 prompt 也会创建 Agent。保留它是为了让 `0.2.2` 打开会话时的行为与 `0.1.7-rc.1` 至 `0.2.1-rc.5` 一致（打开即恢复 Agent）。

探测是一次性脚本，没有纳入仓库：模型桩实现 Messages SSE；崩溃探测让 DSH 调用 `bash`（`0.2.2-rc.1` 要求 `description` 参数）；Fork 探测从 `DSH_HOME` 解压 `session.v4.jsonl.zstd` 读取子会话 header。

另外用 codexhost 的 V4 历史投影回放 DSH 自带的全部 V4 会话快照，工具目录的占位符与工具名列表换成最小声明，补回连续序号和固定时间：

- `0.2.2-rc.1`：`session` 161 个、`web` 31 个、`acp` 7 个全部通过；`sdk` 37 个中 35 个通过，另外 2 个是已知的 `offloadImages`（见“未验证的边界”）。新增的 `web/creation-recommendations` 含 `action-cards` 来源，也通过。
- `0.2.1-rc.5`：`session` 145 个、`web` 26 个、`acp` 7 个全部通过；`sdk` 26 个中 24 个通过，原因相同。

本次修复不改历史投影，回放结果修复前后相同。

模型 badge 与授权提问没有用真实 CLI 触发：badge 只在 DSH 请求官方 `https://api.deepseek.com/models` 且得到声明时出现；授权提问由需要手动启用、仅限 macOS 的实验性 CUA 插件发出。两者由单元测试覆盖。

## 0.2.1-rc.2 源码审计

审计按固定 tag 进行：`dsh-v0.2.1-rc.1` → `dsh-v0.2.1-rc.2`（9 个提交，456 个文件，其中绝大部分只是包版本号）。`session-format-catalog` 仍为 `currentVersion: 4`。除版本号外，实质改动只有三类：辅助搜索请求新增 `thinking`、新增 DeepSeek Search/Fetch API 插件、网页端的 “1017” 模型标签。

为了不靠人工通读漏项，审计另外逐条比对了两个 tag 的 `docs/persistence-schema.json`（64 个持久化根）：只有 `event:web/deepseek-search-llm-request` 一条的 digest 变化，没有新增或删除。用同样的方法比对 `0.2.0-rc.2` → `0.2.1-rc.1`，变化的 9 条（新增 `job/registered`、`job/settled`、`working-directory/change`，变化 `session/title-llm-request`、`subagent/catalog`、`tool/ptc-dispatch`，以及 `user/message`、`developer/message`、`agent/inbox/spliced` 共用的来源类型新增 `principal`）与上一节的处理一致，没有遗漏。

| 对接点 | 0.2.1-rc.1 → 0.2.1-rc.2 | codexhost 处理 |
| --- | --- | --- |
| npm 包、`dsh` 命令、`dsh web` 启动参数、就绪行、认证、`/api`、`$events`、flush、`session/*`、`session/list` | 不变：`packages/api`、网关与 CLI 没有代码改动 | 无 |
| `web/deepseek-search-llm-request` | 请求体新增可选 `thinking: {"type":"disabled"}`。默认的 `web-search-deepseek` 提供者每次搜索都写入 | **需要**：接受该成员，其他取值与额外成员仍拒绝 |
| DeepSeek Search/Fetch API（`web-deepseek-api`） | 新插件，随基础包注册；默认仍选用 Messages 搜索与本地 HTTP 抓取，在设置里打开 “Use the new Web Search API” 才改用它。它的调用不写辅助请求事件，工具调用与结果照常记录；`deepseek-fetch` 快照回放通过 | 无 |
| “1017” 模型标签 | 先在模型包追加显示名、随后还原；最终只新增网页端标签插件 `ui-deepseek-model-label-1017`，模型目录与模型 id 不变 | 无 |

修复前的 Adapter 在 `0.2.1-rc.2` 上的首次 `web_search` 调用就会让 Session 故障（`protocolError`），而 DSH 里的原生回合照常执行完。

## 0.2.1-rc.2 真实 CLI 验证

环境同 `0.2.1-rc.1`：macOS 27.0.1（arm64）、Node.js `v24.21.0`、npm `11.19.0`、Vitest `4.1.10`。`0.2.1-rc.2` 用 `npm install --prefix <临时目录>` 隔离安装，`dsh --version` 为 `0.2.1-rc.2`，`@deepseek-ai/dsh-*` 子包 294 个且均为同一版本；安装脚本的处理同上。全部验证都用本地 SSE 模型桩和隔离的 `DSH_HOME`，不调用真实计费模型。

| 验证 | 修复前 Adapter（本 PR 的前 4 个提交，`f913c88e`） | 修复后 Adapter |
| --- | --- | --- |
| 搜索探测，`0.2.1-rc.2` | `web_search` 失败，Session 故障：`protocolError`，“Modern history known event has an incompatible schema”。日志里的搜索请求带 `thinking: {"type":"disabled"}`；故障后 DSH 继续请求模型并执行完回合 | 回合成功；`web_search` 成功；搜索请求带 `thinking: {"type":"disabled"}` |
| 搜索探测，`0.2.1-rc.1`（对照） | 回合成功；搜索请求没有 `thinking` | 回合成功；搜索请求没有 `thinking` |
| 生命周期 Gate，`0.2.1-rc.2` | 连续 3 次 1/1 通过（Gate 不调用 `web_search`） | 连续 5 次 1/1 通过，每次约 5.5 秒 |
| 生命周期 Gate，`0.2.1-rc.1`、`0.2.0-rc.2` | — | 各 1 次 1/1 通过，分别约 5.5 秒、3.7 秒 |
| 工具探测，`0.2.1-rc.2` | — | 回合成功；`bash`、`working_directory` 两个 Tool Item 均成功；原生日志含 `reasoningEffort: off` 的标题请求、`job/registered`、`job/settled`、`working-directory/change` |

搜索探测是一次性脚本，没有纳入仓库：模型桩先让 DSH 调用 `web_search`（`queries: ["probe query"]`）；DSH 的搜索提供者通过 `DEEPSEEK_SEARCH_BASE_URL` 把辅助 Messages 请求发到同一个桩，桩返回含 `web_search_tool_result` 的非流式响应；之后模型回复文本。会话以无人值守的完全访问模式创建，之后从隔离 `DSH_HOME` 读回原生日志。

另外用 codexhost 的 V4 历史投影回放 `0.2.1-rc.2` 自带的全部 V4 会话快照：

- `session` 目录 145 个：修复前 144 个通过，唯一失败的 `web-search-endpoint-guidance` 失败在 `web/deepseek-search-llm-request`；修复后 145 个全部通过。
- `web` 目录 26 个、`acp` 目录 7 个均通过。
- `sdk` 目录 26 个中 24 个通过。`inline-image-prompt`、`minimal-image-compaction` 在 `0.2.1-rc.1` 上同样失败，原因与 `0.2.1-rc.2` 无关，见“未验证的边界”。

## 0.2.1-rc.1 源码审计

审计按固定 tag 进行：`dsh-v0.2.0-rc.2` → `dsh-v0.2.1-rc.1`（1916 个提交），只核对 codexhost 实际使用的对接点。`session-format-catalog` 仍为 `currentVersion: 4`，迁移链没有新增版本；新增的同版本日志变更见 DSH `docs/persistence-changes/` 中 2026-09-13 至 2026-10-13 的记录。

| 对接点 | 0.2.0-rc.2 → 0.2.1-rc.1 | codexhost 处理 |
| --- | --- | --- |
| npm 包、`dsh` 命令、`--version`、`dsh web --no-open --host 127.0.0.1 --port 0` | 不变；`--host` 改为接受任意具体 IP 字面量并拒绝通配地址，新增 `--public-url`、`--tls-cert`/`--tls-key` | 无 |
| 就绪行、token 换 cookie、401 指纹 | 就绪行去掉 LAN 后缀，地址取自监听 origin，对 `127.0.0.1` 仍为 `http://127.0.0.1:<port>/?token=…`；HTTP 下浏览器 cookie 仍为 v1、属性不变；401 正文与头不变 | 无 |
| `/api` Unary、`/api/remote.mux`、`$events`、`$events/result` | 新增 API 调用方身份与资源访问控制，以及 `/connect` 签发的 v2 API cookie；浏览器 cookie 仍映射为 owner Peer（`interactions: answer`），访问不受限，`$events/result` 要求与事件流同一 Peer，codexhost 两者都用同一浏览器 cookie | 无 |
| `HEAD /api/session.export` flush、`session/*` 各请求参数、流式 chunk、`userQuestions`、`permissionPresets/catalog`、`commands/execute` | 不变；`session/fork` 新增可选 `allowMigration`（默认 true） | 无 |
| `session/create` | 改为“复用指定的空白会话，否则另铸 id”，返回的 id 可能与请求不同 | 无：codexhost 总是请求新的 UUID，DSH 不存在该会话时按原 id 创建 |
| `session/list` | 每行新增 `formatStatus`（`current` / `migration-required`） | **需要**：接受该字段，不影响导入候选 |
| Session Format 新增事件 | `job/registered`、`job/settled`（每个 bash/pwsh 调用与 workflow 都写，包括前台命令）、`working-directory/change`（`working_directory` 工具或目录恢复） | **需要**：按精确形状校验，log-only，不生成 Item |
| Session Format 同版本字段 | 标题请求可选 `reasoningEffort`（路由支持推理时写入，DeepSeek 模型为 `off`）；`tool/ptc-dispatch` 可选 `meta`；`subagent/catalog` v2（mode `external`）；`user-rpc` 来源可选 `principal`（仅非 owner 写入） | **需要**：前三项放行；`principal` 不影响 codexhost |

修复前的 Adapter 在 0.2.1-rc.1 上会因前两类日志记录让 Session 故障（`protocolError`），且历史中含这些记录的 Thread 之后无法打开。

## 0.2.1-rc.1 真实 CLI 验证

环境：macOS 27.0.1（arm64）、Node.js `v24.21.0`、npm `11.19.0`、Vitest `4.1.10`。`0.2.1-rc.1` 与 `0.2.0-rc.2` 分别用 `npm install --prefix <临时目录>` 隔离安装，`dsh --version` 与目标版本一致，`@deepseek-ai/dsh-*` 子包依次为 293、278 个且均为同一版本。npm 11 默认拦截依赖的安装脚本，需对 `@deepseek-ai/dsh-subprocess-local`、`node-pty`、`koffi` 执行 `npm install-scripts approve` 后 `npm rebuild`，与 npm 10 默认执行这些脚本的结果一致。全部验证都用本地 SSE 模型桩和隔离的 `DSH_HOME`，不调用真实计费模型。

| 验证 | 修复前 Adapter（upstream main `1aa9f65d`） | 修复后 Adapter |
| --- | --- | --- |
| 生命周期 Gate，`0.2.1-rc.1` | 首个回合即 `session.faulted`：`protocolError`，“Modern history known event has an incompatible schema”（标题请求的 `reasoningEffort`） | 连续 8 次 1/1 通过，每次约 5.7 秒 |
| 生命周期 Gate，`0.2.0-rc.2` | — | 连续 5 次 1/1 通过，每次约 3.4 秒 |
| 工具探测，`0.2.1-rc.1` | 同上，在模型发出第一个工具调用前故障 | 回合成功；`bash`、`working_directory` 两个 Tool Item 均成功；原生日志依次含 `reasoningEffort: off` 的标题请求、`job/registered`、`job/settled`、`working-directory/change` |
| 工具探测，`0.2.0-rc.2` | — | 回合成功；`bash` 成功，`working_directory` 按预期失败（该版本没有此工具）；日志不含上述新增记录 |

工具探测是一次性脚本，没有纳入仓库：模型桩依次让 DSH 调用 `bash`（`echo PROBE_OK`）与 `working_directory`（`cd nested`）再回复文本，会话以无人值守的 `danger-full-access` 创建，之后从隔离 `DSH_HOME` 读回原生日志。

Gate 的模型桩按输入标记判定主请求，而 DSH 并发发出的会话标题请求会把首条输入嵌进提示词。`0.2.1-rc.1` 调整了标题生成时机，修正前该误判在 6 次运行中出现 5 次；诊断显示两条“重叠”的请求都是标题请求。模型桩现按 `0.1.7` 起各版本共用的标题提示词识别标题请求，不计为主请求，也不挂起。

另外，用 codexhost 的 V4 历史投影回放 DSH 自带的全部 V4 会话快照：`0.2.0-rc.2` 的 24 个修复前后均通过；`0.2.1-rc.1` 的 144 个修复前 44 个失败（`job/registered` 34 个、`working-directory/change` 6 个、`subagent/catalog` 2 个、`tool/ptc-dispatch` 2 个），修复后全部通过。快照没有标题请求，`reasoningEffort` 由单元测试和上面的真实 CLI 结果覆盖。

## 0.2.0 源码审计

审计按固定 tag 进行：`dsh-v0.1.7-rc.2` → `dsh-v0.2.0-rc.1`（261 个提交）→ `dsh-v0.2.0-rc.2`（187 个提交），只核对 codexhost 实际使用的对接点。两个 0.2.0 tag 的 `packages/session/session-format-catalog/src/generated.ts` 均为 `currentVersion: 4`，最新迁移包仍是 `session-format-v3-to-v4`。

| 对接点 | 0.1.7-rc.2 → 0.2.0-rc.1 | 0.2.0-rc.1 → 0.2.0-rc.2 | codexhost 处理 |
| --- | --- | --- | --- |
| npm 包、`dsh` 命令、`--version`、`dsh web` 启动参数、就绪行与认证 | 不变 | 不变（CLI 只新增 `dsh plugin --profile desktop`） | 无 |
| Session Format | V4，没有新增持久化变更记录 | V4；新增同版本变更 `2026-09-21-user-question-reply`，`user/message` 与 `agent/inbox/spliced` 中的消息可带 `user-question-reply` 来源 | 不投影为用户输入；补历史与实时回归测试 |
| 补写的 `tool/result` | 失败的 step 也由 `ToolCallRecovery`（`packages/core/session/src/repair.ts`）补写；崩溃恢复与 Fork 种子自 0.1.7 起已有 | 不变 | 历史与实时都接受精确形状 |
| `user-questions/request` | 不变 | 可选限时模式（`packages/interaction/tool-ask-user/src/timed.ts`）：请求带 `wait: { callId, timed? }`；新增 `userQuestions` Remote（`answer`、`attachWait`）；gateway 新增内部 `hasLiveClient()` | 接受 `wait`；支持同一回合内的迟到回答 |
| PTC dispatch（`packages/core/tools/src/ptc.ts`）、权限预设（`packages/interaction/permission-presets`） | 不变 | 不变 | 纳入 #412 |
| Unary RPC、`$events`、`HEAD /api/session.export` flush、Fork 与队列命令 | codexhost 使用的部分不变 | 不变 | 无 |

rc.1 没有限时提问，`wait` 与迟到回答只出现在 rc.2。逐项差异与决策见归档的 [design](../../../openspec/changes/archive/2026-09-30-support-dsh-020rc-v4-only/design.md)。

## 0.1.7 至 0.2.0 真实 CLI 验证

环境：Linux x86_64（内核 5.10.134-19.8.al8）、Node.js `v22.23.2`、npm `10.9.8`、Vitest `4.1.10`。四个版本分别用 `npm install --prefix <临时目录>/<版本> @deepseek-ai/dsh@<版本>` 隔离安装。`dsh --version` 与目标版本一致，所有 `@deepseek-ai/dsh-*` 子包也是同一版本（依次为 267、273、278、278 个）。

全部验证都用本地 SSE 模型桩和隔离的临时 `DSH_HOME`，不调用真实计费模型。下文的探测脚本是一次性脚本，没有纳入仓库；它们直接调用最终代码构建出的 Adapter，步骤按下文描述可以复现。

### 生命周期 Gate

```bash
CODEXHOST_DSH_REAL_COMMAND=<临时目录>/<版本>/node_modules/.bin/dsh \
  npx vitest run --config tests/vitest.config.js tools/gate-dsh/lifecycle.real.test.mjs
```

| 版本 | 结果 | Vitest 耗时 |
| --- | --- | --- |
| `0.2.0-rc.2` | 1/1 通过 | 5.89 秒 |
| `0.2.0-rc.1` | 1/1 通过 | 6.04 秒 |
| `0.1.7-rc.2` | 1/1 通过 | 6.43 秒 |
| `0.1.7-rc.1` | 首次失败（见下）；随后 3 次复跑均 1/1 通过 | 6.02 / 6.00 / 5.97 秒 |

Gate 覆盖托管 Web 启动、inspect/create、流式增量、取消及 HTTP 流停止、空/保留历史回滚、冷恢复、继续输入、默认配置保持、源历史不变、活动关闭和请求无重叠。它不覆盖原生 Fork、工具调用恢复和限时提问，这些由下面的探测验证。

`0.1.7-rc.1` 首次运行在“请求无重叠”断言上失败：模型桩收到 `FIRST_INPUT` 请求时，另一个响应尚未结束。原因是模型桩的判定方式：用户消息中含 `FIRST_INPUT`、`HOLD_INPUT` 或 `THIRD_INPUT` 就算主请求。DSH 并发发出的会话标题请求会把首条输入嵌进提示词（“Generate the session title from this JSON array of human messages: …”），与主请求时间重叠时就被误判。失败记录中同一 Session 有两条单消息的 `FIRST_INPUT` 请求，与这一解释一致；标题生成代码在 `0.1.7-rc.1` 与 `rc.2` 之间没有变化。因此判定为模型桩的时序问题，不是 CLI 或 Adapter 缺陷。本变更没有修改 Gate。

### 权限与 Fork

四个版本各运行一次，结果相同：

- 检测得到 `read-only`、`workspace-write`、`danger-full-access` 三个模式，默认 `workspace-write`，并公布可切换能力。
- 以 `read-only` 新建会话，在会话内切换到 `workspace-write`，状态和快照均确认新值。
- 跑两个回合后，在第一个回合的 checkpoint（`v4-turn-end:26`，locator 为当前版本）Fork。子会话只继承第一个输入，权限为 `workspace-write`，能继续新回合；源会话历史不变。
- locator 版本不一致的 checkpoint 返回 `invalidRequest`，`v3-turn-end:` 前缀返回 `checkpointNotFound`；两次拒绝后源会话都没有变化。
- 换新的 Adapter 冷恢复源会话和子会话，历史与权限均保持；把 Session Ref 的 locator 改为 `0.1.5-rc.2` 后仍可恢复。
- 无人值守委派新建成功，原生模式为 `danger-full-access`。

### 旧会话迁移

先用本机全局安装的 `0.1.5-rc.2`（231 个 `@deepseek-ai/dsh-*` 子包均为 rc.2）以 headless profile 回答一次任务，写出 `session.v3.jsonl.zstd`。然后用最终的 Adapter 和 `0.2.0-rc.2`，以 `0.1.5-rc.2` locator 恢复：

- DSH 打开时把会话迁移到 V4。历史为 1 个回合（`v4-turn-end:17`），返回的 Ref locator 更新为 `0.2.0-rc.2`。
- 继续新回合成功。
- 迁移前的 `v3-turn-end:1` checkpoint 在修改前以 `invalidRequest` 拒绝；在迁移后的 V4 checkpoint Fork 成功。

回滚最后一个回合失败（`protocolError`），且没有创建新会话。原因不在迁移：回滚要先读取源会话的 agent preset，用来重建或校验替换会话，而 headless profile 写出的 Session header 没有 `agentPreset`。用 `0.2.0-rc.2` headless 直接生成的 V4 会话同样失败。这一 fail-closed 检查自 `7ba0868c` 起就存在，本变更没有改动。codexhost 通过托管 Web 创建的会话带有 `agentPreset`（例如 `standard`），不受影响。

### 工具调用恢复

模型桩在第一步并行请求 `bash`（`sleep 30`）和 `read`。第一个 Tool Item 开始约 0.8 秒后，用 SIGKILL 结束托管的 `dsh web` 进程，再用新的 Adapter 恢复。四个版本结果相同：

- DSH 补写 `interrupted-tool-result-toolu_sleep-21` 和 `interrupted-tool-result-toolu_read-22`。前者为 `ToolOutcomeUnknownError`/`TOOL_OUTCOME_UNKNOWN`，`sourceEventSeqs` 指向其 `tool/call`；后者为 `ToolNotStartedError`/`TOOL_NOT_STARTED`。
- 恢复成功。该回合以 `nativeFailure`（“DeepSeek Harness Turn ended with 'interrupted'”）结束，两个 Tool Item 均为 failed。
- 修复前的 Adapter（`1d0fc521`，即 upstream main 加 #412）在 `0.1.7-rc.2` 与 `0.2.0-rc.2` 上恢复失败：`protocolError`，“Modern history contains an unmatched tool/result”。

进程被杀后，原 Session 报告 `session.faulted`，关闭时可能报告无法确认原生停止，这些都是预期结果。失败的 step（`0.2.0-rc.1` 起）和 Fork 种子里的补写结果没有用真实 CLI 触发；它们与崩溃恢复共用同一套结果形状，由按 0.2.0 源码形状编写的定向测试覆盖。

### 限时提问与迟到回答

限时提问只有 `0.2.0-rc.2` 支持，且 DSH 自带 preset 默认仍是阻塞模式。探测在隔离 `DSH_HOME` 的 `profiles/web/cordis.patch.yml` 中覆盖 `preset-standard`，把 `tool-ask-user` 设为 `mode: timed`、`timeout: 3`（秒）。模型桩第一步调用 `ask_user_question`（一个问题，选项 A/B），第二步调用 `bash`，第三步回复。

| 场景 | 第二步 `bash` | 结果 |
| --- | --- | --- |
| 迟到回答 | `sleep 4` | 1.5 秒出现提问；约 4.5 秒 DSH 到期，工具返回 pending，提问保持打开。5.1 秒提交回答，Adapter 调用 `userQuestions/answer` 被接受；第三步的模型请求收到 `[{"id":"pick","selected":["B"]}]`。回合于 8.6 秒成功，提问以 `responded` 关闭，没有产生自主回合 |
| 到期不答 | `sleep 1` | 回合约 5.6 秒结束，提问以 `expired` 关闭 |
| 及时回答 | `sleep 4` | 1.5 秒回答，工具正常返回，提问以 `responded` 关闭 |

“及时回答”的最终回复文本是 “No answer”，因为模型桩只统计 `answer_to_pending_question` 形式的迟到回复，与 Adapter 无关。修复前的 Adapter（`1d0fc521`）在迟到回答场景中直接故障：`protocolError`，“DeepSeek Harness sent an invalid user question request”（拒绝 `wait` 字段）。

改为“原生结果出来后再回复”（见下文）之后，用同一探测复测了三种场景，关闭原因和模型收到的回复都与上表一致。及时回答现在要等该调用的 `tool/result` 写入才返回，实测多等 13 毫秒；迟到回答从提交到返回用了 9 毫秒。

支持范围限于同一回合：

- 只对 `wait.timed === true` 的提问生效。不显示倒计时，不调用 `attachWait`，由 DSH 按自身期限计时。
- 回答返回 `true` 时按 `responded` 关闭；返回 `false` 或业务失败（例如已有回复在排队）时按 `superseded` 关闭并返回错误；传输失败时提问保持打开。
- 原生结果未知时提交的回答先不返回。DSH 刚释放等待时会出现这种回答；及时回答恰好撞上到期时也会，因为 DSH 会静默丢弃这条回复。Adapter 等该调用的 `tool/result`（PTC 子调用为 `tool/ptc-dispatch`）后再处理：
  - 记录为 pending：改用 `userQuestions/answer` 送达，结果按上一条处理。
  - 记录为回答：及时回答说明 DSH 已收下，按 `responded` 关闭；释放后才提交的回答说明调用已在别处回答，按 `superseded` 关闭并返回错误。
  - 记录为失败（例如回合取消使提问以 `ASK_ABORTED` 结束）：模型没有收到回答，按 `cancelled` 关闭并返回错误。及时回答也是如此。
  - Session 故障或关闭时不再等待。
- 这段等待很短：`ask_user_question` 是独占调用，DSH 在回答或到期后立即写入结果。它也必须短，因为 Host 逐条处理 Desktop 输入，并等待回复结果。
- 跳过只在本地关闭，不写原生回复，与 DSH“关闭面板不产生回复”的语义一致。
- Host 回合结束前仍未回答的 continued 提问以 `expired` 关闭。不支持跨回合回答，恢复 Session 时也不重建 continued 提问。
- 迟到回答以 `user/message`（来源 `user-question-reply`）写入日志，不投影为用户输入。
- `0.2.0-rc.1` 及更早版本没有限时模式，提问行为不变。

### 过旧版本

用本机全局安装的 `0.1.5-rc.2` 检测：71 毫秒内返回 `unsupported`（stage `version`，不可重试）。提示列出四个支持版本、高于 `0.2.0-rc.2` 的版本可以尝试连接但适配度可能有限的说明，以及中英文升级命令。新建会话同样被拒绝。隔离的 `DSH_HOME` 仍为空，说明托管 Web 没有启动。

## #412：PTC 子调用显示与 V4 权限模式

本变更纳入 PR #412 的改动（原 5 个提交整理为本 PR 的前 2 个提交，作者不变），并删除它为 V0/V3 保留的分支。0.2.0 的 PTC dispatch 与权限预设源码和 0.1.7-rc.2 相同，所以两项修复同样适用于 0.2.0。

**PTC 子调用。** 显示规则见[消息修订、恢复与原生停止确认](dsh-edit-recovery.md)。事件语义依据 DSH `packages/core/tools/src/ptc.ts`：

- 开始事件在子调用真正开始时写入。
- 每个已开始的子调用恰好对应一条结束事件，取消也不例外。
- 两条事件都位于外层 `run_code` 的 `tool/result` 之前。

#412 的验证记录：在 Windows 上离线回放 9 个真实原生会话（V0/V3/V4 × standard/ptc），V4 ptc 会话中的 `pwsh`/`read`/`grep`/`glob` 子调用均显示为命令卡片，不再出现 `run_code` 卡片。本次没有用真实 CLI 触发 PTC 模式，Desktop 实时显示待手测。

**V4 权限模式。** DSH 0.1.7 起，`settings/describe` 的 `defaultPreset` 只剩普通字符串。可选模式改由进程级 `permissionPresets/catalog` 返回（`options`、`defaultOptions`、`defaultPreset`），会话 `permissions` 投影只有 `currentValue`。Adapter 的处理：

- 从该目录读取模式列表。DSH 对未组合的服务返回 `gateway/service-unavailable` 时隐藏选择器；其他错误仍使检测失败。
- 当前值为 `custom` 时照常显示，但从不作为可选项。
- `auto` 由实验性 Auto review 插件在运行中登记。出现在 catalog `options` 中时可选，但不能作为配置的默认值。插件晚于目录读取登记时，当前值为 `auto` 仍照常显示；重新检测会重新读取目录。

CodeRabbit 在 #412 上建议拒绝 catalog `options` 中的 `auto`，本变更不采纳。DSH `catalog()` 只在自动审批集成存活时把 `auto` 列入 `options`，此时 `/permission auto` 可被接受；拒绝它会让这类部署的检测整体失败。

#412 当时在 Windows、Node.js `v24.11.0`、DSH `0.1.7-rc.1` 上做过真实 CLI 验证：检测、带模式新建、会话内切换、冷恢复、无人值守委派，生命周期 Gate 1/1 通过（7.38 秒）。本次在 Linux 上对四个版本复验，见上文“权限与 Fork”。Auto review 插件未在本机启用，`auto` 只由单元测试覆盖。

## 移除 V0/V3

- 删除 V0（`0.1.2` 系列）与 V3（低于 `0.1.7-rc.1` 的其他版本）的 profile，把 V3/V4 两个 profile 合并为 `profiles/v4.ts`。同时删除 `modern/*` 与顶层 Adapter 中的格式分支、`settings/describe` 权限路径，以及 #412 的 `projectsPtcDispatches` 格式判断。所有默认 profile 改为 V4。
- 插件不再依赖 `@deepseek-ai/schemastery`（及其依赖 `@deepseek-ai/cosmokit`）；它只用于 V0/V3 的 `settings/describe` 权限解析。插件运行依赖只剩 `diff`、`ws` 和 `zod`。
- 删除 V0/V3 专用测试与 V3 夹具，共享用例改写为 V4 数据。
- 用户影响：`0.1.2`/`0.1.5` 用户必须先升级。升级后 DSH 在打开旧会话时迁移到 V4，已映射的 Thread 可以恢复（见上文“旧会话迁移”）。迁移前的 checkpoint 不能再用于 Fork；回滚最后一个回合始终从当前历史重新计算，不受影响。
- codexhost 不迁移、不改写原生 Session 文件，也不保证新日志可以由旧版 DSH 打开。

## 自动化测试与覆盖率

`npm run test:deepseek:coverage` 先构建 TypeScript，再运行整个 DSH Adapter。统计范围为 `packages/adapters/deepseek-harness/src/**/*.ts`，包含未执行文件，四项门槛均为 80%。HTML 与 JSON 摘要生成到 `coverage/deepseek-harness/`，不纳入 Git。

### 0.4.0-rc.1 对接

- `npm run test:deepseek:coverage` 通过 34 个文件、1,319 项测试。语句 88.62%，分支 83.95%，函数 93.48%，行 91.66%。
- `npx vitest run --config tests/vitest.config.js packages/adapters/deepseek-harness packages/renderer-extension/test/settings` 通过 61 个文件、1,597 项测试。保留上游实现、只加首轮回归用例时有 14 项失败。
- `npm run lint`、`npm run typecheck`、`npm run build:renderer` 通过。连接页从插件清单读取中英文版本说明。

### 0.3.0-rc.3 对接（含 0.3.0-rc.2）

在本次对接的最终代码上运行：**33 个文件、1221 项测试全部通过**。

| 指标 | 覆盖率 | 已覆盖 / 总数 |
| --- | --- | --- |
| 语句 | 88.56% | 7201 / 8131 |
| 分支 | 83.69% | 6089 / 7275 |
| 函数 | 93.42% | 1137 / 1217 |
| 行 | 91.54% | 6673 / 7289 |

同一代码上，DSH Adapter 与设置页测试一起运行 60 个文件、1471 项通过；`npm run lint`、`npm run typecheck`、`prettier --check`（Git 跟踪的文件）、`npm run build:renderer` 与 `git diff --check` 均通过。本次未改动 Rust。

新增的定向测试覆盖提问截止时间的正例（首次使用说明与授权提问带 `timeout`；DSH 到期取消后，迟到的回答不再发送）和 6 个反例。在改动前的源码上保留这些测试（Adapter 源码、manifest 与 Renderer 文案换回 upstream main），共 14 项失败：协议相关 1 项，版本列表相关 13 项。

### 0.3.0-rc.1 对接（含 0.2.2-rc.3 至 rc.5）

在本次对接的最终代码上运行：**32 个文件、1209 项测试全部通过**。

| 指标 | 覆盖率 | 已覆盖 / 总数 |
| --- | --- | --- |
| 语句 | 88.95% | 6830 / 7678 |
| 分支 | 84.36% | 5827 / 6907 |
| 函数 | 93.96% | 1090 / 1160 |
| 行 | 91.82% | 6328 / 6891 |

同一代码上，DSH Adapter 与设置页测试一起运行 56 个文件、1464 项通过；`npm run lint`、`npm run typecheck`、`prettier --check .`、`npm run build:renderer` 与 `git diff --check` 均通过。本次未改动 Rust。

新增的定向测试覆盖上文六处改动的正反例，以及按版本选择模型目录端点、符号链接项目目录的恢复与 Fork。在改动前的源码上保留这些测试（Adapter 源码、manifest 与 Renderer 文案换回 upstream main），共 27 项失败：协议相关 14 项，版本列表相关 13 项。

### 0.2.2-rc.2 对接

在本次对接的最终代码上运行：**28 个文件、1043 项测试全部通过**。

| 指标 | 覆盖率 | 已覆盖 / 总数 |
| --- | --- | --- |
| 语句 | 88.19% | 6132 / 6953 |
| 分支 | 83.83% | 5311 / 6335 |
| 函数 | 93.93% | 960 / 1022 |
| 行 | 91.12% | 5687 / 6241 |

同一代码上，DSH Adapter 与设置页测试一起运行 46 个文件、1277 项通过；`npm run lint`、`npm run typecheck`、`prettier --check .`、`npm run build:renderer` 与 `git diff --check` 均通过。本机没有 Rust 工具链，未运行 `cargo fmt --check`（本次未改动 Rust）。

新增的定向测试：

- 子代理目录：第 3 版的 `continuable`（带 `label`）与 `external`（带或不带 `label`）被接受，名称长度到 32 个字符；缺 `name`、名称为 `lead`、含大写字母、以数字开头、含 `/`、超过 32 个字符或不是字符串、`continuable` 缺 `label`、mode 为 `one-shot` 或 `unknown`、第 2 版带 `name` 都拒绝。
- 第 1 版目录项：mode 为 `unknown`（带或不带 `label`）、`one-shot` 与带 `label` 的 `continuable` 被接受；`continuable` 缺 `label`、mode 为 `external`、`label` 不是字符串、带 `name` 都拒绝，第 0 版的 `unknown` 也拒绝。同一日志中第 0、1、3 版目录项并存时接受。
- `team/mode`：`true` 与 `false` 被接受；缺 `enabled`、非布尔值、多余字段都拒绝。
- Team 任务：带 `ownerId` 与 `ownerName` 的任务被接受；只有 `ownerName`、`ownerName` 为空字符串或非字符串都拒绝。
- 实时回合：日志先写 `team/mode`，回合中再写第 3 版目录项与带 `ownerName` 的任务，回合照常成功，Session 不故障。
- 版本：`0.2.2-rc.2` 被识别为已验证版本，低版本提示逐字列出十一个版本。

在改动前的源码上保留这些测试（Adapter 源码、manifest 与 Renderer 文案换回 upstream main），共 24 项失败：协议相关 12 项（第 3 版目录项 3、第 1 版目录项 5、`team/mode` 2、Team 任务 1、实时回合 1），版本列表相关 12 项。

### 0.2.2 对接（0.2.1-rc.3 至 0.2.2-rc.1）

在本次对接的最终代码上运行：**28 个文件、1008 项测试全部通过**。

| 指标 | 覆盖率 | 已覆盖 / 总数 |
| --- | --- | --- |
| 语句 | 88.16% | 6121 / 6943 |
| 分支 | 83.75% | 5285 / 6310 |
| 函数 | 93.92% | 959 / 1021 |
| 行 | 91.11% | 5679 / 6233 |

同一代码上，DSH Adapter 与设置页测试（`packages/renderer-extension/test/settings`）一起运行 43 个文件、1213 项通过；`npm run lint`、`npm run typecheck`、`prettier --check .` 与 `git diff --check` 均通过。本机没有 Rust 工具链，未运行 `cargo fmt --check`（本次未改动 Rust）。

新增的定向测试：

- control 流：一帧多键的变更逐键生效并通知对应订阅与等待；同一帧内逐键套用过期、同序号与冲突规则；空列表、重复键、`value` 代替 `val`、缺 `val`、多余字段、空键、非法值或序号、缺 `sessionId`、新旧字段混用都按协议错误故障；键数超过上限报 `resourceLimit`。
- 分页：页面回显与请求相同的截止点时照常拼接；回显其他截止点、字符串或 `null` 时按协议错误失败并关闭 follow。
- follow 请求带 `activate: true`。
- Fork：子会话 header 没有 `parentSession` 时按继承前缀接纳；`parentSession` 指向其他会话时仍拒绝。
- 模型目录：字符串与翻译两种 badge 被接受且不改变目录；缺 `tone`、未知 `tone`、多余字段、空白文本、缺英文、非字符串翻译、非对象的 badge 都拒绝。
- 授权提问：带 `subject` 与 `display` 的 CUA 形状被投递，只保留动作标签；缺 `detail`、多选、选项与动作不一致、动作重复或为空、`subject` 缺名称、`display` 缺英文、带 `callId`、多个问题、带 `wait` 都拒绝；投影为 `allowOther: false` 的选择题，回答原样转发。
- 历史：share-viewer `principal` 的用户消息照常作为输入；`skill-catalog`（`incomplete: true`）与 `action-cards` 来源的消息不进入用户输入。这一项在改动前后都通过，用来防止回退。
- 版本：`0.2.1-rc.3`、`rc.4`、`rc.5` 与 `0.2.2-rc.1` 被识别为已验证版本，低版本提示逐字列出十个版本。

在改动前的源码上保留这些测试，共 24 项失败：协议相关 12 项（control 流 3、分页 1、follow 3、Fork 1、badge 2、授权提问 2；follow 的 3 项中有 2 项是断言完整 follow 参数的既有测试），版本列表相关 12 项。

### 0.2.1 对接（rc.1 与 rc.2）

在本次对接的最终代码上运行：**28 个文件、958 项测试全部通过**。

| 指标 | 覆盖率 | 已覆盖 / 总数 |
| --- | --- | --- |
| 语句 | 87.85% | 6019 / 6851 |
| 分支 | 83.36% | 5153 / 6181 |
| 函数 | 93.70% | 937 / 1000 |
| 行 | 90.81% | 5586 / 6151 |

同一代码上 `npm run lint`（ESLint 与包边界检查）、`npm run typecheck`、`prettier --check .`、`git diff --check` 和设置页测试（`packages/renderer-extension/test/settings`）均通过；本机未安装 Rust 工具链，没有运行 `cargo fmt --check`（本次未改动 Rust）。`openspec validate --strict` 中 `deepseek-versioned-web-protocol` 通过；`deepseek-harness-fast-session` 报“每条需求至少一个场景”，upstream main 上结果相同。

新增的定向测试：

- 日志记录：`job/registered`、`job/settled`（有无 `toolCall`、`detail`）、`working-directory/change`、带与不带 `reasoningEffort` 的标题请求、带 `meta` 的 `tool/ptc-dispatch`、v2 `external` 子代理目录项均被接受且拒绝多余字段；非法枚举、缺字段、空白 id、`toolCall` 缺 `rootCallId`、`reasoningEffort` 为空白、`tool/ptc-dispatch-start` 带 `meta`、v2 配 `one-shot` 与 v0 配 `external` 均被拒绝。
- 实时回合：bash 的 job 登记与结束、目录切换和带 `reasoningEffort` 的标题请求夹在工具调用与结果之间时，回合仍成功结束，Item 不变。
- 会话列表：`formatStatus` 为 `current`、`migration-required` 时照常作为导入候选，其他取值拒绝。
- 搜索请求：`web/deepseek-search-llm-request` 带与不带 `thinking: {type: "disabled"}` 均被接受；`thinking` 为 `enabled`、带 `budget_tokens`、缺 `type`、字符串、`null`，或请求体带其他成员时均被拒绝。
- 实时回合：搜索请求夹在工具调用与结果之间时，回合仍成功结束，Item 不变。
- 版本：`0.2.1-rc.1`、`0.2.1-rc.2` 被识别为已验证版本，低版本提示逐字列出六个版本并给出跟随 npm `latest` 的升级命令。
- 在改动前的源码上，`0.2.1-rc.1` 相关的日志、实时回合、会话列表与回放用例中 13 项失败；`0.2.1-rc.2` 的搜索请求用例中 3 项失败（接受带 `thinking` 的请求、实时回合、rc.2 回放），拒绝类用例在改动前后都通过。

V4 回放夹具 `packages/adapters/deepseek-harness/test/fixtures/dsh-021rc1-tool-call-turn.v4.jsonl` 与 `dsh-v0.2.1-rc.1` 的 `snapshots/session/tool-call-turn/session.v4.jsonl` 逐字节相同（该文件最后修改于 DSH `54c13688a853e78aa907ce175dbd39dd700378d8`，`snapshot.yml` 标记 `recording: live`）。它与 0.2.0-rc.2 夹具是同一场景，多出 bash 的 `job/registered`、`job/settled` 和 `tool/result` 的 `meta`，两者共用同一回放测试。

`dsh-021rc2-web-search-turn.v4.jsonl` 与 `dsh-v0.2.1-rc.2` 的 `snapshots/session/web-search-endpoint-guidance/session.v4.jsonl` 逐字节相同。该场景把搜索指向不可达的端点，所以 `web_search` 工具失败，回放断言 Item 依次为推理、失败的工具、回答。

### 0.2.0 对接（V4-only）

下面的结果在当时 PR 的第 11 个提交 `3ca7509b` 上运行：**25 个文件、882 项测试全部通过**。它取代归档任务 2.6 在删除 V0/V3 时记录的 876 项及当时的覆盖率；之后的提交又补了测试。

| 指标 | 覆盖率 | 已覆盖 / 总数 |
| --- | --- | --- |
| 语句 | 87.07% | 5738 / 6590 |
| 分支 | 82.73% | 4882 / 5901 |
| 函数 | 93.42% | 909 / 973 |
| 行 | 89.81% | 5326 / 5930 |

当时新增或改写的定向测试覆盖：

- 补写工具结果：未启动/已启动 × `forked`/`interrupted` 的正例，以及 id、错误码、`sourceEventSeqs`、内容不符的负例；实时与冷历史的 Item 身份一致，PTC `run_code` 不生成 Item。
- 限时提问：有无 `wait`、非法 `wait`、回放时 `wait` 不一致；continued、迟到回答的各种返回值；原生结果未知时先等结果再回复，覆盖补发被拒、传输失败后重试、及时回答遇到失败结果、故障与关闭；回合结束时 `expired`；`user-question-reply` 在实时与冷历史中都不投影为用户输入。
- 版本门槛：`0.1.2-rc.1`、`0.1.5-rc.3`、`0.1.7-alpha.2`、`0.1.7-rc.0` 拒绝，并逐字校验中英文提示；`0.1.7-rc.1`、`0.2.0-rc.2`、`0.2.0`、`1.0.0` 接受。
- Session Ref 与 checkpoint：无 locator、`0.1.5-rc.2` locator、`0.2.0-rc.2` locator 可恢复；`turn-end:`、`v3-turn-end:` 以及版本不一致的 checkpoint 在修改前拒绝。

V4 回放夹具 `packages/adapters/deepseek-harness/test/fixtures/dsh-020rc2-tool-call-turn.v4.jsonl`，与 `dsh-v0.2.0-rc.2` 的 `snapshots/session/tool-call-turn/session.v4.jsonl` 逐字节相同（该文件最后修改于 DSH `fb79a944f5eed29cdce0833006ac55a2478cbec4`，`snapshot.yml` 标记 `recording: live`）。DSH 快照省略事件 `seq`/`time` 并替换环境工具目录，回放测试只补回连续序号、固定时间和一个最小工具声明。

其他仓库检查，同样在 `3ca7509b` 上运行：

- 完整的 `npm run format:check`（Prettier 与 `cargo fmt`）、`npm run lint`（ESLint 与包边界检查）、`npm run typecheck` 和 `git diff --check` 均通过。
- 本变更改动的四份 OpenSpec 主规格 strict 校验通过。`openspec validate --all --strict` 有 23 项失败，与 `f813ba7b` 上的结果完全相同。
- 基于旧基线 `94e795f8` 时，`npm run typecheck` 与 `npm run lint` 只报 `tests/e2e/renderer-model-fast.spec.ts` 的既有错误（1 个 TS2379、11 个 `no-non-null-assertion`），当时只能确认本变更改动的文件 eslint 通过。upstream 已在 `7c520d24` 修复该文件；本 PR 改为基于 `f813ba7b` 后，这两条命令完整通过。
- `tests/release` 在设置了 `CODEX_HOME` 的环境中失败：测试只清除 `CODEXHOST_*` 与 `NODE_PATH`，模拟的官方 app-server 因此在真实 `CODEX_HOME` 中启动并退出。去掉该变量后 14 个文件全部通过，其中 DSH 插件运行依赖断言为 `diff`、`ws`、`zod`。
- 去掉 `CODEX_HOME` 后运行全量 `npm run test:typescript`（含 TypeScript 构建）：463 个文件中 447 个通过、14 个跳过、2 个失败；5243 项测试中 5201 项通过、40 项跳过、2 项失败。两项失败所在的包本变更没有改动，与 upstream main 相同：
  - WorkBuddy 的 “preserves the native failure when bridge cleanup also fails” 依靠目录权限制造 `EACCES`，本机以 root 运行不受权限限制。
  - Cursor CLI 的 “uses current WAL activity rather than only the checkpointed database timestamp”（随 upstream main 新增）在本机稳定失败，候选列表为空，原因未查。
- Host Runtime 的 “gives later plugins a full timeout after earlier plugins finish” 偶发超时：之前一次全量运行失败，单独运行和本次全量运行都通过。

## 未验证的边界

- `0.4.0-rc.1` 使用 macOS arm64 的 npm CLI 与本地模型桩。未测试 Windows、Linux、真实计费模型、浏览器账号登录与余额查询、Computer use 系统授权或完整 Desktop 外壳。连接页截图只覆盖隔离 Chrome 中的实际 Renderer 组件。

- 除上述 Thread 委派链路的真实模型验收外，其余版本对接场景未使用真实计费模型；Desktop 端到端显示（权限选择器、PTC 子调用卡片、回合继续输出时仍打开的提问、崩溃恢复后的 Thread、`unsupported` 提示）需人工在 Desktop 中验证。
- 0.2.0 系列的真实 CLI 验证只在 Linux 上运行；`0.2.1` 系列、`0.2.2` 系列、`0.3.0-rc.1` 至 `0.3.0-rc.3` 以及 `0.2.0-rc.2`、`0.1.7-rc.1` 的复验只在 macOS arm64 上运行，这些复验未覆盖其他平台。`0.3.0-rc.4` 与 `0.3.0-rc.5` 的验证范围见上表。
- `0.3.0-rc.3` 的提问截止时间只在 macOS 上用首次使用说明与应用访问授权触发，系统输入授权与 Windows 版 CUA 没有用真实 CLI 触发。codexhost 不显示 DSH 的倒计时，也不像 DSH Web 那样在用户切到该会话时永久取消截止（`holdTimeout`），所以未作答的 CUA 提问到期后一定按超时结束；Desktop 中这类提问的显示没有手测。
- `0.3.0-rc.1` 的授权提问 `remember` 已在 `0.3.0-rc.2`、`rc.3` 的 CUA 探测中由真实 CLI 发出，只选过拒绝，没有选择“始终”动作；会话来源 `rewind`（产生它的插件已在 rc.1 移除）只由单元测试覆盖；`action-cards/decision` 由单元测试与快照回放覆盖，没有在 DSH Web 中点击推荐卡片；`workspace-root/change` 只用 `enter_worktree` 触发，没有覆盖 SSH 等远程执行主机（`host`）。
- 会话目录只在打开时解析一次真实路径。Thread 建立后把项目路径上的符号链接改指别处，或目录删除后原有链接也不在，`0.3.0` 起新建的会话会因 header 不一致而拒绝打开，没有单独处理。
- `0.2.1-rc.1` 的 PTC 子调用 `meta` 与外部 Agent 子代理目录项只由 DSH 快照回放和单元测试覆盖，没有用真实 CLI 触发；Desktop 中 `0.2.1` 系列会话的显示未手测。
- `0.2.2-rc.1` 的模型 badge 与授权提问（`kind: "approval"`）只由单元测试覆盖：前者需要官方 `/models` 下发声明，后者由需手动启用、仅限 macOS 的实验性 CUA 插件发出。Desktop 的模型选择器不显示 badge。
- `0.2.2-rc.2` 由源码打包安装，不是 npm 上发布的产物；npm 发布后的包没有复验。Team 模式只用 `defaultEnabled` 配置触发，没有在 DSH Web 中手动切换；`team/task` 的 `ownerName` 与 mode 为 `external` 的第 3 版目录项只由单元测试与快照回放覆盖。Desktop 中子代理结果投递触发的回合如何显示，没有手测。
- `0.2.2-rc.1` 的 follow `activate` 在崩溃恢复与冷恢复后继续对话的探测中没有观察到可见差别，只按 DSH 升级指南与旧版本行为保留。
- `0.2.1-rc.2` 的搜索探测使用默认的 `web-search-deepseek` 提供者和本地桩。新增的 DeepSeek Search/Fetch API（Web search 设置开关，默认关闭）没有用真实 CLI 触发，只有 `deepseek-fetch` 快照回放；两个版本之间的 schema 比对显示它没有新增记录类型。
- `subagent/catalog` 第 1 版（DSH 迁移为未知子代理写入，0.1.7 起即存在）只由单元测试覆盖，没有用真实 CLI 触发迁移出这类目录项。
- 原生执行可能仍在时（例如托管 `dsh web` 被杀）关闭故障的 Session，`close()` 返回的拒绝要晚一步才有处理器，Node 先报告一次未处理的 Promise 拒绝（随后提示已异步处理）。`0.2.1-rc.5` 与 `0.2.2-rc.1` 上都复现，修复前的 Adapter 同样如此；在默认设置的独立 Node 进程中，它会使进程退出。Host Runtime 中的影响没有验证，未在本次对接中处理。
- 未用真实 CLI 触发 PTC 模式、失败的 step，以及 Fork 种子里的补写结果；Auto review 插件未启用。
- 不把默认配置下的验证推广到任意非默认 preset 或 profile；不证明独立第三方客户端或任意后台工具进程的退出。

## 历史记录

V0/V3 时期的验证记录（`0.1.2-rc.1`、`0.1.5-rc.1`/`rc.2`/`rc.3`，含 `0.1.5-rc.2` 的安装问题与当时的 CodeRabbit 复核）见本文改名前的版本：`git show 94e795f8:docs/harnesses/deepseek/dsh-015rc1-validation.md`。
