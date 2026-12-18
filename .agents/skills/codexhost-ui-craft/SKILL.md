---
name: codexhost-ui-craft
description: Refactor, build, or polish CodexHost UI surfaces on the Tailwind v4, Radix, motion, and shadcn stack with MIT agent-UI libraries (TUFFUI, Beautiful UI). Use when designing new agent workflows, migrating legacy DSH surfaces, theming global tokens, or auditing motion, layout stability, and mobile parity.
---

# CodexHost UI Craft

Lean craft rules and workflow for building and refactoring CodexHost UI on the modern component stack (`Tailwind CSS v4 + Radix UI + motion + shadcn`). [DESIGN.md](../../../DESIGN.md) owns the surface boundaries and engineering floor—read it before editing UI files.

## Component Sources (Dynamic Selection)

Inspect live sources on demand rather than relying on memory or hardcoded library-to-component rules:

- **Installed project components first**: check existing migrated components before installing duplicates.
- **TUFFUI** (MIT): `https://tuffui.com/llms.txt`, `https://tuffui.com/llms-full.txt`, or `yurigok/tuffui` (`npx shadcn@latest add @tuffui/<slug>`).
- **Beautiful UI** (MIT): `slev12397/beautiful-ui` (`components/primitives/`, `components/atoms/`).
- **AgentPrism** (MIT, specialized trace flame graphs/trees): `evilmartians/agent-prism`.

## Always

1. **Replace legacy styling as you touch a surface**: author new and refactored `apps/web-ui` surfaces in Tailwind v4 + installed UI components, retiring legacy DSH CSS Modules and `ui-primitives` on migrated modules instead of extending them.
2. **Theme through global tokens**: drive colors, surfaces, borders, radii, typography, and `<html class="dark">` from shared Tailwind v4 `@theme` semantic variables—avoid raw hex/rgb literals or one-off color overrides inside component code.
3. **Wire live Host/Session state**: connect every status, timer, step, token count, cost, and action to real application state; remove all demo fixtures and placeholder data; move all user-facing copy into existing i18n locale files.
4. **Keep chrome quiet**: keep summaries, metadata, and progress in neutral grays; use semantic colors (red, green, amber, blue) strictly for risk, diffs, status, and errors—always paired with an icon or label.
5. **Restrain motion**: allow at most one animated focal point per area (message, card, panel, composer); honor `prefers-reduced-motion`, and skip decorative transitions on rapid keyboard navigation (`Enter`/`Space`/arrows).
6. **Prevent layout shift**: keep row, card, and panel geometry stable across loading, streaming, pending, and resolved states; keep resolved approvals and decisions visible in place.
7. **Hold mobile and IME parity**: guarantee zero horizontal overflow at `390px`, `>= 44px` touch targets on `(pointer: coarse)`, hidden shortcut badges on touch, and `observeComposition`/`isComposing` guards on `Enter`-to-submit.
8. **Keep licenses clean**: preserve upstream MIT header notices on installed/copied MIT files; never copy commercial/Pro or source-available components (such as `affectUI Pro` or `chatcn.dev`) without explicit written authorization and a root `LICENSE-EXCEPTION`.

## Never

- Hand-roll an ad-hoc box, raw JSON dump, bare spinner, or browser `confirm()` where an installed or MIT agent-UI component fits cleanly.
- Mix marketing blocks, decorative 3D/shader effects, or ambient illustrations into everyday work surfaces.
- Leave unused legacy CSS Modules or demo literals behind after migrating a surface.

## Before Finishing

Verify every touched surface before opening or updating a PR:

1. Zero demo content, unlocalized strings, raw `<select>`, or Unicode UI icons remain.
2. All [DESIGN.md](../../../DESIGN.md) invariants hold and focused checks pass (see verification budget in [AGENTS.md](../../../AGENTS.md)).
3. Visible UI changes include sanitized Light/Dark and desktop/`390px` screenshots verified via [codexhost-isolated-testing](../codexhost-isolated-testing/SKILL.md) (or state `No visual changes: <reason>` when docs/config only).
