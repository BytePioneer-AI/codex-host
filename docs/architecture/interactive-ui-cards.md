# 会话内交互卡片（Interactive UI Cards）

CodexHost 提供跨 Harness、跨 1:1 与群聊会话的统一交互卡片引擎，用于在聊天时间线内展示视觉对比决策卡（`codexhost ui decide`）与离线沙箱 HTML 微应用卡（`codexhost ui render --mode html`），并将用户的结构化决策可靠回传给发起会话。

## 支持形态与端侧范围

- **视觉对比决策卡（`decide`）**：支持 2–4 个候选方案，每项可绑定本地图片（由 Host 校验并落盘为受控资产）或离线 HTML 预览；提供卷帘（Swipe）、发丝栅格并排（Side）与翻页瞬切原版（Flip + Blink）三种对比模式、可选补充说明与主动语态提交按钮。
- **离线沙箱 HTML 交互卡（`html`）**：支持纯展示（`passive`）与等待提交（`blocking`）两种交互模式，运行于严格断网沙箱 iframe，自动同步宿主的亮/暗主题与强调色并在高度范围内自适应缩放。
- **端侧覆盖**：Standalone Web、独立桌面壳及 `390px` 移动端 WebView 提供完整交互与亮/暗双主题支持；官方 Codex Desktop 注入壳（`packages/renderer-extension`）保持纯文本降级，不注入重卡片。

## 包归属与数据流

| 层级 | 位置 | 职责 |
| --- | --- | --- |
| 共享契约 | `packages/shared-contracts/src/ui-cards.ts`、`ui-card-receipt.ts` | 浏览器安全 Schema（`z.object` 前向兼容）、`UI_CARDS_CAPABILITY`、`UI_CARD_NODE_SOURCE_KIND`、`codexhost/uiCards/*` RPC 常量、`ui-cards-changed` 事件与回执解析 |
| 独立持久化 | `packages/mapping-store/src/ui-cards.ts` | `<dataDir>/ui-cards/` 独立存储域（原子写卡片 JSON 与二进制资产，不污染官方 Codex SQLite）；提供状态机、路径穿越守卫与 `markReceiptDelivered` 幂等锁 |
| Host 引擎与 CLI | `packages/host-runtime/src/ui-cards-*.ts`、`crates/launcher/src/schedule_cli_tests.rs` | 卡片创建与本地图片魔数落盘、ClientChannel 与 Control Server 路由、`codexhost ui` CLI（原生 Launcher 透传）、私有 Skill 落盘、三路首轮提示与唯一回传 |
| Web Server 桥接 | `packages/web-server/src/ch-ui-cards.ts`、`ui-cards-rpc.ts`、`ui-card-assets-http.ts`、`packages/desktop-control/src/host-client-channel.ts` | 1:1 聊天流按 `anchorAfterItemId` / `turnId` 注入 `user/message`（`source.kind = "codexhost-ui-card"`）、DSH `RpcRegistry`/`EventHub` 与 ClientChannel/Peer Hub 双通道透传、`GET /api/ui-cards/assets/:assetId` 鉴权代理 |
| 前端原语与界面 | `apps/web-ui/packages/client/ui-primitives/src/ImageCompareStage.tsx`、`ui-codexhost/src/client/ui-cards/`、`ui-chat/src/client/chat/UiCardReceiptNotice.tsx` | 无业务通用光学对比舞台（支持 `<img>` 与 `SandboxedHtmlFrame` 及拖动透明遮罩）、单层冷静工作面外壳、`PendingCardDock`、群聊 `GroupTimelineRow` 内嵌与 1:1 轻回执展示 |

## 私有 Skill 与三路首轮轻提示

- **私有 Skill 隔离**：Host 启动时幂等将 `codexhost-ui` Skill 写至 `<codexhostDataDir>/skills/codexhost-ui/SKILL.md`（默认 `~/.codexhost/skills/codexhost-ui/SKILL.md`），不写入全局 `~/.agents/skills/` 或 `~/.claude/skills/`，避免非托管外部终端误触。
- **CLI 托管校验**：`codexhost ui decide|render|withdraw` 强制要求托管环境凭据（`CODEXHOST_THREAD_ID` 或原生 Codex `CODEX_THREAD_ID`、`CODEXHOST_RUNTIME_TOKEN`、`CODEXHOST_RUNTIME_ENDPOINT`），拒绝非托管调用。
- **首轮单句提示（UI 不可见）**：
  - **外部 Harness 1:1**：在首次真实 `turn.start` 动态前置 `<codexhost_ui>...</codexhost_ui>` 并记录 `{ offset, length, sha256 }` 到 `injectedTurnPrefixes`，回放时由 `withoutInjectedText` 自动剥离。不预填 `pendingInjectedText`（保持 prewarm 会话可回收），不修改 Antigravity `_meta.antigravity.systemPrompt.append`（保持 1× 计费）。
  - **官方 Codex 1:1**：通过原生 `developerInstructions` 注入，并在 `official-runtime-owner.ts` 校验放行受管 `<codexhost_ui>` 块（含与 `<codexhost_role>` 组合）。
  - **群聊房间**：仅在首轮下发规则（`includeRules = true`）时附加到 `group-context-packer.ts` 的 `rulesBlock`。

## 沙箱与资产安全边界

- **严格断网沙箱**：iframe 固定使用 `sandbox="allow-scripts"`（禁止 `allow-same-origin`）与 `referrerPolicy="no-referrer"`，并在 `srcdoc` 内联 CSP：`default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';`。
- **首帧零闪白与热换肤**：挂载前同步采集核心 `--dsw-*` 计算值静态注入 `srcdoc` `<head>`；宿主主题或强调色切换时通过绑定实例随机 `token` 的 `postMessage` 热更新样式，不重载 iframe、不丢失输入状态。
- **受控图片资产代理**：`decide` 选项的本地图片路径仅在 Host 侧经存在性、10 MiB 上限与 PNG/JPEG/WebP/GIF 魔数校验后落盘为 `assetId`（拒绝 SVG），卡片负载与前端不接触本机绝对路径；Web 端经鉴权路由 `GET /api/ui-cards/assets/:assetId`（支持 `?hostId=` Peer 透传）输出二进制内容并附 `X-Content-Type-Options: nosniff` 与沙箱 CSP 头。
- **对比放大分流与手势隔离**：`ImageCompareStage` 在卷帘拖动期间铺设透明手势遮罩防止指针进入 iframe 丢失 `pointermove`，轨道声明 `role="slider"` + `touch-action: pan-y` 避免与移动端侧边栏滑动冲突；点击放大按预览类型分流，图片进入 `ImageLightbox`，HTML 进入全屏 `Modal`（窄屏为 `BottomSheet`）。

## 生命周期与唯一回传语义

- **重启保留待决状态**：`UiCardsStore.initialize()` 不将重启前持久化的 `pending` 卡片标为 `expired`。仅当发起方主动撤回（`withdraw`）、所属 Thread 归档/删除或群聊房间被删除时，才将未决卡片转为 `expired`。
- **折叠与只读回看**：`blocking` 卡片提交或跳过后原地收拢为 44px 单行结果条并卸载内部 iframe；重新展开只读回看时，宿主向 `srcdoc` 注入上次提交的 `submittedState`（缺省回退 `value`）与 `readonly: true`，还原表单填写并锁定编辑。
- **唯一投递保证**：`submit` 与 `dismiss` 在状态落盘后通过持久化 `markReceiptDelivered(cardId)` 抢占唯一投递权：
  - 存在活跃 `--wait` 等待者时同步返回结果并跳过异步通道；
  - 默认异步模式或 `--wait` 超时（默认 60s、上限 180s，超时 `exit 0` 返回 `status: "pending_async"`）后，1:1 会话通过 `DelegationMailbox`（`dedupeKey: "ui-card:<cardId>"`）投递结构化回执并唤醒目标会话（前端 `UiCardReceiptNotice` 将其渲染为单行轻回执，隐藏 `cardId` 与原始 JSON）；群聊房间则写回引用发卡消息的用户决策消息并定向唤醒发卡成员。
