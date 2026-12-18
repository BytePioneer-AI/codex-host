# CodexHost UI Design Baseline

Minimum engineering floor and live references for CodexHost UI surfaces (`apps/web-ui`, `packages/renderer-extension`, `packages/console-server`). Keep visual judgment and layout trade-offs contextual—this document sets non-negotiable engineering invariants, not rigid aesthetic templates.

## 1. UI Surfaces & Styling Boundaries

| Surface | Path | Styling & Component Rules |
| --- | --- | --- |
| Standalone Web & Tauri Desktop | `apps/web-ui` | **Target stack (UI refactor)**: Tailwind CSS v4 + `@theme` semantic tokens + `<html class="dark">` + Radix UI + `motion` + MIT agent-UI components (`TUFFUI` / `Beautiful UI`). Legacy DSH `CSS Modules` / `--dsw-*` / `@deepseek-ai/dsh-client-ui-primitives` remain only on unmigrated surfaces and are retired as modules are refactored. |
| Codex Desktop Injection | `packages/renderer-extension` | Match host Codex Desktop DOM/tokens; settings pages follow [renderer-settings-styling.md](docs/architecture/renderer-settings-styling.md) |
| Local Rescue Console | `packages/console-server` | Lightweight standalone HTML/CSS; stay calm, token-consistent, and responsive |

## 2. UI Stack: One Library per Concern (`apps/web-ui`)

Do not add a second library for an existing concern. When importing MIT upstream components, replace overlapping icon or animation imports with the single choice below.

| Concern | Single Choice |
| --- | --- |
| Styling & theme tokens | Tailwind CSS v4 (`@theme` semantic tokens, `<html class="dark">`) |
| Base primitives & overlays | Radix UI + shadcn component conventions |
| AI & agent UI patterns | MIT agent-UI libraries (`TUFFUI`, `Beautiful UI`; `AgentPrism` for trace flame graphs) |
| Motion | CSS transitions/keyframes for micro-interactions; `motion/react` for springs, exits, and layout morphs |
| Icons | `lucide-react` (or clean monochrome inline SVG); `simple-icons` for brand marks |
| State & validation | Zustand + Immer + Zod |
| Composer rich editor | Lexical |
| Virtualized lists | `@tanstack/react-virtual` |
| Drag & drop | `@dnd-kit/core` + `@dnd-kit/sortable` |
| Markdown, math & diagrams | `micromark` / `mdast` + KaTeX + Mermaid (`DOMPurify` sanitized) |
| Syntax highlighting & diffs | Shiki + `diff` |
| Terminal | `@xterm/xterm` + `anser` |

`tools/check-boundaries.mjs` (`npm run lint`) enforces the raw `<select>` ban and overlapping/commercial UI library guard on `apps/web-ui`.

## 3. Two-Tier Visual Intent

- **Work surfaces (~90%)** — chat, sidebar, settings, diff/Git views, terminal, standard modals: stay calm, legible, and native to macOS/Codex Desktop; avoid decorative gradients on everyday controls.
- **Expressive stages (intentional focal moments)** — e.g. Roles cards & editor stage, onboarding, featured showcases: tasteful ambient color glow is welcome when anchored to one focal subject using `color-mix` soft washes and crisp highlights, while preserving Light and Dark legibility.

## 4. Non-Negotiable Engineering Floor

Check every item below before opening a UI PR:

1. **No raw OS `<select>`**: Never ship OS-native `<select>` in `apps/web-ui`—use the shared select/menu component on refactored surfaces (or `SelectField` / `Menu` on unmigrated legacy surfaces).
2. **Semantic tokens, Light & Dark parity**: Use semantic theme CSS variables (`@theme` tokens on refactored surfaces; `--dsw-*` on legacy surfaces) rather than raw hex/rgb literals (except intentional brand/role accents via `color-mix`) so Light and Dark themes (`<html class="dark">`) both read cleanly.
3. **Crisp SVG icons only**: Use clean monochrome SVG icons from the shared icon set or inline SVG. Never use raw Unicode symbols (`↻`, `×`, `▾`, `▶`), browser-default `<details>` triangles, plain-text initials, or emoji as UI icons.
4. **Readable code & numeric alignment**: Keep code/diff/terminal ligatures off (`font-variant-ligatures: none`, global on `code/pre/kbd/samp` in `base.css`) so operators like `===` and `>=` stay literal. Apply `font-variant-numeric: tabular-nums` to counts, latency, prices, and timestamps.
5. **Desktop & 390px mobile parity**: Zero horizontal overflow at `390px` width; touch targets `>= 44px` on `(pointer: coarse)`; text inputs `>= 16px` on mobile to prevent iOS Safari zoom.
6. **Complete states, overflow & CJK IME**: Handle loading, empty, error, and disabled states; apply `min-width: 0` + ellipsis on dynamic paths/titles; guard `Enter`-to-submit with `observeComposition` / `isComposing` for CJK IME.
7. **Direct copy & visual proof**: Put all user-facing strings in existing i18n locale files using concise, direct wording (no marketing filler, tutorial microcopy on obvious controls like "click to connect" / "editable to tell apart", parenthetical tech-spec recitals in settings forms, or raw error dumps; prefer 2–6 word labels). Attach sanitized screenshots covering key states (desktop/mobile, Light/Dark) per [codexhost-isolated-testing](.agents/skills/codexhost-isolated-testing/SKILL.md).

## 5. Live Catalog & Reference Files

Read the live source rather than duplicating token or prop tables here:

- **Refactored UI kit & Tailwind v4 tokens**: [`apps/web-ui/components.json`](apps/web-ui/components.json), [`apps/web-ui/packages/client/ui/src/index.ts`](apps/web-ui/packages/client/ui/src/index.ts), and [`tailwind.css`](apps/web-ui/packages/client/ui-theme/src/styles/tailwind.css).
- **Legacy shared primitives**: [`apps/web-ui/packages/client/ui-primitives/src/index.ts`](apps/web-ui/packages/client/ui-primitives/src/index.ts) — `Button`, `Input`, `Textarea`, `SelectField`, `SearchField`, `InlineEditor`, `Switch`, `Checkbox`, `SegmentedControl`, `SegmentedTabs`, `Menu`, `Modal`, `RiskConfirmation`, `Tooltip`, `HoverCard`, `Toast`, `Tag`, `Pill`, `StateDot`, `DisclosureRow`, `ApprovalCard`, `DiffBlock`, `CodeBlock`, `TerminalBlock`, `SettingsForm`, `RoleAvatar`.
- **Theme tokens & base CSS**: [`design-platform.css`](apps/web-ui/packages/client/ui-theme/src/styles/design-platform.css), [`base.css`](apps/web-ui/packages/client/ui-theme/src/styles/base.css), [`gradient-shadow-text.css`](apps/web-ui/packages/client/ui-theme/src/styles/gradient-shadow-text.css) (`--dsw-elevation-*`), and [`focus.css`](apps/web-ui/packages/client/ui-theme/src/styles/focus.css) (`--dsw-focus-ring-*`).
- **Repository references**:
  - Modal & form: [`GroupEditorModal.module.css`](apps/web-ui/packages/client/ui-codexhost/src/client/groups/GroupEditorModal.module.css)
  - Expressive stage (ambient glow): [`RoleEditorDrawer.module.css`](apps/web-ui/packages/client/ui-codexhost/src/client/roles/RoleEditorDrawer.module.css), [`RoleBadgeCard.module.css`](apps/web-ui/packages/client/ui-codexhost/src/client/roles/RoleBadgeCard.module.css)
  - List & compact controls: [`ImportPage.tsx`](apps/web-ui/packages/client/ui-codexhost/src/client/ImportPage.tsx)
