# Multi-Harness Group Chat

Multi-Harness Group Chat lets users bring multiple independent native Threads—created from Custom Agent Roles, plain Harnesses, or attached from existing Threads—into a single peer-to-peer collaborative room while keeping every member's underlying native Thread intact and first-class.

## Core Model

- **Peer-to-peer rooms (no group owner or supervisor Lead)**: Every member in a room is equal; the human remains the sole decision maker. Group Chat complements parent-child `delegate` tasks rather than replacing them.
- **Independent native Threads**: A room member is a lightweight binding (`roomId ↔ threadId`) with a unique `displayName` (auto-disambiguated when duplicate names are added), an internal auto-generated `handle` for CLI/wire compatibility, optional `note` (seeded from a Role's `description` when created from a Role, omitted for plain Harnesses unless edited), optional `roleSnapshot`, status (`active` | `muted` | `removed`), and delivery cursors (`joinedAtSeq`, `lastDeliveredSeq`, `lastRosterVersion`).
- **Non-destructive membership**: Removing a member sets its status to `removed` and cancels pending room deliveries without deleting or archiving its native Thread. Deleting a room removes only the room metadata and public message log.
- **Per-member workspace isolation**: Newly created members default to sharing the room's `defaultCwd`, with an optional per-member `worktree: true` flag that provisions an isolated git worktree through the existing delegation worktree flow.

## Context Isolation and Delivery

- **Private by default**: A member's prior 1:1 conversation history, internal thinking, and raw tool traces never leak into the room timeline or into other members' contexts. Private 1:1 Turns sent directly in a member's native Thread stay off the group timeline.
- **Zero-token idle + cursor delta delivery**: Unmentioned members are never awakened. When awakened, Host selects unread public messages from other senders (`seq > lastDeliveredSeq`, `senderThreadId !== member.threadId`) and packs them into a single `<codexhost_group>` `user` Turn payload within a `16 KiB` (`16_384` UTF-8 bytes) budget.
- **Omission index & on-demand CLI readback**: When unread public history exceeds `16 KiB` (including when an existing Thread joins with `includeRecentHistory: true`), older messages are omitted with a CDATA index pointing to `"$CODEXHOST_CLI_PATH" group read <roomId> --from <start> --to <end> --format text`.
- **Dynamic roster versioning**: A compact `<roster>` (`name`, optional `note`, and `muted="true"` when muted) is included only on a member's first wake or when `room.rosterVersion` changes (member added, removed, muted, renamed, rebound, or note updated). First wake also states the `@Name` parallel vs. ordered-step rule.
- **Perspective flipping**: External room messages always arrive as `user` input with explicit `sender_type="user|agent"` tags; cross-vendor `tool_call_id` and `reasoning_signature` blocks are never forwarded.
- **Busy-turn coalescing**: If a target native Thread is busy when mentioned, Host records a pending wake without interrupting the running Turn and delivers one coalesced delta once the Thread becomes idle.

## Routing and Hard Host Guardrails

- **Mention parsing (`group-mention-parser.ts`)**: Shares `maskGroupMentionCode` from `@codexhost/shared-contracts` to mask CommonMark fenced code blocks (including quote-nested fences), indented code blocks, and inline code spans before matching `@<displayName>` (longest-first, including CJK prose without leading spaces and spaced names), internal `@<handle>` fallback, and `@all` / `@所有人`, preventing accidental wakeups from emails, package scopes, or decorators. Structured `group-member://` mentions targeting muted or removed members remain explicitly addressed (waking no one rather than falling back to the room default).
- **Configurable unmentioned policy (`unmentionedPolicy` + optional `unmentionedMemberId`)**:
  - `none` (default): Records the human message as shared room context without waking any member (0 tokens), unless `unmentionedMemberId` is also set.
  - `last_speaker`: Wakes the most recent active non-muted speaker (records only if none exists).
  - `all`: Wakes all active non-muted members in parallel (human messages only).
  - Persisted fixed default member (`unmentionedPolicy: "none"` + `unmentionedMemberId`): Keeps `unmentionedPolicy` within the `v0.34.0` 3-value enum for forward-compatible remote Peer listing and rollback, waking the pinned member on every unmentioned human message (recording as context only while muted, resuming automatically when unmuted, and clearing `unmentionedMemberId` if that member is removed or another policy is selected).
- **Hard loop & safety bounds**:
  - Agent-to-agent `@name` relay is controlled by room-level `allowAgentMentions` (default `true`) and halts at `maxAgentHops` (default `5`, max `20`), posting a system notice waiting for human input.
  - Self-mentions are ignored; `@all` / `@所有人` is honored only for human messages and skips muted members.
  - Any new human message increments `humanEpoch` and cancels queued relays from superseded epochs; `relayPaused` stops automatic relays immediately.
  - Member permission approvals and questions surface back to the human without cross-member bypass.

## Persistence, RPCs, and CLI

- **Storage (`packages/mapping-store/src/group-rooms.ts`)**: Atomic file-backed persistence under `<mapping-store>/groups/`:
  - `<roomId>.json` — `GroupRoom` metadata, settings, and `members[]` (UUIDv4-validated filename).
  - `<roomId>.messages.jsonl` — append-only public `GroupMessage` records supporting `fromSeq` / `toSeq` / `beforeSeq` / `limit` queries with corrupt-line tolerance.
- **Shared Contracts (`packages/shared-contracts/src/group-chat.ts`)**: Exports all Zod schemas, TypeScript types, `GROUPS_CHANGED_EVENT` (`codexhost/groups/changed`), and 11 `codexhost/groups/*` RPC methods (`list`, `get`, `create`, `update`, `delete`, `member/add`, `member/update`, `member/remove`, `member/rebind`, `message/post`, `messages/read`), plus the CLI schemas for `group list`, `group member rebind`, and system notices (`notice: true`, max 2,000 characters).
- **CLI (`packages/host-runtime/src/group-cli.ts`, forwarded by `crates/launcher`)**:
  - `codexhost group list [--thread <threadId>] [--format text|json|compact]` — read-only (`/v1/group/list`, permitted for `read`-scope external clients); omits message bodies, filters to non-removed memberships with member metadata when `--thread` is given, and restricts managed member sessions (`agent`) to rooms they belong to.
  - `codexhost group read <roomId> [--from <seq>] [--to <seq>] [--limit <n>] [--format text|json|compact]`
  - `codexhost group post <roomId> [--to @handle]... [--notice] (--message <text> | --message-file <path|->) [--format text|json|compact]` — with `--notice` (non-agent callers only; mutually exclusive with `--to`; max 2,000 characters), appends a `senderType: "system"` notice without parsing `@` mentions, waking members, modifying `humanEpoch` or `relayPaused`, or cancelling queued relays.
  - `codexhost group member rebind <roomId> --member <@handle|memberId> --thread <threadId> [--redeliver-from <seq>] [--note <text>] [--format text|json|compact]` — requires `dispatch` (`/v1/group/member/rebind`, forbidden for `agent` callers; also exposed as RPC `codexhost/groups/member/rebind`); preserves `memberId`, `handle`, `displayName`, Role metadata, and `joinedAtSeq`, swaps `threadId` and `harnessId`, resets `lastRosterVersion` to `0`, bumps `rosterVersion`, clears queued wakes for the previous Thread without deleting or archiving it, and either sets `lastDeliveredSeq` to `room.lastSeq` or (with `--redeliver-from <seq>`) to `seq - 1` and queues one hop-0 wake for the new Thread.

## CH Web UI

- **Sidebar integration**: A dedicated collapsible **Group Chats** (`群聊`) section sits between **Pinned** (`置顶`) and **Workspaces** (`工作区`) with a `+` New Group button. Pinned groups also appear in **Pinned**, and active groups appear in **Recent** sorted by `updatedAt` with stacked circular otter/harness avatars (`GroupAvatarStack`). Member native Threads remain untouched in their original sidebar sections and workspace folders.
- **Direct jump navigation**: Clicking a member status pill in the Group Chat header or **View execution ↗** on a message jumps directly to that member's native Thread and displays a `← Back to Group` return pill in the conversation header.
- **Composer controls**: Aligns with the restrained native Thread composer visual tokens and includes a name-first member-avatar quick-pick bar (`@name` chips + `@all`, hiding internal handles/IDs), `@` autocomplete, one-click message reply, a live bottom-toolbar reply-target indicator and persistent default picker (`Reply: <target>` / `回复: <目标>`), and a top `Needs You` banner aggregating blocked member approvals/questions:
  - **Live target derivation (`reply-target.ts`)**: Serializes structured mention spans and hand-typed `@displayName` / `@handle` / `@all` / `@所有人` outside Markdown fenced, indented, and inline code (via shared `maskGroupMentionCode`) into Host-readable mention links, then derives the live bottom-toolbar target from that exact serialized payload—explicit `@` mentions (including stale mentions to muted or removed members) override the saved room default for that message without mutating room settings, while unmentioned drafts resolve `unmentionedMemberId` (when set) or `unmentionedPolicy` (`last_speaker`, `all`, or `none`).
  - **Single-selection persistent default menu**: Clicking the bottom-toolbar indicator opens a deduplicated two-section menu—active members (plus the pinned member if currently muted) in the upper section to pin a fixed default reply member (`unmentionedPolicy: "none"` + `unmentionedMemberId`), and the three general room defaults (`none`, `last_speaker`, `all`) in the lower section—with strictly one checkmark on the active default, serialized latest-wins updates, and explicit rollback/error feedback on failure. The Group Chat Settings popover exposes the same unified selector.
- **Scope**: Codex Desktop native shell UI entry, saved team templates, shared task boards, and multi-worktree auto-merge are not included in v1.
