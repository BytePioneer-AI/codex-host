---
name: verify-codexhost
description: "Verify CodexHost's lightweight Antigravity Desktop session import through the official agy ACP. Use after changing Antigravity discovery, resume, or native-store routing."
---

# Lightweight Antigravity import verification

This skill verifies the user-facing import path that discovers an existing Antigravity Desktop conversation and lets the official `agy` ACP resume it. It deliberately sends no prompt during the proof run.

## Launch

For package behavior, install dependencies once in this checkout and run the focused suite.

```powershell
npm.cmd install --ignore-scripts --no-audit --no-fund
npx.cmd tsc -b packages/adapters/antigravity
npx.cmd vitest run --config tests/vitest.config.js packages/adapters/antigravity/test/session-import.test.ts packages/adapters/antigravity/test/acp-transport.test.ts packages/adapters/antigravity/test/native-request-timing.test.ts packages/adapters/antigravity/test/prompt-windows.test.ts packages/adapters/antigravity/test/usage-statistics.test.ts packages/adapters/antigravity/test/native-clone.test.ts
```

The real ACP probe starts its own short-lived `agy acp` child. It does not start CodexHost, Antigravity Desktop, or a second shared Host instance. This keeps the verification isolated from active user conversations.

## Doctor

Run the read-only checks first.

```powershell
$agy = Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe'
& $agy --version
& $agy acp --help
Test-Path (Join-Path $env:USERPROFILE '.gemini\antigravity\conversation_summaries.db')
```

The expected state is agy `>= 1.5.8`, the ACP help includes `--app-data-dir`, and the Desktop summary database exists. Choose an idle Desktop conversation ID from that database for the real drive.

The source stores are independent. A failed Desktop read must leave CLI discovery and usage available. A UUID present in both stores keeps the source chosen by the last successful listing. A stale page, Adapter restart or old Host must never silently default a Desktop selection to the CLI store.

## Drive

Run the helper with an existing idle Desktop conversation ID.

```powershell
node .agents/skills/verify-codexhost/scripts/probe-desktop-import.mjs --conversation <desktop-conversation-id>
```

The helper starts `agy acp --app-data-dir antigravity`, initializes ACP, lists sessions, resumes the selected ID with its recorded workspace, then terminates the child. It never calls `session/prompt`. The drive proves the native Desktop store is accepted by the official continuation layer.

For deterministic source and failure cases, run the focused suites listed in Launch and read [source identity](features/source-integrity.md). They cover duplicate UUIDs, stale pages, concurrent listing, restart, old Host rollback, partial store failures, Desktop request metadata, prompt-window isolation, wake history, and instance snapshots.

## Evidence

The helper writes a JSON report to `.work/verify-codexhost/desktop-import-<conversation-id>.json`. A passing report contains `status: "passed"`, `listed: true`, `resumed: true`, the selected `cwd`, and `nativeHistoryUnchanged: true`. It records SHA-256 fingerprints for the summary and conversation database plus their `-wal` and `-shm` sidecars before and after ACP, together with logical row hashes. ACP may update summary bookkeeping and create transient sidecars during `session/resume`, so conversation history rows are the pass criterion. Summary bookkeeping changes remain visible in the report.

The focused Vitest run is the deterministic regression evidence. The real probe is the production-boundary evidence. Together they cover candidate discovery, the Desktop locator, ACP argument routing, session resume, and read-only behavior. Source-integrity reports must include the selected source, actual ACP data directory and Host mapping source. Probe failures must write a failed report with the failure stage and cleanup result.

## Cleanup

The helper kills only the ACP child it spawned and waits for its exit before taking the final fingerprints. It creates no conversation, prompt, or temporary native store. Reports remain under `.work/verify-codexhost/` after cleanup so they can be inspected. Remove old reports manually when they are no longer useful.

## Helpers

`scripts/probe-desktop-import.mjs` is the executable real-boundary probe. Its complete invocation is shown in Drive. It requires a real idle Desktop conversation ID and the installed official `agy` binary. It exits nonzero and writes a failed report when the ID is absent, busy, not listed, or changes either native database.

