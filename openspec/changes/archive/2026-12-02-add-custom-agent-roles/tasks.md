# Tasks

## 1. Slice 1 — Shared Contracts, Role Store, Delegation & Thread Injection (PR 1)

- [x] 1.1 Add Role contracts (`agentRoleSchema`, `threadRoleSnapshotSchema`, `roleAvatarSchema`, `roleAccentColorSchema`) and `subagent://codexhost-role/<slug>` support in `packages/shared-contracts/` (`delegation-mention.ts`).
  - **Verify**: `npx tsc -b packages/shared-contracts` and focused Vitest tests in `packages/shared-contracts/test/` covering schema validation and role mention link round-trip.
- [x] 1.2 Add optional immutable `roleSnapshot` persistence on `StoredThreadRecordV1` in `packages/mapping-store/` and build global `RoleStore` in `packages/host-runtime/` (`~/.codexhost/roles/<slug>.md` atomic YAML frontmatter + Markdown read/write, one-time seeding of 3 curated built-in defaults `lead`/`reviewer`/`researcher`, malformed-file resilience).
  - **Verify**: `npx tsc -b packages/mapping-store packages/host-runtime` and focused Vitest tests verifying round-trip long Markdown preservation, atomic write, and non-resurrection after delete.
- [x] 1.3 Wire Host RPCs (`codexhost/roles/{list,get,save,delete}`), Role-based standalone Thread creation (first-turn `<codexhost_role>` folded prefix injection + `roleSnapshot` snapshot), `codexhost delegate start --role <slug>` (Host-side precedence `CLI flags > Role config > delegation.byHarness > Harness native`, `ROLE_NOT_FOUND`), and `delegation-mention-rewrite.ts` `@role` hint rewriting without leaking full Role instructions into the parent Turn.
  - **Verify**: Focused Vitest suites in `packages/host-runtime/test/` covering Role RPC CRUD, standalone Role Thread Turn-1 injection & post-delete historical rendering, `--role` precedence, and `@role` mention rewrite; plus `node tools/check-boundaries.mjs`.

## 2. Slice 2 — Web Server BFF, 16 Wool Otter Avatars & CH Web UI (PR 2)

- [x] 2.1 Optimize and bundle the 16 unified needle-felted wool otter avatars (`256x256` WebP) into `packages/web-server/`, expose Role BFF routes + `/role-avatars/*` static & validated custom upload endpoints, accept optional `roleSlug` on Web session creation, and project `roleSnapshot` onto session list/thread snapshots.
  - **Verify**: `npx tsc -b packages/web-server` and focused Vitest tests in `packages/web-server/test/` covering Role BFF CRUD, avatar upload validation (size/type/path safety), and `roleSnapshot` projection.
- [x] 2.2 Implement the CH Web **Roles (`角色`)** sidebar entry, refined light/dark badge-gallery view (top ribbon slot, 4-element clean card, hover `Start chat →` + `⋯`), and two-pane live-preview Role inspector drawer (left live badge preview + 4×4 16-otter grid + custom upload + 6 Morandi colors; right Identity / Engine / expandable full Markdown Instructions editor).
  - **Verify**: `npm run build:web:ui` passes cleanly; isolated Web CDP screenshot verification across desktop & mobile viewports, light & dark modes, and zh-CN/en locales.
- [x] 2.3 Integrate Roles side-by-side in the New Thread `HarnessSelect` (top **Roles** group above **Harnesses**, fuzzy search when > 8 items, pre-filling Harness/Model/Thinking), add the **Roles** group at the top of the composer `@` mention picker emitting `subagent://codexhost-role/<slug>` chips, and render `roleSnapshot` otter avatars on Role-created Threads and delegated child Threads.
  - **Verify**: `npm run build:web:ui` passes; isolated Web CDP end-to-end verification & screenshots covering HarnessSelect Roles group, `@role` mention chip & delegation hint flow, and sidebar otter avatar rendering on historical Threads.
- [x] 2.4 Add feature documentation (`docs/architecture/custom-agent-roles.md`, update `docs/index.md` and `docs/architecture/cross-harness-delegation.md`), run `openspec validate add-custom-agent-roles --strict`, and archive the OpenSpec change upon completion.
  - **Verify**: `openspec validate add-custom-agent-roles --strict` passes with 0 errors and docs links are valid.
