# Tasks

## 1. Shared Contracts
- [x] Add `GROUP_NOTICE_MAX_LENGTH`, `GROUPS_REBIND_MEMBER_METHOD` (registered in `CLIENT_CHANNEL_METHODS`), list/rebind CLI schemas, and `notice` validation on `groupsPostMessageParamsSchema` in `packages/shared-contracts`.
  - Verify: `npx tsc -b packages/shared-contracts && npx vitest run -c tests/vitest.config.js packages/shared-contracts/test/group-chat.test.ts`

## 2. Host Runtime Operations and RPC
- [x] Implement `listForThread`, `rebindMember`, `rebindMemberFromCli`, and `#publishNotice` in `GroupRoomHost`, guard wake eligibility and post-turn cursor updates against stale Thread bindings, and register `codexhost/groups/member/rebind` in `group-room-requests.ts`.
  - Verify: `npx vitest run -c tests/vitest.config.js packages/host-runtime/test/group-room-host.test.ts`

## 3. CLI, Routes, Help, and Launcher Forwarding
- [x] Wire `/v1/group/list`, `/v1/group/member/rebind`, and `/v1/group/post` (`notice`) across `group-cli.ts`, `delegation-cli-options.ts`, `delegation-control-server.ts`, `external-client-routes.ts`, `delegation-cli-help.ts`, and `app-server-host.ts`; update launcher usage and verify multi-segment `group` forwarding in `crates/launcher/src/main.rs`.
  - Verify: `npx vitest run -c tests/vitest.config.js packages/host-runtime/test/group-cli.test.ts` and `cargo test -p codexhost-launcher`

## 4. Documentation, OpenSpec, and Tests
- [x] Update `docs/architecture/multi-harness-group-chat.md` and author OpenSpec change `add-group-member-api`.
- [x] Add focused unit and integration tests for shared-contracts, `GroupRoomHost`, `group-cli`, and launcher forwarding, then run build, lint, formatting, boundary checks, and mutation checks.
  - Verify: `npm run build:typescript && npx vitest run -c tests/vitest.config.js packages/shared-contracts/test/group-chat.test.ts packages/host-runtime/test/group-room-host.test.ts packages/host-runtime/test/group-cli.test.ts && node tools/check-boundaries.mjs`
