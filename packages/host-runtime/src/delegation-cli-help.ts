import { consumesNextArgument } from "./delegation-cli-options.js";
import { roleFormatReferenceHelp } from "./role-cli.js";
import { artifactCliHelp } from "./artifacts/cli.js";
import { sidebarBrowserCliHelp } from "./sidebar-browser-cli.js";

const MESSAGE_VIEW_HELP = `The messages view returns Turns newest first, with user messages before each Turn's final Agent reply. Intermediate commentary is omitted; terminal Turns without a final marker use their last nonempty Agent message. Running Turns contain only user input. Each Turn includes turnNumber and status, even without messages.
--from and --to are inclusive absolute Turn numbers, starting at 1, and require --view messages. Neither: latest 10 Turns. Only --from n: n through latest. Only --to m: the latest 10 Turns ending at m. Bounds are intersected with existing Turns (to is clamped before choosing the default from); an empty range returns from=null and to=null. from>to, non-integers and values below 1 are invalid. At most 50 Turns may be returned; larger effective ranges are rejected. Text per Turn is not truncated.
The response includes totalTurns (before message filtering), from, to and turns. Turn numbers stay fixed when new Turns are appended; use an older --to to read earlier context, or omit both bounds to read the latest context.
Text messages output starts with totalTurns/from/to, then Thread metadata and ---; each Turn has a #<turnNumber> <status> section with verbatim user and final reply text. Compact result output keeps the latest nonempty progress while running, omitted once stopped.`;

const COMMAND_HELP = {
  "group list": `usage: codexhost group list [--thread <threadId>] [--format text|json|compact]
List Group Rooms without message bodies. With --thread, list only rooms where that Thread is a non-removed member and include its member metadata. Managed member sessions see only rooms they belong to or created.`,
  "group create": `usage: codexhost group create [--name <title>] [--cwd <path>] (--member <spec> | --member-json <json> | --thread <threadId>)... [--description <text>] [--memory <text> | --memory-file <path|->] [--leader <@handle|index>] [--unmentioned-policy none|last_speaker|all] [--allow-agent-mentions true|false] [--max-agent-hops <0..200>] [--memory-max-bytes <bytes>] [--format text|json|compact]
Create a new Group Room and return its roomId and member roster (memberId, @handle, displayName, threadId, harnessId).
--member accepts [@handle=]role:<slug>[:<model>[:<thinking>]], [@handle=]harness:<id>[:<model>[:<thinking>]], [@handle=]existing:<threadId>, [@handle=]codex://threads/<id>, or [@handle=]<role-or-harness>[:<model>[:<thinking>]] (auto-resolving matching Roles before plain Harnesses; omit model as <id>::<thinking> to keep the default model). Repeat --member, --member-json (full member object JSON), or --thread (existing Thread shortcut).
--cwd sets the room's default workspace (relative paths resolve against the caller's cwd); omit to allocate an isolated projectless workspace. --name (alias --title) defaults to "Group Chat". --description and --memory/--memory-file seed the room's initial shared memory document. Requires dispatch scope (or a managed session).`,
  "group delete": `usage: codexhost group delete <roomId> [--archive-threads [true|false]] [--format text|json|compact]
Dissolve and delete a Group Room's metadata and message log. By default, member Threads remain untouched.
With --archive-threads, archive eligible local member Threads created by this room (never archiving pre-existing attached Threads, remote Peer Threads, Threads still bound to another room, or currently busy Threads) and discard never-started draft Threads. Requires dispatch scope or a managed session.`,
  "group read": `usage: codexhost group read <roomId> [--from <seq>] [--to <seq>] [--limit <n>] [--format text|json|compact]
Read public messages in ascending sequence order. Ranges are inclusive. With no range or limit, reads the latest 50 messages.`,
  "group post": `usage: codexhost group post <roomId> [--to @handle]... [--notice] (--message <text> | --message-file <path|->) [--format text|json|compact]
During a 1:1 Turn only the target room's active leader may post while relay is unpaused. Only explicit posts become public. Agent mentions and relay limits still apply. JSON includes message.seq and awakenedMemberIds (including queued wakes).
Post a public message as the calling member Thread. Local CLI credentials cannot post group messages and get FORBIDDEN for every form, including --notice: post as the human user in the UI, or register an explicit dispatch client for scripts and integrations. Managed member sessions post as their bound Thread. With --notice (explicit dispatch clients only; cannot be combined with --to; max 2000 chars), append a system notice without waking members or changing humanEpoch/relayPaused. Use --message-file - for stdin.`,
  "group member add": `usage: codexhost group member add <roomId> (--member <spec> | --member-json <json> | --thread <threadId>) [--handle <@handle>] [--name <displayName>] [--note <text>] [--cwd <path>] [--model <id>] [--thinking <option-id>] [--permission-mode <id>] [--worktree true|false] [--include-recent-history [true|false]] [--format text|json|compact]
Add a new Role, Harness, or existing Thread member to a Group Room. --member uses the same syntax as group create. Requires dispatch scope or a managed session.`,
  "group member remove": `usage: codexhost group member remove <roomId> --member <@handle|@name|memberId> [--format text|json|compact]
Remove a member seat from a Group Room and cancel its pending room wakes. --member accepts @handle, @name (display name, case-insensitive; handles win when both match), or memberId. Pre-existing Threads and started Threads remain intact; a never-started draft Thread created solely for this room is discarded. Requires dispatch scope or a managed session.`,
  "group member rebind": `usage: codexhost group member rebind <roomId> --member <@handle|memberId> --thread <threadId> [--redeliver-from <seq>] [--note <text>] [--format text|json|compact]
Bind an existing non-removed member seat to another native Thread while preserving memberId, handle, displayName, Role, and joinedAtSeq. Requires dispatch scope or a managed session. With --redeliver-from <seq>, replay public messages from <seq> and enqueue one wake for the new Thread; the previous Thread is not deleted or archived.`,
  "group member reset": `usage: codexhost group member reset <roomId> --member <@handle|@name|memberId> [--format text|json|compact]
Replace a member's session with a new empty Thread that keeps the seat (memberId, handle, displayName, Role), the Harness, Model, reasoning effort, Permission Mode and the unread cursor and shared room memory. Local seats without an explicit cwd/worktree use the room's current defaultCwd; seats created with an explicit cwd or worktree and legacy linked worktrees of the room repository keep their checkout, and remote seats keep their remote workspace and cwd. No handoff summary is written; group rules and shared memory are injected again on the next wake. --member accepts @handle, @name (the display name shown in <roster>, case-insensitive; handles win when both match), or memberId. Returns THREAD_BUSY while the member is running a Turn. Requires dispatch scope or a managed session; read-scope external clients remain forbidden. The previous Thread is not deleted or archived.`,
  "group reset": `usage: codexhost group reset <roomId> [--format text|json|compact]
Reset the session of every non-removed member in the room, one at a time, as group member reset does. Members running a Turn are skipped; other failures are reported per member. Requires dispatch scope or a managed session.`,
  "group decision": `usage: codexhost group decision <roomId> [route|ask|answer] [--from <seq> --expected-version <n>] [--member @handle] [--message <text> | --message-file <path|->] [--format text|json|compact]
成员和群创建线程可省略动作查看汇总。活跃本机领队用 route 指定负责人或交接，支持 @显示名、@handle 或成员 UUID，初始版本为 0。负责人 ask，领队 answer。仅限公开普通问题，正文最多 1024 个 UTF-16 代码单元，不代签审批。`,
  "group memory read": `usage: codexhost group memory read <roomId> [--format text|json|compact]
Read the shared room memory document (Markdown/plain text, per-room UTF-8 byte limit: default 4096 bytes / 4 KiB, configurable 1024–262144 bytes / 1–256 KiB) and its current memoryVersion. Readable by room members, local CLI, and read-scope external clients.`,
  "group memory update": `usage: codexhost group memory update <roomId> (--content <text> | --content-file <path|-> | --clear) [--expected-version <n>] [--format text|json|compact]
Replace or clear the shared room memory document (per-room UTF-8 byte limit: default 4096 bytes / 4 KiB, configurable 1024–262144 bytes / 1–256 KiB). Pass --expected-version <n> for optimistic concurrency control (returns CONFLICT on version mismatch). Updated memory is automatically injected into every member harness on its next wake or after context compaction; if it exceeds the 16 KiB group context budget, a truncated snippet with a "group memory read" hint is injected so harnesses can read the full document. Use --content-file - for stdin.`,
  "role list": `usage: codexhost role list [--format text|json|compact]
List local Agent Role files directly from <codexhost-data-dir>/roles/ (honoring CODEXHOST_DATA_DIR, no running Host required). Reports the roles directory path, valid Roles (slug, name, harnessId, model, filePath), and any malformed or invalid-slug .md files with error details.`,
  "role check": `usage: codexhost role check [<slug-or-file>] [--format text|json|compact]
Validate all Role .md files in <codexhost-data-dir>/roles/, or one specific Role by <slug> or .md file path. Exits 0 when every checked Role is valid, or 1 if the target is missing or any validation fails.`,
  "schedule list": `usage: codexhost schedule list [--target-thread <id> | --room <roomId>] [--status <status>] [--format text|json|compact]
List scheduled tasks on this Host, optionally filtered by target Thread, Group Room, or status (active|paused|completed|auto_paused).`,
  "schedule get": `usage: codexhost schedule get <scheduleId> [--format text|json|compact]
Read one scheduled task definition and status by UUID.`,
  "schedule runs": `usage: codexhost schedule runs <scheduleId> [--limit <n>] [--format text|json|compact]
Read recent run history records for a scheduled task (newest first, up to 500).`,
  "schedule create": `usage: codexhost schedule create --name <text> (--prompt <text> | --prompt-file <path|->) (--at <ISO> | --in <duration> | --every <duration> | --daily <HH:MM> | --weekly <days@HH:MM> | --cron "<5-field>") [--tz <IANA>] [--target current|thread|new|group] [--thread <id>] [--room <id> [--to @handle]... [--to @all]] [--session-mode reuse|per-run] [--harness <id>] [--role <slug>] [--model <id>] [--thinking <id>] [--permission-mode <id>] [--cwd <path>] [--worktree <branch>] [--title-prefix <text>] [--show-in-sidebar true|false] [--busy queue|skip] [--max-runs <n>] [--silent-no-reply true|false] [--replace] [--format text|json|compact]
Create a durable scheduled task. Inside a managed Thread session that is not in any active Group Room, omitting --target defaults to --target current; active Group Room members must specify --target explicitly. Minimum recurring interval is 5 minutes; --in accepts durations >= 1 minute for one-time delayed reminders. Pass --replace to idempotently update an existing schedule with the same name and target.`,
  "schedule update": `usage: codexhost schedule update <scheduleId> [--name <text>] [--prompt <text> | --prompt-file <path|->] [--at <ISO> | --in <duration> | --every <duration> | --daily <HH:MM> | --weekly <days@HH:MM> | --cron "<5-field>"] [--tz <IANA>] [--busy queue|skip] [--max-runs <n|none>] [--silent-no-reply true|false] [--enabled true|false] [--format text|json|compact]
Update fields of an existing scheduled task.`,
  "schedule pause": `usage: codexhost schedule pause <scheduleId> [--format text|json|compact]
Pause an active scheduled task.`,
  "schedule resume": `usage: codexhost schedule resume <scheduleId> [--format text|json|compact]
Resume a paused or auto-paused scheduled task.`,
  "schedule delete": `usage: codexhost schedule delete <scheduleId> [--format text|json|compact]
Delete a scheduled task and its run history.`,
  "schedule run": `usage: codexhost schedule run <scheduleId> [--format text|json|compact]
Trigger one immediate manual run of a scheduled task.`,
  "schedule reset-binding": `usage: codexhost schedule reset-binding <scheduleId> [--format text|json|compact]
Clear the reused Thread binding of a --target new schedule so the next run creates a fresh Thread.`,

  "host list": `codexhost host list [--format json|compact|text]
List paired remote Peer Hosts (remote-peer:<id>) with online status, delegation support, and known workspace paths. Peer tokens and raw URLs are never exposed.`,
  "host info": `codexhost host info [--refresh true|false] [--format json|compact|text]
Read this Host's environment, tools and workspace defaults. Cached observations expire after 60 seconds.`,
  "project list": `codexhost project list [--query <text>] [--offset <n>] [--limit <n>] [--refresh true|false] [--format json|compact|text]
Discover projects under this Host's configured roots. Returns live project metadata and pagination; no static project registry is required.`,
  "thread file": `codexhost thread file <thread> --path <file> [--offset <n>] [--limit <bytes>] [--revision <revision>] [--format json|compact|text]
Read a file explicitly linked in the latest final report, inside the Thread workspace. Returns a base64 chunk, revision, nextOffset and eof. Continue with the returned revision; restart if it changes. Maximum chunk size is 1 MiB. Read through the execution Host.`,
  "client add": `codexhost client add <name> [--scope read|dispatch]
Register a named external client for HTTP/MCP or a separate CLI identity. Normal same-user CLI calls authenticate automatically and do not need registration. Prints the client token once; it is not stored in a readable form and cannot be shown again.
The client sets CODEXHOST_CLIENT_TOKEN (or CODEXHOST_CLIENT_TOKEN_FILE) and then uses the same delegate, thread and harness commands, or the MCP endpoint, against the external client listener (127.0.0.1:4398 unless CODEXHOST_EXTERNAL_CLIENT_PORT says otherwise).
Names use lowercase letters, digits and hyphens; local-cli is reserved.
--scope read allows host info, project list, harness list, inspect and account list, thread read, file, wait, list and watches, group list, read and memory read, and events only. dispatch (default) also allows delegate start, thread send, answer, export, cancel, rename and watch, harness recycle, and group create, delete, post, reset, member add, member remove, member rebind, member reset and memory update; a read client gets FORBIDDEN for those.`,
  "client set": `codexhost client set <name> --scope read|dispatch
Change a client's scope. Takes effect on its next request; the token stays the same.`,
  events: `codexhost events [--after <id>] [--limit <n>] [--follow true|false]
For external clients: read the client's event log. Without --after, every retained event is returned, oldest first; keep the cursor to read only new ones. An event reports that a Thread the client watches stopped (outcome, Thread, Turn, Harness, deep link, references); it never carries Thread content, so read the Thread for results.
Without --follow, prints {events, cursor} once; pass cursor back as --after. With --follow true, prints one JSON line per event until interrupted.
Events are kept for 7 days (CODEXHOST_CLIENT_EVENT_RETENTION_DAYS). CURSOR_EXPIRED means older events were removed: reconcile with thread list --client <name>.
The listener also serves GET /v1/events as server-sent events (resume with Last-Event-ID) and POST /v1/events/poll for long-polling.`,
  "client list": `codexhost client list
List registered external clients with their registration time and scope. Tokens are never shown.`,
  "client remove": `codexhost client remove <name>
Revoke a client immediately. Its later requests are rejected with UNAUTHORIZED and its open event streams are closed. Threads it started remain.`,
  "harness list": `codexhost harness list [--host <hostId>] [--format json|compact|text]
List Harnesses available in the active Runtime, or on a paired remote-peer:<id> Host.`,
  "harness inspect": `codexhost harness inspect <harness> [--host <hostId>] [--cwd <path>] [--refresh true|false] [--format json|compact|text]
Read available Models, native defaults, Thinking options, and configuration capabilities.
Use the returned Model and Thinking IDs for explicit selections.
Pass Thinking IDs as one argument, e.g. --thinking='effort=high,thinking=true'. Use --thinking=--foo for leading dashes.
Copy the displayed ID into --model. Advertised tiers use ~fast for Fast or ~ultrafast for Ultrafast. In JSON, a Fast variant is listed under fastModel.id.`,
  "harness recycle": `codexhost harness recycle [<harness>] [--refresh-account] [--format json|compact|text]
Close the idle Sessions of one external Harness, or of all of them, now. Requires dispatch scope. Running, background, approval-pending, closing and subagent Sessions are kept and reported as skipped with the reason. Unclaimed prewarm drafts are discarded first, before idle Sessions. The idle-release switch and timeout are ignored; every safety guard still applies. An unknown Harness is rejected.
The official codex Harness is never recycled here: it is reported as skipped (unsupported). Use the existing official Account entry for it.
Each targeted Harness reports recycled once its scan ran, also when nothing was idle; the counts tell what happened. A Harness whose scan failed reports failed with the reason. JSON and compact keep the full Session lists; compact only reduces each refreshed Account entry to its Harness and a one-line account summary. Text instead gives the counts per Harness; a kept prewarm Session is reported under prewarms left, not counted again as skipped.
--refresh-account (or --refresh-account true) also probes the Account and quota of each targeted Harness after the recycle, stores the snapshot in the Host cache and tells Desktop and Web to re-read it. Only Harnesses whose Adapter supports a forced Account probe re-probe; the others answer from their native state. Text lists each refreshed Account as unavailable or with its email or label and plan.`,
  "harness account list": `codexhost harness account list [<harness>] [--refresh [true|false]] [--format json|compact|text]
Read the Account and quota snapshot of every external Harness that has native account telemetry, or of one Harness. Read-only: no Account is changed, switched or logged in. An unknown Harness is rejected. The official codex Account is not listed here; use the existing official Account entry.
By default a fresh Host cache answer is reused; a missing or stale one reads the native Account state again but never notifies anyone. --refresh (or --refresh true) bypasses the cache instead, stores the new snapshot and tells Desktop and Web to re-read it; --refresh false reads the cache. Only Harnesses whose Adapter supports a forced Account probe bypass their own cooldown; the others answer from their native state.
Compact keeps one reduced JSON object per Harness: harnessId, harnessName and a one-line account summary (unavailable, or the email or label and the plan). Text prints that summary as one line per Harness.`,
  "delegate start": `codexhost delegate start (--harness <id> | --role <slug> | --role <slug> --harness <id>) (--task <text> | --task-file <path|->) [--host <hostId>] [--task-name <name>] [--cwd <path>] [--worktree <branch>] [--base <ref>] [--model <id>] [--thinking <option-id>] [--parent-thread <thread>] [--request-id <id>] [--ref <uri>]... [--watch true|false] [--watch-timeout-ms <n>] [--format json|compact|text]
Create an independent child Thread, submit the task, and return immediately.
--host targets a paired remote-peer:<id> Host (requires explicit --cwd on the remote Host; --worktree/--base run on the remote Host; watching registers a watch on this Host notifying the local parent or external client).
--task and --task-file are mutually exclusive. --task-file reads UTF-8 from a file, or stdin for -; maximum 262144 bytes (256 KiB) before removing one final LF or CRLF. Other whitespace and special characters are preserved; empty/whitespace-only input is rejected. Terminal stdin is rejected: use a quoted heredoc (<<'EOF') or a pipe. --task is unchanged.
--task-name supplies a short subtask name (1-120 characters); otherwise the first task line is used.
The child title is the subtask name only, fixed at creation; parent titles are not appended. Existing Threads are not renamed.
Use a Model ID from harness inspect. Suffixes such as gpt-6.2-sol~fast and gpt-6.2-sol~ultrafast select advertised tiers; otherwise the suffix is literal.
Configuration precedence is explicit CLI flags > Role config (when using the Role's Harness) > configured delegation defaults > Harness native defaults. Passing --harness with a different Harness overrides the Role's Harness and drops the Role's Model and Thinking defaults while still injecting the Role's Markdown instructions on Turn 1 of the child Thread.
--cwd overrides the child workspace; a relative path resolves against the caller process cwd. Otherwise use the resolved parent Thread workspace, then the Host Runtime process cwd.
--worktree creates a new branch and workspace under a managed worktrees root (<root>/<repo>-<hash>/<sanitized-branch>), then uses it as the child cwd. Set CODEXHOST_WORKTREES_DIR or configure a custom directory in Resources settings to override the unified root; otherwise same-volume repos use <codexhost-data-dir>-worktrees (default ~/.codexhost-worktrees), while repos on another disk/volume prefer <volume-root>/.codexhost-worktrees (hidden on Windows), falling back to <repo-parent>/.codexhost-worktrees and then <codexhost-data-dir>-worktrees. The source is --cwd, or the caller process cwd when omitted (not the parent Thread workspace).
--base requires --worktree and defaults to that source checkout's HEAD commit, including detached HEAD. JSON and compact responses add worktree {path, branch, base}, where base is the resolved commit SHA. Existing branches/directories, merges, rebases, unmerged indexes, non-Git cwd, worktree container directories and unresolved bases are rejected. Uncommitted source changes are not copied.
No automatic merge or cleanup is performed; --request-id does not reuse an existing worktree or branch. If creation or the Runtime request fails after creating artifacts, the error reports any retained worktree/branch in details.worktree (worktreeRetained=true); a failed response can still mean the child started.
--parent-thread overrides caller inference. PARENT_THREAD_AMBIGUOUS requires an explicit parent.
Reuse --request-id for an idempotent retry. Identical recent parent/target/task/configuration requests are also deduplicated briefly.
In a managed session (Host Runtime credentials with a calling Thread), --watch defaults to true and automatically registers thread watch on the child notifying the resolved parent; pass --watch false to opt out (for example, before combining multiple children with thread watch-all). Outside a managed session (external CLI/scripts without a calling Thread), --watch defaults to false; pass --watch true to opt in. The response's watch field reports whether it was registered, and --watch-timeout-ms sets the timeout (default 1740000 ms / 29 min; requires watching to be enabled).
--ref records where the work came from, such as an issue URL; repeat it for several. Absolute URIs only, at most 16 per Thread; credentials in a URI are removed. A child inherits its parent Thread's references.
An external client that omits --parent-thread starts the work as itself (parent client:<name>) and must pass --cwd.
The response confirms cwd and parent. Use its Thread reference with thread read, wait, send, cancel, or watch.`,
  "thread send": `codexhost thread send <thread> (--message <text> | --message-file <path|->) [--host <hostId>] [--interrupt] [--steer true|false] [--mailbox true|false] [--watch true|false] [--watch-timeout-ms <n>] [--format json|compact|text]
Start a new Turn in a writable Thread and return after submission. Accepts thread://<id>?hostId=<encoded-host-id> or --host <remote-peer:id> for paired Peers.
A Desktop SSH link also works from a Codex or external Harness Thread when the Runtime confirms that the caller is running on the same SSH Host. Use a local Thread ID for --watch on that Host.
--message and --message-file are mutually exclusive. --message-file reads UTF-8 from a file, or stdin for -; maximum 262144 bytes (256 KiB) before removing one final LF or CRLF. Other whitespace and special characters are preserved; empty/whitespace-only input is rejected. Terminal stdin is rejected: use a quoted heredoc (<<'EOF') or a pipe. --message is unchanged.
Without --interrupt, --steer true or --mailbox true, THREAD_BUSY means the current Turn is still active, or queued Desktop/Web follow-ups go first; the message is not kept.
--mailbox true sends at once when the Thread is free and nothing else waits for it. Otherwise the message waits in the Thread's mailbox (kept across Host restarts, up to 6 hours; at most 50 pending messages and 256 KiB total UTF-8 text per recipient, returning MAILBOX_FULL when exceeded) and everything waiting, watch notifications included, is delivered as one Turn when the Thread is free and its queued follow-ups have run; the delivered Turn names each sender. The response has delivery=started or delivery=mailbox. With --watch true, a kept message reports watch state afterDelivery and is watched from its delivery, so a delivered Turn that ends at once is still notified. Not available with --host. thread watches lists waiting messages.
--interrupt cancels an active Turn and confirms it stopped before sending (30 s stop timeout); an idle Thread is sent normally. Cancellation failure/timeout sends nothing. It preserves existing watches, suppressing the temporary stop notification; it never retries or queues a failed send.
--steer true and --interrupt true are mutually exclusive, and --mailbox true cannot be combined with either; such requests are rejected before sending. --steer true and --interrupt may start ahead of queued follow-ups.
--steer true uses the same adjustment operation as Desktop: native steering where supported, otherwise stop and resend. An idle Thread starts a new Turn. Omitted or false keeps the busy rejection above.
Success confirms acceptance, not execution in the current Turn or task completion. Use read/wait to observe the result.
--watch true registers a watch only after sending succeeds, notifying the resolved caller (CODEXHOST_THREAD_ID, then CODEX_THREAD_ID; otherwise the external client itself). The response's watch field has the same shape as delegate start: watching/alreadyTerminal, or notRegistered with a reason, including a missing caller. --watch-timeout-ms requires --watch true and defaults to 1740000 (29 min).`,
  "thread cancel": `codexhost thread cancel <thread> [--host <hostId>] [--format json|compact|text]
Request cancellation of the active Turn while preserving the Thread and history. Accepts thread://<id>?hostId=<encoded-host-id> or --host <remote-peer:id> for paired Peers.
Accepted cancellation also removes all watches on that Thread; thread send --interrupt instead preserves them.
cancelled=true (compact: cancelRequested=true) means the cancellation request was accepted. Read or wait to confirm the terminal state. An idle Thread returns false.`,
  "thread rename": `codexhost thread rename [<thread>] --title <text> [--format json|compact|text]
Set the title of a writable local Thread (both official Codex and external Harnesses) and broadcast the update to connected Desktop and Web clients.
When <thread> is omitted inside a managed session, defaults to the calling Thread (CODEXHOST_THREAD_ID, or CODEX_THREAD_ID in native Codex). Outside a managed session, <thread> is required. Read-only subagent Threads and cross-host targets are rejected. Requires dispatch scope.`,
  "thread read": `codexhost thread read <thread> [--host <hostId>] [--view result|messages] [--from <n>] [--to <m>] [--format json|compact|text]
Read immediately without starting a Turn. Accepts thread://<id>?hostId=<encoded-host-id> or --host with a bare ID. The Runtime reads locally when the caller's execution Host matches the reference. Cross-host reads use the paired Peer channel (remote-peer:<id>) or an existing Desktop connection.
pendingQuestions lists the unanswered Questions, with interaction ID, Turn, kind, and native question data in request; an empty list means none. No watch is needed to read or answer them.
The default result view reports the latest Turn's status and result. Text result output shows Thread metadata, then --- and verbatim result text. Full JSON retains the complete snapshot. Tool calls/output, file activity, and reasoning are not included.
${MESSAGE_VIEW_HELP}`,
  "thread export": `codexhost thread export <thread> [--out <path>] [--format json|compact|text]
Rarely needed: debugging only. Exports the full Thread to a JSON file and returns its path.`,
  "thread wait": `codexhost thread wait <thread> [--host <hostId>] [--timeout-ms <n>] [--view result|messages] [--from <n>] [--to <m>] [--format json|compact|text]
Wait until the Thread is terminal, is waiting for an answer, or the timeout expires (default 30000 ms), then return the same snapshot as thread read plus timedOut. Accepts thread://<id>?hostId=<encoded-host-id> or --host <remote-peer:id> for paired Peers (polled from the caller Host).
A pending Question returns immediately with timedOut=false; an asynchronous Question may let the Turn keep working. timedOut=true is a running checkpoint: the child keeps running. The response already includes the result when available; another read is unnecessary unless more information is needed.
${MESSAGE_VIEW_HELP}`,
  "thread answer": `codexhost thread answer <thread> --interaction <id> --answers-file <file> [--host <hostId>] [--format json|compact|text]
Answer one pending Question request reported by thread read in pendingQuestions, and let the original Turn continue. Accepts thread://<id>?hostId=<encoded-host-id> or --host <remote-peer:id> for paired Peers.
Answer routine or technical Questions on the user's behalf whenever the task, context, or reasonable judgment is enough to proceed. Do not ask the user the same Question again; only when a Question genuinely requires the user's own decision or additional authorization should you leave it for them to answer directly in the Thread that asked it.
--interaction is the opaque interactionId reported by read. --answers-file contains the existing reply result for kind=requestUserInput, for example {"answers":{"decision":{"answers":["Continue"]}}}. For kind=requestUserInputAsync, each entry is one question: read request.title and request.options and submit {"answer":"Continue"}. Native async questions follow the client channel: answers steer the current active Turn, or start a Turn when idle; the original question need not belong to the current Turn.
Read pendingQuestions[].request for the original prompts and option labels. Reply interpretation, cancellation, and invalid-input behavior belong to the existing handler, just as for Desktop. Do not assume a rejected reply can be retried; read the Thread again.
QUESTION_NOT_PENDING means the interaction ID is unknown, already answered by the user or another caller, cancelled, expired, or from a finished Turn or retired Runtime.
The reply is submitted to the existing request handler, and the same Question closes in Desktop. The receipt means the answer was accepted, not that the delegated work succeeded: read or wait for the outcome.`,
  "thread watch-all": `codexhost thread watch-all <thread>... [--notify <lead>] [--host <hostId>] [--turn <thread>=<turnId>] [--request-id <id>] [--timeout-ms <n>] [--format json|compact|text]
Watch 1 to 64 fixed members for one aggregated notification. When fanning out parallel children from a managed session, start each child with delegate start --watch false and then register one thread watch-all <T1> <T2>... call. A settled registration returns the summary immediately. Otherwise the receiver gets one summary when all members complete, or immediately on the first exceptional outcome (failed, interrupted, needsInput, cancelled, notFound, or unreadable) or timeout. Repeat --turn to pin individual members. Reuse --request-id with the same receiver and members to retry.`,
  "thread unwatch-all": `codexhost thread unwatch-all <watchSetId> [--notify <lead>] [--format json|compact|text]
Revoke the authenticated receiver's watch set. inFlight means a summary is already being sent.`,
  "thread watch": `codexhost thread watch <thread> [--host <hostId>] [--notify <thread>] [--timeout-ms <n>] [--skip-question <interactionId>]... [--format json|compact|text]
Ask the Host to notify one local Thread or local external client, once, when the watched Thread stops or waits for an answer. Returns immediately; no waiting or polling by the caller is needed, and the caller may end its Turn. Accepts thread://<id>?hostId=<encoded-host-id> or --host <remote-peer:id> for paired Peers (Desktop SSH hosts are not supported).
--notify defaults to the calling Thread when it is identified (CODEXHOST_THREAD_ID, or CODEX_THREAD_ID in native Codex); for an external client it defaults to the client, and the notification becomes an event in its log (see codexhost events). Otherwise it is required. --notify must target a local Thread or local client. delegate start reports the caller as its parent.
The notification starts a new Turn in the notified Thread with the watched Thread's link (including ?hostId=<encoded> for remote Peers) and outcome: completed, failed, interrupted, needsInput, timedOut, unreadable, or notFound. It reports execution state only and asks the notified agent to read each Thread's result before continuing.
Link labels use the observed title (Thread id if unavailable); a suffix after " · " is limited to 20 characters plus an ellipsis without renaming the Thread.
--timeout-ms defaults to 1740000 (29 min). timedOut means the Thread had not reached a terminal state, which also covers a Harness that stopped without reporting it; watch again to keep waiting. unreadable means reads failed for 60 s (90 s for remote Peers), so the state is unknown.
state=watching means registered. state=alreadyTerminal means the Thread was not running. state=alreadyNeedsInput means there is a pending Question outside the skip list. Neither immediate response registers a watch. alreadyNeedsInput includes pendingQuestions.
Repeat --skip-question <interactionId> for each known Question the user can answer in that Thread. A new watch registers only if every pending Question is skipped. It skips those IDs during observation and still reports the next unskipped Question, terminal state, or timeout.
When a registration reuses an active watch for the same Thread pair, the Host combines the existing and requested skip lists and returns the effective skipQuestions when non-empty. alreadyNeedsInput keeps any existing watch that skips every pending Question.
A busy notified Thread is notified after its Turn ends (retried for up to 6 hours); notifications due together arrive as one message. THREAD_BUSY is never treated as delivered.
A watch is one-shot. thread unwatch removes watches without stopping the watched Thread; an accepted thread cancel removes all watches on the watched Thread. Watching the same pair again while it is still watched returns that watch; once it has stopped, a new watch covers the next stop and any pending notification is still delivered. Watches are stored and resume after a Host Runtime restart; a notification whose delivery was in progress when the Runtime stopped is sent again, so a restart may repeat one. A local Turn that was running when the Runtime restarted is reported as interrupted, because the restart ended its Harness process; remote Peer watches report the remote Thread's actual state after a local restart.`,
  "thread unwatch": `codexhost thread unwatch --notify <thread> [<thread>] [--format json|compact|text]
Remove the watches that would notify the --notify Thread, so it is not woken, for example when a successor takes over its work. The watched Threads keep running. With a positional Thread, only the watch on that Thread is removed.
--notify is required and never defaults to the caller. Watching, pendingDelivery and undeliverable watches are removed.
Mailbox messages sent to the --notify Thread are kept. A mailbox message it sent with --watch true is still delivered, even one already being sent; only the watch registered after delivery is removed (state afterDelivery).
removed lists each removed watch with its state. inFlight lists notifications already being sent; they cannot be withdrawn.
To hand watched work to another Thread, run thread unwatch --notify <old>, then thread watch <thread> --notify <new> for each Thread taken over and check each watch response: read and handle alreadyTerminal results, and answer alreadyNeedsInput questions (neither registers a watch).`,
  "thread watches": `codexhost thread watches [--format json|compact|text]
List watches that have not been delivered: watching, pendingDelivery (waiting for the notified Thread), or undeliverable (with the reason). Delivered watches are removed.
Entries include taskName when known, threadStatus when readable, and watchedForMs since registration (including downtime). Text prints one watch per line.`,
  "thread list": `codexhost thread list [--host <hostId>] [--cwd <path> | --cwd-prefix <dir>] [--parent <thread> | --client <name>] [--ref <uri>] [--limit <n>] [--cursor <cursor>] [--sort created-asc|created-desc|updated-asc|updated-desc|recency-asc|recency-desc] [--format json|compact|text]
Find existing Threads by workspace, or use --parent to list a Thread's delegated children. Pass --host <remote-peer:id> to list Threads on a paired Peer Host.
--cwd-prefix lists Threads whose workspace is the directory or below it, so every worktree under a project (on POSIX, / lists all workspaces; on Windows, a drive root such as C:\\ lists that drive). It cannot be combined with --cwd, --parent, --client, --ref or --host. All workspaces are read and filtered, so a page may hold fewer rows than --limit; continue with nextCursor until it is null.
Workspace rows (without --parent, --client or --ref) include parentThreadId when known locally or reported on the row, and the current model and thinking. Running rows also include turnCount (Turns so far, including the running one) and turnStartedAt (when the running Turn started) when Turn details are available locally or from native Codex; other rows, local external rows missing a stored record, and shared External Threads owned by another Host omit both.
Workspace listing defaults to the caller process cwd. Default limit 25 (maximum 100), sorted created-desc.
--parent uses Delegation relationships. --client lists what an external client started without a parent Thread. --ref lists Threads carrying that reference, newest first, across workspaces. An external client lists all workspaces unless --cwd is given. A null nextCursor ends the list.
Compact output keeps task links, Harness, status, title, workspace, parent, model, thinking, turnCount and turnStartedAt.`,
} as const;

export type DelegationCliCommand = keyof typeof COMMAND_HELP;

const COMMON_HELP = `Thread references accept a bare ID or codex://threads/<id>.
Options accept --name <value> or --name=<value>. --task, --task-name, --message, --content, --note, --name, --title, --description, and --memory take the next argument verbatim, even when it is empty or starts with --.
--format json is the compatible full JSON output (default); --format compact returns concise JSON using task links instead of internal IDs.
--format text returns readable key/value lines with unescaped Thread bodies and at least the compact fields. It is not supported by client or events commands; unsupported commands return an explicit error. Errors remain JSON on stderr in every format.
Success is written to stdout; errors {"error":{"code":"...","message":"...","details":{...}}} go to stderr with exit code 1. Exit code 0 means the command succeeded, not that the delegated task succeeded.
read/wait are non-consuming. Native Codex callers need local Runtime access; RUNTIME_UNREACHABLE requires the Host-provided environment and a sandbox that permits that connection.
Native Codex shell commands also need the Host-provided CODEXHOST_* environment variables. If shell_environment_policy filters them, prefer inherit = "all" with ignore_default_excludes = true and a narrow include_only containing "CODEXHOST_RUNTIME_ENDPOINT" and "CODEXHOST_RUNTIME_TOKEN" plus the variables required by the platform and invoked tools. Avoid unconstrained inherit = "all", which forwards unrelated ambient variables.`;

const COMMAND_TAIL = `Thread references accept a bare ID or codex://threads/<id>.
Options accept --name <value> or --name=<value>. --task, --task-name, --message, --content, --note, --name, --title, --description, and --memory take the next argument verbatim, even when it is empty or starts with --.
Output formats, errors and environment requirements: codexhost delegate --help.`;

export const DELEGATION_HELP = `usage:
  codexhost host list
  codexhost host info
  codexhost project list
  codexhost thread file <thread> --path <file>
  codexhost harness list
  codexhost harness inspect <harness>
  codexhost harness recycle [<harness>]
  codexhost harness account list [<harness>]
  codexhost delegate start (--harness <id> | --role <slug>) (--task <text> | --task-file <path|->)
  codexhost thread send <thread> (--message <text> | --message-file <path|->) [--interrupt] [--steer true|false] [--mailbox true] [--watch true]
  codexhost thread cancel <thread>
  codexhost thread rename [<thread>] --title <text>
  codexhost thread read <thread>
  codexhost thread export <thread> (rarely needed)
  codexhost thread wait <thread>
  codexhost thread answer <thread> --interaction <id> --answers-file <file>
  codexhost thread watch <thread>
  codexhost thread unwatch --notify <thread> [<thread>]
  codexhost thread watch-all <thread>... [--notify <lead>]
  codexhost thread unwatch-all <watchSetId> [--notify <lead>]
  codexhost thread watches
  codexhost thread list
  codexhost group list [--thread <threadId>]
  codexhost group create [--name <title>] [--cwd <path>] (--member <spec> | --member-json <json> | --thread <threadId>)...
  codexhost group delete <roomId> [--archive-threads]
  codexhost group read <roomId>
  codexhost group post <roomId> [--notice] (--message <text> | --message-file <path|->)
  codexhost group member add <roomId> (--member <spec> | --member-json <json> | --thread <threadId>)
  codexhost group member remove <roomId> --member <@handle|@name|memberId>
  codexhost group member rebind <roomId> --member <@handle|memberId> --thread <threadId>
  codexhost group member reset <roomId> --member <@handle|memberId>
  codexhost group reset <roomId>
  codexhost group memory read <roomId>
  codexhost group decision <roomId> [route|ask|answer]
  codexhost group memory update <roomId> (--content <text> | --content-file <path|-> | --clear) [--expected-version <n>]
  codexhost schedule list|get|runs|create|update|pause|resume|delete|run|reset-binding ...
  codexhost browser tabs|open|snapshot|run|dialog|console|network|screenshot|run-code|close|status ...
  codexhost ui decide|render ...
  codexhost role list [--format text|json|compact]
  codexhost role check [<slug-or-file>] [--format text|json|compact]
  codexhost client add|list|set|remove
  codexhost events

Use <command> --help for its options. Use harness list to discover targets.
Outside a codexhost session, the CLI reads private cli-credentials.json from the local data directory automatically. The Host and its external listener must be running. No client add or token environment variable is needed; these calls share the local-cli identity. Explicit client credentials override discovery.
${COMMON_HELP}
`;

function hasHelpOption(arguments_: readonly string[]): boolean {
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--help" || argument === "-h") return true;
    if (argument && consumesNextArgument(argument, arguments_[index + 1])) index += 1;
  }
  return false;
}

export function delegationCliHelp(arguments_: readonly string[]): string | undefined {
  const [group, command, subcommand, ...afterSubcommand] = arguments_;
  const rest = subcommand === undefined ? [] : [subcommand, ...afterSubcommand];
  if (!group || group === "--help" || group === "-h") return DELEGATION_HELP;
  if (group === "browser") return sidebarBrowserCliHelp(command, rest);
  if (group === "artifact") {
    return artifactCliHelp(command !== undefined ? [command, ...rest] : []);
  }
  if (group === "events" && hasHelpOption([command ?? "", ...rest]))
    return `${COMMAND_HELP.events}\n\n${COMMAND_TAIL}\n`;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    if (group === "delegate") return DELEGATION_HELP;
    if (group === "role") {
      return `${COMMAND_HELP["role list"]}\n\n${COMMAND_HELP["role check"]}\n\n${roleFormatReferenceHelp()}\n`;
    }
    if (
      group === "host" ||
      group === "project" ||
      group === "harness" ||
      group === "thread" ||
      group === "group" ||
      group === "schedule" ||
      group === "client"
    ) {
      const usages = Object.entries(COMMAND_HELP)
        .filter(([name]) => name.startsWith(`${group} `))
        .map(([, help]) => help.split("\n")[0]);
      return `${usages.join("\n")}\n\n${COMMAND_TAIL}\n`;
    }
  }
  if (
    group === "group" &&
    (command === "member" || command === "memory") &&
    (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help")
  ) {
    const usages = Object.entries(COMMAND_HELP)
      .filter(([name]) => name.startsWith(`group ${command} `))
      .map(([, help]) => help.split("\n")[0]);
    return `${usages.join("\n")}\n\n${COMMAND_TAIL}\n`;
  }
  if (
    group === "harness" &&
    command === "account" &&
    (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help")
  ) {
    const usages = Object.entries(COMMAND_HELP)
      .filter(([name]) => name.startsWith("harness account "))
      .map(([, help]) => help.split("\n")[0]);
    return `${usages.join("\n")}\n\n${COMMAND_TAIL}\n`;
  }
  if (subcommand && hasHelpOption(afterSubcommand)) {
    const nestedName = `${group} ${command} ${subcommand}`;
    if (Object.hasOwn(COMMAND_HELP, nestedName)) {
      return `${COMMAND_HELP[nestedName as DelegationCliCommand]}\n\n${COMMAND_TAIL}\n`;
    }
  }
  if (hasHelpOption(rest)) {
    const name = `${group} ${command}`;
    if (Object.hasOwn(COMMAND_HELP, name)) {
      if (group === "role") {
        return `${COMMAND_HELP[name as DelegationCliCommand]}\n\n${roleFormatReferenceHelp()}\n`;
      }
      return `${COMMAND_HELP[name as DelegationCliCommand]}\n\n${COMMAND_TAIL}\n`;
    }
  }
  return undefined;
}
