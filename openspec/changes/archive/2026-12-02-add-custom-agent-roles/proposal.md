# Proposal

## Why

Users running multi-Harness workflows in `codexhost` repeatedly re-enter the same role prompts, manually assemble the same `Harness + Model + Thinking` combinations, and lack a clean way to summon specialized perspectives (such as a Lead coordinator, Reviewer, or Researcher) from both the New Thread picker and `@mention` delegation. Introducing declarative, reusable **Roles (`角色`)** built on top of existing Harnesses solves everyday single-Thread ergonomics, streamlines `@role` delegation, and establishes the member blueprint for future multi-Harness collaboration.

## What Changes

- Add declarative **Role (`角色`)** definitions stored as global Markdown files with YAML frontmatter under `~/.codexhost/roles/<slug>.md` (the same approachable format as `SKILL.md`), separating a short card/routing `description` from an arbitrarily long Markdown `instructions` body.
- Ship 3 curated, editable/deletable built-in default Roles on first run (`lead` / 指挥者, `reviewer` / 审查官, `researcher` / 调研员), plus a unified built-in library of 16 needle-felted wool otter avatars (4×4 picker grid) and custom avatar upload support.
- Add Host RPCs and Web BFF routes for listing, inspecting, saving, duplicating, and deleting Roles.
- Extend Thread creation (standalone and delegated) so starting a Thread from a Role injects its long Markdown `instructions` via the existing first-turn prefix injection mechanism (hidden/folded in chat bubbles so user messages stay clean) and persists an immutable `roleSnapshot` on the Thread mapping record.
- Extend `cross-harness-delegation` with `codexhost delegate start --role <slug>` (resolved on the Host with precedence `CLI flags > Role config > delegation.byHarness defaults > Harness native default`) and `subagent://codexhost-role/<slug>` mention links so `@role` in an active Thread guides the active Agent to delegate cleanly without copying the Role's full prompt into the parent context.
- Update CH Web UI to expose Roles side-by-side with native Harnesses in the New Thread Harness picker, add a clean **Roles (`角色`)** badge-gallery page with live-preview editor drawer in the sidebar, surface Roles at the top of the `@` composer menu, and display the Role's otter avatar on Role-created Threads and delegated child Threads.

## Decisions

- **Naming (`角色` / `Roles`)**: Avoids colliding with `Agent` (which refers to Harness in the UI per `docs/project/领域术语表.md`) and fits both engineering and non-engineering workflows.
- **Global `.md` + YAML frontmatter (`~/.codexhost/roles/<slug>.md`)**: Matches the familiar `SKILL.md` format without needing a database, keeps arbitrarily long Markdown instructions natural to edit/share, and avoids untrusted-repo security complexity in v1 (no project-level overrides).
- **LLM-mediated `@role` delegation + Host-side `--role` resolution**: Matches OpenCode's `AgentPart` pattern and `codexhost`'s existing `delegation-mention-rewrite` pipeline so multi-step orchestrations preserve ordering, while Host-side `--role` resolution keeps long Role prompts out of the parent context and injects them cleanly into the child Thread.
- **No separate read-only role tier or permission-override layer**: Read-only behavior is expressed directly in the Role's Markdown instructions (or normal Harness permission controls), keeping Role configuration minimal and uniform across all 20 Harnesses.
- **First-turn prefix injection first**: Reusing `pendingInjectedText` / `InjectedTurnPrefix` delivers immediate 20-Harness compatibility (including official Codex) with zero Adapter rewrites; native append hooks can be added per Adapter later if needed.
- **Immutable `roleSnapshot` on Threads**: Roles act as creation-time blueprints; editing or deleting a Role never mutates or breaks existing/historical Threads.

## Capabilities

### New Capabilities
- `custom-agent-roles`: Declarative global Role storage, built-in defaults, Host CRUD contracts, first-turn Role prompt injection, immutable Thread role snapshots, and CH Web Role gallery, side-by-side Harness picker, and otter avatar presentation.

### Modified Capabilities
- `cross-harness-delegation`: Support `--role <slug>` on delegation start with Host-side precedence resolution, and `subagent://codexhost-role/<slug>` `@role` mention rewriting.

## Impact

- `packages/shared-contracts/`: Role schemas, avatar asset references, `roleSnapshot` schema, and `subagent://codexhost-role/<slug>` mention carrier.
- `packages/mapping-store/`: Optional immutable `roleSnapshot` on `StoredThreadRecordV1`.
- `packages/host-runtime/`: Global `RoleStore` (`~/.codexhost/roles/*.md` + built-in seeding), Host RPCs (`codexhost/roles/*`), `HarnessDelegationCoordinator` `--role` resolution, `delegation-cli` `--role` option, `delegation-mention-rewrite` role target support, and Thread creation Role prompt injection.
- `packages/web-server/`: Role BFF endpoints, 16 built-in wool otter WebP assets + custom avatar upload, session creation with `roleSlug`, and `roleSnapshot` thread projection.
- `apps/web-ui/`: Sidebar `Roles` badge-gallery page & live-preview editor drawer, Roles group in `HarnessSelect`, `@role` source in `ui-input-trigger`, and otter avatar rendering in session rows and headers.
