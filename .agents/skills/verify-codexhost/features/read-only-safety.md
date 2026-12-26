# Read-only safety

## Sub-features

- Candidate discovery uses read-only SQLite handles.
- The ACP proof resumes without sending a prompt.
- Native conversation history rows remain stable during the probe.

## How to get to it (user POV)

Import a conversation while keeping the Desktop conversation available in its original client.

## Driving it with the verification skill

The import test compares database bytes before and after discovery. The real probe records SHA-256 values for the Desktop summary and conversation databases and their SQLite sidecars, then compares logical conversation rows before and after `session/resume`. ACP summary bookkeeping is recorded separately.

## Gotchas

ACP resume can initialize `-wal` and `-shm` sidecars and update summary bookkeeping. Those changes stay in the report. Changed conversation history rows fail the proof. Any future probe that sends `session/prompt` becomes a write test and requires a dedicated disposable conversation. This skill intentionally stops before that boundary.

