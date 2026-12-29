# CodexHost UI Design Baseline

Standard for CodexHost UI surfaces (`apps/web-ui`, `packages/renderer-extension`, `packages/console-server`). It applies to all new and changed code. Existing code that predates a rule is migrated when it is next touched for its own reasons, not in bulk; `npm run lint` keeps it from growing (see [§7](#7-enforcement)).

## 1. UI Surfaces & Styling Boundaries

| Surface | Path | Styling & Component Rules |
| --- | --- | --- |
| Standalone Web & Tauri Desktop | `apps/web-ui` | CSS Modules + `--dsw-*` tokens + `@deepseek-ai/dsh-client-ui-primitives`; libraries per [§3](#3-one-library-per-concern) |
| Codex Desktop Injection | `packages/renderer-extension` | Match host Codex Desktop DOM/tokens; settings pages follow [renderer-settings-styling.md](docs/architecture/renderer-settings-styling.md) |
| Local Rescue Console | `packages/console-server` | Lightweight standalone HTML/CSS; stay calm, token-consistent, and responsive |

## 2. Visual Language

- **Work surfaces (~90%)** — chat, sidebar, settings, diff/Git views, terminal, standard modals: calm, legible, desktop-native restraint. Neutral surfaces, one accent, no decorative gradients, glows, or heavy shadows on everyday controls.
- **Expressive stages (intentional focal moments)** — e.g. Roles cards & editor stage, Sponsor page, onboarding, featured showcases: ambient color is welcome when anchored to one focal subject using `color-mix` soft washes and crisp highlights, legible in Light and Dark. Literal accent colors here carry a `ui-style-allow:` comment (see [§7](#7-enforcement)).
- **Color roles**: text, surfaces, and borders come from the alias tokens (`--dsw-alias-label-*`, `--dsw-alias-bg-*`, `--dsw-alias-border-*`). The accent (`--dsw-alias-brand-*` / `--dsw-alias-interactive-*`) marks the primary action, the current selection, and focus. State tokens (`--dsw-alias-state-*`) mean state and nothing else. In Light mode `bg-base`, `bg-layer-1`, and `bg-layer-2` are all white; dual-pane layouts separate a sidebar rail with `--dsw-specific-sidebar-fill`.
- **Action button tiers**: action buttons follow three tiers driven by the active accent color—**primary** (solid `--dsw-alias-button-primary-*`, at most one per screen such as Composer send or modal confirmation), **tinted** (soft accent wash `--dsw-alias-button-tinted-*` for secondary accent actions such as settings save/connect/install), and **neutral** (`outline` / `ghost`, accent-independent). State-colored actions (danger, warning, success) never follow the accent color.
- **Grouping**: group with space and at most one hairline, not boxes inside boxes. A card inside a card, or a border around a section that already sits on its own surface, is a defect.
- **Settings pages**:
  - Compose settings pages as `SettingsPage` → `SettingsGroup` (heading + card) → `SettingsRow`; separate groups with spacing and card elevation rather than extra borders, and place expandable subforms in `SettingsRow` `expanded` without nesting cards.
  - Style inline row controls with `settingsControlStyles` (or aligned primitives such as `SelectField` / `Switch`) instead of hand-rolling pills or buttons in individual row CSS modules.
  - Choose buttons by tier: at most one `primary` per screen, `tinted` for settings save/connect/install, `outline`/`ghost` for other actions, and state colors for destructive actions.
- **Density**: a desktop tool. Rows and controls stay compact on pointer devices and grow to `>= 44px` touch targets on `(pointer: coarse)`.

## 3. One Library per Concern

Each concern in `apps/web-ui` has exactly one owner. Build with it instead of adding an alternative or hand-rolling a parallel version; when a shared control is missing, add it to `ui-primitives` and compose it from feature packages.

| Concern | Use |
| --- | --- |
| Controls, overlays, forms | `@deepseek-ai/dsh-client-ui-primitives` ([catalog](#8-live-catalog--reference-files)) |
| Styling | CSS Modules + `--dsw-*` tokens ([§4](#4-visual-scale)) |
| Icons | Solar Icons (`@solar-icons/react/linear`, MIT wrapper, CC BY 4.0 artwork) via `UiIcon` from `ui-primitives` at default `strokeWidth={1.5}`; `@solar-icons/react/dynamic/<name>` for runtime weight changes; the `ui-primitives` product icon set (`Icon*`) where a product glyph already exists; `FileTypeIcon` for file types; `simple-icons` through `ui-primitives` for brand logos |
| Animation | CSS transitions and keyframes timed with motion tokens; Web Animations API (`element.animate`) for gesture-driven, interruptible motion |
| Virtualized lists | `@tanstack/react-virtual` |
| Drag and drop | `@dnd-kit/core` + `@dnd-kit/sortable` |
| Markdown, math, diagrams | the `ui-primitives` micromark/mdast pipeline, KaTeX, Mermaid |
| Syntax highlighting & diffs | Shiki; `diff` rendered through `DiffBlock` |
| Terminal | `@xterm/xterm` |
| State | Zustand |

- Never add a library that overlaps a row. When a new library is genuinely needed, update this table in the same PR; `npm run lint` rejects known overlapping libraries.
- Never use raw Unicode symbols (`↻`, `×`, `▾`, `▶`), browser-default `<details>` triangles, plain-text initials, or emoji as UI icons. New code does not inline `<svg>` outside `ui-primitives`.

## 4. Visual Scale

Pick the token for the role; do not invent a value. Tokens live in [`base.css`](apps/web-ui/packages/client/ui-theme/src/styles/base.css) and [`gradient-shadow-text.css`](apps/web-ui/packages/client/ui-theme/src/styles/gradient-shadow-text.css).

| Scale | Token → role |
| --- | --- |
| Type | `--dsw-font-xxxs-11` badges, counts, key caps · `--dsw-font-xxs-12` metadata, hints, timestamps · `--dsw-font-xs-13` default UI text (rows, menus, buttons, labels) · `--dsw-font-s-14` desktop body and inputs · `--dsw-font-base-16` mobile inputs, dialog titles · `--dsw-font-l-20` page titles · `--dsw-font-xl-24` display. Use the composite (`font: var(--dsw-font-xs-13)`) or its `-font-size` part. Conversation text follows the user's size setting through `--dsh-content-font-size` / `--dsh-content-font-size-secondary`. UI typography keeps system fonts (`-apple-system` / `PingFang SC` on macOS; `Segoe UI Variable` / `Segoe UI` + `Microsoft YaHei UI` on Windows, with `--dsw-font-ui-weight: 400` on Windows so static YaHei matches Segoe UI); code typography uses self-hosted JetBrains Mono (400/500, `font-display: swap`, SIL OFL) via `--dsw-font-mono` (`--ds-font-family-code`) with `Cascadia Mono` / `Consolas` fallbacks. UI weight and tracking come from `--dsw-font-ui-weight` and `--dsw-tracking-ui` / `-control` / `-heading`. No half-pixel sizes. |
| Radius | Concentric scale: `--dsw-radius-xs` (4) inline chips · `-sm` (8) controls, inputs, tooltips, compact menu items · `-md` (10) nested cards, menu items, segmented controls · `--dsw-alias-settings-card-radius` (12) settings group cards · `-lg` / `-xl` (14) modals, settings dialog, menus, popovers, trays · `-panel` (16, `15` without `corner-shape`) outer panels, command palette, bottom sheets · `-pill` tags, pills, avatars, dots. Composer keeps its Codex-aligned `--dsw-radius-composer` (`22px`) card and `--dsw-radius-composer-tray` (`18px`) upper tray / attachment radii. |
| Elevation | none for work-surface sheets · `--dsw-hairline-width` (`1px` at `< 2dppx` with softened opacity, `0.5px` at `>= 2dppx`) · `--dsw-elevation-stroke` hairline · `--dsw-control-shadow` (`-active`) resting controls · `--dsw-elevation-soft` composer and input trays · `--dsw-elevation-panel` docked cards, hover cards, approval cards · `--dsw-elevation-prominent` menus, popovers, modals, lightboxes (multi-layer contact + mid + ambient shadows on Light surfaces; translucent frosted menus paired with `backdrop-filter`). |
| Motion | `--dsw-duration-instant` (90ms) press and color · `-fast` (140ms) hover, small reveals · `-normal` (200ms) menus, popovers, disclosures · `-slow` (280ms) drawers, modals, view changes. `--dsw-ease-out` for entering and by default, `--dsw-ease-in` for leaving, `--dsw-ease-snappy` for direct manipulation, `--dsw-ease-spring` sparingly. Scale with `--dsw-press-scale*`, `--dsw-enter-scale`, `--dsw-enter-offset`. |

Motion rules: animate `transform` and `opacity` only, except disclosures; keep `backdrop-filter` off surfaces that move with a gesture; every keyframe or WAAPI animation honors `prefers-reduced-motion` (the base tokens already collapse scale and offset). Reuse `StateDot` for generic circular loading indicators, wrap animated SVGs in an HTML `<span>` instead of animating `<svg>` directly, and gate infinite CSS animations with `--dsh-anim-play-state` so unfocused or hidden windows pause cleanly; rotation that means work is running uses `--dsh-status-anim-play-state` and pauses only in hidden windows (restrict `background-position` text sweeps to active running rows only).

## 5. Engineering Floor

Check every item before opening a UI PR:

1. **No raw OS `<select>`**: use `SelectField` for forms/modals or `Menu` for compact toolbar triggers.
2. **Tokens, Light & Dark parity**: colors, font sizes, radii, shadows, and transition timings come from [§4](#4-visual-scale); check every screen in both themes.
3. **Readable code & numeric alignment**: keep code/diff/terminal ligatures off (`font-variant-ligatures: none`, global on `code/pre/kbd/samp` in `base.css`) so operators like `===` and `>=` stay literal. Apply `font-variant-numeric: tabular-nums` to counts, latency, prices, and timestamps.
4. **Windows & standard-DPI parity**: never rely on bare `0.5px` strokes without a `< 2dppx` `1px` + softened-alpha fallback (use `--dsw-hairline-width` and `--dsw-elevation-*`); keep Windows UI weight at `400` (`data-dsh-os="win32"` / `data-platform="win32"` / `data-windows-titlebar`) and keep `scrollbar-width` off Chromium/WebView2 scrollers so the global slim `::-webkit-scrollbar` skin (without arrow buttons) applies in both Light and Dark themes.
5. **Desktop & 390px mobile parity**: zero horizontal overflow at `390px` width; touch targets `>= 44px` on `(pointer: coarse)`; text inputs `>= 16px` on mobile to prevent iOS Safari zoom.
6. **Complete states, overflow & CJK IME**: design loading, empty, error, hover, focus, active, and disabled states; apply `min-width: 0` + ellipsis on dynamic paths/titles; guard `Enter`-to-submit with `observeComposition` / `isComposing` for CJK IME.
7. **Direct copy**: put all user-facing strings in existing i18n locale files using concise, direct wording (no marketing filler, tutorial microcopy on obvious controls like "click to connect" / "editable to tell apart", parenthetical tech-spec recitals in settings forms, or raw error dumps; prefer 2–6 word labels).
8. **Visual proof**: attach sanitized screenshots covering key states (desktop/mobile, Light/Dark) per [codexhost-isolated-testing](.agents/skills/codexhost-isolated-testing/SKILL.md).

## 6. Reusing Third-Party UI Code

- Only MIT, BSD, ISC, or Apache-2.0 code may be adapted. Never copy GPL/AGPL, unlicensed, or paid ("Pro") component code.
- Keep the original copyright and license notice in the adapted file and add a one-line comment with the source URL.
- Port it into `ui-primitives` as CSS Modules on `--dsw-*` tokens; do not bring its styling system (Tailwind classes, CSS-in-JS) or its icon and animation libraries along.

## 7. Enforcement

`node tools/check-ui-style.mjs` runs in `npm run lint` over `apps/web-ui`. It flags literal colors, font sizes, radii, shadows, and transition timings in stylesheets (outside `ui-theme`), inline `<svg>` and native `<select>` in TSX (outside `ui-primitives`), and dependencies that overlap [§3](#3-one-library-per-concern).

- Existing findings are counted per file in [`tools/ui-style-baseline.json`](tools/ui-style-baseline.json). A file may not exceed its count, and new files start at zero.
- When findings are removed, the check prints a non-blocking notice; run `node tools/check-ui-style.mjs --update` when convenient to lower the baseline. Counts may never exceed the baseline—never raise it to land new findings.
- A deliberate exception (an expressive-stage accent, a brand color, a one-off geometry) carries `/* ui-style-allow: <reason> */` on the same or the preceding line (`{/* ui-style-allow: <reason> */}` in TSX).

## 8. Live Catalog & Reference Files

Read the live source rather than duplicating token or prop tables here:

- **Shared primitives**: [`apps/web-ui/packages/client/ui-primitives/src/index.ts`](apps/web-ui/packages/client/ui-primitives/src/index.ts) — `Button` (`primary` / `tinted` / `outline` / `ghost` / `toolbar`), `Input`, `Textarea`, `SelectField`, `SearchField`, `InlineEditor`, `Switch`, `Checkbox`, `SegmentedControl`, `SegmentedTabs`, `SlidingTabs`, `SlidingListHighlight`, `Menu`, `Modal`, `RiskConfirmation`, `Tooltip`, `HoverCard`, `Toast`, `Tag`, `Pill`, `StateDot`, `DisclosureRow`, `ApprovalCard`, `DiffBlock`, `CodeBlock`, `TerminalBlock`, `SettingsPage`, `SettingsGroup`, `SettingsRow`, `SettingsForm`, `RoleAvatar`. Settings pages use `SettingsPage` / `SettingsGroup` / `SettingsRow` instead of hand-rolling cards and rows, choosing `SettingsPage` width `default` for single-column toggle/preference pages and `wide` for split-pane, multi-column, or dense pages (such as Connections, Accounts, Usage, Resources, Delegation, and Remote Access).
- **Theme tokens & base CSS**: [`design-platform.css`](apps/web-ui/packages/client/ui-theme/src/styles/design-platform.css), [`base.css`](apps/web-ui/packages/client/ui-theme/src/styles/base.css), [`gradient-shadow-text.css`](apps/web-ui/packages/client/ui-theme/src/styles/gradient-shadow-text.css) (`--dsw-elevation-*`), and [`focus.css`](apps/web-ui/packages/client/ui-theme/src/styles/focus.css) (`--dsw-focus-ring-*`).
- **Repository references**:
  - Settings page layout: [`GeneralSection.tsx`](apps/web-ui/packages/client/ui-settings-general/src/client/GeneralSection.tsx)
  - Expressive stage (ambient glow): [`RoleEditorDrawer.module.css`](apps/web-ui/packages/client/ui-codexhost/src/client/roles/RoleEditorDrawer.module.css), [`RoleBadgeCard.module.css`](apps/web-ui/packages/client/ui-codexhost/src/client/roles/RoleBadgeCard.module.css)
  - List & compact controls: [`ImportPage.tsx`](apps/web-ui/packages/client/ui-codexhost/src/client/ImportPage.tsx)
