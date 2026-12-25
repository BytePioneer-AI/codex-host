# Source identity and failure matrix

This matrix expands the Desktop import proof beyond a successful resume. The selected source is identified by `harnessId`, `nativeSessionId`, and `locator.appDataDir`. A matching UUID in the CLI and Desktop stores is an identity collision, not proof that the stores are interchangeable.

## Sub-features

| Scenario | Drive | Pass condition |
| --- | --- | --- |
| Old Desktop list page | List Desktop, create a CLI copy with the same UUID, then submit the old row | Desktop remains selected or the import asks for a fresh list. It never silently switches to CLI. |
| Duplicate UUID in a fresh list | List both stores together | The documented precedence is stable and the candidate locator matches the store used for resume. |
| Concurrent list calls | Complete two list calls out of order, including one failure or cancellation | Only the last successful list commits bindings. A failed or cancelled list cannot overwrite them. |
| Adapter restart | List a Desktop row, rebuild the Adapter, then submit the old row | The old row is rejected as unverified or carries an immutable source locator. It cannot default to `antigravity-cli`. |
| Concurrent imports | Submit CLI and Desktop copies of one UUID at the same time | One source wins durably. The other request returns the existing mapping or an explicit source conflict. |
| Old Host rollback | Let an old Host read a mapping created by the new Host | The old Host rejects the unknown Desktop locator or is isolated. It never resumes or sends through the default CLI store. |
| Partial store outage | CLI listing succeeds while Desktop listing returns an access error | CLI stays available. Existing Desktop cache is preserved as unconfirmed instead of deleted. |
| One transcript read failure | Lock or corrupt one transcript after listing | The source reports a read failure. It is not reported as a missing source and its cache is retained. |
| Prompt-window isolation | Give CLI and Desktop copies the same UUID and write one prompt window per source | Replay, fork, rollback and last-turn boundaries read only the selected source window. |
| Probe snapshot failure | Fail snapshot collection after ACP list or resume | A failed JSON report contains `status`, `stage`, `error`, `before`, and cleanup evidence, with a nonzero exit code. |

## How to get to it (user POV)

Open the import picker, list sessions, select a Desktop row, then refresh the CLI store or restart Host before submitting. Repeat with concurrent imports and usage refresh. Resume, history, fork and rollback must all retain the selected store.

## Driving it with the verification skill

Run the focused tests first.

```powershell
npx.cmd vitest run --config tests/vitest.config.js `
  packages/adapters/antigravity/test/session-import.test.ts `
  packages/adapters/antigravity/test/usage-statistics.test.ts `
  packages/adapters/antigravity/test/acp-transport.test.ts `
  packages/adapters/antigravity/test/native-request-timing.test.ts `
  packages/adapters/antigravity/test/prompt-windows.test.ts `
  packages/adapters/antigravity/test/native-clone.test.ts
```

Then run the isolated import proof.

```powershell
node .agents/skills/verify-codexhost/scripts/probe-desktop-import.mjs --conversation <desktop-conversation-id>
```

Record the listed source, submitted source, actual ACP `--app-data-dir`, Host mapping source and resumed store in every report. Use a separate temporary data directory for old Host rollback. Never send a prompt during this matrix.

## Gotchas

- A UUID-only request cannot prove which store the user selected. Carry the locator or require a fresh list.
- CLI-first precedence applies to one new complete listing. It does not override an already selected Desktop row.
- `appDataDir` is an enum. Reject arbitrary paths, relative paths, symlink escapes and unknown locator versions.
- Host mappings, usage caches and prompt windows need the same source boundary as native history.
- ACP resume may update summary bookkeeping. Treat history rows, selected store and the failure report as the main evidence, and record summary changes separately.
