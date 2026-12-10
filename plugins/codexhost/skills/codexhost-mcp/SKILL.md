---
name: codexhost-mcp
description: Connect MCP clients (Claude Code, Claude Desktop via mcp-remote, Cursor, Codex plugins) to the CodexHost Streamable HTTP MCP on 127.0.0.1:4398. Covers client tokens, tool map, and auth. Use when exposing Host delegation tools to another agent runtime over MCP.
---

# CodexHost MCP

While Codex Desktop or `codexhost web` is running, CodexHost serves Streamable HTTP MCP at:

```text
http://127.0.0.1:4398/mcp
```

HTTP/MCP always require an explicit Bearer client token. Same-user CLI auto-credentials do **not** apply here.

## 1. Create a named client token

```bash
codexhost client add claude-desktop          # prints chc_... once; default scope dispatch
codexhost client list
codexhost client set claude-desktop --scope read
codexhost client set claude-desktop --scope dispatch
```

Names: lowercase letters, digits, and `-` only. `local-cli` is reserved. `read` can inspect/list/wait; start/send/cancel/watch need `dispatch`.

Revoke a token later (do this only after you no longer need it for the wiring steps below):

```bash
codexhost client remove claude-desktop
```

## 2. Wire the client

### Claude Code (native HTTP)

```bash
claude mcp add --transport http codexhost http://127.0.0.1:4398/mcp \
  --header "Authorization: Bearer <your-token>"
```

### Claude Desktop (stdio → mcp-remote)

Cloud Custom Connectors cannot reach `127.0.0.1`. Put this in local `claude_desktop_config.json` and restart Claude Desktop:

```json
{
  "mcpServers": {
    "codexhost": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "http://127.0.0.1:4398/mcp",
        "--header",
        "Authorization:${CODEXHOST_AUTH}"
      ],
      "env": {
        "CODEXHOST_AUTH": "Bearer <your-token>"
      }
    }
  }
}
```

### This plugin's `.mcp.json`

The CodexHost plugin ships the same `mcp-remote` shape: args use `Authorization:${CODEXHOST_AUTH}`, and `env.CODEXHOST_AUTH` defaults to `Bearer REPLACE_WITH_CODEXHOST_CLIENT_TOKEN`.

After a marketplace install (`claude plugin install codexhost@codexhost`), Claude Code loads a copy from its plugin cache (`~/.claude/plugins/cache/...`, or `$CLAUDE_CODE_PLUGIN_CACHE_DIR` when set)—editing the source-tree `plugins/codexhost/.mcp.json` does not change that copy. Configure the installed copy: replace the placeholder in the cached `.mcp.json`, or set/override `CODEXHOST_AUTH` (`Bearer <token>`) for the MCP process, then reload the plugin (`/reload-plugins` or a new session).

### Other HTTP MCP clients

Point at `http://127.0.0.1:4398/mcp` with header `Authorization: Bearer <token>`.

## 3. Tools (aligned with CLI)

| Tool | Purpose |
| --- | --- |
| `host_info` | Host / device inventory |
| `project_list` | Discovered local Git repos |
| `harness_list` / `harness_inspect` | Ready agents, models, capabilities |
| `delegate_start` | New Thread + task (`worktree`, `watch`, absolute `cwd`) |
| `thread_send` / `thread_cancel` | Follow-up, `steer`, `interrupt`, or cancel |
| `thread_wait` / `thread_read` | Wait (≤60s) or read `result` / paginated `messages` |
| `thread_file_read` | Read workspace files linked from a final agent report |
| `thread_list` / `thread_export` | List Threads / export snapshot |
| `thread_watch` / `thread_unwatch` / `thread_watches` | Completion watches |
| `events_poll` | Long-poll completion events |

Results include text plus `structuredContent` matching CLI JSON. Delegation failures return `isError` with the same error codes—do not invent retries that skip Host validation.

## Operational notes

- Keep the Host running; restarting the Host rotates auto CLI credentials but named client tokens persist until removed.
- Change listen port with `CODEXHOST_EXTERNAL_CLIENT_PORT` (or `off` to disable). Bound to `127.0.0.1` only.
- Prefer absolute `cwd` on `delegate_start`. Relative paths are rejected for HTTP/MCP worktree creation.
- For bots that need SSE / long-poll outside MCP, use the HTTP events skill path (`codexhost-external-clients`).
