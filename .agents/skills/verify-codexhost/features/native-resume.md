# Native resume

## Sub-features

- Start `agy acp` with the Desktop app-data directory.
- Call `session/resume` using the imported native ID.
- Continue through the existing Antigravity Harness session surface.

## How to get to it (user POV)

Select an imported Desktop conversation and send a new message from CodexHost.

## Driving it with the verification skill

Run `probe-desktop-import.mjs --conversation <id>`. It initializes ACP, lists the Desktop conversation, resumes it, and sends no prompt.

## Gotchas

The selected conversation must be idle and its workspace directory must still exist.

