---
name: codexhost-delegate
description: Delegate work to CodexHost Harnesses via the local CLI—list agents/models, start Threads (optional Git worktree + watch), wait/read results, send follow-ups, steer mid-turn, or interrupt. Use when spawning parallel agents, isolating a review branch, or driving Threads from a terminal or another agent.
---

# CodexHost delegation (CLI)

Prerequisite: Codex Desktop or `codexhost web` is already running. Same-OS-user CLI uses `~/.codexhost/cli-credentials.json` automatically.

Prefer `--format text` when feeding output to a human or another model; default is `json`. `compact` is concise JSON for scripts.

## Discover agents and projects

```bash
codexhost harness list --format text
codexhost harness inspect <harness> --format text   # models, capabilities, copyable model IDs
codexhost project list --format text
codexhost host info --format text
```

Model IDs from `harness inspect` go straight into `--model`. Some Harnesses use `<provider>/<model>`. Append `~fast` or `~ultrafast` only when that model advertises the tier. Thinking strength is `--thinking`, not part of the model id.

Example:

```bash
codexhost delegate start --harness codex --cwd "$PWD" \
  --model 'gpt-6.2-sol~ultrafast' --thinking max \
  --format text --task "Run the focused failing tests and summarize the cause."
```

(Exact model ids change over time—always copy from `harness inspect`.)

## Start a task

```bash
codexhost delegate start \
  --harness claude-code \
  --cwd "$PWD" \
  --task-name "Audit auth boundaries" \
  --worktree review/auth \
  --watch true \
  --format text \
  --task "Review permission boundaries and suggest concrete fixes."
```

| Flag | Meaning |
| --- | --- |
| `--cwd` | Working directory. Required for HTTP/MCP. In a plain terminal without `--worktree`, pass `--cwd "$PWD"`—the CLI does not send process cwd otherwise, and same-user `client:local-cli` calls are rejected for a missing cwd. With `--worktree`, the CLI uses process cwd when `--cwd` is omitted. |
| `--worktree <branch>` | Create an isolated Git worktree for the task |
| `--base <ref>` | Worktree base ref (only with `--worktree`; default current HEAD) |
| `--watch true` | Register a completion watch / event |
| `--task-file -` | Read a multi-line task from stdin |
| `--model` / `--thinking` | Model id and thinking strength when supported |

`--worktree` creates a managed checkout (default pool under `~/.codexhost/worktrees/` or per-volume `.codexhost/worktrees/`; override with `CODEXHOST_WORKTREES_DIR`). Failed starts after worktree creation retain the branch/directory; nothing auto-merges or deletes.

## Wait, read, follow up

```bash
codexhost thread wait <thread-id> --format text
codexhost thread read <thread-id> --view result --format text
codexhost thread read <thread-id> --view messages --from 1 --to 10 --format text

codexhost thread send <thread-id> --message "Add unit tests for those cases"
codexhost thread send <thread-id> --steer true --message "Focus only on host-runtime"
codexhost thread send <thread-id> --interrupt --message "Stop—trace startup instead"
codexhost thread cancel <thread-id>
```

Rules that matter in practice:

- `--steer` and `--interrupt` are mutually exclusive.
- `--steer` mid-turn nudges without cancelling; success means accepted input, not that the turn already finished the new instruction.
- `--interrupt` cancels the active turn, waits for idle (shared ~30s budget), then sends once.
- `thread read --view result` is the latest turn summary; `messages` is paginated turn pairs (max 50 per request).
- Success exit code `0` with JSON/text on stdout does not mean the agent task itself succeeded—check thread/turn status in the payload.

## Watches

```bash
codexhost thread watches --format text
```

Use `--watch true` (and optional timeout) on `delegate start` / `thread send` when a parent Thread or named client should be notified on completion. For MCP/HTTP equivalents and mailbox delivery, see `codexhost-mcp` / `codexhost-external-clients`.
