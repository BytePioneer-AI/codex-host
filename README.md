<div align="center">

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/imgs/readme-lockup-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/imgs/readme-lockup-light.png" />
    <img src="docs/imgs/readme-lockup-light.png" alt="CodexHost" width="420" />
  </picture>
</p>

<h2>Codex-grade interface. Multi-agent collaboration that just works.</h2>

<p>
  Bring <b>Codex</b>, <b>Claude Code</b>, <b>Antigravity</b>, <b>Grok</b>, <b>Pi</b>, and 20+ coding agents into one clean interface —<br />
  parallel cross-agent delegation, multi-agent group chats, and cross-machine task dispatch; ships with a standalone desktop app, optionally enhances official Codex Desktop, and syncs live across desktop, web, and mobile.
</p>

<p>
  <b><a href="#download--install">Download</a></b> &nbsp;·&nbsp;
  <a href="https://chost.dev/en">Website</a> &nbsp;·&nbsp;
  <a href="#faq">FAQ</a> &nbsp;·&nbsp;
  <a href="#微信交流群">加入微信群</a> &nbsp;·&nbsp;
  <a href="docs/project/README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://github.com/BytePioneer-AI/codex-host/releases"><img alt="release" src="https://img.shields.io/github/v/release/BytePioneer-AI/codex-host?label=release&style=flat-square&labelColor=262a30&color=0d9488" /></a>
  <a href="https://github.com/BytePioneer-AI/codex-host/releases"><img alt="downloads" src="https://img.shields.io/endpoint?url=https%3A%2F%2Fext-stats.chost.dev%2Fbadges%2Fdownloads.json&style=flat-square&labelColor=262a30" /></a>
  <a href="#download--install"><img alt="platform" src="https://img.shields.io/badge/platform-macOS%20%C2%B7%20Win%20%C2%B7%20Linux%20%C2%B7%20iOS%20%C2%B7%20Android-444c56?style=flat-square&labelColor=262a30" /></a>
  <a href="https://t.me/codexhost_ai"><img alt="Telegram" src="https://img.shields.io/badge/Telegram-262a30?style=flat-square&logo=telegram&logoColor=29A9EB" /></a>
  <a href="https://linux.do"><img alt="LINUX DO" src="docs/imgs/badge-linuxdo.svg" /></a>
</p>

<a id="sponsors"></a>
<p><sub>Sponsored by · <a href="mailto:hello@chost.dev?subject=CodexHost%20Sponsorship">Become a sponsor</a></sub></p>

<p>
  <a href="https://ext-stats.chost.dev/go/vibeapi?src=en"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/imgs/sponsors/card-vibeapi-en-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="docs/imgs/sponsors/card-vibeapi-en-light.svg" /><img src="docs/imgs/sponsors/card-vibeapi-en-light.svg" alt="VibeAPI — Unified Codex, Claude and leading AI model APIs" width="385" /></picture></a>&nbsp;&nbsp;<a href="https://ext-stats.chost.dev/go/mtnapi?src=en"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/imgs/sponsors/card-mtnapi-en-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="docs/imgs/sponsors/card-mtnapi-en-light.svg" /><img src="docs/imgs/sponsors/card-mtnapi-en-light.svg" alt="Mountains API — Affordable ChatGPT and image generation APIs" width="385" /></picture></a>
</p>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/imgs/readme-hero-en-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/imgs/readme-hero-en-light.png" />
  <img src="docs/imgs/readme-hero-en-light.png" alt="CodexHost desktop workbench and synced Mobile UI showing multi-agent Group Chats, Sidebar Thread Tree, and parallel delegation across Antigravity (Gemini 4 Neon), Claude Code, Codex, and Grok" width="100%" />
</picture>

</div>

---

## Core Strengths

<table>
<tr>

<td width="25%" valign="top">

### Codex-Grade Interface

Clutter-free, ready out of the box, with the same crisp desktop feel as official Codex.

Ships as a lightweight standalone app, enhances official Desktop, and syncs live to Web and mobile.

</td>

<td width="25%" valign="top">

### Cross-Agent Delegation &amp; Auto Report-Back

Type `#` to dispatch parallel subtasks to different agents (each in its own native session) and receive summaries automatically.

Hand off full conversation context to another agent mid-task without losing momentum.

</td>

<td width="25%" valign="top">

### Multi-Agent Group Chats

Pull Codex, Claude Code, Antigravity, Grok, and custom role personas into one room.

Share memory across agents, define clear ownership, and relay work with `@mention`.

</td>

<td width="25%" valign="top">

### Multi-Machine Mesh &amp; Cross-Node Delegation

Link Mac, Linux, and Windows machines in one click so different agents on different machines delegate directly to each other and stream results back.

Approve and steer from your phone anywhere.

</td>

</tr>
</table>

---

<a id="multi-agent-teamwork"></a>

## Multi-Agent Collaboration: Group Chats, Parallel Delegation & Handoff

Assign each task to the agent that does it best—pull multiple agents and custom roles into one **Group Chat** with shared memory and `@mention` relays, type `#` in any composer to spin up parallel native child sessions that report back automatically, or use **[Cross-Harness Handoff](docs/architecture/cross-harness-handoff.md)** to transfer full conversation context cleanly mid-thread.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/imgs/readme-feat-groupchat-en-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/imgs/readme-feat-groupchat-en-light.png" />
    <img src="docs/imgs/readme-feat-groupchat-en-light.png" alt="Multi-Agent Group Chat room combining Antigravity, Claude Code, Codex, Frontend Designer role, and Grok with shared memory and @mention relay" width="100%" />
  </picture>
  <sub><b>Multi-Agent Group Chats &amp; Custom Roles</b> — bring different agents and custom role personas into one room with shared memory, clear ownership splits, and direct <code>@mention</code> handoffs.</sub>
</p>

> *"Have `#claude-code` write the login logic, `#antigravity` design the UI & dark mode, `#grok` check the latest OAuth security docs, and `#codex` review the diff and run unit tests."*

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/imgs/readme-feat-hash-menu-en-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/imgs/readme-feat-hash-menu-en-light.png" />
    <img src="docs/imgs/readme-feat-hash-menu-en-light.png" alt="Type # in the composer to summon all locally detected coding agents for parallel delegation" width="100%" />
  </picture>
  <sub><b><code>#</code> Parallel Cross-Agent Delegation</b> — type <code>#</code> to summon any locally available agent and dispatch parallel native child sessions right from the composer, with automatic report-back.</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/imgs/readme-feat-handoff-en-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/imgs/readme-feat-handoff-en-light.png" />
    <img src="docs/imgs/readme-feat-handoff-en-light.png" alt="One-click Cross-Agent Context Handoff modal transferring full conversation context to another agent" width="100%" />
  </picture>
  <sub><b>Lossless Cross-Agent Handoff</b> — package conversation context on any turn and switch cleanly to another agent and model.</sub>
</p>

<details>
<summary><b>How It Works: Parallel Delegation &amp; Handoff Flow Diagram</b></summary>

<br />

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/imgs/readme-diagram-teamwork-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/imgs/readme-diagram-teamwork-en-light.svg" />
    <img src="docs/imgs/readme-diagram-teamwork-en-light.svg" alt="Multi-Agent Parallel Delegation and Lossless Cross-Agent Handoff" width="100%" />
  </picture>
</p>

</details>

---

<a id="multi-machine-mesh"></a>

## Multi-Machine Mesh & Cross-Node Delegation

More than viewing another computer remotely — with **one-click bidirectional peering**, your Mac, Linux servers, and Windows rigs form a private collaboration mesh where **different agents on different machines delegate tasks directly to each other** and stream results back automatically.

> *"Coordinate from my Mac, have Claude Code on my Linux server build and run tests, have Grok on my Windows rig verify Windows compatibility, and bring both reports back together."*

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/imgs/readme-feat-mesh-en-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/imgs/readme-feat-mesh-en-light.png" />
    <img src="docs/imgs/readme-feat-mesh-en-light.png" alt="CodexHost Remote Hosts and 4-node bidirectional mesh topology linking Local, Linux GPU Server, Windows Test Rig, and Mac Studio for cross-machine agent delegation" width="100%" />
  </picture>
  <sub><b>Live Multi-Machine Connection Topology</b> — link Local, Linux GPU Server, Windows Test Rig, and Mac Studio in one click so agents delegate seamlessly across machines.</sub>
</p>

- **[Multi-Machine Mesh & Cross-Node Delegation](docs/product/multi-remote-peers.md)**: Bring Macs, Linux servers, and Windows workstations into one unified sidebar over LAN, Tailscale, or encrypted Relay with bidirectional peering.
- **[Scan-to-Connect Mobile Access](docs/product/web-remote-access.md)**: Connect with zero port forwarding and keep approving or steering from your phone; deploy a **[Self-Hosted Relay](docs/product/self-hosted-relay.md)** whenever compliance requires it.
- **Local-First Privacy**: Your code, threads, and local CLI credentials stay on your own machines and connect directly to official providers—never proxied through third-party servers.

<details>
<summary><b>Advanced: SSH Remote &amp; Windows Remote Control</b></summary>

<br />

In addition to one-click peering, you can also reuse official Codex Desktop remote channels to control agents on another machine (both sides must run the same CodexHost version):
- **macOS / Linux (SSH Remote)**: run `codexhost remote install && codexhost remote start` on the remote host — see [SSH Remote Guide →](docs/platforms/remote/remote-ssh-host.md)
- **Windows (Remote Control · Experimental)**: reuses official Remote Control pairing without opening public ports — see [Remote Control Guide →](docs/platforms/remote/remote-control-host.md)

</details>

---

<a id="download--install"></a>

## Download & Install

### 1. Installers & Apps (Recommended)

<table>
<tr>
<td width="50%" align="center">

[**Download from Website (Recommended) →**](https://chost.dev/en/download)<br /><sub>macOS · Windows · Linux · iOS · Android</sub>

</td>
<td width="50%" align="center">

[**GitHub Releases →**](https://github.com/BytePioneer-AI/codex-host/releases/latest)<br /><sub>All release binaries · <a href="docs/platforms/linux/linux.md">Linux Guide</a></sub>

</td>
</tr>
</table>

| Platform | Package | Download |
| --- | --- | --- |
| **macOS** | Apple Silicon & Intel · Signed & notarized `.dmg` | [**Download**](https://chost.dev/en/download) · [Releases](https://github.com/BytePioneer-AI/codex-host/releases/latest) |
| **Windows** | x64 & ARM64 · `.exe` installer | [**Download**](https://chost.dev/en/download) · `winget install --id BytePioneer-AI.CodexHost --exact` · [Releases](https://github.com/BytePioneer-AI/codex-host/releases/latest) |
| **Linux** | x64 & ARM64 · `.tar.gz` | [**Download**](https://chost.dev/en/download) · [Releases](https://github.com/BytePioneer-AI/codex-host/releases/latest) · [Linux Guide](docs/platforms/linux/linux.md) |
| **iOS & iPad** | Native SwiftUI · iOS 17+ · Public beta (pairs with desktop) | [**TestFlight**](https://testflight.apple.com/join/9MjUuuSy) · [Source](apps/ios-shell/README.md) |
| **Android** | Native Kotlin APK with in-app updates · Android 8.0+ | [**Download APK**](https://chost.dev/en/download#mobile) · [Releases](https://github.com/BytePioneer-AI/codex-host/releases/latest) · [Source](apps/android-shell/README.md) |
| **Web** | Any modern browser · End-to-end encrypted remote access | [**`app.chost.dev`**](https://app.chost.dev) |

**Pair mobile in seconds**: install CodexHost on your computer, open **Settings → Remote Access**, and scan the QR code from the iOS or Android app (works over LAN, Tailscale, or encrypted Relay).

macOS one-line install:

```bash
curl -fsSL https://chost.dev/install.sh | bash
```

> [!NOTE]
> **Keep macOS permissions across updates**: enable **Keep macOS permissions after updates** in **Settings → Updates**.
> **Windows proxy**: you can [configure a separate proxy](docs/platforms/windows/desktop-proxy.md) for official Codex Desktop launched by CodexHost on Windows.

### 2. npm

```bash
npm install -g @codexhost/cli
```

```bash
codexhost          # Launch desktop (standalone app or enhanced official Codex Desktop)
codexhost app      # Open the lightweight standalone app directly
codexhost web      # Start local Web UI
codexhost web pair # Set up remote access on a server or over SSH
codexhost status   # Check service status
codexhost update   # Upgrade to the latest release
codexhost shortcut install|remove|status  # Manage macOS/Windows desktop icon
codexhost stop     # Stop background services (run before npm reinstall)
```

<details>
<summary><b>More troubleshooting (Local Console / Windows portable Codex Desktop)</b></summary>

<br />

- **Launch failed or official Codex Desktop opened without CodexHost**: run `codexhost console` (Windows: Start Menu → `codexhost console`) to open `http://127.0.0.1:4399/` for logs, version detection, and updates.
- **Windows: portable unpacked Codex Desktop**: set `CODEXHOST_INSTALL_ROOT` to your unpacked directory, exit all running processes, reopen your terminal, and run `codexhost`:
  ```powershell
  [Environment]::SetEnvironmentVariable("CODEXHOST_INSTALL_ROOT", "D:\CodexPortable", "User")
  ```

</details>

---

## One Local Service, Synced Across Every Screen

Start a task on desktop and pick up the exact same conversation on the standalone app, Web, or your phone—all sessions, delegation trees, and approvals stay synced in real time:

<table>
<tr>

<td width="33%" valign="top">

### Lightweight Standalone App

**Ready out of the box, lighter footprint.**

Native Tauri desktop client for macOS, Windows, and Linux—no official Codex Desktop required.

</td>

<td width="33%" valign="top">

### Official Codex Enhanced

**Keep your habits, multiply your agents.**

Enhances official Codex Desktop non-invasively without modifying its installer—preserving native diff review, worktrees, and approvals.

</td>

<td width="33%" valign="top">

### Web &amp; Mobile

**Stay in reach away from your desk.**

Responsive Web UI paired with native iOS (TestFlight) and Android apps to inspect progress, approve commands, and reply anywhere.

</td>

</tr>
</table>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/imgs/readme-ch-desktop-en-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/imgs/readme-ch-desktop-en-light.png" />
    <img src="docs/imgs/readme-ch-desktop-en-light.png" alt="Lightweight CodexHost standalone desktop app syncing the exact same sessions, delegation trees, and inline # agent chips" width="100%" />
  </picture>
  <sub><b>Lightweight Standalone App</b> — syncs the exact same live sessions, delegation trees, and status as official Codex Desktop.</sub>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/imgs/readme-feat-mobile-en-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/imgs/readme-feat-mobile-en-light.png" />
    <img src="docs/imgs/readme-feat-mobile-en-light.png" alt="CodexHost Mobile UI (iOS & Android native apps) syncing workspace delegation trees, live multi-agent replies, and one-tap cross-agent handoff" width="100%" />
  </picture>
  <sub><b>Mobile Companion (iOS TestFlight &amp; Android APK)</b> — browse workspaces &amp; delegation trees, review multi-agent updates, and trigger cross-agent handoffs right from your phone.</sub>
</p>

<details>
<summary><b>Architecture Overview (How Clients Share One Local Host)</b></summary>

<br />

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/imgs/readme-diagram-arch-en-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/imgs/readme-diagram-arch-en-light.svg" />
    <img src="docs/imgs/readme-diagram-arch-en-light.svg" alt="CodexHost Architecture: One Shared Local Host syncing Standalone App, Official Codex Desktop, Web, and Mobile" width="100%" />
  </picture>
</p>

</details>

---

## Native Workbench: Diff Review, Plugins & Usage

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/imgs/readme-feat-diff-en-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/imgs/readme-feat-diff-en-light.png" />
    <img src="docs/imgs/readme-feat-diff-en-light.png" alt="Native Git Diff review side-by-side with multi-agent conversation, showing unstaged changes (+604 -12), syntax-highlighted hunks, and changed files tree" width="100%" />
  </picture>
  <sub><b>Native Git Diff Review</b> — inspect unstaged changes (<code>+604 -12</code>), changed files tree, and line-by-line hunks right next to active multi-agent sessions, with one-click stage or revert.</sub>
</p>

<table>
  <tr>
    <td width="50%" valign="top">
      <p><strong>Cross-Client Plugin Marketplace</strong><br /><sub>Install themes, MCP Sync Hub, Sidebar Thread Tree, and Context Insights across both Codex Desktop and CH Web</sub></p>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/imgs/readme-feat-plugins-en-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/imgs/readme-feat-plugins-en-light.png" />
        <img src="docs/imgs/readme-feat-plugins-en-light.png" alt="CodexHost Plugin Center Marketplace for Codex Desktop and CH Web" />
      </picture>
    </td>
    <td width="50%" valign="top">
      <p><strong>Unified Multi-Agent Usage &amp; Cost</strong><br /><sub>Track spend, tokens, cache hit rate, and daily trends across your harnesses — exportable to CSV</sub></p>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/imgs/readme-feat-usage-en-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/imgs/readme-feat-usage-en-light.png" />
        <img src="docs/imgs/readme-feat-usage-en-light.png" alt="Unified multi-agent usage dashboard showing spend, total tokens, cache hit rate, and per-harness breakdown" />
      </picture>
    </td>
  </tr>
</table>

---

<a id="supported-agents"></a>

## Supported Agents

Directly reuses the official CLIs and subscriptions already logged in on your machine, keeping full native capabilities—native **Codex** plus **20+ preinstalled coding agents** connected through official SDKs, RPC, or [ACP](https://agentclientprotocol.com/):

<p align="center">
  <a href="https://openai.com/codex/"><img alt="Codex" src="docs/imgs/badge-codex.svg" /></a>
  <a href="https://code.claude.com/docs/en/quickstart"><img alt="Claude Code" src="https://img.shields.io/badge/Claude_Code-D97757?logo=claudecode&logoColor=white" /></a>
  <a href="https://pi.dev/"><img alt="Pi" src="https://img.shields.io/badge/Pi-000000?logo=pi&logoColor=white" /></a>
  <a href="https://opencode.ai/docs/"><img alt="OpenCode" src="docs/imgs/badge-opencode.svg" /></a>
  <a href="https://grok.com/"><img alt="Grok" src="https://img.shields.io/badge/Grok-000000?logo=x&logoColor=white" /></a>
  <a href="https://github.com/can1357/oh-my-pi"><img alt="Oh My Pi" src="docs/imgs/badge-omp-v5.svg" /></a><br />
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="DSH" src="https://img.shields.io/badge/DSH-4D6BFE?logo=deepseek&logoColor=white" /></a>
  <a href="https://github.com/QwenLM/qwen-code"><img alt="Qwen Code" src="https://img.shields.io/badge/Qwen_Code-6950EF?logo=qwen&logoColor=white" /></a>
  <a href="https://docs.devin.ai/cli"><img alt="Devin" src="docs/imgs/badge-devin.svg" /></a>
  <a href="https://antigravity.google/product/antigravity-cli"><img alt="AGY" src="docs/imgs/badge-agy.svg" /></a>
  <a href="https://kiro.dev/docs/cli/"><img alt="Kiro CLI" src="docs/imgs/badge-kiro.svg" /></a>
  <a href="https://www.codebuddy.cn/home/"><img alt="CodeBuddy" src="docs/imgs/badge-codebuddy.svg" /></a><br />
  <a href="https://www.workbuddy.ai/docs/workbuddy/Quickstart"><img alt="WorkBuddy" src="docs/imgs/badge-workbuddy.svg" /></a>
  <a href="https://cursor.com/docs/cli/overview"><img alt="Cursor" src="docs/imgs/badge-cursor.svg" /></a>
  <a href="https://hermes-agent.nousresearch.com/docs"><img alt="Hermes" src="docs/imgs/badge-hermes.svg" /></a>
  <a href="https://qoder.com/cli"><img alt="Qoder" src="docs/imgs/badge-qoder.svg" /></a>
  <a href="https://moonshotai.github.io/kimi-code/"><img alt="Kimi Code" src="docs/imgs/badge-kimi.svg" /></a>
  <a href="https://zcode.z.ai/"><img alt="ZCode" src="docs/imgs/badge-zcode.svg" /></a>
  <a href="docs/harnesses/copilot/copilot-harness-integration.md"><img alt="GitHub Copilot" src="https://img.shields.io/badge/Copilot-181717?logo=githubcopilot&logoColor=white" /></a>
  <a href="docs/harnesses/doubao/doubao-harness-integration.md"><img alt="Doubao" src="https://img.shields.io/badge/Doubao-3C6CF0" /></a>
  <a href="docs/harnesses/command-code/command-code-harness-integration.md"><img alt="Command Code" src="https://img.shields.io/badge/Command_Code-111111" /></a>
</p>

<p align="center">
  <a href="docs/harnesses/capability-boundaries.md"><strong>Capability Boundaries →</strong></a> &nbsp;·&nbsp;
  <a href=".agents/skills/codexhost-add-harness/SKILL.md">Build a custom Harness →</a>
</p>

---

<a id="faq"></a>

## FAQ

<details>
<summary><b>Do I need official Codex Desktop installed to use CodexHost?</b></summary>

No. CodexHost ships with its own lightweight standalone desktop app (macOS, Windows, Linux) plus Web and mobile clients. If you already use official Codex Desktop, CodexHost can also enhance it non-invasively while keeping everything synced in real time.

</details>

<details>
<summary><b>Is CodexHost free and open source? Does it include model credits?</b></summary>

Yes, CodexHost is free and open source under LGPL-3.0. It does not bundle accounts or resell credits—it runs the official CLIs and subscriptions you already have logged in on your own machines.

</details>

<details>
<summary><b>Can I use Claude Code, Codex, Antigravity, Grok, and others together?</b></summary>

Yes. Run them side-by-side in one project tree, delegate parallel subtasks across agents with `#` (with automatic report-back), pull multiple agents and custom roles into one Group Chat with `@mention`, or hand off full context mid-conversation.

</details>

<details>
<summary><b>Can agents on different machines really delegate tasks to each other?</b></summary>

Yes. Once you pair your Mac, Linux servers, and Windows PCs with one-click bidirectional peering, an agent on one machine can delegate tasks directly to any available agent on another machine and receive its report automatically.

</details>

<details>
<summary><b>Where do my code, sessions, and credentials go?</b></summary>

Everything stays on your own machines. Each agent connects directly to its official provider using your local login—never through a third-party model proxy. Remote access supports LAN, Tailscale, and a self-hosted encrypted Relay.

</details>

<details>
<summary><b>Which platforms are supported?</b></summary>

Desktop apps for macOS, Windows, and Linux; responsive Web UI; plus native iOS (TestFlight) and Android apps to check progress, approve commands, and reply away from your desk.

</details>

---

<a id="community"></a>
<a id="微信交流群"></a>

## Community & 微信交流群

<table align="center">
  <tr>
    <td valign="top">
      <h3>Telegram</h3>
      <p>
        <a href="https://t.me/codexhost_ai">
          <img height="32" alt="Join Telegram @codexhost_ai" src="https://img.shields.io/badge/Join%20Telegram-%40codexhost__ai-26A5E4?style=for-the-badge&logo=telegram&logoColor=white" />
        </a>
      </p>
      <p>
        Join <a href="https://t.me/codexhost_ai"><strong>t.me/codexhost_ai</strong></a> for live discussion, setup tips, and release updates.
      </p>
      <h3>GitHub</h3>
      <ul>
        <li>Report bugs or request new agent adapters via <a href="https://github.com/BytePioneer-AI/codex-host/issues"><strong>Issues</strong></a></li>
        <li>Share workflows and ideas in <a href="https://github.com/BytePioneer-AI/codex-host/discussions"><strong>Discussions</strong></a></li>
      </ul>
    </td>
    <td align="center" width="280">
      <strong>微信交流群</strong><br /><br />
      <img width="240" alt="WeChat Group QR Code" src="docs/imgs/wechat-group-qrcode.jpg" /><br />
      <sub>扫码加入微信交流群；如二维码过期或群满，可添加个人微信 <code>a28417416</code>（备注「CodexHost」）拉你进群。</sub>
    </td>
  </tr>
</table>

<details>
<summary><b>Build from Source &amp; Development</b></summary>

<br />

Requirements: Node.js 22.19+ or 24, Rust (plus official Codex Desktop if developing the enhanced desktop mode). See [CONTRIBUTING.md](CONTRIBUTING.md) and [Repository Maintenance](docs/operations/repository-maintenance.md).

```bash
git clone https://github.com/BytePioneer-AI/codex-host
cd codex-host
npm ci
npm run start:app   # Launch standalone Desktop
```

| Command | Purpose |
| :--- | :--- |
| `npm run start:app` | Build and launch standalone Desktop |
| `npm run start:web` | Build and launch standalone Web UI (hot reload enabled) |
| `npm start` | Build and launch official Codex Desktop enhanced mode |
| `npm stop` | Stop local codexhost background services for the current user |

</details>

---

## Acknowledgements & Contributors

Thanks to the [LINUX DO](https://linux.do/) community, [DSH (DeepSeek Harness)](https://github.com/deepseek-ai/deepseek-harness) (Web UI foundation), and everyone contributing to CodexHost.

<a href="https://github.com/BytePioneer-AI/codex-host/graphs/contributors">
  <img alt="CodexHost Contributors" src="https://contrib.rocks/image?repo=BytePioneer-AI/codex-host" />
</a>

## Star History

<a href="https://www.star-history.com/?repos=bytepioneer-ai%2Fcodex-host&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=bytepioneer-ai/codex-host&type=date&theme=dark&legend=top-left" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=bytepioneer-ai/codex-host&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=bytepioneer-ai/codex-host&type=date&legend=top-left" />
  </picture>
</a>

## License

Released under the [LGPL-3.0](LICENSE) License.
