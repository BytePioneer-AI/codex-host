## ADDED Requirements

### Requirement: Read-Only Group Room Listing by Thread
The `codexhost` CLI and external client HTTP interface SHALL provide `codexhost group list [--thread <threadId>]` over `/v1/group/list` with `read` client access. Without `--thread`, non-agent callers SHALL receive summaries of all Group Rooms without message bodies. With `--thread`, results SHALL include only rooms where that Thread is a non-removed member, along with its member metadata. Managed member sessions (`agent`) SHALL receive only rooms in which they are non-removed members.

#### Scenario: External read client lists all rooms or filters by Thread
- **WHEN** an external client with `read` scope calls `codexhost group list` without `--thread` and then with `--thread <threadId>`
- **THEN** the unfiltered call returns each room's `roomId`, `title`, non-removed `memberCount`, and `updatedAt` without message content, and the filtered call returns only rooms where `<threadId>` is a non-removed member together with its `memberId`, `handle`, `displayName`, `status`, `harnessId`, and Role metadata when present

#### Scenario: Removed member is excluded from Thread listing
- **WHEN** a caller runs `codexhost group list --thread <threadId>` for a Thread whose membership status in a room is `removed`
- **THEN** that room is not included in the returned list

#### Scenario: Managed member session sees only its own rooms
- **WHEN** an authenticated room member (`agent`) calls `codexhost group list` with or without `--thread`
- **THEN** the Host never returns rooms in which the calling Thread is not a non-removed member

### Requirement: Non-Destructive Member Seat Rebinding
The Host SHALL expose `codexhost group member rebind <roomId> --member <@handle|memberId> --thread <threadId> [--redeliver-from <seq>] [--note <text>]` (requiring `dispatch`, forbidden for `agent` callers) and RPC `codexhost/groups/member/rebind`. Rebinding SHALL preserve `memberId`, `handle`, `displayName`, Role metadata, and `joinedAtSeq`; switch `threadId` and `harnessId`; reset `lastRosterVersion` to `0`; increment `rosterVersion`; clear queued wakes for the previous Thread without deleting or archiving it; and optionally redeliver from `<seq>`.

#### Scenario: Rebind a seat without redelivery
- **WHEN** a `dispatch` caller rebinds an active member seat to an eligible idle native Thread without `--redeliver-from`
- **THEN** the seat keeps its `memberId`, `handle`, `displayName`, Role metadata, and `joinedAtSeq`, updates `threadId` and `harnessId`, resets `lastRosterVersion` to `0`, sets `lastDeliveredSeq` to the room's `lastSeq`, increments `rosterVersion`, clears any pending room wakes queued on the previous Thread, does not wake the new Thread, and leaves the previous Thread unarchived and intact

#### Scenario: Rebind a seat with redelivery from a sequence number
- **WHEN** a `dispatch` caller rebinds an active member seat with `--redeliver-from <seq>` (where `1 <= seq <= room.lastSeq`) and optional `--note`
- **THEN** the Host sets `lastDeliveredSeq` to `seq - 1`, updates `note` when provided, increments `rosterVersion`, enqueues a hop-0 wake at the current `humanEpoch` for the new Thread, and delivers the refreshed `<roster>` together with unread public messages from `<seq>` onward

#### Scenario: Reject ineligible target Thread or unauthorized caller
- **WHEN** an `agent` or `read`-scope external client calls member rebind, OR a `dispatch` caller targets a removed member, a Thread already bound in the room, or a subagent, ephemeral, archived, or nonexistent Thread
- **THEN** the Host rejects agent and `read`-scope callers with `FORBIDDEN` and rejects invalid member/Thread targets without modifying room state

### Requirement: Non-Disruptive System Notices via CLI
`codexhost group post <roomId> --notice` SHALL allow non-agent `dispatch` callers to append a `senderType: "system"` message of up to 2,000 characters without combining `--to`. Posting a system notice SHALL NOT parse `@` mentions, wake any member (even when `unmentionedPolicy` is `all`), alter `humanEpoch` or `relayPaused`, or cancel queued automatic relays.

#### Scenario: System notice leaves wake routing, epoch, and queued relays untouched
- **WHEN** a non-agent `dispatch` caller posts `codexhost group post <roomId> --notice --message "Notice mentioning @alice"` in a room with `unmentionedPolicy: "all"` and a pending automatic relay queued for a busy member
- **THEN** the Host appends one `senderType: "system"` message with empty `mentionedMemberIds`, wakes no members, keeps `humanEpoch` and `relayPaused` unchanged, and allows the queued automatic relay to proceed when the busy member becomes idle

#### Scenario: Reject invalid or unauthorized system notice calls
- **WHEN** an `agent` caller invokes `group post --notice`, OR any caller combines `--notice` with `--to`, OR supplies content exceeding 2,000 characters
- **THEN** the Host rejects the agent caller with `FORBIDDEN` and rejects `--to` combinations or oversized notices with `INVALID_ARGUMENT`

## MODIFIED Requirements

### Requirement: CLI Readback and Explicit Posting
The `codexhost` CLI (forwarded through the native launcher and Host control server) SHALL provide `codexhost group list`, `codexhost group read <roomId>`, `codexhost group post <roomId>` (including `--notice` for non-agent system notices), and `codexhost group member rebind <roomId>`, while existing `codexhost thread read <threadId>` remains the readback path for member execution details.

#### Scenario: Multi-segment group commands forward through the launcher
- **WHEN** a caller invokes `codexhost group list`, `codexhost group post <roomId> --notice`, or `codexhost group member rebind <roomId> ...` through the native launcher
- **THEN** the launcher forwards all arguments verbatim to the Host delegation CLI without intercepting subcommand options or `--help`
