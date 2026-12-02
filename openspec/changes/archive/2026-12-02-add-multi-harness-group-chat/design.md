# Design: Multi-Harness Group Chat (`add-multi-harness-group-chat`)

## 1. Frozen Shared Contract (`packages/shared-contracts/src/group-chat.ts`)

To allow parallel implementation across Host Runtime, Web Server BFF, and CH Web UI without contract drift, all types, schemas, RPC method names, and event constants live in `@codexhost/shared-contracts`:

### Core Types & Schemas
- `groupRoomIdSchema`: opaque ID string (UUID v4)
- `groupMemberIdSchema`: opaque ID string (UUID v4)
- `groupMemberHandleSchema`: `/^[a-z0-9][a-z0-9_-]{0,47}$/u` (normalized lowercase handle, unique among non-removed members in a room)
- `groupUnmentionedPolicySchema`: `z.enum(["none", "last_speaker", "all"])` (default `"none"`)
- `groupMemberStatusSchema`: `z.enum(["active", "muted", "removed"])`
- `groupMemberSchema`:
  - `memberId: string`
  - `threadId: HostThreadId`
  - `handle: string`
  - `displayName: string`
  - `note?: string` (optional; seeded from Role `description` when created from Role, omitted for plain Harness unless user sets one)
  - `roleSlug?: string`
  - `roleSnapshot?: ThreadRoleSnapshot`
  - `harnessId: HarnessId`
  - `status: "active" | "muted" | "removed"`
  - `joinedAtSeq: number`
  - `lastDeliveredSeq: number`
  - `lastRosterVersion: number`
  - `createdAt: string` (ISO datetime)
- `groupRoomSummarySchema` & `groupRoomSchema`:
  - `roomId: string`
  - `title: string`
  - `defaultCwd: string`
  - `unmentionedPolicy: "none" | "last_speaker" | "all"`
  - `allowAgentMentions: boolean` (default `true`)
  - `maxAgentHops: number` (default `5`, range `1..20`)
  - `lastSeq: number`
  - `lastSpeakerMemberId?: string`
  - `rosterVersion: number`
  - `humanEpoch: number`
  - `relayPaused: boolean`
  - `pinned: boolean`
  - `createdAt: string`
  - `updatedAt: string`
  - `members: GroupMember[]`
- `groupMessageSchema`:
  - `roomId: string`
  - `seq: number` (1-based monotonically increasing)
  - `messageId: string`
  - `senderType: "user" | "agent" | "system"`
  - `senderMemberId?: string`
  - `senderHandle?: string`
  - `senderName?: string`
  - `senderThreadId?: HostThreadId`
  - `sourceTurnId?: string`
  - `replyToSeq?: number`
  - `content: string`
  - `mentionedMemberIds: string[]`
  - `mentionAll?: boolean`
  - `hopCount: number`
  - `createdAt: string`

### Host & Web RPC Methods
- `GROUPS_LIST_METHOD = "codexhost/groups/list"` → `{ rooms: GroupRoom[] }`
- `GROUPS_GET_METHOD = "codexhost/groups/get"` → `{ roomId, limit?, beforeSeq? }` → `{ room: GroupRoom | null, messages: GroupMessage[], hasMore: boolean }`
- `GROUPS_CREATE_METHOD = "codexhost/groups/create"` → `{ title?, defaultCwd, unmentionedPolicy?, allowAgentMentions?, maxAgentHops?, members: GroupCreateMemberInput[] }` → `{ room: GroupRoom }`
  - `GroupCreateMemberInput` discriminated union:
    - `{ kind: "role", roleSlug, handle?, displayName?, note?, model?, thinkingOptionId?, worktree?: boolean }`
    - `{ kind: "harness", harnessId, handle?, displayName?, note?, model?, thinkingOptionId?, worktree?: boolean }`
    - `{ kind: "existing", threadId, handle?, displayName?, note?, includeRecentHistory?: boolean }` (default `includeRecentHistory: true`)
- `GROUPS_UPDATE_METHOD = "codexhost/groups/update"` → `{ roomId, title?, unmentionedPolicy?, allowAgentMentions?, maxAgentHops?, pinned?, relayPaused? }` → `{ room: GroupRoom }`
- `GROUPS_DELETE_METHOD = "codexhost/groups/delete"` → `{ roomId }` → `{ deleted: boolean }`
- `GROUPS_ADD_MEMBER_METHOD = "codexhost/groups/member/add"` → `{ roomId, member: GroupCreateMemberInput }` → `{ room: GroupRoom, member: GroupMember }`
- `GROUPS_UPDATE_MEMBER_METHOD = "codexhost/groups/member/update"` → `{ roomId, memberId, handle?, displayName?, note?, status? }` → `{ room: GroupRoom, member: GroupMember }`
- `GROUPS_REMOVE_MEMBER_METHOD = "codexhost/groups/member/remove"` → `{ roomId, memberId }` → `{ room: GroupRoom }`
- `GROUPS_POST_MESSAGE_METHOD = "codexhost/groups/message/post"` → `{ roomId, content, replyToSeq?, targetMemberIds?, mentionAll? }` → `{ room: GroupRoom, message: GroupMessage, awakenedMemberIds: string[] }`
- `GROUPS_READ_MESSAGES_METHOD = "codexhost/groups/messages/read"` → `{ roomId, fromSeq?, toSeq?, limit? }` → `{ roomId, messages: GroupMessage[], totalSeq: number }`
- `GROUPS_CHANGED_EVENT = "codexhost/groups/changed"` (broadcast on `ClientChannelEvents` as `groups-changed` with optional `roomId`, forwarded by Web Server `EventHub` as `"codexhost/groups/changed"`).

## 2. Persistence Layout (`packages/mapping-store`)

Consistent with existing atomic file storage in `MappingStore` (zero native SQLite dependency):
- `<mapping-store-dir>/groups/<roomId>.json` — atomic temp+rename JSON storing `GroupRoom` (including `members[]`, `lastSeq`, `rosterVersion`, `pinned`, `updatedAt`).
- `<mapping-store-dir>/groups/<roomId>.messages.jsonl` — append-only newline-delimited JSON of `GroupMessage` records (one JSON object per line), read by sequence range `[fromSeq, toSeq]` or tail `limit`.
- Exposed on `MappingStore` and `ExternalThreadStore` via cohesive methods (`listGroupRooms`, `getGroupRoom`, `saveGroupRoom`, `deleteGroupRoom`, `appendGroupMessage`, `readGroupMessages`).

## 3. Host Routing, Context Packing, and Delivery (`packages/host-runtime`)

- **Mention parsing (`group-mention-parser.ts`)**:
  - Strips Markdown fenced code blocks (```` ```...``` ```` / `~~~...~~~`) and inline code spans (`` `...` ``) before matching `@<handle>` (with boundary checks so emails like `foo@bar.com` do not match) and `@all` / `@所有人` (human messages only).
  - Deduplicates targets, ignores self-mentions (`target.memberId === senderMemberId`), ignores `removed` members, and skips `muted` members for `@all` and `last_speaker` / agent relays.
- **Context packing (`group-context-packer.ts`)**:
  - Selects public messages where `seq > member.lastDeliveredSeq` and `senderThreadId !== member.threadId`.
  - When a member is first attached with `includeRecentHistory: true`, initializes `lastDeliveredSeq = 0` so the initial wake packs the trailing window up to `16 KB` (`16_384` UTF-8 bytes) and prepends an omission notice when earlier messages exist (`seq 1..K omitted; run "$CODEXHOST_CLI_PATH" group read <roomId> --from 1 --to K --format text`). When `includeRecentHistory: false`, initializes `lastDeliveredSeq = room.lastSeq`.
  - Includes `<roster version="...">` only when `member.lastRosterVersion !== room.rosterVersion`.
  - Wraps messages in `<codexhost_group room="..." room_id="..." you="@handle">` with `<msg seq="..." from="..." sender_type="user|agent">...</msg>` and minimal 3-line rules.
- **Delivery & Busy Coalescing (`group-room-host.ts`)**:
  - Tracks in-flight group wakeups by `(roomId, memberId)` + `humanEpoch`.
  - If the target native Thread is currently busy (running a turn), marks `pendingWake` with the current `humanEpoch` and `hopCount`, and drains it as a single coalesced delta when the Thread's Turn completes.
  - Supports both external Harness Threads (via `ExternalThreadRuntime` / `turn/start`) and official Codex Threads (via official `turn/start`).
  - Only turns triggered by a group wake publish their final assistant text back to `group_messages` (`senderType: "agent"`, `sourceTurnId`); private 1:1 turns on the same Thread never publish to the group.
  - On agent turn completion, if `room.allowAgentMentions && !room.relayPaused && wakeEpoch === room.humanEpoch`:
    - Parses prose `@handle` mentions from the final assistant reply.
    - If mentions exist and `hopCount < room.maxAgentHops`, wakes each target with `hopCount + 1`.
    - If mentions exist and `hopCount >= room.maxAgentHops`, appends a `system` message noting the 5-hop circuit breaker stopped automatic relay.
- **CLI (`group-cli.ts` + `delegation-control-server.ts` + `crates/launcher/src/main.rs`)**:
  - `crates/launcher/src/main.rs`: forwards `Some("group")` alongside `delegate` / `thread`.
  - `codexhost group read <roomId> [--from <seq>] [--to <seq>] [--limit <n>] [--format text|json|compact]`
  - `codexhost group post <roomId> [--to @handle]... (--message <text> | --message-file <path|->) [--format text|json|compact]`

## 4. Web Server BFF & CH Web UI (`packages/web-server`, `apps/web-ui`)

- **Web Server (`packages/web-server/src/groups.ts`)**:
  - Validates and proxies all `codexhost/groups/*` RPCs to `chHost` (adding all `GROUPS_*_METHOD` entries to `ch-host-client.ts` allowlist).
  - Subscribes to `chHost.realtime` `groups-changed` events and broadcasts `codexhost/groups/changed` on `EventHub`.
- **CH Web UI (`apps/web-ui`)**:
  - Dedicated `GroupStore` (`ui-codexhost/src/client/groups/store.ts`) subscribing to `codexhost/groups/changed` + `sessions.list` (to derive live member running status and pending `Needs You` questions directly from existing session state without duplicating state!).
  - **Sidebar**: Collapsible **Group Chats** (`群聊`) section rendered in `WorkspaceBrowser` directly between **Pinned** and **Workspaces**, with a `+` button to open the Create Group modal. Groups also appear in **Pinned** (when `room.pinned`) and in **Recent** sorted alongside single Threads by `updatedAt`, visually distinguished by stacked mini otter/harness avatars (`GroupAvatarStack`). Member native Threads remain in their original workspace folders and **Recent** untouched.
  - **Group Main Panel** (`GROUP_CHAT_PANEL_ID = "codexhost-group-chat"`):
    - Top header with stacked avatar, title, default workspace badge, `+ Add Member`, `Pause Relay`, and Settings popover (`unmentionedPolicy`, `allowAgentMentions`, `maxAgentHops`, pin/delete).
    - Top member pill strip showing live status dot (`running` / `idle` / `needs-you` / `muted`); clicking a pill jumps directly to that member's native Thread and sets a lightweight `returnToGroupRoomId` navigation hint so a `← Back to Group` pill renders at the top of the native Thread view.
    - Top amber `Needs You` bar aggregating any active member's pending approval/question with a one-click jump button.
    - Clean public timeline with otter/harness avatars, `@handle` + Harness badge, `View execution ↗` jump link, `↩ Reply` button, and subtle system relay notices.
    - Composer with a touch-friendly **member-avatar quick-pick bar** (`@handle` chips + `@all`), inline `unmentionedPolicy` dropdown (`仅记录` / `续聊上一位` / `唤醒全员`), and `@` mention completion.
