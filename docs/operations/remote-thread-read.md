# Read a Thread on another Host

The delegation CLI can read a native Codex or external Harness Thread through an
existing Codex Desktop remote connection:

```sh
codexhost thread read 'thread://THREAD_ID?hostId=remote-ssh-discovered%3Amac' --view messages --from 1 --to 10
codexhost thread read THREAD_ID --host remote-ssh-discovered:mac --view result
```

The local CLI, Host Runtime, Desktop renderer and remote Host must include this
feature. Installing codexhost on both machines alone is not enough: the local
Desktop must have the requested Host connection available. The Host ID is the
Desktop connection identity, not an arbitrary SSH hostname or URL.

For a remote external Harness submission, the renderer supplies its submitting
connection identity on that start/steer request. The Host retains that identity
for the accepted external Turn. The CLI supplies its Host-provided calling Thread
ID; when that Thread's execution identity matches the requested Host, the Runtime
reads locally while preserving the Host-qualified result link. User text and
links are unchanged. This context is per Thread/Turn, not a global alias or a
guess from a hostname/target Thread ID. A rejected submission cannot replace the
previous context; a later context-free submission clears it. Registered Harness
commands (such as `/init`) use the same context update and rollback boundary as
ordinary prompt Turns, before invoking the native command. A command without
source context clears the prior identity too. Standalone CLI
commands without caller context use the bare Thread ID or `--host local` on the
owning machine. Foreign reads still require a Desktop connection and never fall
back to local history. Context is in memory and is restored by the next Desktop
submission after a Runtime restart.

For native Codex over Desktop SSH, the Runtime validates the caller against the
active Turn accepted by its native execution owner. With a shared native
backend the SSH listener sends the connection identity to the Shared Host.
The execution owner removes the identity metadata before forwarding to Codex.

The authenticated local Runtime delegates a fixed `read-thread` operation over
the existing Launcher/Controller channel. The renderer selects exactly that
Host's existing request client. The remote `codexhost/thread/delegation-read`
operation uses the same Harness-aware snapshot projection as local CLI reads.
Shared external Threads remain routed to their shared owner.

No new Turn is submitted. Thread ownership is not transferred. Native Harness
history may be loaded by the ordinary read path. There is no shell execution,
arbitrary RPC forwarding, automatic SSH connection creation, credential copying,
or local fallback on remote failure. Requests are bounded and not retried.

`messages` reads whole Turns using inclusive absolute `--from` / `--to` numbers
starting at 1. Neither bound means the latest 10 Turns; only from means through
the latest Turn; only to means the latest 10 ending there. The upper bound is
clamped to the total before the default lower bound is chosen; explicit ranges
are intersected with existing Turns. Empty ranges return null bounds. Invalid
numbers or reversed bounds are rejected, as are effective ranges over 50 Turns.

The response includes `totalTurns`, actual `from` / `to`, and `turns`, newest
first. Each Turn has `turnNumber`, `turnId`, `status` and `messages`, with user
input before the final reply. Numbers stay fixed when Turns are appended. Empty
failed/interrupted Turns remain visible. A terminal Turn without a final marker
uses its last nonempty Agent message; a running Turn contains only input.
Intermediate commentary, tool output and reasoning are not included; compact
`result` still shows the latest progress while running. Turn text is not truncated.
Preserve the Host-qualified link; use an earlier to for older context or omit
both bounds for the latest 10 Turns.
Codex and external Harness Threads can use `thread send` with the original Desktop
SSH reference when the authenticated caller's execution Host matches the reference.
The Runtime then uses the local send path. An external Turn started by same-Host
Delegation inherits the verified caller's SSH identity and can use the original
reference to reply. Native steering without an SSH identity keeps the accepted
Turn's existing identity. Use a local Thread ID for `--watch`.
Codex Desktop connections support `thread read` across Hosts. For cross-machine
send and other Thread operations on paired `remote-peer:<peerId>` hosts, see
[multi-remote-peers.md](../product/multi-remote-peers.md).

Serialized Controller replies (including the envelope and newline) are limited to
16 MiB for Thread reads; settings operations retain their 1 MiB limit. Oversized
Thread replies return `RESPONSE_TOO_LARGE`, not a connection failure. Reduce the
Turn range when possible; individual results larger than this limit are
not supported. No message text is silently truncated.

Thread reads have a 35-second renderer deadline and a 40-second Controller
transport deadline, allowing the underlying 30-second Desktop RPC to finish.
Other renderer management operations retain their 8-second deadline. Expiry does
not cancel an already dispatched native read and never triggers a retry.

## Validation boundary

Source regression tests cover CLI Host preservation, explicit remote routing,
no local fallback, strict operation validation and renderer Host selection.
Before deployment, additionally validate Windows-to-macOS real native and external
Harness reads, Turn-range selection, active-turn observation, disconnected/old Hosts,
shared owner routing and post-restart behavior. Unit tests are not evidence of
an installed runtime handoff.
