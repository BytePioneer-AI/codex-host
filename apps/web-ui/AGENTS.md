# Web UI Guidelines

Before creating or modifying UI in `apps/web-ui`, read the repository UI baseline in [../../DESIGN.md](../../DESIGN.md).

- Reuse components from `@deepseek-ai/dsh-client-ui-primitives` (`packages/client/ui-primitives/src/index.ts`) and take each library from the table in DESIGN.md §3 (icons: Solar Icons Linear via `UiIcon` at `strokeWidth={1.5}`); never ship OS-native `<select>` (use `SelectField` or `Menu`).
- Style with CSS Modules and the role tokens in DESIGN.md §4 so Light and Dark themes stay consistent; `node tools/check-ui-style.mjs` (part of `npm run lint`) rejects new literal values.
