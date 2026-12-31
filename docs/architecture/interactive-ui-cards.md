# 会话内交互卡片（Interactive UI Cards）

CodexHost 提供跨 Harness、跨 1:1 与群聊会话的统一交互卡片引擎，用于在聊天时间线内展示视觉对比决策卡（`codexhost ui decide`）、原生声明式交互积木卡（`codexhost ui render --mode spec`）与离线沙箱 HTML 微应用卡（`codexhost ui render --mode html`），并将用户的结构化决策可靠回传给发起会话。

## 支持形态与端侧范围

- **视觉对比决策卡（`decide`）**：支持 2–4 个候选方案，每项可绑定本地图片（由 Host 校验并落盘为受控资产）或离线 HTML 预览；提供卷帘（Swipe）、发丝栅格并排（Side）与翻页瞬切原版（Flip + Blink）三种对比模式、可选补充说明与主动语态提交按钮。
- **原生声明式交互积木卡（`spec`）**：零 iframe、由宿主原生 React 组件渲染，天然继承亮/暗双主题、强调色、CJK IME 与移动端布局。支持布局与展示（`stack`、`grid`、`section`、`text`、`metric`、`callout`、`badge`、`divider`、`progress`）、表单控件（`input`、`textarea`、`number`、`slider`、`switch`、`select`、`choice`、`date`）与数据可视化（可筛选排序 `table`、纯 SVG `chart`），内置无 `eval` 表达式引擎以在本地实时联动指标、条件显隐与图表；支持 `passive`（可本地重置）与 `blocking`（提交结构化 `state`、`summary`、`action`）。
- **离线沙箱 HTML 交互卡（`html`）**：支持纯展示（`passive`）与等待提交（`blocking`）两种交互模式，运行于严格断网沙箱 iframe，自动同步宿主的亮/暗主题与强调色并在高度范围内自适应缩放；适用于自由 Canvas、自定义交互 SVG 或声明式积木无法表达的独立微应用。
- **端侧覆盖**：Standalone Web、独立桌面壳及 `390px` 移动端 WebView 提供完整交互与亮/暗双主题支持；官方 Codex Desktop 注入壳（`packages/renderer-extension`）保持纯文本降级，不注入重卡片。

## 包归属与数据流

| 层级 | 位置 | 职责 |
| --- | --- | --- |
| 共享契约与表达式引擎 | `packages/shared-contracts/src/ui-cards.ts`、`ui-card-spec.ts`、`ui-card-spec-expr.ts`、`ui-card-receipt.ts` | 浏览器安全 Schema（`decide` / `spec` / `html`）、零 `eval` 纯 AST 表达式解析与求值器、`UI_CARDS_CAPABILITY`、`UI_CARD_NODE_SOURCE_KIND`、`codexhost/uiCards/*` RPC 常量、`ui-cards-changed` 事件、摘要格式化与回执解析 |
| 独立持久化 | `packages/mapping-store/src/ui-cards.ts` | `<dataDir>/ui-cards/` 独立存储域（原子写卡片 JSON 与二进制资产，不污染官方 Codex SQLite）；提供三种卡片形态的状态机校验、路径穿越守卫与 `markReceiptDelivered` 幂等锁 |
| Host 引擎与 CLI | `packages/host-runtime/src/ui-cards-*.ts`、`crates/launcher/src/schedule_cli_tests.rs` | `decide` / `spec` / `html` 卡片创建、本地图片魔数落盘、ClientChannel 与 Control Server 路由、`codexhost ui` CLI（原生 Launcher 透传）、私有 Skill 落盘、三路首轮提示与唯一回传 |
| Web Server 桥接 | `packages/web-server/src/ch-ui-cards.ts`、`ui-cards-rpc.ts`、`ch-client-gateway.ts`、`ui-card-assets-http.ts`、`packages/desktop-control/src/host-client-channel.ts` | 1:1 聊天流按 `anchorAfterItemId` / `turnId` 注入 `user/message`（`source.kind = "codexhost-ui-card"`）、DSH `RpcRegistry`/`EventHub` 与 ClientChannel/Peer Hub 双通道透传、`GET /api/ui-cards/assets/:assetId` 鉴权代理 |
| 前端原语与界面 | `apps/web-ui/packages/client/ui-primitives/src/{ImageCompareStage,Slider,DateField,FormField}.tsx`、`ui-codexhost/src/client/ui-cards/`、`ui-chat/src/client/chat/UiCardReceiptNotice.tsx` | 无业务通用光学对比舞台、滑块/日期/表单原语、`SpecCardBody`（含可筛选表格与纯 SVG 图表）、单层冷静工作面外壳、`PendingCardDock`、群聊 `GroupTimelineRow` 内嵌与 1:1 轻回执展示 |

## 私有 Skill 与三路首轮轻提示

- **私有 Skill 隔离**：Host 启动时幂等将 `codexhost-ui` Skill（v3，涵盖 `decide`、`render --mode spec`、`render --mode html`、积木清单、表达式语法、选型、单步 stdin 用法约束以及“改版直接发新卡、保留旧卡供对照、不撤回旧卡”规则）写至 `<codexhostDataDir>/skills/codexhost-ui/SKILL.md`（默认 `~/.codexhost/skills/codexhost-ui/SKILL.md`），不写入全局 `~/.agents/skills/` 或 `~/.claude/skills/`，避免非托管外部终端误触。
- **CLI 托管校验**：`codexhost ui decide|render` 强制要求托管环境凭据（`CODEXHOST_THREAD_ID` 或原生 Codex `CODEX_THREAD_ID`、`CODEXHOST_RUNTIME_TOKEN`、`CODEXHOST_RUNTIME_ENDPOINT`），拒绝非托管调用。
- **首轮单句提示（UI 不可见）**：
  - **外部 Harness 1:1**：在首次真实 `turn.start` 动态前置单一 `<codexhost_skills>...</codexhost_skills>` 块（按当前会话门控收口 `codexhost-ui` 与可选 `codexhost-browser`）并记录 `{ offset, length, sha256 }` 到 `injectedTurnPrefixes`，回放时由 `withoutInjectedText` 自动剥离。不预填 `pendingInjectedText`（保持 prewarm 会话可回收），不修改 Antigravity `_meta.antigravity.systemPrompt.append`（保持 1× 计费）。
  - **官方 Codex 1:1**：通过原生 `developerInstructions` 合并写入单一 `<codexhost_skills>` 块，并在 `official-runtime-owner.ts` 校验放行 `<codexhost_skills>` 及老会话遗留的 `<codexhost_ui>` / `<codexhost_browser>` 块（含与 `<codexhost_role>` 组合）。
  - **群聊房间**：仅在首轮下发规则（`includeRules = true`）时附加到 `group-context-packer.ts` 的 `rulesBlock`。

## 表达式、沙箱与资产安全边界

- **无 `eval` 纯 AST 安全表达式引擎（`spec`）**：
  - `packages/shared-contracts/src/ui-card-spec-expr.ts` 使用浏览器安全、零依赖的词法扫描与 Pratt 解析器/求值器，不使用 `eval`、`new Function` 或动态属性查找。
  - 状态键与成员读取严格限制自有属性，并在 Schema 与解析器两层显式拒绝 `__proto__`、`constructor`、`prototype`、`__defineGetter__`、`__defineSetter__`、`__lookupGetter__`、`__lookupSetter__`。
  - 仅开放受限纯函数注册表：`round(x, d?)`、`floor(x)`、`ceil(x)`、`abs(x)`、`min(...)`、`max(...)`、`clamp(x, lo, hi)`、`formatNumber(x, d?)`、`len(x)`。
  - 求值受 AST 最大深度（32）、单次求值步数上限（默认 500 步）与单条表达式长度上限（384 字符）保护；语法错、除零或越界统一安全降级为 `"—"`，不中断卡片渲染。
- **资源硬上限**：
  - `spec` 卡片：单卡 JSON UTF-8 体积 <= 192 KiB、总节点数 <= 120、最大嵌套深度 <= 8、状态键 <= 96、单控件选项/滑块档位 <= 64、表格 <= 16 列 × 250 行、图表 <= 72 数据点、表达式 <= 384 字符。
  - `html` 卡片与 `decide` HTML 预览：单段 HTML <= 512 KiB UTF-8；`html` 初始高度限定在 80–640 px。
  - `decide` 本地图片资产：单图 <= 10 MiB，仅允许 PNG/JPEG/WebP/GIF 魔数校验通过的常规文件（拒绝 SVG）。
- **严格断网沙箱与活跃池（`html` 与 `decide` HTML 预览）**：iframe 固定使用 `sandbox="allow-scripts"`（禁止 `allow-same-origin`）、`credentialless`、`allow=""` 与 `referrerPolicy="no-referrer"`，并在 `srcdoc` 内联 CSP：`default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';`。普通预览在文档启动时通过 CSSOM 将 `100vh`/`100dvh`/`100svh`/`100lvh` 锚定到容器高度以避免 `ResizeObserver` 增长抖动，并通过全局 LRU 池（默认上限 6 个，待提交阻塞卡与全屏容器豁免）回收最久未访问预览以控制长对话内存；挂载前同步采集核心 `--dsw-*` 计算值静态注入 `srcdoc` `<head>`，宿主切换主题或强调色时通过绑定实例随机 `token` 的 `postMessage` 热更新样式，不重载 iframe、不丢失输入状态。
- **受控图片资产代理**：`decide` 选项的本地图片路径仅在 Host 侧经校验后落盘为 `assetId`，卡片负载与前端不接触本机绝对路径；Web 端经鉴权路由 `GET /api/ui-cards/assets/:assetId`（支持 `?hostId=` Peer 透传）输出二进制内容并附 `X-Content-Type-Options: nosniff` 与沙箱 CSP 头。
- **对比放大分流与手势隔离**：`ImageCompareStage` 在卷帘拖动期间铺设透明手势遮罩防止指针进入 iframe 丢失 `pointermove`，轨道声明 `role="slider"` + `touch-action: pan-y` 避免与移动端侧边栏滑动冲突；点击放大按预览类型分流，图片进入 `ImageLightbox`，HTML 进入全屏 `Modal`（窄屏为 `BottomSheet`）。

## 生命周期与唯一回传语义

- **重启保留待决状态**：`UiCardsStore.initialize()` 不将重启前持久化的 `pending` 卡片标为 `expired`。需要修订方案时直接发送新卡片，旧卡片保留供用户对照；`ui withdraw` CLI 命令已移除，内部兼容路由 `/v1/ui-cards/withdraw` 仍可将未决卡片标为 `status: "expired"`、`expiredReason: "withdrawn"`，所属 Thread 归档/删除或群聊房间被删除时也会通过内部生命周期钩子将未决卡片转为 `expired`。
- **折叠与只读回看**：`blocking` 卡片提交或忽略后原地收拢为 44px 单行结果条并卸载内部 iframe（`html`）；重新展开回看时，决策卡（`decide`）始终保留完整的选项切换预览、对比模式切换与宽舞台/放大回看（同时固定标记已采纳方案），`spec` 卡片直接以 `submission.state` 锁定只读态渲染，`html` 卡片则向 `srcdoc` 注入 `submittedState`（缺省回退 `value`）与 `readonly: true`。`passive` 卡片拒绝提交（返回 `UI_CARD_INVALID_SUBMISSION`），不自动折叠。
- **唯一投递与静默忽略保证**：
  - `submit` 在状态落盘后通过持久化 `markReceiptDelivered(cardId)` 抢占唯一投递权：存在活跃 `--wait` 等待者时同步返回结果并跳过异步通道；默认异步模式或 `--wait` 超时（默认 60s、上限 180s，超时 `exit 0` 返回 `status: "pending_async"`）后，1:1 会话通过 `DelegationMailbox`（`dedupeKey: "ui-card:<cardId>"`）投递结构化回执（`decide` 含选项与说明，`spec` 透传 `state`、`summary` 与可选 `action`，`html` 透传 `value` 与 `summary`）并唤醒目标会话，前端兼容裸回执与 `[codexhost mailbox]` 包壳回执——若原位卡片已在当前聊天流渲染则静默隐藏回执气泡，否则由 `UiCardReceiptNotice` 渲染为单行轻回执；群聊房间则写回简洁的 `<标题> · <摘要>` 用户决策消息（引用发卡消息 `seq`）并定向唤醒发卡成员。
  - `dismiss`（忽略）持久化 `dismissed` 状态并立即推送 `uiCardsChanged` 收起卡片与待决浮条；若存在实时 `--wait` 等待者则同步解除等待，否则保持完全静默——不向 1:1 邮箱投递、不向群聊写入消息、不唤醒 Agent。
