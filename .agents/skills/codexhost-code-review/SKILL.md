---
name: codexhost-code-review
description: 审查 codexhost 的 Pull Request 或本地 diff 的正确性与边界。检查包与 Rust 所有权边界、官方 Thread 与外部 Harness Thread 的区分、Renderer 私有绑定、生命周期与测试强度。用于“review 这个 PR / diff”；一批 PR 的总览与推荐分请先用 codexhost-pr-overview，再对其中需深审的 PR 使用本 skill。
---

# codexhost 代码审查

这是指引，不是完整清单。它是两段式流程的第二段：[codexhost-pr-overview](../codexhost-pr-overview/SKILL.md) 先在表中给出一批 PR 的总览和推荐分，推荐分为 3（需深度审查）的 PR 再由本 skill 审细节。单独审查一个 PR 时可以直接使用。

先读真实 diff 和周边代码，再按下面的检查找出**有证据的缺陷**。一个有证据的阻断项，好过一串风格建议。本 skill 只产出审查意见；评论、approve、合入等对外动作需用户另行授权。获准合入 PR 时，使用普通 Merge commit（`gh pr merge --merge`），保留分支原始提交；不要使用 Squash merge 或 Rebase merge。

## 先确认范围

1. 确认基线与 head：`git fetch` 后用 `git diff <base>...<head> --stat`；PR 用 `gh pr view` / `gh pr diff`。基线变化后重新确认。
2. 按改动路径归属到包或 crate，读其公共导出、契约和测试，再读 diff。归属见 [AGENTS.md](../../../AGENTS.md) 的 Code Layout。
3. 以 [AGENTS.md](../../../AGENTS.md)、[DESIGN.md](../../../DESIGN.md)、[领域术语表](../../../docs/project/领域术语表.md)、`tools/check-boundaries.mjs`、[docs/index.md](../../../docs/index.md) 中对应功能文档为事实来源。
4. 审查以静态阅读真实 diff、周边调用链与既有验证记录为主：远端 CI 或受委派子 Thread 已在同一 HEAD 提交上通过的构建、测试、lint 与格式检查，不在本地重复执行；仅在需要复现可疑缺陷或补验未覆盖缺口时，运行最小聚焦检查。
5. 依赖真实界面、Desktop 私有运行时或外部 Harness 未公开行为的改动，静态阅读给不出结论，按 [codexhost-isolated-testing](../codexhost-isolated-testing/SKILL.md) 实测；涉及可见页面或 UI 改动时，可直接用其 CDP 流程核验桌面/手机视口、亮暗色渲染与控制台报错。何时需要实测见 [codexhost-pr-overview](../codexhost-pr-overview/SKILL.md) 第 4 节。

## 实用主义门禁（先问值不值得拦）

审查的目标是拦住**真实用户会撞上的缺陷**，不是展示“我找出了多少漏洞”。把下面三条当作前置滤网：

- **可构造 ≠ 阻断**：只有正常产品路径下会触发，或会导致真实崩溃、静默丢数据、公网/未鉴权安全暴露与凭据外泄的问题，才算阻断。现实中几乎不会遇到、或必须手工伪造异常请求才复现的微瑕（例如在已登录机主专用的本地工具里绕过某道防呆，而机主本就拥有本机终端与文件全权限）**不作为阻断，也不必单拎出来折腾作者**。
- **对齐仓库现有基准**：判断合理性时先对照仓库既有同类实现（如已有 Adapter、已有 RPC），不拿高于现行代码库标准的理想化要求去卡新 PR。
- **零阻断即好结果**：审完未发现真实缺陷就直接给出「无阻断」结论，禁止为了显得审得仔细而凑建议或硬挖边缘毛病。
- **以下三类明确不拦、不要求修改**：① 仅靠毫秒级时序碰撞或极端并发构造才能复现的理论竞态；② 重启即清、正常使用几乎不占资源的内存 Map/Set 上限或微清理洁癖（高频重复挂载监听/定时器/子进程不回收等真实泄漏除外）；③ 为用户几乎遇不到的极低频边界硬加复杂状态机或大段防御代码——宁可保持代码简洁清晰，也不为极低概率理论边界把实现越改越复杂。

## 阻断项

1. **边界违规**：Rust 持有了 Host 协议或 Harness 语义；`shared-contracts` 依赖其他包或引入非浏览器安全代码；`renderer-extension` 引入 Node 内置、Electron 私有 API 或 Harness SDK；Harness 专有协议泄漏出对应 Adapter；Host Runtime 直接 import 具体 Adapter 而非走插件公共契约；跨包依赖绕过公共导出。边界检查器只覆盖其中一部分，先读它实际检查什么。
2. **官方流量归属**：Host 只截获自身流量，其余原样转发。检查新增拦截是否有归属依据，参见 [official-traffic-ownership](../../../docs/architecture/official-traffic-ownership.md)。
3. **概念混淆**：官方 Codex Thread 与外部 Harness Thread；本地与远程 Host；Native Session 事实与 Host 元数据；Harness、Model、Provider、Account、Billing Source；能力（capability）与 UI 入口。
4. **文档与实现一致**：改动核心逻辑或契约时，对应 `docs/` 功能文档、`docs/index.md` 链接已同步；没有把变更报告当功能文档写。
5. **证据真实**：作者声称“已测试”的检查确实对应改动；没有执行的检查不得写成通过。

## 人工检查

- **接口两侧**：追踪每个被改接口的调用方和实现方，核对错误、取消、所有权与释放。
- **生命周期与并发**：聚焦正常流程下真会撞上的问题——子进程/watcher/定时器/事件监听关闭或卸载时未释放导致的真实泄漏、常见交互下的卡死/重复触发/取消失效、重连后状态永久失同步；不硬挖毫秒级理论竞态或重启即清的微小内存映射上限。
- **能力与消费者匹配**：通用接口里只服务单一调用方的新增方法，应改为在构造时交给该调用方的私有闭包；调用方私有行为不应泄漏进公共接口。
- **范围与必要性**：当前 `main` 是否已经实现或取代了这个改动；每个新增抽象、状态、选项、兼容路径，是否对应当前契约和生产使用者；与 [AGENTS.md](../../../AGENTS.md) 的 Implementation Principles 对照。
- **Renderer 绑定**：对 Codex Desktop 私有 DOM / React 状态的依赖是否版本化、能在版本不匹配时安全降级；新绑定是否纳入 `tools/renderer-binding` 探测。
- **强制执行路径**：仅对真正跨信任边界的校验（未鉴权/公网暴露面、跨机远控、外联/凭据保护、防误删确认）追查绕过路径；本机已鉴权工具不按公网红队渗透标准硬挖。
- **持久化与兼容**：触及 `mapping-store`、插件清单、配置格式、共享 RPC 或远端目录字段时，核对旧数据如何读取，并对照上个已发布 tag（`git show <tag>:...`）验证老版本客户端的前向/后向兼容性；涉及硬编码下载链接与 SHA-256 时实测验真。
- **测试强度**：断言是否会在目标回归出现时失败，是否验证外部状态、事件或释放，而不是复述实现；是否走了真实入口（真实 Loader、插件加载、worker、子进程），而不是手工拼装。
- **UI 底线与演示图**：涉及可见 UI 改动（Web / Desktop / Android / Renderer / Console）的 PR，对照 [DESIGN.md](../../../DESIGN.md) 检查底线（不使用原生 `<select>`、复用 `ui-primitives`、使用语义 token、亮暗色与 390px 移动端可用、无堆叠边框与 Unicode 字符图标），并确认 PR 描述中已附带脱敏演示图（截图或录屏）；无视觉变化的纯逻辑改动应注明 `No visual changes: <原因>`。
- **平台**：文件系统、路径、进程、环境变量相关改动，是否考虑 macOS / Windows / Linux（CI 的二级平台只跑平台敏感测试）。

## 报告

每条意见写明：缺陷、位置、影响、证据。局部缺陷标到最小 diff 范围；跨模块的架构或范围问题单独列出。区分“阻断”和“建议”，不重复已被绿色 CI 门禁覆盖的问题。收到审查意见时，逐条核实后修复或有技术依据地反驳，不做表演式附和。
