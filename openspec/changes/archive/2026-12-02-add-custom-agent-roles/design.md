# Design: Custom Agent Roles (`角色 / Roles`)

## 1. Architecture Overview

Custom Roles sit as a thin, declarative configuration & presentation layer above existing Harnesses, `MappingStore`, `ExternalThreadRuntime`, `HarnessDelegationCoordinator`, and CH Web UI — keeping `Harness`, `Model`, `Provider`, and `Thread` semantics strictly aligned with `docs/project/领域术语表.md`.

```text
~/.codexhost/roles/<slug>.md   (same YAML frontmatter + Markdown format as SKILL.md)
        │
        ▼
  RoleStore (packages/host-runtime)
        ├── Host RPCs: codexhost/roles/{list,get,save,delete}
        ├── HarnessDelegationCoordinator: delegate start --role <slug>
        ├── DelegationMentionRewrite: subagent://codexhost-role/<slug>
        └── Thread creation (standalone + delegated)
              ├── pendingInjectedText (<codexhost_role> envelope on Turn 1)
              └── MappingStore StoredThreadRecordV1.roleSnapshot (immutable)
        │
        ▼
  Web Server BFF (packages/web-server)
        ├── /api/roles/* + /role-avatars/* (16 built-in wool otters + user uploads)
        └── session/create (accepts optional roleSlug) + thread projection (roleSnapshot)
        │
        ▼
  CH Web UI (apps/web-ui)
        ├── Sidebar "Roles / 角色" badge gallery + live-preview inspector drawer
        ├── New Thread HarnessSelect (top "Roles" group + "Harnesses" group)
        ├── Composer `@` trigger ("Roles" group emitting subagent://codexhost-role/<slug>)
        └── Session rows & headers (render roleSnapshot otter avatar)
```

## 2. Role File Format & Storage

- **Global directory**: `~/.codexhost/roles/<slug>.md` (created lazily; atomic temp-file + rename writes). No database, no project-level override in v1.
- **Custom uploaded avatars**: `~/.codexhost/role-avatars/<id>.<ext>` (png/jpg/webp, max 2 MiB, sanitized random ID filename to prevent path traversal).
- **Built-in initialization marker**: `~/.codexhost/roles/.initialized.json` so deleted built-in Roles are never resurrected.
- **Slug format**: `/^[a-z0-9][a-z0-9-]{0,63}$/u` (auto-derived or generated safely for non-ASCII names).

Example `.md` file:

```markdown
---
name: 审查官
description: 上线前对抗性 Code Review，只拦真问题，其余分列建议
harnessId: pi
model: codex/gpt-6.2-sol
thinkingOptionId: medium
avatar: builtin:reviewer-otter
accentColor: sage
---

你是一名严谨的对抗性代码审查官……（任意长度 Markdown 正文）
```

### Curated Built-in Defaults (3)
1. `lead` (**指挥者 / Lead**, avatar `builtin:pm-otter`, accent `stone`): General-purpose, sanitized lead-delegation coordinator prompt distilled from core principles ("verify facts first, split clearly, delegate via `codexhost delegate`, review strictly, keep user reports concise and decision-oriented").
2. `reviewer` (**审查官 / Reviewer**, avatar `builtin:reviewer-otter`, accent `sage`): Adversarial read-only code review prompt classifying P0/P1 blockers vs optional P2 nits (read-only boundary expressed directly in the prompt instructions).
3. `researcher` (**调研员 / Researcher**, avatar `builtin:researcher-otter`, accent `aqua`): Read-only codebase/docs/web research prompt delivering a 1-page evidence-backed summary with file:line or URL citations.

On first seed, each default binds its `harnessId` using available installed Harnesses (preferring installed Harnesses, falling back to `"codex"`).

## 3. Shared Contracts (`packages/shared-contracts`)

- `roleSlugSchema`, `roleAccentColorSchema` (`"stone" | "rose" | "mist" | "sage" | "amber" | "aqua"`).
- `roleAvatarSchema`: `builtin:<id>` (one of 16 shipped unified needle-felted wool otter IDs: `pm-otter`, `frontend-otter`, `backend-otter`, `reviewer-otter`, `idea-otter`, `researcher-otter`, `writer-otter`, `architect-otter`, `debugger-otter`, `tester-otter`, `classic-otter`, `ops-otter`, `security-otter`, `audio-otter`, `scholar-otter`, `data-otter`) or `custom:<filename>`.
- `agentRoleSchema`: `{ slug, name, description, harnessId, model?, thinkingOptionId?, avatar, accentColor, instructions, updatedAt }`.
- `threadRoleSnapshotSchema`: immutable subset persisted on `StoredThreadRecordV1`:
  `{ slug, name, avatar, accentColor }`.
- Extend `DelegationMention` in `packages/shared-contracts/src/delegation-mention.ts`:
  - Add `ROLE_DELEGATION_MENTION_PATH_PREFIX = "subagent://codexhost-role/"`.
  - Add optional `roleSlug?: string` to `DelegationMention`.
  - Extend `formatDelegationMentionLink` and `stripDelegationMentions` to round-trip `[@Label](subagent://codexhost-role/<slug>)`.

## 4. Prompt Injection & Delegation Precedence

### First-Turn Prompt Injection (Universal across 20 Harnesses + Official Codex)
- Reuse `MappingStore`'s `pendingInjectedText` + `InjectedTurnPrefix` (same proven envelope as `cross-harness-handoff`):
  - Wrap Role instructions in `<codexhost_role slug="..." name="...">\n<instructions>\n</codexhost_role>`.
  - Because the prefix is recorded as an `InjectedTurnPrefix`, the user's Turn 1 bubble displays cleanly without pasting thousands of characters of Role instructions into the visible message.
  - For official Codex Threads created from a Role, inject the same `<codexhost_role>` envelope via `developer_instructions` (when supported by `thread/start`) or Turn-1 prefix parity.

### Delegation Precedence & `@role` Rewrite
- Resolution order in `HarnessDelegationCoordinator.start`:
  `explicit CLI flags (--harness, --model, --thinking) > Role config > delegation.byHarness defaults > Harness native default`
- When `delegation-mention-rewrite.ts` sees a `DelegationMention` with `roleSlug`:
  - Looks up the Role's short `description` (optional resolver callback; gracefully omits description if Role was deleted).
  - Appends a compact instruction:
    `[codexhost delegation] The user mentioned @<Label> (Role \`<slug>\`: <short description>). Use the codexhost-delegation skill to delegate to this Role with \`delegate start --role <slug>\` through CODEXHOST_CLI_PATH, respecting the user's requested order and dependencies.`
  - Full Role `instructions` are NEVER injected into the parent Thread; Host injects them directly into the child Thread when `--role <slug>` is executed.

## 5. Web UI Visual & Interaction Architecture

- **Built-in Otter Assets**: Compress the 16 unified needle-felted wool otter avatars to lightweight WebP (~12–20 KB each at 256×256, ~250 KB total) bundled under `packages/web-server` / `apps/web-ui` and served at `/role-avatars/builtin/<id>.webp`.
- **Anti-cheap visual restraint**:
  - Uses CH Web's existing `--dsw-alias-bg-*` & `--dsw-alias-border-*` tokens in both light and dark themes;
  - Low-saturation Morandi accent appears only in the subtle top badge-slot ribbon (`32×4px` slot + `14px` muted ribbon) and the avatar backdrop;
  - Hover shows subtle `2px` lift + `⋯` menu + bottom `Start chat →` action; default card stays clean with 4 elements (otter portrait, name, 2-line description, bottom `Model · Harness` line).
- **Side-by-Side Harness Picker (`HarnessSelect`)**:
  - Top group: **Roles** (otter avatar + name + `Harness` sub-label);
  - Bottom group: **Harnesses** (unchanged native list);
  - Built-in fuzzy search input appears cleanly once total items > 8.
- **Two-Pane Role Inspector Drawer**:
  - Left (`240px`): Live physical badge card preview + 16-otter 4×4 picker grid + `+ Upload` + 6 Morandi color dots;
  - Right: 3 clean sections — Identity (`name`, `description`), Engine (`Harness`, `Model`, `Thinking`), and full Markdown `Instructions` editor (with expand-to-fullscreen toggle).
- **Two-PR Delivery Split**:
  - **Slice 1 (PR 1)**: Shared contracts, `MappingStore` `roleSnapshot`, Host `RoleStore` + RPCs + 3 built-in defaults, first-turn Role prompt injection, `delegate start --role` + `@role` mention rewrite, and comprehensive unit tests.
  - **Slice 2 (PR 2)**: Web server Role BFF + 16 wool otter WebP assets + avatar upload, CH Web `Roles` gallery + live-preview editor, `HarnessSelect` side-by-side group, `@role` composer trigger, sidebar otter avatars, isolated Web CDP screenshot QA (light/dark, desktop/mobile, zh/en), and feature doc update.
