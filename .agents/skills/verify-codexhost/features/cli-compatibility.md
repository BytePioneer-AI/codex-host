# CLI compatibility

## Sub-features

- Preserve the default `antigravity-cli` store for sessions created or imported from the CLI.
- Keep existing model, permission, history, fork, and usage behavior.

## How to get to it (user POV)

Use the existing Antigravity CLI flow or create a new Antigravity session.

## Driving it with the verification skill

Run the existing Antigravity adapter focused tests together with the import tests. The transport test asserts that the Desktop flag is added only for the Desktop source.

## Gotchas

The official CLI hides sessions belonging to another app-data store when launched with its default store. The imported locator selects the Desktop store explicitly.

