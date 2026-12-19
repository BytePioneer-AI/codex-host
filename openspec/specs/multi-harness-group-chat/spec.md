# multi-harness-group-chat Specification

## Purpose
TBD - created by archiving change add-multi-harness-group-chat. Update Purpose after archive.

## Requirements

### Requirement: Peer-to-peer Group Rooms over Independent Native Threads
The Host SHALL persist peer-to-peer Group Rooms that bind independent native Threads (official Codex Threads or external Harness Threads) without designating any group owner or supervisor Lead. A member MAY be added by creating a new Thread from a Custom Agent Role, creating a new Thread from a plain Harness (with optional workspace isolation via git worktree), or attaching an existing native Thread. Unbinding a member or deleting a room SHALL NOT delete or archive the underlying native Threads.

#### Scenario: Mix Role, plain Harness, and existing Thread in one room
- **WHEN** a user creates a Group Room with a Custom Agent Role member, a plain Harness member (without a Role description), and an existing native Thread
- **THEN** the room persists all three members with unique `@handle` identifiers and distinct `threadId` bindings, assigns optional `note` from the Role description only when present, leaves the plain Harness member's `note` empty unless edited, and restores the room and members across Host restarts

#### Scenario: Remove member without harming its native Thread
- **WHEN** a user removes a member from a Group Room
- **THEN** the member's room status becomes `removed`, pending room deliveries for that member are cancelled, historical room messages from that member remain visible in the room timeline, and the member's native Thread remains intact and usable independently

#### Scenario: Create a new member in an isolated worktree
- **WHEN** a user adds a newly created member to a Group Room with isolated worktree enabled
- **THEN** the Host provisions a new git worktree for that member's native Thread using the existing delegation worktree flow, while other members without the option continue sharing the room's default workspace

### Requirement: Context Isolation and Perspective-Flipped Delta Injection
The Host SHALL keep every member's private 1:1 history, internal thinking, and raw tool traces private to its native Thread. Public room messages SHALL have monotonic sequence numbers (`seq`), and waking a member SHALL deliver only unread public messages from other senders (`seq > lastDeliveredSeq`) within a `16 KB` budget as a structured `user` Turn payload distinguishing `sender_type="user"` from `sender_type="agent"`, without cross-vendor `tool_call_id` or `reasoning_signature` blocks.

#### Scenario: Existing Thread joins an active room
- **WHEN** an existing native Thread with prior 1:1 messages is attached to a Group Room that already has public messages
- **THEN** none of the Thread's prior 1:1 messages are published to the room or visible to other members, and on its first room wake it receives the room's recent public messages within the `16 KB` budget (or only post-join messages when the user opts out of prior context) plus an omission index if earlier messages were trimmed

#### Scenario: Unmentioned members consume zero tokens and catch up on next wake
- **WHEN** a user addresses `@backend` in Turn 1 and later addresses `@frontend` in Turn 2
- **THEN** `@frontend` is not awakened during Turn 1, and when awakened in Turn 2 it receives all unread public messages since its `lastDeliveredSeq` (including the user message and `@backend`'s final public reply) in one delta payload

#### Scenario: Private 1:1 chat stays off the group timeline
- **WHEN** a user opens a member's native Thread directly and sends a private 1:1 message
- **THEN** neither the user's message nor the member's reply is appended to the Group Room timeline or delivered to other room members

#### Scenario: Dynamic roster injected only on join or roster change
- **WHEN** a member is awakened for the first time in a room or after the room's roster version changes (member added, removed, muted, renamed, or note updated)
- **THEN** the injected `<codexhost_group>` block includes the current roster with each member's `@handle`, display name, optional note, status, `threadId`, and `self="true"` on the recipient, and omits the roster on subsequent wakes while the roster version is unchanged

### Requirement: Configurable Mention Routing, Busy Coalescing, and Hard Host Guardrails
The Host SHALL route wakeups via explicit `@handle` mentions (ignoring Markdown code blocks), room-level `unmentionedPolicy` (`none` | `last_speaker` | `all`), and `allowAgentMentions`. The Host SHALL enforce a `maxAgentHops` circuit breaker (default `5`), ignore self-mentions, restrict `@all` to human messages, cancel queued relays on new human input or pause, coalesce unread deltas for busy members, and surface member approvals/questions back to the human.

#### Scenario: Configurable unmentioned human message policy
- **WHEN** a user sends a room message with no `@handle`
- **THEN** the Host records the message without waking any member when `unmentionedPolicy` is `none`, wakes the most recently active non-muted speaker when `last_speaker` (recording only if none exists), or wakes all active non-muted members in parallel when `all`

#### Scenario: Ignore mentions inside code blocks and enforce 5-hop circuit breaker
- **WHEN** an agent replies with `@codexhost/shared-contracts` inside a Markdown code block and explicitly mentions `@reviewer` in prose
- **THEN** the Host ignores the code-block token and wakes `@reviewer` with `hopCount = parentHop + 1`, and once `hopCount` reaches `maxAgentHops` (5) the Host halts further automatic agent wakeups and appends a system notice waiting for human input

#### Scenario: Human message interrupts queued automatic relay
- **WHEN** an automatic agent-to-agent relay is queued or a member completes a Turn from an earlier human epoch after the user posts a new message in the room
- **THEN** stale automatic relays from the superseded epoch are cancelled and not dispatched

#### Scenario: Busy member coalesces missed room deltas
- **WHEN** a member's native Thread is already running a Turn when mentioned in a Group Room
- **THEN** the Host marks a pending wake for that member without interrupting its in-flight Turn, and once the member becomes idle delivers one coalesced delta covering all missed public messages

### Requirement: CLI Readback and Explicit Posting
The `codexhost` CLI (forwarded through the native launcher and Host control server) SHALL provide `codexhost group read <roomId>` for on-demand bounded readback of earlier public room messages (by `--from` / `--to` sequence range) and `codexhost group post <roomId>` for optional mid-turn public posting by a room member, while existing `codexhost thread read <threadId>` remains the readback path for member execution details. The local `local-cli` credential path SHALL be rejected with `FORBIDDEN` for `codexhost group post` in every form, including `--notice`, with no CLI option to post as the human user; humans post through the UI, scripts and integrations use an explicitly registered `dispatch` client, and managed member sessions post as their bound Thread. A managed process that cleared or lost its Host runtime credentials SHALL NOT silently fall back to local CLI credentials or human `senderType: "user"` attribution.

#### Scenario: Member reads trimmed earlier room history via CLI
- **WHEN** an agent executes `codexhost group read <roomId> --from 1 --to 15 --format text`
- **THEN** the Host returns public room messages in sequence range `[1, 15]` formatted cleanly with sequence number, sender handle, and sender type without exposing any member's private 1:1 history

#### Scenario: Member posts an explicit update via CLI
- **WHEN** a member executes `codexhost group post <roomId> --message "..."` with optional `--to @handle` targets
- **THEN** the Host records the public message under that member's identity and routes any valid target mentions under the same hop-limit and human-interrupt guardrails

#### Scenario: Local CLI group posting is always rejected
- **WHEN** a terminal caller invokes `codexhost group post <roomId> --message "..."` (with or without `--notice`) using local CLI credentials
- **THEN** the Host rejects the request with `FORBIDDEN` and stores no message, while an explicitly registered `dispatch` client can still post with `senderType: "user"`

### Requirement: CH Web Sidebar Placement and Peer Group Chat UX
CH Web SHALL show Group Chats in a collapsible **Group Chats** sidebar section between **Pinned** and **Workspaces** (with `+ New Group`), support pinning, and list active groups in **Recent** without moving member native Threads. The Group Chat view SHALL provide direct-jump top member pills (with `← Back to Group`), a `Needs You` banner, a public timeline, and `@handle` / `@all` / `unmentionedPolicy` composer controls.

#### Scenario: Sidebar preserves member Threads while surfacing Group Chats
- **WHEN** a user opens CH Web with an active Group Room whose members belong to a workspace
- **THEN** the Group Room appears in the collapsible **Group Chats** section (between **Pinned** and **Workspaces**), in **Pinned** when pinned, and in **Recent** sorted by activity, while each member's native Thread remains in its original workspace folder and also appears naturally in **Recent**

#### Scenario: Jump to a member's native Thread and return
- **WHEN** a user clicks a member pill in the Group Chat header or "View execution" on a group message
- **THEN** CH Web navigates directly to that member's native Thread and displays a `← Back to Group` pill that navigates back to the originating Group Room

#### Scenario: Quick-pick avatars and Needs You surface in the Group Chat view
- **WHEN** a user clicks a member avatar chip above the composer or clicks a pending `Needs You` banner entry
- **THEN** clicking the avatar chip inserts `@handle` into the composer (or `@all` for the all-members chip), and clicking `Needs You` jumps directly to the blocked member's native Thread to approve or answer in place
