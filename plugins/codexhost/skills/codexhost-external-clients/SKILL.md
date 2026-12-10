---
name: codexhost-external-clients
description: Register CodexHost named clients and use the localhost HTTP API plus completion events (SSE / long-poll / CLI events) for bots and scripts. Use when integrating Slack/Telegram/Feishu bots, webhooks, or backend services with Host delegation on port 4398.
---

# CodexHost external clients (HTTP + events)

External clients are local processes the Host did not spawn, but that need to delegate and follow Threads. Endpoint (default):

```text
http://127.0.0.1:4398
```

Requires Codex Desktop or `codexhost web` with external listening enabled.

## Tokens and scopes

```bash
codexhost client add my-bot --scope read    # prints chc_... once
codexhost client list
```

If this client needs dispatch operations, grant them explicitly with `codexhost client set my-bot --scope dispatch`.

Send on every HTTP request:

```http
Authorization: Bearer chc_your_token_here
Content-Type: application/json
```

`read` may call info/list/inspect/read/wait/watches/events. `dispatch` is required for delegate/send/cancel/watch/unwatch/export/recycle. Registration lives in `$CODEXHOST_DATA_DIR/external-clients.json` (default `~/.codexhost`).

Same-user interactive CLI can skip named tokens via `cli-credentials.json`. HTTP and MCP never skip auth.

Only when this client no longer needs access, revoke its token:

```bash
codexhost client remove my-bot
```

## Action endpoints

`POST` JSON to:

| Endpoint | Common body fields |
| --- | --- |
| `/v1/harness/list` | `{}` |
| `/v1/harness/inspect` | `harnessId` |
| `/v1/project/list` | optional `query`, `offset`, `limit`, `refresh` |
| `/v1/host/info` | optional `refresh` |
| `/v1/delegate/start` | `harness`, `task`, absolute `cwd`; optional `taskName`, `worktree`, `base`, `watch`, `watchTimeoutMs`, `model` (Model Ref object, e.g. `{"id":"…"}`, not a CLI string), … |
| `/v1/thread/send` | `threadId`, `message`; optional `steer`, `interrupt`, `mailbox`, `watch` |
| `/v1/thread/read` | `threadId`; optional `view` (`result`\|`messages`), `from`, `to` |
| `/v1/thread/wait` | `threadId`; optional `timeoutMs`, `view` |
| `/v1/thread/cancel` | `threadId` |
| `/v1/thread/watches` | `{}` |
| `/v1/thread/watch` / `/v1/thread/unwatch` | watch registration helpers |
| `/v1/thread/export` | `threadId`; optional `out` |

Example:

```bash
curl -X POST http://127.0.0.1:4398/v1/delegate/start \
  -H "Authorization: Bearer chc_your_token_here" \
  -H "Content-Type: application/json" \
  -d '{
    "harness": "pi",
    "cwd": "/absolute/path/to/repo",
    "taskName": "Investigate login timeout",
    "worktree": "fix/login-timeout",
    "watch": true,
    "task": "Find why login occasionally times out and summarize the root cause."
  }'
```

Constraints:

- `cwd` on HTTP `delegate/start` must be an absolute path.
- `steer` and `interrupt` cannot both be true; `mailbox` cannot combine with either.
- `watch: true` requests completion observation (default ~29 minutes unless `watchTimeoutMs` is set).

## Completion events

Check `watch.state` in the response before waiting for an event:

- `watching`: terminal Thread outcomes append to the client's durable event log (default retention 7 days).
- `alreadyTerminal`: read the result from `/v1/thread/read`; no event will arrive.
- `notRegistered`: retry via `/v1/thread/watch` or read the existing Thread. Do not submit the task again.

SSE (preferred for bots):

```bash
curl -N http://127.0.0.1:4398/v1/events \
  -H "Authorization: Bearer chc_your_token_here" \
  -H "Last-Event-ID: <cursor>"
```

Long-poll:

```bash
curl -X POST http://127.0.0.1:4398/v1/events/poll \
  -H "Authorization: Bearer chc_your_token_here" \
  -H "Content-Type: application/json" \
  -d '{"after": <cursor>, "timeoutMs": 60000}'
```

CLI:

```bash
CODEXHOST_CLIENT_TOKEN=chc_your_token_here codexhost events --after <cursor>
CODEXHOST_CLIENT_TOKEN=chc_your_token_here codexhost events --follow true
```

Events carry identifiers / outcome / deep link metadata—not full transcripts. After an event, call `/v1/thread/read` (or `codexhost thread read`) for the reply text.

## Discovery tip

Configure `host-inventory.json` under the data dir (`id`, `name`, `projectRoots`, optional `defaultWorkspace`) so `host_info` / `project_list` help multi-device clients choose where to run work. Roots must be absolute paths.
