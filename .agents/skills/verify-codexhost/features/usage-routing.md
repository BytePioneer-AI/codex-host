# Native store routing and usage isolation

## Sub-features

- Read Desktop transcripts and request metadata from `.gemini/antigravity`.
- Keep CLI usage readable when Desktop storage is unavailable.
- Deduplicate copied UUIDs by the authoritative store.

## How to get to it (user POV)

Open a Desktop conversation, inspect usage, then continue using CLI conversations on the same machine.

## Driving it with the verification skill

Run `usage-statistics.test.ts` and `native-request-timing.test.ts`. The fixtures place equivalent IDs in both stores and place a timing database in the Desktop store.

## Gotchas

Usage statistics are read-only. A transcript being actively appended is reported as a changed source and is retried after relisting.
