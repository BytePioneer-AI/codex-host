# Read-only safety

## Sub-features

- Candidate discovery uses read-only SQLite handles.
- The ACP proof resumes without sending a prompt.
- Native database hashes remain stable during the probe.

## How to get to it (user POV)

Import a conversation while keeping the Desktop conversation available in its original client.

## Driving it with the verification skill

The import test compares database bytes before and after discovery. The real probe records SHA-256 values for the Desktop summary and conversation databases before and after `session/resume`.

## Gotchas

Any future probe that sends `session/prompt` becomes a write test and requires a dedicated disposable conversation. This skill intentionally stops before that boundary.

