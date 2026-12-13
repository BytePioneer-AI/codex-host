# Design: Group Room Public Member and Notice APIs (`add-group-member-api`)

## 1. Shared Contracts (`packages/shared-contracts`)

- Add `GROUP_NOTICE_MAX_LENGTH = 2_000` and `GROUPS_REBIND_MEMBER_METHOD = "codexhost/groups/member/rebind"`.
- Register `GROUPS_REBIND_MEMBER_METHOD` in `CLIENT_CHANNEL_METHODS`.
- Add strict request schemas and object result schemas in `packages/shared-contracts/src/group-chat.ts`:
  - `groupCliListParamsSchema` (`{ threadId? }`) and `groupCliListResultSchema` (`{ rooms: Array<{ roomId, title, memberCount, updatedAt, member? }> }`), keeping `groupsListParamsSchema` / `groupsListResultSchema` unchanged for existing RPC clients.
  - `groupsRebindMemberParamsSchema` (`{ roomId, memberId, threadId, redeliverFrom?, note? }`), `groupCliRebindMemberParamsSchema` (`{ roomId, memberId? | memberHandle?, threadId, redeliverFrom?, note? }`), and `groupsRebindMemberResultSchema` (`{ room, member, previousThreadId, awakened }`).
  - Extend `groupsPostMessageParamsSchema` with optional `notice?: boolean`; when `notice === true`, require non-blank `content` of at most `2_000` characters and reject `targetMemberIds`, `mentionAll: true`, and `attachments`.

## 2. Host Room Semantics (`packages/host-runtime/src/group-room-host.ts`)

- **Room listing (`listForThread`)**:
  - Reads stored rooms and counts non-removed members (`status !== "removed"`).
  - Without `threadId` or `callerThreadId`, returns room summaries without message content.
  - When `callerThreadId` is set (agent caller), restricts visibility to rooms containing `callerThreadId` as a non-removed member.
  - When filtering by a Thread (`threadId ?? callerThreadId`), includes only rooms where that Thread is a non-removed member and attaches its `member` projection (`memberId`, `threadId`, `handle`, `displayName`, `status`, `harnessId`, optional `roleSlug`, optional `roleName`).
- **Member rebinding (`rebindMember` / `rebindMemberFromCli`)**:
  - Runs under the room's per-room lock.
  - Validates the target member exists and is not `removed`, validates `redeliverFrom <= room.lastSeq` when supplied, verifies the new `threadId` is not already bound to a non-removed member in the room, and verifies the new Thread exists and is eligible (not subagent, ephemeral, or archived) through the same Thread lookup used when adding existing Threads.
  - Preserves `memberId`, `handle`, `displayName`, `roleSlug`, `roleSnapshot`, `status`, `joinedAtSeq`, and `createdAt`; replaces `note` only when supplied.
  - Updates `threadId` and `harnessId`, resets `lastRosterVersion = 0`, sets `lastDeliveredSeq = redeliverFrom !== undefined ? redeliverFrom - 1 : room.lastSeq`, increments `rosterVersion`, validates the roster budget, persists the room, and emits `GROUPS_CHANGED_EVENT`.
  - Clears all queued wakes in this room for the previous Thread and member, without deleting or archiving the previous Thread.
  - Ensures wake eligibility and post-`startTurn` cursor updates check `member.threadId === threadId` so a racing Turn start on the previous Thread cannot overwrite the rebound member's cursor.
  - When `redeliverFrom` is supplied and the member is `active`, enqueues one wake (`hop: 0`, `epoch: room.humanEpoch`, `originMemberId: member.memberId`) for the new Thread.
- **System notices (`#publishNotice`)**:
  - Appends a single `GroupMessage` with `senderType: "system"`, `mentionedMemberIds: []`, `hopCount: 0`, and verbatim `content` (`<= 2_000` chars).
  - Does not parse mentions, enqueue any wakes (regardless of `unmentionedPolicy`), increment `humanEpoch`, alter `relayPaused`, update `lastSpeakerMemberId`, or clear queued automatic relays.

## 3. CLI, Routing, Authorization, and Launcher

- **HTTP routes**:
  - `/v1/group/list`: added to `READ_ROUTES` in `external-client-routes.ts` so `read`-scope external clients may call it. Agent callers authenticate through the Host control server and are scoped to their own rooms.
  - `/v1/group/member/rebind`: requires `dispatch` scope for external clients; returns `FORBIDDEN` for `agent` callers.
  - `/v1/group/post` with `notice: true`: requires `dispatch` scope for external clients; returns `FORBIDDEN` for `agent` callers; rejects `--to` / non-empty `handles`.
- **CLI options & help**:
  - Treat `--notice` as a valueless boolean switch alongside `--interrupt` and `--note` as a verbatim free-text option in `delegation-cli-options.ts`.
  - Extend `delegationCliHelp` to support 3-segment subcommand help (`group member --help` and `group member rebind --help`).
- **Launcher**:
  - `crates/launcher/src/main.rs` already forwards all `group` arguments verbatim to the Host delegation CLI; add `group` to top-level usage and extract `delegation_cli_command` so unit tests verify multi-segment `group` argument forwarding directly.
