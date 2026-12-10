---
name: codexhost-cli
description: Install, launch, and operate the CodexHost CLI and local Host (status, console, app/web entry points, data dirs). Use when setting up CodexHost, diagnosing a stopped Host, or choosing between desktop, standalone app, and web surfaces.
---

# CodexHost CLI

CodexHost is a multi-agent Host: it runs external Agent Harnesses as independent Threads, optionally enhances official Codex Desktop, and syncs Desktop / Web / mobile.

## Install

```bash
npm install -g @codexhost/cli
```

Other install paths (website packages, WinGet, macOS install script) are documented in the repository README. Prefer the site download when Gatekeeper / code signing matters on macOS.

## Launch surfaces

```bash
codexhost          # Desktop (standalone app or enhanced official Codex Desktop)
codexhost app      # Lightweight standalone client
codexhost web      # Local Web UI
codexhost web pair # Configure remote access from a server / SSH session
codexhost status   # Service status
codexhost update   # Upgrade to the latest release
codexhost stop     # Stop background services (run before npm reinstall)
codexhost console  # Local console at http://127.0.0.1:4399/ (logs, versions, updates)
```

Desktop icon helpers: `codexhost shortcut install|remove|status` on macOS / Windows.

## Host must already be running for orchestration

Commands such as `codexhost harness`, `delegate`, `thread`, `client`, and `events` talk to a running Host. They do **not** auto-start it. Start Desktop (`codexhost` / `codexhost app`) or `codexhost web` first.

When the Host is up for the same OS user, it writes short-lived private credentials to `~/.codexhost/cli-credentials.json` (override root with `CODEXHOST_DATA_DIR`). Same-user CLI calls can then run without a named client token.

## Useful environment

| Variable | Role |
| --- | --- |
| `CODEXHOST_DATA_DIR` | Host data directory (default `~/.codexhost`) |
| `CODEXHOST_EXTERNAL_CLIENT_PORT` | External listen port (default `4398`; `off` disables) |
| `CODEXHOST_CLIENT_TOKEN` / `CODEXHOST_CLIENT_TOKEN_FILE` | Explicit named-client auth for CLI |
| `CODEXHOST_INSTALL_ROOT` | Windows portable Codex Desktop unpack directory |
| `CODEXHOST_CLI_NODE_PATH` | Node binary when invoking CLI outside a CodexHost session |

## When stuck

1. `codexhost status`
2. `codexhost console` → `http://127.0.0.1:4399/`
3. Confirm Desktop or `codexhost web` is actually running before blaming CLI auth

For delegation, MCP, or HTTP client workflows, load the matching skill (`codexhost-delegate`, `codexhost-mcp`, `codexhost-external-clients`).
