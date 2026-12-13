# Proposal

## Why

`codexhost` already supports independent native Threads across official Codex and external Harnesses, parent-child `delegate` tasks, and Custom Agent Roles (#1506 / #1519). While `delegate` fits background subtask offloading, interactive multi-Harness collaboration (such as code author ↔ reviewer back-and-forth, frontend ↔ backend contract alignment, or multi-Harness critique) needs a transparent, peer-to-peer **Group Chat** room where multiple independent native Threads collaborate while the user stays in direct control.

## What Changes

- Add peer-to-peer **Group Chat (`group_rooms`)** persistence in `@codexhost/mapping-store` and shared protocol schemas/RPC constants in `@codexhost/shared-contracts`.
- Add Host Runtime group room management, `@handle` wake routing (ignoring Markdown code blocks), cursor-based incremental `<codexhost_group>` injection (`<= 16 KB` budget with omission index), busy-turn coalescing, hard 5-hop agent-relay circuit breaker, human-priority interruption, and `codexhost group read` / `codexhost group post` CLI forwarding (plus 1-line subcommand forwarding in `crates/launcher`).
- Add Web Server BFF RPCs, realtime group change events, `Needs You` pending-interaction aggregation, and `Pinned` / `Recent` projection support in `@codexhost/web-server`.
- Add CH Web Group Chat UI in `apps/web-ui`: a collapsible **Group Chats** sidebar section between **Pinned** and **Workspaces** (with `+ New Group`), group entries synced into **Pinned** and **Recent** while member native Threads remain untouched in their original sections and workspace folders, top member pills jumping directly to each member's native Thread (with a `← Back to Group` return pill), a composer member-avatar quick-pick bar + `@all` + room-level `unmentionedPolicy` toggle, one-click message reply, and a creation/add-member modal supporting Roles, plain Harnesses, existing Threads, and optional per-member isolated git worktrees.

## Decisions

- **Peer-to-peer without a group owner or supervisor Lead**: Every member is equal; no dedicated supervisor Lead is introduced so Group Chat stays complementary to `delegate` and avoids redundant LLM orchestration hops.
- **No team templates/presets in v1**: Users create rooms directly and pick Roles, plain Harnesses, or existing Threads on demand, keeping the concept surface minimal.
- **Independent native Threads remain first-class and stationary**: Group membership is a lightweight binding (`roomId ↔ threadId`). Removing a member only unbinds it without deleting its native Thread; private 1:1 chats stay private; native Threads stay in their original sidebar sections and workspace folders, and both the group and active member Threads appear naturally in **Recent**.
- **Direct jump instead of nested split-pane**: Clicking a member pill or "View execution" navigates directly to that member's native Thread with a `← Back to Group` pill at the top, keeping the UI simple on both desktop and mobile.
- **16 KB handoff-style delta injection + CLI readback**: Instead of replaying full group history into stateful Coding CLI Threads, Host injects only unread public deltas (`<= 16 KB`) with omission indices pointing to `codexhost group read` and `codexhost thread read`.
- **Out of scope for v1**: Codex Desktop native shell UI entry, saved team templates, shared task boards, and multi-worktree auto-merge.

## Capabilities

### New Capabilities

- `multi-harness-group-chat`: Peer-to-peer multi-Harness Group Chat rooms backed by independent native Threads, cursor-based delta context isolation, Host-enforced `@handle` routing and hop limits, `codexhost group` CLI readback/posting, and CH Web UI.

### Modified Capabilities

<!-- None: existing delegation, Role, and single-Thread requirements remain unchanged. -->

## Impact

- `packages/shared-contracts`: Group room, member, message, RPC, and client-channel event schemas.
- `packages/mapping-store`: Atomic file-backed persistence for group rooms, members, messages, and delivery cursors under `mapping-store/groups/`.
- `packages/host-runtime` & `crates/launcher`: `GroupRoomHost` RPCs, `@handle` router, context packer, turn-completion observer, `codexhost group read` / `group post` CLI.
- `packages/web-server`: `WebGroups` RPC proxy, realtime event forwarding, `Needs You` aggregation, and `Pinned`/`Recent` metadata.
- `apps/web-ui`: Sidebar `Group Chats` section + `Pinned`/`Recent` integration, Group Chat main panel, creation/member modals, and `← Back to Group` banner on member Threads.
