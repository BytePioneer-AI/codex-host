---
name: codexhost-feature-loop
description: 运行 codexhost 需求推进 Loop：主对话先跑 0-token 预检（优先拉出本 Loop 待返修 PR，并筛出已同意、无关联 Open/Draft PR 且无社区认领的需求 Issue），委派只读子会话做可行性预研并给出“做成什么样 + 明确不做”的极简提案等用户拍板；用户同意后静默认领（Assign + 状态:进行中，不公开留言），在 /tmp 隔离 worktree 委派开发子会话实现与实测，经“反过度实现”严格验货后提正式 PR 关联 Issue 并交棒给 codexhost-repo-loop 独立 L3 审查合入。用于低频定时推进积压需求或“挑一批需求来看看 / 跑一轮 feature loop”。
---

# codexhost 需求推进 Loop（Feature Loop）

**常驻主调度 + CodexHost CLI 独立子会话隔离实现**：主对话只做 0-token 预检、提案呈现、锁定范围契约、静默认领、提 PR 前反过度实现验货与返修闭环，绝不在主对话里直接写业务代码或触碰主工作区。

## 0. 与 `codexhost-repo-loop` 的零冲突契约

| 维度 | `codexhost-repo-loop`（守门人） | `codexhost-feature-loop`（需求推进官） |
| --- | --- | --- |
| **活跃台账** | `.codexhost/loop/state.json` | `.codexhost/feature-loop/state.json` + `archive.jsonl` |
| **Worktree / 分支** | `/tmp/review-pr-*`、`/tmp/fix-issue-*` | `/tmp/feat-issue-<n>-<slug>` / `feat/issue-<n>-<slug>` |
| **PR 权责** | 独立 L3 交叉审查（含强制 Scope Fidelity 检查）并按规则合入 | 只负责提正式 PR 关联 Issue 与响应打回返修，**绝不自己合 PR** |
| **Issue 权责** | 分诊新 Issue、给用户同意的需求打 `状态:欢迎认领` / `help wanted`；跳过 `状态:进行中` | 只消费已同意且无人认领的需求池；开工前静默打 `状态:进行中` + Assign |

- **子会话派发铁律**：全部调研、编码、实测、返修子会话**一律通过 CodexHost CLI 委派**（优先 `$CODEXHOST_CLI_PATH`，回退 `PATH` 上的 `codexhost`；执行 `delegate start (--harness <antigravity|codex> | --role <slug>) --watch true --task-name "<简短名>" --format compact --task-file - <<'EOF' ... EOF`，并用 `thread read <thread> --format compact` 读取结果），**不要使用原生 `invoke_subagent`**；绝不打印 `CODEXHOST_RUNTIME_*`。
- **子会话选型与省额度分层路由**（默认优先原生 Harness，按需精准使用 Role；前期只读探查优先用低成本模型，正式动手编码恢复默认强模型；本机未安装对应 Role 或指定模型不可用时自动回退默认）：

| 场景 | 执行方式 | 说明 |
| --- | --- | --- |
| 前期只读探查 / Top 3–5 需求预研 / 问题排查 | `--harness antigravity --model gemini-4-hydrogen` | 轻量低成本模型做代码现状探查、判重与根因分析，节省高阶额度，不挂 Role。 |
| 常规 UI / 交互 / 全栈实现与隔离截图 | `--harness antigravity`（默认强模型） | 正式动手编码不降级模型；严格贴合 `DESIGN.md` 与宿主现有风格克制落地，不挂 Role。 |
| 底层引擎 / 协议 / Broker / Adapter / 并发 / 性能 / Rust | `--role core-engineer`（默认强模型；重度 Rust/协议可加 `--harness codex`） | 聚焦核心逻辑、最小必要抽象与聚焦单测，天然契合反过度实现约束。 |
| 高风险改动提 PR 前自检排雷（公共契约 / Rust / 安全边界） | `--role reviewer`（按需） | Codex 只读高信噪比查 P0–P3 真缺陷；常规小/中改动无需叠审（交由 Repo Loop L3 独立审查）。 |

  - **不派发的角色**：`frontend-designer` 倾向强视觉实验，常规 UI 改动不派（仅在用户明确批准从零做全新独立页面视觉探索时才考虑并硬约束服从 `DESIGN.md`）；`orchestra-research`（纯外部联网/社媒检索）常规需求推进不使用；`lead` / `loop` / `feature-loop` 为主控角色，严禁套娃派发。
- **低频定时建议**：若需常驻定时推进，使用低频 daemon cron（推荐 `0 10,16 * * *`，`IsDaemon: true`），严禁使用非 daemon 一次性定时器阻塞回合；外部调度器可先跑 `node tools/feature-loop-preflight.mjs --exit-code`（无工作返回码 `2`）。
- **禁碰对象与环境安全**：严禁触碰主工作区未提交改动；严禁碰 Issue `#43`、`#1816` 或 `暂缓` 标签项；严禁运行 `npm start` / `npm stop` 干扰 `~/.codexhost` 与 `4400` 端口；隔离启动 `codexhost launch` 必须设置 `CODEXHOST_WEB_SERVICE=0`。

## 1. 0-Token 预检（必做第一步）

```sh
git fetch origin main --quiet || true
node tools/feature-loop-preflight.mjs
```

预检脚本自动归档已关闭 Issue / 已合入 PR，并按优先级输出三组数据：
1. **`ownPrsNeedingAttention`（最高优）**：本 Loop 之前提的 Open PR 中，出现审查打回（`awaiting-author` / 新维护者或 CodeRabbit 阻断评论）、CI 失败或 `DIRTY` 合入冲突的条目 → **优先进入第 5 节返修闭环**，先收尾再开新坑。
2. **`inProgressIssues`**：已在推进中的 Issue 列表（核对是否有超期卡死的委派子会话）。
3. **`candidates`**：干净的待做需求池（已自动过滤：`状态:进行中`、`状态:已有解决PR`、`暂缓`、`待方案决策`、`automation:ignore`、`needs-info`、`awaiting-author`、任何关联 Open/Draft PR、已有外部 Assignee、近 14 天社区认领评论，以及台账中已推进/冷却中/已拒绝条目）。

- 若 `hasWork` 为 `false`：极简 1 句话同步“无待返修 PR 且暂无新候选需求”，直接结束本轮。
- 若用户点名特定 Issue（如“看看 #1959 能不能做”），可传 `node tools/feature-loop-preflight.mjs --include 1959` 强行拉入核查。

## 2. Top 3–5 轻量可行性预研（委派只读子会话）

从 `candidates` 顶部挑 **3–5 条**（避免一次刷屏太多），委派 1 个干净的只读调研子会话（大需求可单独 1 个；按第 0 节省额度分层优先使用 `--harness antigravity --model gemini-4-hydrogen`），先读根目录 [LESSONS.md](../../../LESSONS.md) 与 [AGENTS.md](../../../AGENTS.md)，对每条输出：
1. **防白做工核对**：先对照最新 `origin/main` 确认核心能力是否已被顺手实现；若已实现，直接标注 `already_done` 与证据 PR/commit，不再提开发方案。
2. **可行性评级**：
   - 🟢 **A 级（推荐直接做）**：边界清晰、符合现有架构与 `DESIGN.md`、改动克制、可在本地跑单测或隔离实测截图。
   - 🟡 **B 级（可做但需二选一）**：存在 2 种合理产品/交互方向，需用户选定再开工。
   - 🔴 **C 级（建议暂缓/先拆方案）**：依赖外部未公开前提、涉及高风险大重构、或范围过宽需先走 `openspec-propose`。
3. **落地方案草案（严格控制范围）**：
   - **大概做成什么样**：2–3 句大白话描述用户可见行为。
   - **明确不做（Non-Goals）**：列出 2–4 条最容易顺手膨胀的边界（如“不新增设置项/不改存储协议/不顺手重构无关组件”）。
   - **预计改动面与执行人**：小/中/大、是否涉及 UI/Rust/公共契约，按第 0 节「子会话选型路由」标注建议的 Harness 或 Role。

## 3. 两档分层自治：直通自动做 vs 呈报拍板

按维护者是否已在 Issue/对话中明确定死范围，以及改动风险分两档推进：

- **🟢 档（直通自动做，免打断拍板）**：必须同时满足 ① 维护者（`iruriQ` / `BytePioneer-AI`）已在 Issue 讨论或对话中**明确定死范围与做法**（无 A/B 产品方向分歧）；② 属于单义 Bugfix 或 A 级小/中改动，不涉及重度 UI 视觉改版或大公共契约重构；③ 无社区认领/撞车且尚未实现。
  - 满足全部条件时，直接以维护者明确写定的边界作为 `Approved Scope & Non-Goals` 写入台账（`--status approved`）并进入第 4 节静默认领与开发，经反过度实现验货（高风险加 `--role reviewer`）后提正式 PR 交棒 Repo Loop；**仅在提 PR 时附 2 行极简卡片（做了什么 / 没做什么 / PR 链接与截图路径）通知用户**，用户在合入前随时可叫停。
- **🟡 档（必须先发卡片等用户拍板）**：存在 A/B 方案取舍、明显改变 UI 形态或新增交互入口、涉及公共契约/跨端大重构、仅提痛点未定死做法、或存在过时/撞车疑虑的条目，**未经用户明确同意，绝不认领、绝不开工**。

向用户呈报提案时，**每条都必须直给明确推荐方向 + 一句话理由**，用极简编号卡片呈现（不堆源码文件名、函数名或底层流水账）：

```text
1. #1959（简短中文标题）· 🟡 需拍板 · 小改动（Web UI）
   - 明确推荐：方案 A（一句话理由）
   - 大概做成什么样：……
   - 明确不做：……
   - 验收方式：单测 + 隔离环境桌面/手机亮暗色截图
```

- 收到用户批复后立即记账：
  - **同意做的**：把商定好的具体效果和 `Non-Goals` 固化进台账（后续作为验货与独立审稿的唯一准绳）：
    ```sh
    node tools/feature-loop-preflight.mjs --mark-issue <n> --status approved \
      --scope "<商定的具体要做什么>" --non-goals "<商定的明确不做边界>"
    ```
  - **暂不做的**：记 `--status deferred --defer-days 14`（14 天内不重复推销）或 `--status rejected`（永久跳过）。

## 4. 静默认领 + 独立 Worktree 并发委派实现

对每条已批准（`approved`）的 Issue：

1. **开工前二次防撞车 + 静默认领**：
   - 再次确认该 Issue 无新冒出来的 Open/Draft PR 或社区认领；
   - 执行静默认领（**绝不在 Issue 公开留言**）：
     ```sh
     gh issue edit <n> --add-assignee @me --add-label "状态:进行中"
     ```
2. **创建独立隔离 Worktree**：
   - 基于最新 `origin/main` 建分支与目录：`git worktree add -b feat/issue-<n>-<slug> /tmp/feat-issue-<n>-<slug> origin/main`；
   - 用 APFS 克隆隔离三处 `node_modules`（严禁直接 symlink 根 `node_modules`）：根 `node_modules`、`packages/host-runtime/node_modules`、`apps/web-ui/node_modules`（如有），并按 `codexhost-repo-loop` 规范确保 workspace 软链指向当前 worktree；
   - 涉及 Rust 时分配独立 `CARGO_TARGET_DIR=/tmp/codexhost-feat-target-<n>` 与 `RUSTUP_TOOLCHAIN=1.97.1`。
3. **委派开发子会话**（按第 0 节「子会话选型路由」选择 `--harness` 或 `--role`：`$CODEXHOST_CLI_PATH delegate start ... --watch true`）：
   - 提示词必须显式写入：
     - Issue 编号、背景与用户批准的 **`Approved Scope`** 与 **`Non-Goals`**（强调严禁过度实现、严禁擅自加新开关/配置/顺手重构无关代码）；
     - 必读 `AGENTS.md`、`LESSONS.md`，涉及 UI 必读 `DESIGN.md` 与 `codexhost-isolated-testing`；
     - 验收门槛：聚焦单元测试（`tests/vitest.config.js` / `cargo test`）、`node tools/check-boundaries.mjs`、跨包改动 `npx tsc -b packages/<pkg>`；涉及可见 UI 必须起隔离环境（带 `CODEXHOST_WEB_SERVICE=0`）实测并保存脱敏截图（亮/暗色、桌面/手机或前后对比）到本地路径；核心能力变更同步更新 `docs/` 与 `docs/index.md`；
     - 禁止擅自 `git push` 或 `gh pr create`（由主调度验货通过后统一推送提 PR）。
   - 更新台账：`--mark-issue <n> --status in_progress --branch feat/issue-<n>-<slug> --worktree /tmp/feat-issue-<n>-<slug> --thread <childThreadId>`。

## 5. 反过度实现验货 → 提正式 PR 交棒 Repo Loop → 返修与归档

### 5.1 提 PR 前的「Scope Fidelity（反过度实现）」硬门槛

子会话回调完工后，主调度（或派独立轻量核验步骤）必须逐条过关，**任何一条不通过立即 `thread send` 打回裁剪，绝不带着问题提 PR**：

1. **范围一致（核心！）**：对照台账中锁定的 `Approved Scope` 与 `Non-Goals` 审阅 `git diff --stat` 与核心改动：
   - 是否**严格做全**了商定的效果？
   - 是否**没有过度实现**（无未经批准的新设置项、新开关、多余抽象层、额外 UI 入口/弹窗、顺手格式化或重构无关文件）？
2. **质量与边界**：聚焦测试已跑通、`check-boundaries` 通过、无调试残留、无 `node_modules`/临时文件被跟踪。
3. **视觉实拍核验**：只要涉及可见 UI/交互，主调度必须用 `read_file` **亲眼检查**脱敏截图（确认布局、对齐、亮暗色对比度、无个人项目名/路径泄漏）。

### 5.2 提正式 PR 并关联 Issue

验货通过后推送分支并用 `gh pr create` 提**正式 PR（非 Draft）**，正文必须包含固定 **`## Approved Scope & Non-Goals`** 区块，供 `codexhost-repo-loop` 独立 L3 交叉审查时逐条比对防过度实现：

```markdown
## Summary
<1–3 句说明解决的问题与实现效果>

Closes #<n>   <!-- 若仅解决复合 Issue 的一部分，必须改为 Refs #<n>，绝不误关 -->

## Approved Scope & Non-Goals
- **Approved Scope**: <逐条列出与用户商定的目标效果>
- **Non-Goals**: <逐条列出商定的不做边界，供审稿核查是否过度实现>

## Validation
- <聚焦测试命令与结果>
- <隔离实测与脱敏截图说明，附脱敏截图>
```

提完后更新台账：`--mark-issue <n> --status pr_opened --pr <prNum> --note "PR #<prNum> opened"`，**绝不自己执行 `gh pr merge`**。

### 5.3 交棒 Repo Loop 与返修闭环

- PR 提交后由现有的 `codexhost-repo-loop` 接手独立 L3 交叉审查（含强制 Scope Fidelity 检查），确认无阻断、无过度实现且 CI 全绿后按自有账号规则自动合入。
- 若低频巡检或用户唤醒时，`ownPrsNeedingAttention` 报告某 PR 被 Repo Loop / CodeRabbit 指出阻塞或过度实现、出现 CI 失败或合入冲突：
  1. 优先通过 `thread send` 唤醒原开发子会话（或新派独立修复子会话）在对应 `/tmp/feat-issue-<n>-<slug>` worktree 中修复、复测并推回该 PR 分支；
  2. 同一 PR 返修超过 2 轮仍无法收敛时熔断升级给用户。
- 当 PR 合入或 Issue 关闭后：
  1. 若原 Issue 因使用 `Refs #<n>` 未自动关闭，移除其 `状态:进行中` 标签；
  2. 清理 `/tmp/feat-issue-<n>-<slug>` worktree、本地分支与 `git worktree prune`；
  3. 预检自动将该条目移入 `.codexhost/feature-loop/archive.jsonl`，并在下一次简报里向用户附 1–2 句「**最终落地效果 + 本地截图路径**」，确保即使全自动合入，用户也能随时一眼回看最终交付效果。
