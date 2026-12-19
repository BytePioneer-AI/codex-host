# 参与 codexhost

欢迎报告实际遇到的问题，也欢迎提交小而完整的修复。较大的新能力建议先讨论方向，避免重复实现或引入不必要的长期维护成本。

## Issue

新建 Issue 时可以选择 Bug、Feature 或 Question 表单，也保留空白 Issue。请选择主要影响领域；无法确定时选 `Other / Unknown`，不要把 Harness、Model、Provider 和 Account 混为一谈。

Bug 尽可能包含：

- codexhost 版本、安装方式，Codex Desktop 完整版本 / build；
- OS / 架构、Harness 名称与原生 CLI 版本，本地 / SSH / Remote Control；
- 预期行为、实际行为、最小复现步骤或偶发问题的观察条件；
- 相关的脱敏错误、日志或截图。

暂时未知、不适用或无法复现的部分可以明确说明。这些是便于沟通的建议，不会由自动化对历史内容机械检查或催补。请不要上传 Token、Cookie、认证文件、完整账号目录或未脱敏的私有项目内容；安全漏洞请避免公开披露尚未修复的攻击细节。

## Pull Request

- 目标分支使用 `main`。标题建议采用 `fix(scope): ...`、`feat(scope): ...`、`docs: ...` 等格式。
- 描述目的、关联 Issue（没有可写 `N/A`）、实现范围和实际执行的验证。不要仅写“测试通过”。
- 遵循 [AGENTS.md](AGENTS.md)、[DESIGN.md](DESIGN.md)（涉及界面改动时）和[领域术语表](docs/project/领域术语表.md)：保留 Harness 原生语义，遵守 Rust / TypeScript 所有权和包边界。
- 根据风险克制地选择定向测试：每条测试都会增加维护与 CI 耗时。**可见 UI 改动（如 `apps/web-ui`、桌面壳、Renderer 样式/交互）只需在 `UI Demo` 附脱敏截图，不要编写浏览器、E2E 或 UI 组件测试**；低风险改动、文档或注释修改不需要新增测试；核心后端/协议修复只补少量“修前必挂、修后必过”的关键回归用例，优先复用现有用例或 `test.each`，避免堆砌大量重复测试代码。
- 涉及 Desktop、Renderer 或真实 Harness 的变化，分别记录自动测试和实机结果，并说明版本、平台和未验证部分。
- UI 改动遵循 [DESIGN.md](DESIGN.md)：样式取值用 `--dsw-*` Token，一类需求只用表中指定的库，`npm run lint` 会拦截新增的写死取值。新页面、新交互模式、现有界面的视觉改版或新增 UI 依赖，请先开 Issue 与维护者对齐方向。
- 涉及可见 UI 变化的 PR，必须在 PR 描述的 `UI Demo` 区块附带脱敏的改动前后对比图（截图、GIF 或短录屏），覆盖亮色与暗色，手机端可达的界面附 `390px` 宽度；仅修改 UI 目录下的纯逻辑重构且无视觉变化时，注明 `No visual changes: <原因>` 即可。
- 作者负责理解改动、回应反馈、补充验证和维护自己的分支。维护者不默认接管整个修复工作。

## 自动提示与人工决策

`Repository maintenance` 只做两件事：

- PR 标题明确为 `fix:` / `feat:` / `docs:` 时添加 `bug` / `enhancement` / `documentation`，不明确就跳过，不覆盖人工选择。
- 当前提交的 CI 完成后更新一条简短结果评论；失败时附可识别、脱敏的原始错误日志。排队或运行中不新发评论，等待批准、取消、跳过不能视为全部通过。

不处理 Issue，不催补模板或要求手填验证 SHA，不重复汇总 AI 审查，不自动关闭、批准、合并或切换 Draft。`automation:ignore` 可停用单个 PR 的自动处理。

原有 CI 与发布前校验保持不变。更多细节见[仓库维护自动化](docs/operations/repository-maintenance.md)。
