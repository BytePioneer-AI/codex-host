## MODIFIED Requirements

### Requirement: Streaming and control retain native semantics

V4 follow SHALL 按原生能力请求 Assistant stream，校验 baseline/start/chunk/end 的身份与顺序，在 durable settlement 后去重。模型、命令、权限、审批、问题、队列、停止和关闭 MUST 继续以原生确认作为成功依据。Assistant start 的结算查找 SHALL 仅检查 startedAfterSeq 之后的事件，不重复遍历已排除的历史前缀。control 投影帧、模型目录与提问 MUST 按各自的精确形状校验，新旧版本的形状都接受。

#### Scenario: Reconnect resumes an assistant attempt
- **WHEN** V4 的 live 连接中断后恢复 baseline 和已有 durable 事件
- **THEN** Adapter SHALL 恢复或明确结束对应尝试，且不重复完成 Host 回合或重复输出历史消息

#### Scenario: Slash command executes
- **WHEN** 用户提交已公开的原生命令或选择 permission mode
- **THEN** Adapter SHALL 发送 V4 接受的参数形式，并保留文本输入校验
- **AND** 是否成功 SHALL 由原生响应及所需状态读回决定

#### Scenario: An assistant starts at the current durable tail
- **WHEN** 新尝试的 startedAfterSeq 已指向当前历史末尾
- **THEN** 结算查找 SHALL 不读取历史前缀，随后仍正常发布实时文本

#### Scenario: One committed event changes several projections
- **WHEN** control 流发来 DSH 0.2.2 的 `projection` 帧：一个序号和一组 `changes`，每项为 `{key, val}`
- **THEN** Adapter SHALL 按该序号逐键应用，每个键沿用单键帧的过期、同序号与冲突规则
- **AND** `changes` 为空、键重复、项多出字段或缺 `val` 时 MUST 报协议错误，键数超过上限时 MUST 报资源上限

#### Scenario: A cold Session is followed
- **WHEN** Adapter 打开任一版本的 Native Session 并请求 follow
- **THEN** 请求 SHALL 要求 DSH 恢复该 Session 的 Agent，使打开行为在各已验证版本间一致

#### Scenario: The Model catalog is read
- **WHEN** 连接诊断或会话需要模型目录
- **THEN** Adapter SHALL 对 `0.2.3-alpha.4` 及以上的版本请求 `models/catalog`，对更早的版本请求 `session/modelCatalog`，两者按同一形状校验

#### Scenario: Auxiliary tasks have independent model choices
- **WHEN** `models/catalog` 包含可选的 `auxiliarySlots` 或 `auxiliaryAutomatic`
- **THEN** Adapter SHALL 校验任务标识、设置命名空间、本地化标签、默认模型与推理策略，以及可选的设置行与提示类型
- **AND** 自动选择 SHALL 接受模型选择、`primary` 或 `null`，不得覆盖对话默认模型。非法值与未知字段 MUST 触发协议错误

#### Scenario: A listed Model carries a badge
- **WHEN** 模型目录中的模型带 badge：文本为字符串或含英文的翻译，tone 为 neutral、info、success 或 warning
- **THEN** Adapter SHALL 接受该模型并保持原有的模型标签，不显示 badge
- **AND** 形状不符的 badge MUST 使目录按协议错误失败

#### Scenario: DSH asks for a permission decision
- **WHEN** 提问带 `approval` intent：单个问题、带详情、不带等待（可带截止时间），选项恰好是允许、拒绝及可选的始终允许动作，或 DSH 0.3.0 的一对“记住选择”动作（`remember`）
- **THEN** Adapter SHALL 将其投影为不允许自由输入的选择题，并原样转发所选动作
- **AND** 动作与选项不一致、多选、多个问题或带等待时 MUST 拒绝该提问

#### Scenario: DSH gives a question a deadline
- **WHEN** DSH 0.3.0-rc.3 的提问带 `timeout`：只含非空 `id`，不与 `wait` 同时出现，例如 Computer use 的首次使用说明与授权提问
- **THEN** Adapter SHALL 照常投影该提问，不设置 Host 截止时间，由 DSH 到期拒绝并取消事件后关闭 Host 交互
- **AND** `timeout` 形状不合法或与 `wait` 同时出现时 MUST 拒绝该提问

### Requirement: DSH executable versions are selected by native format validation

Adapter MUST 只接受单行规范 SemVer `--version` 输出，并以 `0.1.7-rc.1` 为最低版本：低于它的版本 MUST 在启动 Web 前以 `unsupported` 明确失败，提示 MUST 列出已验证版本、说明高于最新已验证版本的版本可以尝试连接但适配度可能有限，并给出升级方式；不低于它的版本 SHALL 使用 V4 profile 尝试托管 Web，且 MUST 经原生 Remote、历史和流式协议校验才能报告可用。版本号不是兼容证明；已验证版本列表 MUST 仅包含通过固定 tag 源码审计和真实 CLI 生命周期 Gate 的版本，当前为 `0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.0-rc.2`、`0.2.1-rc.1` 至 `0.2.1-rc.5`、`0.2.2-rc.1` 至 `0.2.2-rc.5`、`0.3.0-rc.1` 至 `0.3.0-rc.5` 与 `0.4.0-rc.1`。Legacy Host 协议不得恢复。

#### Scenario: Exact supported RC is selected
- **WHEN** `--version` 输出已验证的 `0.1.7-rc.1`、`0.1.7-rc.2`、`0.2.0-rc.1`、`0.2.0-rc.2`、`0.2.1-rc.1`、`0.2.1-rc.2`、`0.2.1-rc.3`、`0.2.1-rc.4`、`0.2.1-rc.5`、`0.2.2-rc.1`、`0.2.2-rc.2`、`0.2.2-rc.3`、`0.2.2-rc.4`、`0.2.2-rc.5`、`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.3.0-rc.5` 或 `0.4.0-rc.1`
- **THEN** Adapter SHALL 选择 V4 profile，并按原生协议完成连接诊断

#### Scenario: The login cookie carries additional signed members
- **WHEN** 托管 Web 换发的登录 cookie 除版本、授权地址与有效期外还带其他成员，例如 DSH 0.3.0 的设备与登录信息
- **THEN** Adapter SHALL 接受该 cookie，且不读取这些成员
- **AND** 版本、授权地址或有效期不合法时 MUST 仍以协议错误失败

#### Scenario: Installed DSH is older than the V4 line
- **WHEN** `--version` 输出低于 `0.1.7-rc.1` 的规范 SemVer，包括 `0.1.2`、`0.1.5` 系列及 `0.1.7` 的更早预发布版本
- **THEN** Adapter SHALL 在启动 Web 前返回 `unsupported`，说明最低版本、已验证版本、高于最新已验证版本的版本可以尝试但适配度可能有限，以及升级方式
- **AND** MUST NOT 启动托管 Web、读取 Session 或自动升级 CLI

#### Scenario: Different version is installed
- **WHEN** `--version` 输出不低于 `0.1.7-rc.1` 的其他规范 SemVer，或输出不符合单行规范 SemVer
- **THEN** 规范 SemVer SHALL 进入有界的 V4 原生协议尝试，格式不兼容时明确失败；非法版本输出 SHALL 在启动 Web 前失败
- **AND** 未经真实版本 Gate 的版本 MUST NOT 被列为“已验证”

### Requirement: Journal parsing is strict V4

已验证版本及不低于 `0.1.7-rc.1` 的版本 MUST 严格按 V4 读取日志，包括原生 `developer/message`、Fork 结束原因、来源和 surface 关系，以及 DSH 为未完成工具调用写入的合成结果。V0/V3 header 或事件 MUST 作为协议错误拒绝，Adapter 不再保留 V0/V3 解析路径。所有入口 MUST 有界校验；未知 required 事件 MUST 失败，原生 ignorable 事件 SHALL 仅按 V4 规则处理。非法远端整数 MUST 保持 protocolError，不能归类为可重试 unavailable。

#### Scenario: V4 journal is loaded
- **WHEN** 使用 `0.1.7-rc.1` 至 `0.4.0-rc.1` 中任一已验证版本创建、恢复、导入后打开或分页收到合法 V4 历史或实时事件
- **THEN** Adapter SHALL 验证 V4 header、已知事件、来源/替换关系和原生 Fork closers，并只向公共 Harness 输出可表示的内容
- **AND** 系统与开发者指令 MUST NOT 被伪装成用户输入或 Assistant 回答

#### Scenario: DSH 0.2.1 writes additional log-only records
- **WHEN** 日志含 job 登记与结束（`job/registered`、`job/settled`）、`working-directory/change`、带 `reasoningEffort` 的标题请求、带 `meta` 的 PTC 子调用结果、mode 为 `external` 的 v2 子代理目录项，或请求体带 `thinking: {type: "disabled"}` 的辅助搜索请求（`web/deepseek-search-llm-request`）
- **THEN** Adapter SHALL 在历史与实时中按其精确形状接受，不生成新 Item，所在回合照常结束
- **AND** 字段缺失、类型或枚举不符的同类记录 MUST 仍报协议错误，`thinking` 为 `disabled` 以外的取值或带其他字段时同样如此

#### Scenario: DSH 0.2.2-rc.2 names subagents and records the Team selection
- **WHEN** 日志含第 3 版子代理目录项（带同级唯一的 `name`，mode 为 `continuable` 或 `external`）、记录 Team 模式选择的 `team/mode`，或任务带 `ownerName` 的 `team/task`
- **THEN** Adapter SHALL 在历史与实时中按其精确形状接受，不生成新 Item，所在回合照常结束；同一日志中旧版目录项（包括 v3 → v4 迁移为无法还原的子会话写入的、mode 为 `unknown` 的第 1 版）与第 3 版目录项并存时同样接受
- **AND** 名称不符合 DSH 的命名规则（以小写字母开头、最多 32 个字符、不能是 `lead`）、第 3 版缺 `name` 或 mode 为其他取值、`team/mode` 缺少布尔 `enabled`，或 `ownerName` 没有 `ownerId` 时 MUST 报协议错误

#### Scenario: DSH 0.3.0 records directory moves and recommendation cards
- **WHEN** 日志含会话目录改动 `workspace-root/change`（执行主机写作 `host`，或 0.2.3 预发布版本的 `environment`），或推荐卡片决定 `action-cards/decision`
- **THEN** Adapter SHALL 在历史与实时中按其精确形状接受，不生成新 Item，所在回合照常结束；目录改动之后的相对媒体路径 SHALL 按新目录解析
- **AND** 字段缺失、为空、类型不符或多出字段时 MUST 报协议错误

#### Scenario: A Session header records the resolved directory
- **WHEN** 请求的项目目录经过符号链接或大小写与磁盘不一致，DSH 0.3.0 在 header 中记录其真实路径
- **THEN** Adapter SHALL 接受与请求目录或其真实路径相同的 header，目录已不存在时按最近存在的上级目录解析
- **AND** header 记录其他目录时 MUST 报协议错误

#### Scenario: DSH returns provider response identifiers
- **WHEN** 实时或历史中的 `finish` 带 `requestId`、`traceId` 中的任意一个或两个，或失败信息带这些字段
- **THEN** Adapter SHALL 仅接受非空的字符串标识，保留原生成功、失败与重试结果，非法标识 MUST 触发协议错误

#### Scenario: DSH records the saved environment
- **WHEN** DSH 写入必读的 `environment/change`
- **THEN** Adapter SHALL 只接受含非空字符串 `id` 的记录，不生成 Item，不改变工作目录与访问权限

#### Scenario: DSH reduces a compaction request
- **WHEN** `compaction/summary` 带可选的 `omittedSeqs` 或 `toolResultLimits`
- **THEN** 省略序号 MUST 是不重复的已替换节点。裁剪阈值 MUST 是正整数，保留的头尾长度 MUST 是非负整数，与原生裁剪标记合计不得超过阈值
- **AND** Adapter SHALL 保留原生日志中的替换范围，对不合法的裁剪记录报告协议错误

#### Scenario: Follow requires older history
- **WHEN** `session/follow` 首屏报告还有历史
- **THEN** Adapter SHALL 对 `0.2.2-rc.1` 及以上版本使用 `session/events` 并要求回显开头固定的截止点，更早版本继续使用 `session/page` 并允许省略回显
- **AND** 读回的历史 MUST 连续且覆盖同一截止点，协议错误不得自动切换端点重试

#### Scenario: A history page echoes its cut
- **WHEN** 分页结果带 DSH 0.2.2 回显的截止点
- **THEN** 截止点与请求一致时 Adapter SHALL 照常拼接历史，不一致或类型不符时 MUST 报协议错误

#### Scenario: DSH records recovery results for unfinished tool calls
- **WHEN** step 失败、崩溃恢复或 Fork 种子使 DSH 为未完成的工具调用写入合成 `tool/result`：未启动的调用错误为 `ToolNotStartedError`/`TOOL_NOT_STARTED`、无 `sourceEventSeqs`、内容为一个文本块，id 为 `forked-tool-result-<callId>-<该事件 seq>` 或 `interrupted-tool-result-<callId>-<整数>`；已启动的调用错误码为 `TOOL_OUTCOME_UNKNOWN`，`sourceEventSeqs` 指向其 `tool/call`
- **THEN** Adapter SHALL 在历史校验、冷历史和实时事件中接受这些结果，并将对应工具项投影为失败，实时与冷历史的 Item 身份 SHALL 一致
- **AND** 不符合上述形状的未匹配 `tool/result` MUST 仍报协议错误

#### Scenario: Pre-V4 journal or broken references are received
- **WHEN** header 或已知事件是 V0/V3 格式，或替换和来源引用不合法
- **THEN** Adapter SHALL 明确报协议错误，不静默回退或伪造历史

#### Scenario: A remote integer is malformed
- **WHEN** chunk 索引或失败诊断中本应为整数的字段非法
- **THEN** Adapter SHALL 返回 protocolError，且不因此重新打开 journal
