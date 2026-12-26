# Source binding and duplicate identity

## Sub-features

- Bind a listed UUID to the CLI or Desktop store that supplied it.
- Keep duplicate UUIDs from changing stores between list and import.
- Keep the CLI copy authoritative when both stores are listed together.

## How to get to it (user POV)

Open the import picker, list conversations, then import a row while another store changes the same UUID.

## Driving it with the verification skill

Run `session-import.test.ts`. The tests list a Desktop row, add a CLI duplicate, and assert that resolve still returns the Desktop locator. A separate test asserts CLI-first deduplication.

## Gotchas

The binding lives in the importer process. A fresh listing is required after a store is intentionally replaced.
