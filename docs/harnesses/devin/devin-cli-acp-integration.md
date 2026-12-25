# Devin CLI Harness

Devin runs as an independent Harness through codexhost's public Harness plugin
contract. The adapter lives in `packages/adapters/devin/` and is loaded through
the dynamic plugin Loader like every other plugin; Host Runtime, Protocol Core
and Renderer do not import it. See the [capability inventory](../../../packages/adapters/devin/CAPABILITIES.md)
for implementation evidence and outstanding validation.

## Transport choice

The adapter launches `devin acp` and uses the official ACP SDK over stdio. This
preserves Devin's own stored authentication (`devin auth login`), native tools
and permission requests. Devin-specific translation remains inside
`@codexhost/adapter-devin`. For the explicit ACP authentication handshake, the
plugin reads `CODEXHOST_DEVIN_API_KEY`, then `DEVIN_API_KEY`, or the
`windsurf_api_key` field in Devin's `credentials.toml` under
`${XDG_DATA_HOME:-~/.local/share}/devin` (`%APPDATA%\devin` on Windows). It
passes that key to the local Devin process without copying it to Host storage
or implicitly opening browser login. The same key is also sent to Devin's own
API server (`api_server_url`) for the read-only [account quota](#account-quota) query.

`devin acp` (CLI `3000.10.31`) reports `protocolVersion: 1` with
`agentCapabilities.loadSession: true`, image prompt support, and session
capabilities for `list`, `delete` and `additionalDirectories`. A single
`session/new` response exposes the full native configuration surface: the model
catalog (385 entries when tested) and the permission modes `accept-edits`,
`smart`, `ask`, `plan` and `bypass`.

## Implemented boundary

- Native create, resume, text prompt, streaming text/reasoning, tool progress
  and cancellation.
- Dynamic native model catalog. The native model value is the Host Model Ref
  ID unchanged; `model.select` rejects models outside the session's native
  catalog. Refs saved as `devin.<base64url>` by earlier releases are read
  through `normalizeStoredModelRef`. Selection during an active Turn goes directly
  to the native configuration interface; Devin determines when it takes effect.
  Native rejection does not publish the requested value; a complete native
  readback publishes the actual state even when it differs from the request.
  Parallel configuration writes and history reads remain mutually exclusive; a second
  Turn and permission-mode changes remain blocked during an active Turn.
- Independent Thinking selection when ACP advertises a `thought_level` select
  option. Inspect and Session state use its native values, labels and current
  value; model-dependent options are replaced after every native configuration
  response or notification. Idle and active-Turn selection use the same native
  interface without cancelling or restarting the Turn.
- Native permission modes, confirmed by the ACP configuration response before
  Host state changes. Unsupported or unconfirmed values fail closed. Creating
  with `unattended-full-access` selects and confirms native `bypass`; an explicit
  non-bypass permission mode is rejected before opening native resources.
- Native permission requests surface as Host Approval interactions with exact
  correlation, response validation and cancellation cleanup.
- Structured `fileChange` Items for tools carrying native ACP diff content, in
  live output and history replay.
- Read-only snapshots reconstructed from the native `session/load` replay, with
  strict native turn identity checks (see below).
- Command resolution uses the shared `harness-discovery` mechanism;
  `CODEXHOST_DEVIN_COMMAND` selects an explicit executable. No polling timers,
  provider substitution or Codex fallback.
- Native session import through `session/list` on a sessionless probe
  connection (no user Session is created). Listing and resolution follow every
  `nextCursor`; repeated cursors, duplicate IDs and page failures reject the read
  instead of returning a partial list or reporting a false absence. Rows missing
  a valid `cwd` or `updatedAt` are skipped rather than fabricated; `running`
  reflects the native `cognition.ai/isLocked` meta flag when present. Each page
  uses the transport request timeout, and Adapter close terminates in-flight
  probes, including initialization, before returning.

## Account quota

`inspectAccount()` and the `credits()` / `refreshCredits()` cache report the
plan's daily and weekly quota without starting the CLI or a Turn. The adapter
makes the same Connect RPC that Devin CLI uses for `/usage` and
`devin auth status`:
`POST {api_server_url}/exa.seat_management_pb.SeatManagementService/GetUserStatus`
with Connect JSON (`Content-Type: application/json`,
`Connect-Protocol-Version: 1`). The body is
`{ metadata: { apiKey, ideName, ideVersion, extensionName, extensionVersion, locale } }`
and identifies the client as `codexhost`. The server rejects metadata that
omits these identity fields, and it also returns `400 invalid_argument` for an
invalid key.

- Only the stored `devin auth login` (`windsurf_api_key` with its
  `api_server_url`) is used. When `CODEXHOST_DEVIN_API_KEY`, `DEVIN_API_KEY` or
  the CLI's own `WINDSURF_API_KEY` is set, Sessions may bill another account,
  so no quota is reported. `api_server_url` must be HTTPS without userinfo. Its
  path is kept, redirects are refused, and the key is sent nowhere else.
- `userStatus.planStatus.planInfo.billingStrategy` must be
  `BILLING_STRATEGY_QUOTA`. Credits and ACU billing (legacy Windsurf credits,
  Devin Enterprise) have no percentage here and report nothing.
- `dailyQuotaRemainingPercent` / `weeklyQuotaRemainingPercent` (0–100) and
  `dailyQuotaResetAtUnix` / `weeklyQuotaResetAtUnix` (int64 strings, Unix
  seconds) become used percentages. Daily is the primary window, labeled
  `Daily limit` (`日额度`) with `periodType: "daily"`. Weekly uses `periodType: "weekly"`. Windows flagged by
  `hideDailyQuota` / `hideWeeklyQuota` (for example the Max plan's daily
  window) are omitted, matching the CLI.
- proto3 JSON omits zero, so an exhausted window arrives with only its reset
  time. It is reported as 100% used. A window with neither field is absent.
- `userStatus.email` and `planInfo.planName` provide the identity and plan.
- HTTP 4xx other than 429 yields null. Network errors, timeouts, 429, 5xx and
  malformed bodies keep the cached value. Background refreshes are coalesced
  and rate limited to once per minute per login, and a changed or removed login
  drops the previous value.

Field names come from the `exa.codeium_common_pb` descriptors embedded in the
Devin CLI 3000.16.16 binary. The live response was checked on Windows for a Pro
quota plan.

## Thinking configuration

[Devin v3000.11.1](https://docs.devin.ai/cli/changelog/stable) adds ACP model,
thinking effort and speed controls. The [Models guide](https://docs.devin.ai/cli/models)
describes model-dependent reasoning levels; wire fields follow
[ACP Session Config Options](https://agentclientprotocol.com/protocol/session-config-options).

- Discover the first `type: "select"`, `category: "thought_level"` entry in
  `configOptions`. Missing/unknown categories, `model_config` speed options,
  selector names/IDs and Model suffixes do not establish Thinking support.
  No usable selector means false capability and typed `unsupported`.
- Preserve native labels and grouped values. Normal native `thought_level`
  values are exposed verbatim as Host Thinking option IDs; native values
  starting with the reserved `devin.` namespace are encoded reversibly as
  `devin.raw:<encodeURIComponent(value)>`. Writes decode canonical, escaped,
  or legacy `devin.<base64url>` IDs to the matching live native `value` and
  send the advertised selector `id` and original `value` as
  `session/set_config_option`'s `configId`/`value`.
- Stored `devin.<base64url>` Thinking IDs are normalized through
  `normalizeStoredThinkingOptionId` with strict canonical Base64URL and UTF-8
  checks. Because Devin's catalog declares `thinkingOptionsScope: "activeModel"`,
  options are verified against `supportedThinkingOptionIds` for the observed
  active Model and syntactically normalized for other catalog Models until live
  `thought_level` confirmation after Model selection.
- Complete responses, `config_option_update` notifications and reloads replace
  effective state and available options. Selector removal clears Thinking;
  Model changes never replay old Thinking. Per-Model restrictions describe only
  the observed active Model. A missing mode selector preserves the latest
  native-confirmed permission mode. Faulted or closed reloads fail snapshot reads.
- Create, resume and rollback apply Model first, then validate Thinking against
  the session's live `thought_level` options. Omitted hints preserve native
  state; unavailable, malformed or unconfirmed hints fail opening and close the
  transport. Rollback compares the final effective Thinking state by canonical
  ID. Model discovery uses category `model`, with the observed legacy
  `id: "model"` fallback.

Coverage is hermetic, including synthetic ACP processes, not native Thinking
acceptance. Actual Devin fields, idle/running selection, Model-dependent options
and cold resume with/without hints still require an authenticated CLI with this
feature; the `3000.10.31` run below predates it.

## Turn identity

Devin emits a UUID-like native turn identity: the prompt response carries
`_meta["cognition.ai/userMessageId"]` and the `session/load` replay groups user
message chunks by `_meta["cognition.ai/clientMessageId"]` on the same value. A
successful turn must establish exactly one such ID; missing or ambiguous
identity prevents the adapter from claiming a successful terminal state and
never fabricates turn keys from positions or text hashes.

When a turn compacts its context, Devin (`3000.14.30821`) ends it with
`end_turn` but no `userMessageId`, while `listSteps` still holds the turn's
prompt step. With native history negotiated, the adapter lists steps before
each prompt and, when the response lacks the ID, takes the nonempty
`userMessageId` of the single prompt step added during the turn, provided no
earlier step carries it. No added step, more than one, a blank or reused ID, or
a missing/failed listing keeps the protocol error. Both the pre-prompt baseline
and the missing-ID recovery listing are optional `listSteps` reads with a short
timeout budget and at most one unsettled optional read per connection: timeouts
or skipped reads leave a healthy connection open and do not block prompts or
reuse late responses as a later turn's baseline.

Devin locks a native session to one `devin acp` process: `session/load` for a
session that is already open elsewhere fails with "already open in another
process". `readSnapshot()` therefore re-replays history through the session's
own connection instead of spawning a second process, and a cross-process resume
must close the first adapter before opening the same native session again.

A real end-to-end run on macOS (CLI `3000.10.31`, pre-authenticated, model
`swe-2-high`, mode `accept-edits`) verified plugin load through the actual
Loader, inspect, create, a successful turn, a live snapshot, and a fresh-process
resume whose replayed `nativeTurnRef.nativeTurnKey` exactly matched the live
turn's. Cancellation persistence across reload has not been established; compacted
sessions keep the original prompt step in `listSteps` (observed 2026-11-21).

## History derivation

Fork and `rollbackLastTurn` are implemented through the native revert extension.
They are advertised only when initialization confirms `loadSession` and all three
agent `_meta` flags: `cognition.ai/revert`, `cognition.ai/revertHistoryRewound` and
`cognition.ai/revertByUserMessageId`. The client advertises
`_meta["cognition.ai/revert"]: true`. Older/unnegotiated agents return `unsupported`;
there is no account-free-probe gate that disables every real Fork.
`forkAcrossCwd` remains **false**.

### Runtime path and safety boundary

- `session/load` supplies the actual Turn IDs. Native
  `_cognition.ai/revert/listSteps({sessionId})` supplies step boundaries: only a
  unique `kind: "prompt"` step whose `userMessageId` equals the replayed Turn key
  becomes a checkpoint, using its native `stepId`. Missing mappings have no
  checkpoint; ambiguous/malformed mappings fail. Tool/question steps, positions,
  prompt text and hashes never manufacture a boundary. Live terminal checkpoints
  use the same mapping. An optional discovery RPC/schema error leaves a healthy
  Session usable without a checkpoint or any change to the settled Turn outcome.
  Actual transport failure (including process exit or a timeout that closes it)
  still reports a Session fault.
- Fork calls only `_cognition.ai/revert/forkFromStep({sessionId, stepId})` and
  requires a nonempty `forkedSessionId` different from the source. A new transport
  loads that exact ID. `session/list` must confirm the requested cwd for both
  source and child; a known live source in another cwd is rejected. An unavailable
  cwd confirmation fails rather than treating process cwd as native proof.
- Before success, the child is read back through `session/load` and `listSteps`.
  Both its full projected Turns (including native user IDs, inputs and Items) and
  native transcript update payloads must equal the requested inclusive prefix.
  Only Session routing/checkpoints and session-level config/mode/catalog/usage
  updates are excluded from equality. The source is read again and must remain
  unchanged. Active Turns/configuration/history operations are mutually exclusive
  on a live source; a cold source uses its own temporary load connection and
  verifies its native cwd **before** loading (load must not silently relocate it).
- Multi-Turn rollback forks at the preceding Turn's checkpoint. Single-Turn
  rollback creates a distinct `session/new`, then loads it to verify empty history
  and a usable identity; empty-source rollback returns `invalidState`. The child
  receives the supplied Model, Thinking and Permission Mode in that order, with
  native acknowledgements and a final combined-state check. Source configuration
  is not written. Every transport receives this open's environment overrides.
- No prompt replay, summary, database copy, standard `session/fork`, slash command,
  `execute`, `resume` extension or file undo is used. In particular `/revert` is
  not Host rollback. There are no speculative alternative RPCs on failure.
- Failed children and temporary source transports are closed. If releasing a
  temporary source fails after derivation, its child is closed before returning
  failure; cleanup errors do not replace the original derivation error. Safe native deletion
  is not wired: once a child ID is known, failure reports that its persistent data
  may remain on disk. Source data is never deleted or intentionally rewound.

### Evidence versus assumptions (3000.11.205)

The official macOS arm64 archive has manifest SHA-256
`d80c39678dc3ac6b62c25c1864ba6881086b4eeaadf9a3e3a4e86a30b41423df`.
The supplied `/tmp/devin-native-probe.vYP85R` evidence and independent
`/tmp/devin-history-independent-0hrvtq73.json` / `-stderr.txt` confirm negotiation,
not a successful mutation. The archive and raw local probe files are not repository fixtures.

| Evidence level | Established facts / assumptions |
| --- | --- |
| Unauthenticated native observation | The three extension flags are negotiated. Wire methods require the leading `_`. `listSteps({sessionId})` and `preview({sessionId,userMessageId:string})` or `preview({sessionId,stepId:string})` parse, then fail because the synthetic Session is inactive. Standard `session/fork` is not advertised. |
| Official binary symbols, not successful responses | `RevertListStepsResponse`, `RevertStepInfo` with `stepId`, `stepNumber`, `userMessageId`, `toolCallId`, `questionNodeId`, `revertTargetNodeId`, `forkTargetNodeId`, `summary`; step kinds `prompt` / `questionAnswer`; `RevertForkFromStepParams/Response`, `forkedSessionId`, `execute`, `resume`, `preview`, `skipFileUndo`. |
| Implemented, pending author native verification | `listSteps` returns `{steps:[{kind,stepId,userMessageId,...}]}`; prompt IDs match ACP replay IDs; `forkFromStep` accepts `{sessionId,stepId}` and retains the **complete inclusive Turn** at that prompt's fork target, without changing workspace files or source history. |
| Implemented, pending author native verification | The returned child can be loaded/continued independently with preserved user IDs and transcript payloads; `session/list` reports its cwd; single-Turn `session/new` plus load yields a durable empty writable Session; Model/Thinking/permissions can be confirmed on that child. |
| Hermetic validation only | Mock regression and `test/fixtures/history-acp.mjs` synthetic stdio ACP exercise the implementation under these assumptions. They are not captured successful native traces. A native schema or boundary mismatch fails explicitly at runtime, not as fabricated success. |

No real Devin process, credential access or paid model execution is required by
these tests. Native mutation/file-preservation/persistence validation remains for
the author; it is not a prerequisite gate for enabling the negotiated code path.

### Native follow-up acceptance

Return CLI/SDK versions, platform, advertised capabilities and redacted native
request/response/notification traces proving:

- Supported invocation, step-to-Turn mapping and inclusive/exclusive boundaries,
  including question/tool steps and compacted history.
- Middle/tail Fork into a distinct, resumable/writable Session with exactly the
  retained prefix; source history and workspace files stay unchanged.
- Rollback removes one complete Turn, preserves current Model/Thinking/Permission
  Mode, handles single-Turn to persistent empty Session, and rejects empty history.
- Invalid/stale checkpoints, active Turns and native failures leave the source
  intact; child routing, restart persistence and resource cleanup are verified.
  Cross-cwd support additionally requires native confirmation of the target cwd.

Use explicitly authorized disposable workspaces and synthetic history; establish
whether the invocation triggers inference before executing it. Unknown slash
commands, including `/steps` via `session/prompt`, are not read-only probes.
Paid model execution requires separate authorization. Remove credentials,
authentication payloads, account data, private content and real paths from traces;
pseudonymize IDs consistently while retaining field names, types and ordering.

## Current limitations

- Desktop discovery, icons and installation links use the dynamic plugin
  catalog and shared route. There is no Devin-specific Host or Renderer branch.
- Steering, speed selection, session/request usage reporting,
  native session deletion wiring and subagent transcript browsing are
  not advertised. Image prompt input is outside the current Host text contract.
- Devin-specific extensions outside identity/tool metadata and the negotiated
  native history path (slash commands, embedded context payloads) are not surfaced.
- Background `purpose: "availability"` inspection uses only initialization,
  authentication when a key is available, and a read-only `session/list` request.
  It never creates or loads a Session or submits a prompt. Its empty catalog and
  unobserved selectors are status-only results, cached separately from full
  inspection by cwd; a status refresh invalidates a completed full catalog.
  Closing the Adapter cancels pending checks and releases their processes.
- Full model inspection still opens one empty native ACP session per cache
  refresh because the catalog is returned by `session/new`; it submits no prompt.
  Persistence and cleanup of these empty native Sessions remain unverified.

## Brand assets

`assets/icon.svg` carries the official Devin mark on a dark plate, and the
Renderer picker uses the same mark as `currentColor` artwork. The Devin name
and marks remain the property of Cognition AI, Inc.
