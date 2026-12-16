# Antigravity Subagent Projection

## Native Evidence

Validated with `agy 1.5.9` and `agy 1.5.30` (`agy acp`):

- `invoke_subagent` and `send_message` arrive over ACP as `tool_call` / `tool_call_update` events carrying child conversation UUIDs in tool input or output (`subagent_id`, `agent_id`, `session_id`, `cascade_id`, or UUID text).
- `swarm` (`action: "add"`) arrives over ACP as a generic tool call (`name: "swarm"`, `title: "Run swarm"`) omitting `rawOutput`, while its committed `GENERIC_TOOL` step in `conversations/<parent-id>.db` records `conversation_id` + `name` (single worker) or `conversation_ids` + `names` (`n` / `tasks` batch workers) plus canonical `model`.
- Completing `invoke_subagent` or `swarm(action="add")` finishes the spawn call, while background children/workers continue running independently.
- `~/.gemini/antigravity-cli/conversation_summaries.db` records each child conversation's `status` (`CASCADE_RUN_STATUS_RUNNING` / `CASCADE_RUN_STATUS_IDLE`) and `parent_conversation_id`.
- `~/.gemini/antigravity-cli/brain/<child-id>/.system_generated/logs/transcript.jsonl` records indexed user inputs, model responses, tool calls, and tool results for the child conversation (swarm workers report results through `post_message` tool calls rather than final `agentMessage` replies).

## Projection

The Antigravity Adapter emits the standard `subagentDelegation`, `subagent.state.changed`, and `subagent.transcript.changed` contracts. The Host creates a read-only child Thread and projects `collabAgentToolCall` without Antigravity-specific Renderer or Host RPC extensions.

When `AntigravityToolTracker` observes `invoke_subagent`, `send_message`, or `swarm` (`action: "add"`) with one or more valid child UUIDs (falling back to committed SQLite `GENERIC_TOOL` output when ACP omits `rawOutput`), `AntigravitySubagents` tracks each child against the parent's `nativeSessionId` and polls native storage read-only. Non-`add` `swarm` actions (`models`, `status`, `model`, `kill`, `title`) remain ordinary `toolExecution` items.

- Child run status is read from `conversation_summaries.db` after verifying `parent_conversation_id === parentId`. Rows owned by another conversation transition immediately to `interrupted` without reading `transcript.jsonl` or publishing `resultSummary`. Missing rows, transient SQLite read failures, or `CASCADE_RUN_STATUS_IDLE` with an unreadable transcript preserve `running` briefly and settle to `interrupted` after a 30-second observation timeout so polling stops cleanly, while confirmed `CASCADE_RUN_STATUS_RUNNING` stays active even if the transcript is missing or exceeds 8 MiB.
- Child progress and `subagents.readSnapshot` read only `~/.gemini/antigravity-cli/brain/<child-id>/.system_generated/logs/transcript.jsonl` (never arbitrary `log_uri` paths), rejecting symlinked directories and logs exceeding 8 MiB, and retrying incomplete trailing JSONL lines on subsequent reads. When a swarm worker produces no final `agentMessage`, `resultSummary` falls back to the latest `post_message` tool call's unwrapped `text`.
- Only explicit user input, visible model responses, and tool calls/results are projected; internal thinking and injected system metadata are omitted from child conversation messages. Item and Turn IDs incorporate the native child identity so they remain stable across refreshes and Host restarts.
- Swarm workers are projected onto the shared read-only child Thread model rather than a dedicated Antigravity-only Swarm Board UI.

## Boundaries

- Child Threads are read-only; follow-up instructions go through the parent Session.
- Background child updates flow through `subagent.*` events. In `agy >= 1.5.15`, non-daemon background work (such as subagents, non-daemon commands, and one-shot `schedule` timers) keeps the parent's `session/prompt` open until completion while allowing native `turn.steer` via concurrent `session/prompt`; in earlier CLIs (`<= 1.5.14`) and for daemon tasks (`IsDaemon: true`), the parent's prompt closes immediately. `Session.hasBackgroundWork()` tracks running children and pending native wake observation.
- Idle ACP output prompts a bounded read of committed SQLite history. A distinct, settled native wake is an input-free Turn with a `wake-<step>` identity and the same checkpoint in live observation, history, and derivation. Output associated with the same execution does not open a new Turn. Native `plan_mode_handoff` and `plan_mode_handback` can change execution ID within a user or autonomous Turn; neither creates a new Turn or checkpoint. A wake that started while a prompt (or steered prompt chain) was in flight was already streamed into that user Turn: the Adapter persists each Turn's submission-to-wire-response window per native Session (and inherits retained windows on Fork/Rollback), so live wake observation, history replay, live passive compaction projection, Fork, and Rollback all keep in-prompt wakes merged into their user Turn instead of splitting them into `wake-<step>`. Only a run that starts outside every prompt window is published or replayed as an independent wake; a store without step creation times or persisted windows falls back to the existing run-ID and Plan-continuation replay rules.
- If a late independent wake is stored between steps of a user Turn, Fork and Rollback reject any checkpoint that would cut off the user Turn's continuation. The source Session remains unchanged.
- Permission modes, `session/request_permission` approvals, and `elicitation/create` questions operate on the parent ACP Session.
- Missing, mismatched (`parent_conversation_id !== parentId`), or oversized (> 8 MiB) child logs return typed errors rather than empty fabricated transcripts.

## Validation

Focused unit tests cover `invoke_subagent` / `send_message` projection, read-only `conversation_summaries.db` status transitions, parent ownership checks, and `transcript.jsonl` parsing:

```bash
npx vitest run -c tests/vitest.config.js packages/adapters/antigravity/test/subagents.test.ts packages/adapters/antigravity/test/acp-projection.test.ts
```

Opt-in real CLI/Host integration (`CODEXHOST_RUN_ANTIGRAVITY_SUBAGENTS_REAL=1`) exercises live child delegation, `thread/turns/list`, stable IDs, restart/resume, and cancellation against a local `agy` installation:

```bash
CODEXHOST_RUN_ANTIGRAVITY_SUBAGENTS_REAL=1 npx vitest run -c tests/vitest.config.js packages/host-runtime/test/antigravity-subagents.real.test.ts
```

Official background: `https://antigravity.google/docs/cli/headless/` and `https://antigravity.google/docs/cli/subagents/`.
