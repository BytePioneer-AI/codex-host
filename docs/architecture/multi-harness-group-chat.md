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

- **Mention parsing (`group-mention-parser.ts`)**: Strips CommonMark fenced code blocks (including quote-nested fences) and inline code spans before matching `@<displayName>` (longest-first, including CJK prose without leading spaces and spaced names), internal `@<handle>` fallback, and `@all` / `@所有人`, preventing accidental wakeups from emails, package scopes, or decorators.
- **Configurable unmentioned policy (`unmentionedPolicy`)**:
  - `none` (default): Records the human message as shared room context without waking any member (0 tokens).
  - `last_speaker`: Wakes the most recent active non-muted speaker (records only if none exists).
  - `all`: Wakes all active non-muted members in parallel (human messages only).
- **Hard loop & safety bounds**:
  - Agent-to-agent `@name` relay is controlled by room-level `allowAgentMentions` (default `true`) and halts at `maxAgentHops` (default `10`, range `0–200`, where `0` disables the hop breaker for unlimited relay), posting a system notice waiting for human input when a finite limit is reached. Persisted/wire room payloads keep `maxAgentHops` within `1–20` and carry `0` or `21–200` in optional `relayHopLimit` for forward compatibility with `v0.34.0` readers.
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

- **Sidebar integration**: A dedicated collapsible **Group Chats** (`群聊`) section sits between **Pinned** (`置顶`) and **Workspaces** (`工作区`) with a `+` New Group button. Pinned groups also appear in **Pinned**, and active groups appear in **Recent** sorted by `updatedAt` with stacked circular otter/harness avatars (`GroupAvatarStack`).
- **Member sidebar visibility (`showInSidebar`)**:
  - Newly created group member Threads (`kind: "role"` / `"harness"`) persist `showInSidebar: false` so they are hidden by default across the CH Web sidebar (**Recent**, **Workspaces**, **Flat**, and custom sections), leaving each group as a single clean entry while its `updatedAt`, running/needs-you status, and targeting continue to reflect all members.
  - Existing Threads attached to a group (`kind: "existing"`) and rebound Threads (`rebindMember`) persist `showInSidebar: true`. Legacy persisted member records omitting `showInSidebar` default to visible so previously attached 1:1 Threads never disappear on upgrade.
  - Pinned Threads (`pinned`) and the **Archived only** filter stay visible regardless of `showInSidebar`. In nested delegation trees, hiding a member removes only that node and promotes any visible descendants rather than dropping non-member children. Global search and direct navigation from the group header or timeline remain unaffected.
  - Users can toggle each member's visibility in **Group settings → Manage members** (`codexhost/groups/member/update` with `showInSidebar`, without bumping `rosterVersion`). This toggle is shown only in hosts whose sidebar supports member visibility filtering (CH Web / CH Desktop Shell) and omitted in the embedded Codex Desktop native shell and for remote Peers that do not advertise `groupMemberSidebarVisibility`.
- **Direct jump navigation**: Clicking a member status pill in the Group Chat header or **View execution ↗** on a message jumps directly to that member's native Thread and displays a `← Back to Group` return pill in the conversation header.
- **Composer controls**: Aligns with the restrained native Thread composer visual tokens and includes a name-first member-avatar quick-pick bar (`@name` chips + `@all`, hiding internal handles/IDs), inline `unmentionedPolicy` selector, `@` autocomplete, one-click message reply, and a top `Needs You` banner aggregating blocked member approvals/questions.
- **Resizable content column**: Shares the main Conversation page's left/right drag handles and `dsh.conversation.contentWidth` width preference so resizing either view keeps timeline, `Needs You` banner, and composer widths synchronized.
- **Scope**: Codex Desktop native shell UI entry, saved team templates, shared task boards, and multi-worktree auto-merge are not included in v1.
