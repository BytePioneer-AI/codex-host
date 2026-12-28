<div align="center">

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../imgs/readme-lockup-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../imgs/readme-lockup-light.png" />
    <img src="../imgs/readme-lockup-light.png" alt="CodexHost" width="420" />
  </picture>
</p>

<h2>Codex 级界面体验，真正好用的多 Agent 协作工作台。</h2>

<p>
  把 <b>Codex</b>、<b>Claude Code</b>、<b>Antigravity</b>、<b>Grok</b>、<b>Pi</b> 等 20+ 款编程 Agent 统一收进一个界面——<br />
  支持跨 Agent 并行委派、拉不同 Agent 进群聊、多机互联跨机派活；自带独立桌面端，也支持增强官方 Codex，桌面、Web 与手机实时同步。
</p>

<p>
  <b><a href="#下载与安装">下载</a></b> &nbsp;·&nbsp;
  <a href="https://chost.dev">官网</a> &nbsp;·&nbsp;
  <a href="#常见问题">常见问题</a> &nbsp;·&nbsp;
  <a href="#微信交流群">加入微信群</a> &nbsp;·&nbsp;
  <a href="../../README.md">English</a>
</p>

<p>
  <a href="https://github.com/BytePioneer-AI/codex-host/releases"><img alt="release" src="https://img.shields.io/github/v/release/BytePioneer-AI/codex-host?label=release&style=flat-square&labelColor=262a30&color=0d9488" /></a>
  <a href="https://github.com/BytePioneer-AI/codex-host/releases"><img alt="downloads" src="https://img.shields.io/endpoint?url=https%3A%2F%2Fext-stats.chost.dev%2Fbadges%2Fdownloads.json&style=flat-square&labelColor=262a30" /></a>
  <a href="#下载与安装"><img alt="platform" src="https://img.shields.io/badge/platform-macOS%20%C2%B7%20Win%20%C2%B7%20Linux%20%C2%B7%20iOS%20%C2%B7%20Android-444c56?style=flat-square&labelColor=262a30" /></a>
  <a href="https://t.me/codexhost_ai"><img alt="Telegram" src="https://img.shields.io/badge/Telegram-262a30?style=flat-square&logo=telegram&logoColor=29A9EB" /></a>
  <a href="https://linux.do"><img alt="LINUX DO" src="../imgs/badge-linuxdo.svg" /></a>
</p>

<a id="赞助"></a>
<p><sub>赞助支持 · <a href="mailto:hello@chost.dev?subject=CodexHost%20%E8%B5%9E%E5%8A%A9%E5%90%88%E4%BD%9C">成为赞助商</a></sub></p>

<p>
  <a href="https://ext-stats.chost.dev/go/vibeapi?src=zh"><picture><source media="(prefers-color-scheme: dark)" srcset="../imgs/sponsors/card-vibeapi-zh-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="../imgs/sponsors/card-vibeapi-zh-light.svg" /><img src="../imgs/sponsors/card-vibeapi-zh-light.svg" alt="VibeAPI — Codex、Claude 等主流 AI 模型统一接入" width="385" /></picture></a>&nbsp;&nbsp;<a href="https://ext-stats.chost.dev/go/mtnapi?src=zh"><picture><source media="(prefers-color-scheme: dark)" srcset="../imgs/sponsors/card-mtnapi-zh-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="../imgs/sponsors/card-mtnapi-zh-light.svg" /><img src="../imgs/sponsors/card-mtnapi-zh-light.svg" alt="千山算力 — 稳定低价的 ChatGPT 与最新生图模型中转" width="385" /></picture></a>
</p>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../imgs/readme-hero-zh-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="../imgs/readme-hero-zh-light.png" />
  <img src="../imgs/readme-hero-zh-light.png" alt="CodexHost 桌面工作台与手机端实时同步实景：多 Agent 群聊、侧栏委派树，以及 Antigravity（Gemini 4 Neon）、Claude Code、Codex、Grok 多会话并行委派" width="100%" />
</picture>

</div>

---

## 核心优势

<table>
<tr>

<td width="25%" valign="top">

### Codex 级界面体验

界面干净克制、开箱即用，拥有和官方 Codex 一样顺手的桌面交互。

自带轻量独立端，也支持增强官方客户端，并与 Web、手机实时同步。

</td>

<td width="25%" valign="top">

### 跨 Agent 委派，自动回流

打 `#` 即可把子任务并行派给不同 Agent（原生子会话独立执行），跑完自动汇总回流。

聊到一半还能把完整上下文无损交给另一款 Agent 接着干。

</td>

<td width="25%" valign="top">

### 多 Agent 群聊，分工协作

把 Codex、Claude Code、Antigravity、Grok 和自定义角色拉进同一个群聊。

群内共享记忆、明确职责边界，直接 `@成员` 接力推进。

</td>

<td width="25%" valign="top">

### 多机互联，跨机委派

Mac、Linux、Windows 一键双向互通，不同机器上的不同 Agent 可直接跨机互相派活、自动回流结果。

离开电脑也能用手机随时审批与接管。

</td>

</tr>
</table>

---

<a id="多-agent-协作"></a>

## 多 Agent 协作：群聊、并行委派与无损交接

不同任务交给最擅长的 Agent——把多款 Agent 和自定义角色拉进同一个**多 Agent 群聊**共享记忆并 `@成员` 接力；在任意输入框打 `#` 拆出独立原生子会话并行跑、跑完自动汇总回流；聊到一半还能用 **[跨 Agent 无损交接（Handoff）](../architecture/cross-harness-handoff.md)** 把完整上下文无缝交给另一款 Agent。

群里临时调整任务时，用 `@!成员` 给正在工作的成员插话。消息已经排队时，可以展开等待列表，点选一位成员的「插话」。其他成员照常排队。支持同轮插话的成员会继续原任务，回复仍留在群里。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../imgs/readme-feat-groupchat-zh-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../imgs/readme-feat-groupchat-zh-light.png" />
    <img src="../imgs/readme-feat-groupchat-zh-light.png" alt="多 Agent 协作群实景：Antigravity、Claude Code、Codex、前端设计师角色与 Grok 共享记忆并按分工接力" width="100%" />
  </picture>
  <sub><b>多 Agent 群聊与自定义角色</b> — 把不同 Harness 与自定义角色拉进同一群聊，开启共享记忆、明确分工边界，用 <code>@成员</code> 直接接力协作。</sub>
</p>

> 「让 `#claude-code` 写登录逻辑，让 `#antigravity` 做前端界面与深色主题，让 `#grok` 查最新 OAuth 安全方案，最后让 `#codex` 做代码审查并跑通单测。」

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../imgs/readme-feat-hash-menu-zh-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../imgs/readme-feat-hash-menu-zh-light.png" />
    <img src="../imgs/readme-feat-hash-menu-zh-light.png" alt="在输入框输入 # 一键唤起本机全部可用编程 Agent 并发委派任务" width="100%" />
  </picture>
  <sub><b><code>#</code> 跨 Agent 并行委派</b> — 输入框键入 <code>#</code> 即刻唤起本机全部可用 Agent，直接并行派发原生子会话，完成后自动汇总回流。</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../imgs/readme-feat-handoff-zh-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../imgs/readme-feat-handoff-zh-light.png" />
    <img src="../imgs/readme-feat-handoff-zh-light.png" alt="跨 Agent 上下文无损交接弹窗：任意轮次一键将完整上下文交接至另一款 Agent 继续执行" width="100%" />
  </picture>
  <sub><b>跨 Agent 无损交接（Handoff）</b> — 任意轮次一键整理当前上下文，自由切换目标 Harness 与模型无缝接力。</sub>
</p>

<details>
<summary><b>查看原理：多 Agent 并行委派与交接流程图</b></summary>

<br />

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../imgs/readme-diagram-teamwork-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="../imgs/readme-diagram-teamwork-zh-light.svg" />
    <img src="../imgs/readme-diagram-teamwork-zh-light.svg" alt="多 Agent 并行委派与跨 Agent 无损交接流程" width="100%" />
  </picture>
</p>

</details>

---

<a id="多机互联"></a>

## 多机互联，跨机委派

不止是「远程看另一台电脑」——开启**一键双向互通**后，你的 Mac、Linux 服务器与 Windows 电脑组成私有协作网络，**不同机器上的不同 Agent 可以直接跨机互相委派任务**，完成后自动把结果回传回来。

> 「本机 Mac 里的 Agent 统筹需求，直接派给 Linux 服务器上的 Claude Code 编译跑测试，再交给 Windows 机器上的 Grok 做兼容验证，把两份结果一起带回来。」

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../imgs/readme-feat-mesh-zh-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../imgs/readme-feat-mesh-zh-light.png" />
    <img src="../imgs/readme-feat-mesh-zh-light.png" alt="CodexHost 远程主机与 4 节点双向互通连接拓扑：本机、Linux GPU Server、Windows Test Rig 与 Mac Studio 组成跨机互相委派网络" width="100%" />
  </picture>
  <sub><b>原生多机连接拓扑（一键双向互通）</b> — 本机与 Linux GPU Server、Windows Test Rig、Mac Studio 实时互联，各机器上的 Agent 可跨机互相委派协作。</sub>
</p>

- **[多机互联与跨节点委派](../product/multi-remote-peers.md)**：把多台 Mac、Linux 与 Windows 收进同一侧栏，支持局域网、Tailscale 与加密中转混合组网，节点间双向互通。
- **[手机扫码即连](../product/web-remote-access.md)**：无需折腾公网端口，离开电脑同样随时审批与接力；对合规有要求的团队可一键部署 **[私有化自建 Relay](../product/self-hosted-relay.md)**。
- **本地优先与隐私边界**：代码、对话历史与各家 Agent 凭据全部留在你自己的机器上，直连官方模型服务，不经任何第三方代理。

<details>
<summary><b>进阶：SSH 远程与 Windows Remote Control 连接</b></summary>

<br />

除一键互通外，也支持复用官方 Codex Desktop 通道操控远端机器上的 Agent（两端需安装相同版本 CodexHost）：
- **macOS / Linux（SSH 远程）**：在被控机执行 `codexhost remote install && codexhost remote start`，详见 [SSH 远程配置与诊断 →](../platforms/remote/remote-ssh-host.zh-CN.md)
- **Windows（Remote Control 实验）**：复用官方 Remote Control 认证，不开放公网端口，详见 [Remote Control 说明 →](../platforms/remote/remote-control-host.zh-CN.md)

</details>

---

<a id="下载与安装"></a>

## 下载与安装

### 1. 安装包（推荐）

<table>
<tr>
<td width="50%" align="center">

[**官网下载（推荐） →**](https://chost.dev/download)<br /><sub>macOS · Windows · Linux · iOS · Android</sub>

</td>
<td width="50%" align="center">

[**GitHub Releases →**](https://github.com/BytePioneer-AI/codex-host/releases/latest)<br /><sub>全部版本安装包 · <a href="../platforms/linux/linux.zh-CN.md">Linux 说明</a></sub>

</td>
</tr>
</table>

| 平台 | 安装包说明 | 下载入口 |
| --- | --- | --- |
| **macOS** | Apple Silicon 与 Intel · 已通过 Apple 签名与公证 `.dmg` | [**官网下载**](https://chost.dev/download) · [Releases](https://github.com/BytePioneer-AI/codex-host/releases/latest) |
| **Windows** | x64 与 ARM64 · `.exe` 安装包 | [**官网下载**](https://chost.dev/download) · `winget install --id BytePioneer-AI.CodexHost --exact` · [Releases](https://github.com/BytePioneer-AI/codex-host/releases/latest) |
| **Linux** | x64 与 ARM64 · `.tar.gz` | [**官网下载**](https://chost.dev/download) · [Releases](https://github.com/BytePioneer-AI/codex-host/releases/latest) · [Linux 说明](../platforms/linux/linux.zh-CN.md) |
| **iOS & iPad** | 原生 SwiftUI 客户端 · iOS 17+ · TestFlight 公测 | [**TestFlight 公测**](https://testflight.apple.com/join/9MjUuuSy) · [源码](../../apps/ios-shell/README.md) |
| **Android** | 原生 Kotlin APK · Android 8.0+ · 内置更新检查 | [**下载 APK**](https://chost.dev/download#mobile) · [Releases](https://github.com/BytePioneer-AI/codex-host/releases/latest) · [源码](../../apps/android-shell/README.md) |
| **Web** | 任意现代浏览器 · 端到端加密远程访问 | [**`app.chost.dev`**](https://app.chost.dev) |

**手机端 3 步扫码配对**：电脑端安装启动 CodexHost → 打开 **设置 → 远程访问** → 用 iOS / Android 客户端扫码即可直连（局域网、Tailscale 或加密 Relay 均支持）。

macOS 一键安装：

```bash
curl -fsSL https://chost.dev/install.sh | bash
```

> [!NOTE]
> **更新后不想重授系统权限**：在「设置 → 更新」开启「更新后保留系统权限」即可。
> **Windows 代理**：通过 CodexHost 启动的 Windows 官方 Codex Desktop 可以[单独设置代理](../platforms/windows/desktop-proxy.md)。

### 2. npm 安装

```bash
npm install -g @codexhost/cli
```

```bash
codexhost          # 启动桌面端（独立客户端或官方 Codex 增强模式）
codexhost app      # 直接打开轻量独立客户端
codexhost web      # 启动本地 Web 端
codexhost web pair # 在服务器 / SSH 终端配置远程访问
codexhost status   # 查看服务状态
codexhost update   # 升级到最新版本
codexhost shortcut install|remove|status  # 管理 macOS / Windows 桌面图标
codexhost stop     # 停止后台服务（npm 重装前先执行）
```

<details>
<summary><b>更多排查（本地控制台 / Windows 绿色版 Codex Desktop）</b></summary>

<br />

- **启动失败或官方 Codex Desktop 未加载功能**：运行 `codexhost console`（Windows：开始菜单 → `codexhost console`）打开本地控制台 `http://127.0.0.1:4399/` 查看日志与版本状态。
- **Windows 使用绿色解压版 Codex Desktop**：设置用户环境变量 `CODEXHOST_INSTALL_ROOT` 指向解压目录，完全退出进程后重开终端运行 `codexhost`：
  ```powershell
  [Environment]::SetEnvironmentVariable("CODEXHOST_INSTALL_ROOT", "D:\CodexPortable", "User")
  ```

</details>

---

## 一个后台，全端实时同步

电脑上开的任务，切到独立端、Web 或手机上无缝接着聊，所有会话、委派树与审批状态实时同步：

<table>
<tr>

<td width="33%" valign="top">

### 轻量独立客户端

**开箱即用，更低内存。**

基于 Tauri 的轻量 CodexHost 原生桌面端，无需安装官方 Codex Desktop，macOS / Windows / Linux 体验一致。

</td>

<td width="33%" valign="top">

### 官方 Codex 增强

**保留习惯，能力倍增。**

无侵入增强官方 Codex Desktop，不修改官方安装包，原生 Diff 审查、Worktree 与审批体验原样保留。

</td>

<td width="33%" valign="top">

### Web 与手机端

**随时随地，实时接管。**

浏览器打开同款界面，搭配 iOS 原生客户端（TestFlight）与 Android 原生 APK，离开电脑照样查看进度、审批命令与回复。

</td>

</tr>
</table>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../imgs/readme-ch-desktop-zh-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../imgs/readme-ch-desktop-zh-light.png" />
    <img src="../imgs/readme-ch-desktop-zh-light.png" alt="轻量 CodexHost 独立桌面端实景：与官方 Codex 客户端共用同一本地后台，实时同步完全一致的会话、委派树与 # 多 Agent 委派" width="100%" />
  </picture>
  <sub><b>轻量独立客户端</b> — 与官方 Codex 客户端实时同步完全一致的会话、委派树与进行中状态。</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../imgs/readme-feat-mobile-zh-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../imgs/readme-feat-mobile-zh-light.png" />
    <img src="../imgs/readme-feat-mobile-zh-light.png" alt="CodexHost 手机端实景三联屏：工作区委派树侧栏、多 Agent 实时对话与回流、以及一键跨 Agent 上下文交接" width="100%" />
  </picture>
  <sub><b>手机端随时掌控（iOS TestFlight &amp; Android APK）</b> — 离开电脑照样查看工作区委派树、跟进多 Agent 汇报，并一键发起跨 Agent 交接与追问。</sub>
</p>

<details>
<summary><b>查看架构总览图（多端如何共享同一本地后台）</b></summary>

<br />

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../imgs/readme-diagram-arch-zh-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="../imgs/readme-diagram-arch-zh-light.svg" />
    <img src="../imgs/readme-diagram-arch-zh-light.svg" alt="CodexHost 架构总览：轻量独立客户端、官方 Codex Desktop、Web 与手机共用同一本地共享 Host" width="100%" />
  </picture>
</p>

</details>

---

## 原生工作台：Diff 审查、插件市场与用量洞察

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../imgs/readme-feat-diff-zh-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="../imgs/readme-feat-diff-zh-light.png" />
    <img src="../imgs/readme-feat-diff-zh-light.png" alt="原生 Git Diff 审查工作台：左侧多 Agent 委派树与对话结论，右侧未暂存变更（+604 -12）、语法高亮 Diff 与改动文件树同屏对照" width="100%" />
  </picture>
  <sub><b>原生 Git Diff 审查</b> — 边看多 Agent 结论边审代码，未暂存改动（<code>+604 -12</code>）、变更文件树与逐行红绿对比同屏呈现，支持一键暂存与还原。</sub>
</p>

<table>
  <tr>
    <td width="50%" valign="top">
      <p><strong>跨客户端插件市场</strong><br /><sub>主题外观、MCP 统一中心、侧栏委派树、上下文洞察等一键安装，同时覆盖 Codex Desktop 与 CH Web</sub></p>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="../imgs/readme-feat-plugins-zh-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="../imgs/readme-feat-plugins-zh-light.png" />
        <img src="../imgs/readme-feat-plugins-zh-light.png" alt="CodexHost 插件中心市场：同时支持 Codex Desktop 与 CH Web" />
      </picture>
    </td>
    <td width="50%" valign="top">
      <p><strong>多 Agent 统一用量与费用</strong><br /><sub>跨各家 Harness 统计费用、Token、缓存命中率与日趋势，支持热敏小票查看与 PNG 导出</sub></p>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="../imgs/readme-feat-usage-zh-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="../imgs/readme-feat-usage-zh-light.png" />
        <img src="../imgs/readme-feat-usage-zh-light.png" alt="多 Agent 统一用量统计看板：汇总费用、总 Token、缓存命中率与各 Harness 分布趋势" />
      </picture>
    </td>
  </tr>
</table>

---

<a id="支持的-agent"></a>

## 支持的 Agent

直接复用本机已登录的各家官方 CLI 与订阅，保留完整原生能力——原生支持 **Codex**，并预装接入 **20+ 款编程 Agent**（基于各家原生 SDK / RPC 或 [ACP](https://agentclientprotocol.com/)）：

<p align="center">
  <a href="https://openai.com/codex/"><img alt="Codex" src="../imgs/badge-codex.svg" /></a>
  <a href="https://code.claude.com/docs/en/quickstart"><img alt="Claude Code" src="https://img.shields.io/badge/Claude_Code-D97757?logo=claudecode&logoColor=white" /></a>
  <a href="https://pi.dev/"><img alt="Pi" src="https://img.shields.io/badge/Pi-000000?logo=pi&logoColor=white" /></a>
  <a href="https://opencode.ai/docs/"><img alt="OpenCode" src="../imgs/badge-opencode.svg" /></a>
  <a href="https://grok.com/"><img alt="Grok" src="https://img.shields.io/badge/Grok-000000?logo=x&logoColor=white" /></a>
  <a href="https://github.com/can1357/oh-my-pi"><img alt="Oh My Pi" src="../imgs/badge-omp-v5.svg" /></a><br />
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="DSH" src="https://img.shields.io/badge/DSH-4D6BFE?logo=deepseek&logoColor=white" /></a>
  <a href="https://github.com/QwenLM/qwen-code"><img alt="Qwen Code" src="https://img.shields.io/badge/Qwen_Code-6950EF?logo=qwen&logoColor=white" /></a>
  <a href="https://docs.devin.ai/cli"><img alt="Devin" src="../imgs/badge-devin.svg" /></a>
  <a href="https://antigravity.google/product/antigravity-cli"><img alt="AGY" src="../imgs/badge-agy.svg" /></a>
  <a href="https://kiro.dev/docs/cli/"><img alt="Kiro CLI" src="../imgs/badge-kiro.svg" /></a>
  <a href="https://www.codebuddy.cn/home/"><img alt="CodeBuddy" src="../imgs/badge-codebuddy.svg" /></a><br />
  <a href="https://www.workbuddy.ai/docs/workbuddy/Quickstart"><img alt="WorkBuddy" src="../imgs/badge-workbuddy.svg" /></a>
  <a href="https://cursor.com/docs/cli/overview"><img alt="Cursor" src="../imgs/badge-cursor.svg" /></a>
  <a href="https://hermes-agent.nousresearch.com/docs"><img alt="Hermes" src="../imgs/badge-hermes.svg" /></a>
  <a href="https://qoder.com/cli"><img alt="Qoder" src="../imgs/badge-qoder.svg" /></a>
  <a href="https://moonshotai.github.io/kimi-code/"><img alt="Kimi Code" src="../imgs/badge-kimi.svg" /></a>
  <a href="https://zcode.z.ai/"><img alt="ZCode" src="../imgs/badge-zcode.svg" /></a>
  <a href="../harnesses/copilot/copilot-harness-integration.md"><img alt="GitHub Copilot" src="https://img.shields.io/badge/Copilot-181717?logo=githubcopilot&logoColor=white" /></a>
  <a href="../harnesses/doubao/doubao-harness-integration.md"><img alt="Doubao" src="https://img.shields.io/badge/Doubao-3C6CF0" /></a>
  <a href="../harnesses/command-code/command-code-harness-integration.md"><img alt="Command Code" src="https://img.shields.io/badge/Command_Code-111111" /></a>
</p>

<p align="center">
  <a href="../harnesses/capability-boundaries.md"><strong>各 Harness 能力边界文档 →</strong></a> &nbsp;·&nbsp;
  <a href="../../.agents/skills/codexhost-add-harness/SKILL.md">新增自定义 Harness →</a>
</p>

---

<a id="常见问题"></a>

## 常见问题

<details>
<summary><b>一定要安装官方 Codex Desktop 才能用吗？</b></summary>

不需要。CodexHost 自带轻量独立桌面端（支持 macOS / Windows / Linux）以及 Web 和手机端，装完即用；如果你平时也用官方 Codex Desktop，CodexHost 可以无侵入增强官方客户端，并与独立端和手机实时同步。

</details>

<details>
<summary><b>免费开源吗？需要单独购买模型额度吗？</b></summary>

CodexHost 基于 LGPL-3.0 完全免费开源，不绑定账号也不转卖额度。它直接复用你本机已安装和登录的各家官方 CLI（如 Codex、Claude Code、Antigravity、Grok 等），用量仍由对应官方服务商计费。

</details>

<details>
<summary><b>能同时用 Claude Code、Codex、Antigravity、Grok 一起干活吗？</b></summary>

可以。既可以在同一个项目树里并排开会话，也能在输入框打 `#` 一键并行委派跨 Harness 子会话并自动汇总回流，还可以把不同 Harness 和自定义角色拉进同一个群聊直接 `@成员` 协作，或随时无损交接上下文。

</details>

<details>
<summary><b>不同机器上的不同 Agent 真的能互相派活吗？</b></summary>

可以。在多机互联里把你的 Mac、Linux 服务器、Windows 电脑一键双向配对后，一台机器上的 Agent 就能直接向另一台机器上的任意可用 Harness 派发任务并自动收回汇报。

</details>

<details>
<summary><b>代码、对话记录和账号凭据安全吗？</b></summary>

全部留在你自己的机器上。每个 Agent 直接使用你本机登录态连接对应官方服务，不经过任何第三方模型中转；远程访问支持局域网、Tailscale 以及私有化自建加密 Relay。

</details>

<details>
<summary><b>支持哪些系统和手机端？</b></summary>

桌面端支持 macOS、Windows 和 Linux；浏览器可直接使用响应式 Web 端；手机端提供 iOS 原生客户端（TestFlight）和 Android 原生 APK，离开电脑照样随时查看进度、审批和回复。

</details>

---

<a id="community"></a>
<a id="微信交流群"></a>

## 交流社区与微信群

<table align="center">
  <tr>
    <td valign="top">
      <h3>Telegram 交流群</h3>
      <p>
        <a href="https://t.me/codexhost_ai">
          <img height="32" alt="加入 Telegram 群 @codexhost_ai" src="https://img.shields.io/badge/Join%20Telegram-%40codexhost__ai-26A5E4?style=for-the-badge&logo=telegram&logoColor=white" />
        </a>
      </p>
      <p>
        点击加入 <a href="https://t.me/codexhost_ai"><strong>t.me/codexhost_ai</strong></a>，实时交流使用技巧与版本动态：
      </p>
      <ul>
        <li>安装配置、远程连机与多 Agent 使用交流</li>
        <li>新 Agent 适配需求、功能建议与开发讨论</li>
        <li>Bug 反馈建议直接提交 <a href="https://github.com/BytePioneer-AI/codex-host/issues"><strong>GitHub Issue</strong></a></li>
      </ul>
    </td>
    <td align="center" width="280">
      <strong>微信交流群</strong><br /><br />
      <img width="240" alt="微信交流群二维码" src="../imgs/wechat-group-qrcode.jpg" /><br />
      <sub>扫码加入微信交流群；如二维码过期或群满，可添加个人微信 <code>a28417416</code>（备注「CodexHost」）拉群。</sub>
    </td>
  </tr>
</table>

<details>
<summary><b>从源码构建与参与开发</b></summary>

<br />

环境要求：Node.js 22.19+ 或 24、Rust（如需调试官方桌面端增强模式，另需安装 Codex Desktop）。详见 [贡献说明](../../CONTRIBUTING.md) 与 [仓库维护自动化](../operations/repository-maintenance.md)。

```bash
git clone https://github.com/BytePioneer-AI/codex-host
cd codex-host
npm ci
npm run start:app   # 启动独立桌面端
```

| 命令 | 作用 |
| :--- | :--- |
| `npm run start:app` | 构建并启动独立桌面端 |
| `npm run start:web` | 构建并启动独立 Web 端（默认热更新） |
| `npm start` | 构建并启动官方 Codex Desktop 增强模式 |
| `npm stop` | 停止当前用户的本地 codexhost 后台服务 |

</details>

---

## 鸣谢与贡献者

感谢 [LINUX DO](https://linux.do/) 社区、[DSH（DeepSeek Harness）](https://github.com/deepseek-ai/deepseek-harness)（Web 端基础）以及所有为 CodexHost 做出贡献的开发者。

<a href="https://github.com/BytePioneer-AI/codex-host/graphs/contributors">
  <img alt="CodexHost 贡献者" src="https://contrib.rocks/image?repo=BytePioneer-AI/codex-host" />
</a>

## Star History

<a href="https://www.star-history.com/?repos=bytepioneer-ai%2Fcodex-host&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=bytepioneer-ai/codex-host&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=bytepioneer-ai/codex-host&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=bytepioneer-ai/codex-host&type=date&legend=top-left" />
  </picture>
</a>

## 许可证

本项目采用 [LGPL-3.0](../../LICENSE) 开源许可证。
