# Web UI Guidelines

Before creating or modifying UI in `apps/web-ui`, read the repository UI baseline in [../../DESIGN.md](../../DESIGN.md).

- Reuse components and icons from `@deepseek-ai/dsh-client-ui-primitives` (`packages/client/ui-primitives/src/index.ts`); never ship OS-native `<select>` (use `SelectField` or `Menu`).
- Style with CSS Modules and semantic `--dsw-*` tokens from `packages/client/ui-theme/src/styles/design-platform.css` so Light and Dark themes stay consistent.
