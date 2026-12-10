---
name: codexhost-mcp
description: Connect MCP clients (Claude Code, Codex, or another Streamable HTTP client) to the CodexHost Streamable HTTP MCP on 127.0.0.1:4398. Covers client tokens, tool map, and auth. Use when exposing Host delegation tools to another agent runtime over MCP.
---

# CodexHost MCP

While Codex Desktop or `codexhost web` is running, CodexHost serves Streamable HTTP MCP at:

```text
http://127.0.0.1:4398/mcp
```

HTTP/MCP always require an explicit Bearer client token. Same-user CLI auto-credentials do **not** apply here.

## 1. Create a named client token

```bash
codexhost client add codexhost-mcp --scope read
```

Save the printed token in a safe place; it is shown only once. The `read` scope can inspect, list, and wait. Grant `dispatch` using `codexhost client set codexhost-mcp --scope dispatch` only if the client needs to start, send, cancel, or watch work, answer a pending question (`thread_answer`), or export a thread (`thread_export`). When the client no longer needs access, revoke its token with `codexhost client remove codexhost-mcp`.

## 2. Configure the client explicitly

Installing the marketplace plugin does not register an MCP server. For the commands below, set `CODEXHOST_MCP_TOKEN` in the client's environment to the raw token (without the `Bearer` prefix). Never commit the token or put it into a shared project configuration.

### Claude Code

```bash
claude mcp add --transport http --scope local codexhost http://127.0.0.1:4398/mcp \
  --header "Authorization: Bearer ${CODEXHOST_MCP_TOKEN}"
```

This stores the header in the local Claude configuration; do not use the shared project scope for credentials.

### Codex

Add the following to your user `~/.codex/config.toml`, then start Codex from the environment that holds `CODEXHOST_MCP_TOKEN`:

```toml
[mcp_servers.codexhost]
url = "http://127.0.0.1:4398/mcp"
bearer_token_env_var = "CODEXHOST_MCP_TOKEN"
```

### Other HTTP MCP clients

Use `http://127.0.0.1:4398/mcp` with the `Authorization: Bearer <token>` header. The client must be running locally to reach the Host's loopback address.

## 3. Tools (aligned with CLI)

| Tool | Purpose |
| --- | --- |
| `host_list` / `host_info` | Discover Hosts and inspect Host / device inventory |
| `project_list` | Discovered local Git repos |
| `harness_list` / `harness_inspect` | Ready agents, models, capabilities |
| `delegate_start` | New Thread + task (`worktree`, `watch`, absolute `cwd`) |
| `thread_send` / `thread_cancel` | Follow-up, `steer`, `interrupt`, or cancel |
| `thread_answer` | Answer a pending question |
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
