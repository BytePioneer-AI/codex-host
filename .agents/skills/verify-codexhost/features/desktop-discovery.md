# Desktop discovery

## Sub-features

- Read Desktop `conversation_summaries.db`.
- Validate local workspace and conversation database.
- Persist `locator.appDataDir = "antigravity"` in the import reference.

## How to get to it (user POV)

Open CodexHost's Antigravity session import picker and select an existing Antigravity Desktop conversation.

## Driving it with the verification skill

Run the focused `session-import.test.ts` suite. The Desktop fixture creates a summary row and native database, then asserts the candidate and locator returned by the public import capability.

## Gotchas

Desktop and CLI stores can contain the same UUID. Discovery uses the existing CLI-first ordering and keeps the first valid source for a duplicate ID.

