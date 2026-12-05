# CodexHost UI Design Baseline

Minimum quality floor for all CodexHost UI surfaces. Read this before creating or modifying UI under `apps/web-ui`, `packages/renderer-extension`, or `packages/console-server`.

## 1. Visual Philosophy & Two-Tier Surfaces

CodexHost should feel like a calm, native developer workbench—never a generic SaaS dashboard or a noisy Web 1.0 form.

- **Tier 1 · Work Surfaces (~90%)** — chat, sidebar, settings, diff/Git views, terminal, standard modals and drawers:
  - Prefer **surface-over-borders** ("de-boxed" layout): separate regions with layered background tokens (`bg-base`, `bg-layer-1`, `bg-layer-2`) and hairlines rather than wrapping every group in `1px` card boxes.
  - Keep controls quiet: borderless icon buttons that reveal a soft hover fill, at most **one** primary filled CTA per section/dialog, and no decorative gradients.
- **Tier 2 · Expressive Stages (intentional focal moments)** — e.g. Roles cards & editor stage, onboarding, featured showcases:
  - Tasteful ambient color glow is welcome when anchored to **one** focal subject using `color-mix` soft washes, subtle blur, and crisp hairline highlights.
  - Preserve legibility in both Light and Dark themes. Never apply loud, high-saturation gradients to everyday inputs, tabs, or chrome.

## 2. UI Surfaces & Styling Boundaries

| Surface | Path | Styling & Component Rules |
| --- | --- | --- |
| Standalone Web & Tauri Desktop | `apps/web-ui` | CSS Modules + `--dsw-*` tokens + `@deepseek-ai/dsh-client-ui-primitives` |
| Codex Desktop Injection | `packages/renderer-extension` | Match host Codex Desktop DOM/tokens; settings pages follow [renderer-settings-styling.md](docs/architecture/renderer-settings-styling.md) |
| Local Rescue Console | `packages/console-server` | Lightweight standalone HTML/CSS; stay calm, token-consistent, and responsive |

## 3. Non-Negotiable Quality Floor

Check every item below before opening a UI PR:

1. **No raw browser form controls**: Never ship OS-native `<select>` in `apps/web-ui`—use `SelectField` for forms/modals or `Menu` for compact toolbar triggers. Reuse `ui-primitives` (`Button`, `Input`, `Textarea`, `Switch`, `Checkbox`, `Modal`, `Menu`, `SegmentedTabs`) instead of hand-rolling parallel controls.
2. **De-box & deduplicate chrome**: Do not stack bordered cards inside already-bounded panels/lists, and do not repeat the same title, branch, or status metadata across adjacent headers and toolbars.
3. **Semantic tokens, Light & Dark parity**: Use `--dsw-*` CSS variables rather than raw hex/rgb literals (except intentional brand/role accents via `color-mix`) so Light and Dark themes stay balanced without per-theme hacks.
4. **Crisp SVG icons only**: Import icons from `@deepseek-ai/dsh-client-ui-primitives` or use clean monochrome inline SVG. Never use Unicode symbols (`↻`, `×`, `▾`, `▶`) or emoji as UI chrome.
5. **Readable code & numeric alignment**: Keep code/diff/terminal ligatures off (`font-variant-ligatures: none`, global on `code/pre/kbd/samp` in `base.css`) so operators like `===` and `>=` stay literal. Apply `font-variant-numeric: tabular-nums` to counts, latency, prices, and timestamps.
6. **Desktop & 390px mobile parity**: Zero horizontal overflow at `390px` width; touch targets `>= 44px` on `(pointer: coarse)`; text inputs `>= 16px` on mobile to prevent iOS Safari zoom.
7. **Complete states, overflow & CJK IME**: Handle loading, empty, error, and disabled states; apply `min-width: 0` + ellipsis on dynamic paths/titles; guard `Enter`-to-submit with `observeComposition` / `isComposing` for CJK IME.
8. **Direct copy & visual proof**: Put all user-facing strings in existing i18n locale files using concise, action-oriented wording (no marketing fluff or raw internal error dumps). Attach sanitized screenshots covering key states (desktop/mobile, Light/Dark) per [codexhost-isolated-testing](.agents/skills/codexhost-isolated-testing/SKILL.md).

## 4. Live Catalog & Golden References

Read the live source rather than duplicating token or prop tables here:

- **Shared primitives**: [`apps/web-ui/packages/client/ui-primitives/src/index.ts`](apps/web-ui/packages/client/ui-primitives/src/index.ts) — `Button`, `Input`, `Textarea`, `SelectField`, `SearchField`, `InlineEditor`, `Switch`, `Checkbox`, `SegmentedControl`, `SegmentedTabs`, `Menu`, `Modal`, `RiskConfirmation`, `Tooltip`, `HoverCard`, `Toast`, `Tag`, `Pill`, `StateDot`, `DisclosureRow`, `ApprovalCard`, `DiffBlock`, `CodeBlock`, `TerminalBlock`, `SettingsForm`, `RoleAvatar`.
- **Theme tokens & base CSS**: [`apps/web-ui/packages/client/ui-theme/src/styles/design-platform.css`](apps/web-ui/packages/client/ui-theme/src/styles/design-platform.css) and [`base.css`](apps/web-ui/packages/client/ui-theme/src/styles/base.css).
- **Golden references in this repository**:
  - Soft-filled modal & de-boxed form (Tier 1): [`GroupEditorModal.module.css`](apps/web-ui/packages/client/ui-codexhost/src/client/groups/GroupEditorModal.module.css)
  - Intentional ambient glow stage (Tier 2): [`RoleEditorDrawer.module.css`](apps/web-ui/packages/client/ui-codexhost/src/client/roles/RoleEditorDrawer.module.css), [`RoleBadgeCard.module.css`](apps/web-ui/packages/client/ui-codexhost/src/client/roles/RoleBadgeCard.module.css)
  - Clean list & compact controls (Tier 1): [`ImportPage.tsx`](apps/web-ui/packages/client/ui-codexhost/src/client/ImportPage.tsx)
