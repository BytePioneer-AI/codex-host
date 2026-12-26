# Fork lifecycle safety

## Sub-features

- Clone native history into a fresh derived identity.
- Initialize the derived ACP session before the Host adopts it.
- Remove only a derived identity created by the failed operation.

## How to get to it (user POV)

Fork an imported conversation and reopen the resulting thread.

## Driving it with the verification skill

Run the focused Antigravity adapter fork tests. The journey checks successful initialization, failed initialization cleanup, and ownership of the fresh derived ID.

## Gotchas

The source conversation remains owned by the original store and is never part of derived cleanup.
