# Tasks

## 1. Slice 1a: Shared Contracts and MappingStore Persistence
- [x] Add `group-chat.ts` schemas, RPC constants, and `groups-changed` client-channel event variant in `packages/shared-contracts` and export from `index.ts`.
  - Verify: `npx tsc -b packages/shared-contracts && npx vitest run --config tests/vitest.config.js packages/shared-contracts/test/group-chat.test.ts`
- [x] Add atomic file-backed Group Room and JSONL message persistence in `packages/mapping-store` and expose on `MappingStore`.
  - Verify: `npx tsc -b packages/mapping-store && npx vitest run --config tests/vitest.config.js packages/mapping-store/test/group-rooms.test.ts`

## 2. Slice 1b (Parallel Worker A): Host Runtime Group Router and CLI
- [x] Implement `@handle` mention parser (ignoring Markdown code blocks), `16 KB` delta context packer with roster versioning and omission index, and `GroupRoomHost` (CRUD, member creation via Role/Harness/Worktree or existing Thread attach, cursor delivery, busy coalescing, 5-hop circuit breaker, human interrupt, official + external Thread turn capture) in `packages/host-runtime`.
  - Verify: `npx tsc -b packages/host-runtime && npx vitest run --config tests/vitest.config.js packages/host-runtime/test/group-mention-parser.test.ts packages/host-runtime/test/group-context-packer.test.ts packages/host-runtime/test/group-room-host.test.ts`
- [x] Wire `codexhost group read` and `codexhost group post` through `packages/host-runtime` control server / CLI and add `Some("group")` forwarding in `crates/launcher/src/main.rs`.
  - Verify: `npx vitest run --config tests/vitest.config.js packages/host-runtime/test/group-cli.test.ts` and `cargo test -p codexhost-launcher`

## 3. Slice 2a (Parallel Worker B): Web Server BFF
- [x] Add `packages/web-server/src/groups.ts`, allowlist all `GROUPS_*_METHOD` in `ch-host-client.ts`, register `WebGroups` in `main.ts`, and forward `groups-changed` realtime events over `EventHub`.
  - Verify: `npx tsc -b packages/web-server && node --import tsx --test packages/web-server/test/ch-groups.test.ts`

## 4. Slice 2b (Parallel Worker C): CH Web Group Chat UI
- [x] Implement `GroupStore`, stacked group avatars, Create/Add-Member modal (Roles + plain Harnesses + existing Threads + optional Worktree), sidebar **Group Chats** collapsible section between **Pinned** and **Workspaces** (plus **Pinned** and **Recent** integration while keeping member native Threads untouched), Group Chat main panel (top member pills jumping directly to native Thread, `Needs You` banner, timeline with `View execution ↗` and `↩ Reply`, composer member-avatar quick-pick bar + `@all` + `unmentionedPolicy` selector), `← Back to Group` return pill on native Thread view, and zh/en localization.
  - Verify: `npm run build:web:ui && node tools/check-boundaries.mjs`

## 5. Integration, Isolated E2E Verification, and Documentation
- [x] Merge parallel worker branches into `feat/multi-harness-group-chat`, run focused tests and isolated Web CDP end-to-end verification (creating a mixed Role + plain Harness + existing Thread room, verifying `@handle` wakeup, member relay, hop limit, mute/remove, native Thread preservation, and capturing sanitized desktop & mobile light/dark screenshots).
- [x] Author `docs/architecture/multi-harness-group-chat.md`, update `docs/index.md`, archive OpenSpec change `add-multi-harness-group-chat`, and open PR linked to #1527.
