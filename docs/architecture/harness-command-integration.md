# Harness Command Integration Guide

This guide is the short checklist for adding a Harness-specific command to codexhost.

## 1. Define the command

Choose a stable command ID and descriptor:

```ts
{
  id: "dsh.plan",
  invocation: "/plan",
  label: "Plan mode",
  argumentMode: "text",
}
```

Use `none` when the command has no argument and `text` when it accepts trailing text.

## 2. Register it in the owning Adapter

Declare a static `HarnessAdapter.commandCatalog`. Reading this metadata must not call `inspect()`, connect to a native service, or open a Session. `session.commands.list()` returns the same built-ins, plus any live native commands described in [Live native catalogs](#live-native-catalogs). Implement execution in the owning Adapter and validate:

- command ID;
- argument shape;
- Session busy state;
- native Harness availability.

Do not add a generic raw-RPC passthrough.

External Harness catalogs contain commands only. Entries the Harness itself reports as skills are dropped by the owning Adapter (see the Skill signal column below); never infer skills from names. External Harness Skills come from the [Skill library](skill-library.md). `kind: "skill"` is used only by the official Codex native Skill catalog.

## 3. Add the native translation

Keep native protocol details inside the Adapter and its Transport. Translate native results and events into existing Host semantics.

For commands with visible progress, decide explicitly whether they need:

- a temporary projection Turn;
- existing Item events;
- existing UI projection;
- ordinary history persistence.

If a native prompt completes without invoking the Agent or creating a history Turn, the Adapter marks `turn.completed` with `ephemeral: true`. The Host then uses the same non-persistent terminal path as an admitted catalog command: project output and completion, release the active Turn, and omit it from native identity mappings and history. This also covers a cold live-catalog command admitted as an ordinary prompt. Missing `nativeTurnRef` alone never implies an ephemeral Turn; ordinary successful Turns still require native identity.

## 4. Reuse Host and Renderer routing

Catalog reads never open or resume a Session:

- `codexhost/harness/commands/inspect { harnessId, cwd? }` serves a draft before its Thread exists. Without `cwd` it returns the static Adapter metadata. With `cwd` it returns, in order: the live catalog of a loaded Session of the same Harness and workspace (for example the draft's own prewarmed Session), the workspace's cached live catalog, then the static metadata.
- `codexhost/thread/commands/inspect { threadId }` returns the loaded Session's `session.commands.list()` when that Session is already loaded and reports live entries, and otherwise falls back like the draft read for the Thread's workspace. A listing failure or a read past the Host's one-second inspection deadline also falls back. The Renderer uses it for existing Threads and refreshes it whenever the Composer `#` menu opens.

For Harnesses whose Adapter sets `liveCommandCatalog: true`, inspection results carry `source`: `live` once a native Session has reported its catalog for the workspace (even if filtering leaves only the Adapter's built-ins), and `static` before a live report arrives. Sessions whose built-ins are invariant may also expose `session.commands.staticCatalog` so built-in command admission does not wait for live catalog scanning. Other Harnesses leave `source` unset.

Every live result is remembered in memory per Harness and workspace (at most 64 workspaces, least recently used first out), so a new draft in a workspace that already had a running Session shows its project commands. The cache never crosses workspaces and never survives a Host restart; the Host never starts a native process to fill it.

A draft's workspace reaches the Host only through Desktop's `thread/start` prewarm. The desktop-control draft bridge publishes that `cwd` per Host (`window.__codexhostDraftWorkspacesV1` and the `codexhost:draft-workspace` event, once when the prewarm starts and again when it settles); the Renderer passes it to the draft read and refreshes the draft's catalog when it changes. A draft with no workspace uses the static catalog.

When the result is `static`, the `#` menu adds a hint under the commands that the project's commands load after a message is sent. The hint shows on a bare `#` even when no command is listed, and is dropped once the query matches nothing.

The Composer `#` menu is the single command surface; it has no Harness-specific catalog branches. The command (⌘) button is its discoverable entry: hovering explains the `#` trigger, and clicking types `#` at the caret (spaced from a preceding word) to open the menu. The button holds the Harness command catalog the menu reads.

`#` opens at the start of the text, after whitespace, or directly after CJK ideographs, kana, the prolonged sound mark `ー` and CJK or fullwidth punctuation, because Chinese and Japanese put no spaces between words; the fullwidth `＃` works the same way (`renderer-reference-trigger.ts`). Latin letters, digits, Hangul and ASCII punctuation before it keep `#` as text (`C#`, `issue#12`, `/#anchor`, `&#39;`), as does a leading digit (`#123`). Inside rich-text code, or after an unclosed fence or inline code span in the same text node, `#` stays text.

- Selecting `/compact` or an `argumentMode: "none"` command executes it directly through `codexhost/thread/command/execute` with no text arguments, leaving the current draft and attachments untouched, even when the Harness supports optional compaction instructions. Direct commands execute only when a Thread exists; otherwise they are disabled with an explanation.
- Selecting another text command inserts a native Composer mention chip in place of `#query` (`subagent://codexhost-command.<name>`), because literal `/command` text opens Desktop's own `/` menu. When Desktop's Composer controller is unavailable, the invocation is prefixed in the editor instead. On External Thread `turn/start` and `turn/steer` the Host restores the first chip to a leading `/command arguments` before the same catalog matching and command execution; other command chips are dropped. Only separators adjacent to removed chips are normalized; internal argument spaces, tabs and indentation are preserved. Steering retains the existing stop-then-start sequence, duplicate-message receipts and response-before-event ordering. Cancellation during command discovery prevents the replacement command from starting.
- When every listed command is disabled and nothing else matches, the menu stays open to show why; Enter is then left to the Composer.
- The `#` menu groups entries into Commands, Skills (from the [Skill library](skill-library.md#desktop), inserted as a separate `subagent://codexhost-skill.*` carrier that the Host restores in place to the canonical Skill link, not to a command) and delegation Agents.

The command button belongs to the active external Harness controls, near the Composer's left-side actions. It stays visible and enabled before a Thread exists and whatever the catalog or execution state, because the `#` menu also lists delegation targets. Switching to Codex hides it. The `#` menu MUST remain outside the Codex React-managed Slash command list; it owns its own focus, keyboard navigation, positioning, and scrolling.

For typed submission, the Host first checks for a leading slash-command token (ignoring leading whitespace). Only command candidates have trailing whitespace removed before catalog matching; ordinary prompts retain their original text and skip command catalog inspection. Unknown slash commands are rejected, except while a `liveCommandCatalog` Harness's Session still reports only its built-ins (its native process has not started, typically a Thread's first message): the Composer may already list the workspace's live commands from another Session or the cache, so the text goes to the Harness as an ordinary prompt and the native Harness resolves it, as live commands always execute. Commonly excluded commands stay rejected. Because external catalogs contain no skills, a typed `/skill-name` is likewise rejected once the live catalog is loaded.

Only add Renderer-specific code when the command needs a new presentation or interaction.

## Live native catalogs

When a running native Session reports its own commands, the Adapter appends them to its built-ins with `LiveHarnessCommandCatalog` / `mergeLiveHarnessCommands` from `@codexhost/harness-adapter`:

- built-ins keep their dedicated handling and win on name clashes;
- live entries get a namespaced id (`<harness>.slash.<name>`), `argumentMode: "text"` so the Composer claims them for the user to complete;
- entries the Harness reports as skills and names containing whitespace are skipped;
- execution sends the native slash text (`/name arguments`) as an ordinary prompt Turn;
- the listing never starts a native process; before the Session's process starts only built-ins are reported.

Live commands are filtered by a blocklist, never an allowlist. `COMMON_EXCLUDED_LIVE_COMMANDS` in `@codexhost/harness-adapter` lists native commands that replace or reset the Session behind the Host's history, change Desktop-owned configuration (Model, effort, permissions), change trust or approval policy, need a native login or terminal UI, manage plugins or MCP, or start work that outlives the Turn (loops, schedules, background jobs, goals); names starting with `__` or `hooks-` are excluded too. Each Adapter adds its own names. Curated Adapter built-ins are not filtered. Because the Host only runs catalog commands, an excluded command is also rejected when typed.

| Harness | Native source | Skill signal (entries dropped) | Adapter exclusions beyond the common list |
| --- | --- | --- | --- |
| Claude Code | SDK `initializationResult().commands`, `commands_changed` | `init` system message `skills` | account and usage settings, `doctor`, `ultrareview`, removed or renamed commands, workflow entry points |
| Pi | RPC `get_commands` on each listing | `source: "skill"` | pi-subagents run management and profile rewriting, Host-internal `subagents-inspect-rpc` |
| Grok | ACP `available_commands_update` | `_meta.path` is a `SKILL.md`, or `_meta.qualifiedName` | — |
| Kiro CLI | ACP `available_commands_update` | `_meta.kiro.type: "skill"` | — |
| OMP | RPC `available_commands_update` event | `source: "skill"` | `source: "builtin"` entries except the local `/context` text report; `/compact` uses dedicated handling |
| CodeBuddy | ACP `available_commands_update` | `_meta.type: "skill"` | its own reviewed list |
| Cursor CLI | ACP push | none (common list applies to every entry) | `update-cli-config` |
| Qoder | SDK or ACP push | none (common list applies to every entry) | — |
| Antigravity | ACP `available_commands_update` | local `SKILL.md` frontmatter `(name, normalizedDescription)` match across workspace/user/built-in Antigravity roots (ACP entries carry no `_meta`; invalid/empty descriptions and non-local skills are kept conservatively, preserving same-name commands with distinct descriptions) | — |
| Hermes | Gateway `slash.exec` / `session.compress` verified command set | none (common list applies to every entry) | — |
| OpenCode | v1/v2 `command.list` | v1 `source: "skill"` (and entries without `source` matching `skill.list`); v2 `skill.list` name match | — |

WorkBuddy, DeepSeek Harness, Qwen Code (`/compress`) and ZCode (`/compact`, `/goal`) keep static catalogs with the `commands` capability.

## 5. Add focused tests

At minimum, cover:

- command appears in the owning Adapter catalog;
- unknown command is rejected;
- invalid arguments are rejected;
- busy Session is rejected;
- native operation is called with the expected payload;
- success, failure, and cancellation are projected correctly;
- temporary command Turns are not persisted when appropriate;
- the command is isolated from other Harness Threads.

## 6. Validate locally

Run the focused tests for the changed Adapter and Host packages, then run:

```bash
npm run build:typescript
git diff --check
```

For native RPC changes, also verify the request and event sequence against the real Harness when available.

## Current examples: Pi, Grok, Claude, and DeepSeek built-in commands

```text
Adapter static commandCatalog (no native request or Session)
  -> Host harness/commands/inspect
  -> Composer `#` menu (the command button types `#`)
  -> /compact or argumentMode none: fixed Host command/execute (no arguments)
     other argumentMode text: command chip, restored to `/command` on turn/start
  -> current Host catalog validation
  -> owning Adapter
       Pi:     native { type: "compact" }
       Grok:   x.ai/compact_conversation { sessionId, userContext? }
       Claude: dedicated transport
               /compact  context compaction
               /init     generate CLAUDE.md
               /recap    one-line session recap
       DeepSeek: fixed Adapter catalog
                 /compact
                 /dsh-goal [<objective>|clear|edit <objective>|pause|resume]
                   -> native /goal
                 /plan [off|message]
                 -> commands/execute { agentId, line }
  -> existing Host Item projection
  -> temporary Turn cleanup unless the command requires persistence
```

Pi manual `/compact` and automatic compaction have no Host wall-clock deadline: native `compaction_end` determines their outcome. Pending Prompt and Compact response timeouts pause while compaction is active and resume afterward. Startup, other RPC responses, cancellation, and process cleanup retain their existing bounds. Live start and terminal events project one `contextCompaction` Item; Pi's persisted successful `compaction` Entry restores the same stable Item after reconnect or reload, without inferring compaction from text or Token changes. Web presents this Item as an always-visible context boundary: running while the native operation is pending, then completed, failed, or stopped from its confirmed Item outcome.

For an explicit `/compact` command (identified by its catalog invocation), right before it projects a `contextCompaction` `item/started`, the Host sends `codexhost/thread/manual-compaction/started`. Automatic compaction inside other commands or ordinary Turns does not send this notification. Desktop's Renderer drops `codexhost/*` notifications before its Manager sees them, so the Renderer reads this one from the window `mcp-notification` message and registers it through Desktop's manual compaction binding, which lets Desktop's follow-up queue continue after the compaction as it does for native manual compaction. See [external Thread steering](external-thread-steering.md#手动压缩后的自动执行).

Grok maps optional trailing text to native `userContext`. Claude `/compact`
maps it to custom summarization instructions. `/init` and `/recap` take no
arguments. These commands invoke Harness-native operations and must not be
submitted as Host text Turns.

DeepSeek declares exactly `/compact`, `/dsh-goal`, and `/plan` in its static Adapter catalog, for both new and existing Threads. Neither catalog display nor command admission queries native `commands/list`. Execution retains ID, argument, busy-state, cancellation, and native-result validation; an unsupported native deployment reports its execution error rather than being probed beforehand. Native `feedback`, `permission`, `export`, the Client-side `/model`, and unknown commands are not exposed through this surface.

DeepSeek has been tested with `0.1.7-rc.1`, `0.1.7-rc.2`, `0.2.0-rc.1`, `0.2.0-rc.2`, `0.2.1-rc.1`, `0.2.1-rc.2`, `0.2.1-rc.3`, `0.2.1-rc.4`, `0.2.1-rc.5`, `0.2.2-rc.1`, `0.2.2-rc.2`, `0.2.2-rc.3`, `0.2.2-rc.4`, `0.2.2-rc.5`, `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, `0.3.0-rc.4`, `0.3.0-rc.5`, `0.4.0-rc.1` and `0.4.0-rc.2`; versions below `0.1.7-rc.1` are rejected as `unsupported` before the managed Web starts, and other SemVer versions from `0.1.7-rc.1` on may attempt native protocol validation. The Adapter sends `submittedAttachments: []` with `commands/execute`; this native argument does not add attachment input or native descriptor discovery to the public command surface.

OpenCode keeps `/compact` as its built-in command (implemented through native Session summarization) and appends live native slash commands via `liveCommandCatalog` from v1/v2 `command.list`, filtering native skills and common excluded commands. Live commands execute through native `session.command` and resolve as ephemeral Turns when no new durable history Turn is created.

The public `/dsh-goal` invocation avoids Codex Desktop's built-in `/goal` command and maps only inside the Adapter to native DSH `/goal`. `/dsh-goal` and `/plan` accept text arguments only. DSH remains the owner of goal and plan state and any model-visible follow-up.

## Boundaries

- The Adapter owns Harness-specific semantics.
- The Host owns registration checks and routing.
- Shared contracts remain Harness-neutral.
- Renderer code must not parse or execute Harness `SKILL.md` files.
- UI DOM selectors are compatibility details, not command contract requirements.

## Web discovery

Web shares one menu engine across `/`, `@` and `#`. Slash lists interface operations,
current-Harness native commands and Skills. At and hash are equivalent: delegation
Agents, native commands, Skills, then workspace files. For external Harness sessions,
including drafts with a selected Harness, Skills come from the [Skill library](skill-library.md#web)
and insert the canonical Skill link text; official Codex keeps its native Skill entries. The composer's plus launcher
opens the existing slash menu; its File action, paste and drop retain attachment intake. Sources register once
with aliases, sharing catalogs, codecs, subscriptions and disposal. At and hash use
the same whitespace-boundary and quoted-path grammar, including numeric filenames
and long paths; escaped text and word/URL fragments do not trigger. A following
unquoted space closes the menu without editing the draft.

File discovery uses the existing `fileReferences/list` wire contract with the server's
local Thread or draft workspace, independently of native command discovery. The
DSH bounded path index provides recursive fuzzy matching and directory navigation;
selection inserts canonical `@path` text without reading contents or starting a Thread.

Web reads the native command catalog through `codexhost/thread/commands/inspect` for existing
Threads and `codexhost/harness/commands/inspect { harnessId, cwd? }` for drafts before their
first message, and executes direct commands by stable ID through
`codexhost/thread/command/execute`. Both local and Peer Threads and drafts can use their
Harness's catalog, including official Codex. For a Peer session, catalog reads and execution go
to the owning Peer's Client Channel; there is no Hub-local fallback. Older Peers that reject
non-Codex draft inspection degrade cleanly to an empty external draft catalog without affecting
Codex drafts. Child/read-only Threads and archived Peer Threads cannot use this command path.
Legacy SSH and Remote Control do not have a Peer Client Channel and do not support direct
command execution. Catalog reads never create or resume a Session.

For an official Codex draft, the Host calls official `skills/list` for the draft's `cwd` without
starting a Thread and returns Skills only (since `/compact` and `/review` need a Thread), or an
empty catalog without a workspace. For an external Harness draft, the Host returns the loaded or
cached live catalog for that `(harnessId, cwd)` when present, and otherwise the Adapter's static
`commandCatalog` (with `source: "static"` when `liveCommandCatalog` is set). Text commands insert
their command chip for submission with the first message; direct commands (`/compact`, `/compress`,
and `argumentMode: "none"`) are disabled in drafts until a conversation starts. External Harness
Skills continue to come from the Skill library.

Each menu opening refreshes the Thread catalog; search filters that snapshot locally.
Thread and connection generations fence late results. A static source has an explicit
project-command loading hint, an omitted source does not imply loading, and query errors
remain visible with retry alongside interface operations and ready delegation candidates.
Invocation collisions with interface commands disable only the conflicting native rows.

Menu `/compact` and `argumentMode: "none"` selections execute without draft arguments,
attachment submission, stopping or queueing. Busy/offline/in-flight requests disable direct
execution, and execution revalidates the selected ID against the current catalog. Web also
lists the `/permission <mode>` interface command for editable Peer Threads;
execution requires an online Peer and a selectable native mode. Unsubmitted Peer drafts do not list it.
`accepted` means admission only; native progress and outcomes use the existing
Thread projection. An uncertain write is never retried automatically. Other text selections
insert an editable reference showing the native invocation, using the public
`subagent://codexhost-command.<name>` carrier and the existing reference codec. Text, other
reference chips and attachments remain intact. Explicit send uses the ordinary
prompt/queue/Steer path; after Web attachment context is prepared, the existing Host
`restoreHarnessCommandMentions` restores the invocation to the beginning before catalog
matching. File and image context therefore remains in the command arguments instead of
hiding a plain slash token behind `# Files mentioned by the user`. Internal argument
spaces, tabs and indentation are preserved; carrier separators follow the existing Host
normalization. Official Codex native Skill carriers (`$skill`) are restored in place
instead: every distinct mentioned Skill is resolved from one workspace `skills/list` call
and appended as a native `type: "skill"` input, and the submission is rejected if any
mentioned Skill is unavailable. Copy and saved drafts retain the carrier, and
undo/removal stays local.
Manual `/compact arguments` retains that ordinary submission behavior. Web neither registers
native entries with the DSH interface command executor nor reads Skill bodies.

Delegation candidates consume the model selector's already confirmed ready session-Harness
catalog, names, icons and display order. Selection inserts the shared
`formatDelegationMentionLink` carrier as an editable reference; ordinary submission hands it
to the existing Host rewrite and Agent Skill/CLI flow. Web does not run delegation itself.
