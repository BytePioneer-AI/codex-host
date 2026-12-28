# Claude Code 原生自动标题

Claude Code 在 Session transcript 里自己生成并保存短标题。codexhost 不为它另起标题模型，直接沿用这份原生标题，与 `docs/product/standalone-web.md` 的原生标题契约一致。

## 行为

- `ClaudeHarnessSession` 声明 `capabilities.nativeAutoTitle: true`。Web 据此不再为 Claude Code 会话请求 Codex 生成标题；等待原生标题期间按现有规则显示首句预览。
- Session 把读到的标题原样发成 `session.title.changed`。Host 只在 Thread 未命名或仍是首句预览（`titleIsPromptFallback`）时接受，用户手动改名始终优先；标题写入后，后续原生变化不再覆盖。
- 没有读到原生标题（转录缺失、无标题记录或读取失败）时不发事件，Thread 保持首句预览兜底，不推导也不猜测标题。

## 原生来源

标题只从 Claude Code 写入的 Session transcript 读取（`~/.claude/projects/<project>/<session-id>.jsonl`，`CLAUDE_CONFIG_DIR` 优先）：

- `custom-title.customTitle`：原生重命名（Claude Code 的 Fork 会写入带 ` (fork)` 后缀的 custom-title），优先于生成标题；
- `ai-title.aiTitle`：Claude Code 标题生成器写入的自动标题，`claude-code` 适配器启动的会话同样会产出；
- `summary.summary`：旧版 transcript 的摘要记录，仅在前两者都没有时使用。

每类取最后一条；记录属于其他 `sessionId`、`isSidechain: true` 或无法解析时忽略。标题按 Session 导入相同规则规范化（合并空白、上限 120 字，超出以 `…` 截断）。

## 读取时机

- 已知 Session（`resume` 或携带 `nativeRef`）打开时读取一次，因此升级前已产生但没显示的标题会在会话下次打开时补上。
- 每次成功的 Turn 结束（`turn.completed` 成功发出）后读取，直到第一次拿到标题为止：Claude Code 在第一轮回复期间并发生成 `ai-title`，正常在 Turn 结束前已落盘；更早结束的 Turn 读不到时，下一轮继续重试。
- 第一次标题发出后不再读取转录。并发读取合并为一次；Session 已关闭或故障时不再发事件。

`readNativeTitle` 是 `ClaudeAdapterDependencies` 的可选依赖，默认实现为 `readClaudeNativeTitle`（`src/claude-transcript.ts`）。未注入该依赖的适配器实例不读取标题。

## 验证

定向回归：

- `packages/adapters/claude-code/test/claude-transcript.test.ts`：原生标题优先级（custom-title > 最新 ai-title > 旧版 summary）、忽略其他 Session / sidechain / 损坏记录、空白与 120 字上限、缺失或空标题转录、流读取失败降级。
- `packages/adapters/claude-code/test/claude-code-adapter.test.ts`：声明 `nativeAutoTitle`、创建会话在成功 Turn 后发布已落盘标题且只读一次、前几轮未生成时后续 Turn 重试、已知 Session 打开即补发；并覆盖全部既有能力断言。

真实转录只读复核（2026-12-25，本机 codexhost 0.60.0 拉起的 6 个 Claude Code 会话）：`ai-title` / `custom-title` 均能被 `readClaudeNativeTitle` 读出，例如 `剩余的 issue`、`MLP 的概念`、`毕设数据来源的 C 开头项 (fork)`；未在新版 Host 上做端到端 UI 验收，需部署后另行执行。
