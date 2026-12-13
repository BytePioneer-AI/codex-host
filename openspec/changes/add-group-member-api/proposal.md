# Proposal

## Why

Group Chat members are bound to independent native Threads. Today, extensions and external clients cannot inspect which Group Room a Thread belongs to, replace a member's underlying Thread without losing its seat identity (name, handle, Role, and join position), or post a quiet system notice into a room without waking members or interrupting automatic relays.

## What Changes

- Add read-only `codexhost group list [--thread <threadId>] [--format text|json|compact]` over `/v1/group/list` (permitted for `read`-scope external clients), returning room summaries without message bodies, member metadata when filtered by `--thread`, and restricting managed member sessions (`agent`) to their own rooms.
- Add `codexhost group member rebind <roomId> --member <@handle|memberId> --thread <threadId> [--redeliver-from <seq>] [--note <text>] [--format text|json|compact]` over `/v1/group/member/rebind` (requiring `dispatch`, forbidden for `agent` callers) and Host RPC `codexhost/groups/member/rebind` to rebind a non-removed member seat to another native Thread while preserving its seat identity, clearing queued wakes for the previous Thread without deleting or archiving it, and optionally replaying unread public messages from `<seq>`.
- Add `--notice` to `codexhost group post <roomId>` (non-agent callers only; mutually exclusive with `--to`; maximum 2,000 characters) to append a `senderType: "system"` message without mention parsing, member wakeups, `humanEpoch` or `relayPaused` changes, or cancellation of queued automatic relays.

## Decisions

- **Preserve native Thread ownership and non-destructive rebinding**: Rebinding moves only the room's `member ↔ threadId` pointer and `harnessId` while keeping the previous native Thread untouched and preserving the seat's `memberId`, `handle`, `displayName`, Role metadata, and `joinedAtSeq`.
- **Least-privilege route scoping**: `/v1/group/list` joins `read` routes because it reveals room/member metadata at the same access level as `/v1/group/read` without exposing message bodies; `/v1/group/member/rebind` and system notices require non-agent `dispatch` callers so a room member cannot rewrite seats or forge system notices.
- **No UI changes in this change**: System notices reuse existing `senderType: "system"` timeline rendering; optional UI controls for rebinding remain deferred.

## Capabilities

### New Capabilities

<!-- None. -->

### Modified Capabilities

- `multi-harness-group-chat`: Extend Group Chat public CLI, HTTP routes, and Host RPC contracts with room listing by Thread, non-destructive member seat rebinding, and non-disruptive system notices.

## Impact

- `packages/shared-contracts`: Schemas, types, and `GROUPS_REBIND_MEMBER_METHOD` client-channel registration.
- `packages/host-runtime`: Group Room listing, member rebind, system notice publishing, CLI routing, external-client `read` allowlist, and CLI help text.
- `crates/launcher`: Usage listing and verification of multi-segment `group` CLI argument forwarding.
- `docs/architecture/multi-harness-group-chat.md`: Updated RPC and CLI contract documentation.
