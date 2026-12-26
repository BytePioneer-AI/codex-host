# Antigravity Desktop session import

CodexHost imports Antigravity Desktop conversations through the existing `antigravity` Harness. The adapter reads the Desktop summary and conversation databases, keeps the native conversation ID, and stores a source locator with `appDataDir: "antigravity"`.

When the imported session opens, the adapter starts the official CLI ACP with:

```text
agy acp --app-data-dir antigravity
```

ACP then handles `session/resume`, model configuration, prompts, permissions, steering, cancellation, native history, fork, rollback, subagent observation, and usage tracking. CLI-created sessions keep the default `antigravity-cli` store.

Discovery and the verification probe are read-only. The probe initializes ACP, lists one existing Desktop conversation, resumes it, sends no prompt, and compares SHA-256 values for the summary and conversation databases before and after the run.

## Boundaries

- The import path uses the official `agy` ACP and does not add a Sidecar, named pipe, or Desktop-specific prompt bridge.
- A conversation must have a valid local workspace and native database.
- UUID collisions across the CLI and Desktop stores use deterministic CLI-first discovery.
- Usage statistics scan both native brain stores and deduplicate identical transcript paths.

The project-local verification instructions live at `.agents/skills/verify-codexhost/SKILL.md`.

