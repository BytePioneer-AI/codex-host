import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SKILL_VERSION = 21;
export const DELEGATION_SKILL_NAME = "codexhost-delegation";
const SKILL_RELATIVE_PATH = path.join("skills", DELEGATION_SKILL_NAME, "SKILL.md");
const PREVIOUS_MANAGED_DIGESTS: readonly string[] = [
  "9d2f491850fb0b4084a31ba9b5e4a550b5e833747af322090d8ed0ff80b88c30",
  "2bb0aebb9b06febbc6c0c0bcdb0b32506c7cdbf8dc3b734cc6b2a86621270e4e",
  "aff258622dc8ff321f32b15620d081e578cb9c9ed1134d6a57f35ca8e7762c0a",
  "ba509f57e5448e796b3dfdd5031dcb08672eded50b61c0a54de84cfa02c49dd3",
  "d3ddf6db9bc5c5df825479c885bbbf0ca08da66f7057a12e02e1fdf57525149e",
  "15eb63519ff867e1536c97188a0c43738d7a49d38d4d6adeb7a1036726e7246d",
  // v4, shipped in v0.4.0-v0.6.0.
  "fa7944cd1e72ffbaf932fca2074bdb78aad4670d8990b6711220dd83c39509a0",
  "b9c1cce41d2556e73a6514aa55618d7d3f2f9ef935f5ae50b0da5a04941514b4",
  // v8, which ran a bare `codexhost` from PATH.
  "ca06be59f0d47c9a54d05ed2d9588c9c737306cc155cb4dff3fe2a2a61891dde",
  // v9, before the child-session name guidance.
  "b72a059e139bd5b93b95f7ac02ab80f428d5a721cc67b004210d5263e75baed7",
  // v10.
  "242a07e7521949e5d651102f6b353c48e7575a679e3403c5c5db295abad9896b",
  // v11, before the worktree note.
  "e762e3dea2633656dec27ea568b95f005e7f5c13a21b029dd149813f49c1330c",
  // v12, before the thread export note.
  "1c238d035647b40f6f6db17409e31e1723fbe57c5aa1aaf35487686aecb65b6f",
  // v13, before the content split with CLI help.
  "fc3d2a7d88de1da2e57853faa086661defdaf92c054d6f0c01953d10aee5f351",
  // Earlier fork-managed question templates.
  "fb3b555c90030b7c9e506ba0eb7e4a584efc1e7b369c552bf1d93daaffa9a310",
  "a6e753ed092239429ebc0dcba8090fb9425fa65292b7810ba990c13a531816a6",
  // v14, before the delegated question workflow.
  "75eb0ea22c8e3ce875a62133c10d62fedacf381e25202d01688210dd951324c1",
  // Fork v13, before the content split with CLI help.
  "41c2672e34b7a52dee9111f8284a4261b4dbcd42908262dcc814b323bb278e59",
  // v15, before the CodexHost-specific trigger scope.
  "1ff56f80948aae392c908ae87e7c3763d329c60fd305c4b1f1a29cf32b8f93a3",
  // v16, before default watch on managed delegate start and thread watch-all guidance.
  "112f34807620f49b327f32d34345c100f9bea5515602acdc71592f7021c0ebf4",
  // v17, before the pending-question relay guidance.
  "34b5b56407818aa394d91fc3362c2e28a88bdb16242e43bf612dced6872e8c72",
  // v18, before the schedule CLI guidance.
  "4d975a4b3867966dcfb6a3994f4865287100839dcbfd7a1c2c085ce6df4b246f",
  // v18, before group create / member add|remove / delete CLI guidance.
  "bfc3b04a3c2565b544b47b68621b0e5cbd44e232f67d0a07669adc264cd0639e",
  // v19, before combining schedule CLI guidance with group create CLI guidance.
  "abd89de252afffd71efff7fc370fb607dccf2ea8c3e0fc5e9471abdb98d0240e",
  // v20, before group ack CLI guidance.
  "ca43be954205607d1af229e9e2c30bc5705e9f60433533ee00e4e4738824a63c",
];

export const CODEXHOST_DELEGATION_SKILL = `---
name: codexhost-delegation
version: ${SKILL_VERSION}
description: >
  Use in a CodexHost-managed session, or when the user explicitly requests
  delegation or Thread operations through the codexhost CLI bridge. Delegate
  tasks to other coding agents (including @agent), or view a CodexHost Thread's
  content, progress, or results, send follow-up messages, answer questions,
  wait, or cancel a task. Not for recapping the current conversation,
  discussing or configuring agents, or role-playing.
---

# Execute the task

Run the CLI through the executable in CODEXHOST_CLI_PATH, using the form for
your shell:

- POSIX: \`"$CODEXHOST_CLI_PATH" delegate --help\`
- PowerShell: \`& $env:CODEXHOST_CLI_PATH delegate --help\`
- cmd: \`"%CODEXHOST_CLI_PATH%" delegate --help\`

If CODEXHOST_CLI_PATH is unset, try \`codexhost\`; if that also fails, tell the
user to add CODEXHOST_CLI_PATH to shell_environment_policy.include_only.
Commands shown by help and in \`next\` begin with \`codexhost\`; run them the
same way.

The help is the authoritative source for commands and behavior. Read the
command index first when the target is unknown, then the specific command's help
before using its options. Prefer compact output when supported, and use its task
links directly for subsequent commands.

When users want delegation in another app, suggest the external CLI, HTTP or MCP.
The running Host saves private local credentials in ~/.codexhost/cli-credentials.json
(or the configured data directory); same-user CLI calls read them automatically.
HTTP/MCP clients can use that token in Authorization: Bearer <token>.
For a separate client identity, run \`codexhost client add <name>\` and store the
returned token privately. Host-started sessions keep their injected credentials.

Use the Harness native defaults unless a Model or Thinking selection is needed.

For a new delegation, create an independent child session and submit the
requested task. Give it a short task name that tells it apart from sibling
tasks. When the change is large, or parallel tasks may touch the same files, an
isolated git worktree for the child is an option. For an existing external
session, resolve the target from the user-provided session link, identifier, or
context and operate on that Thread directly; it need not have been created by
the current assistant. If the target is ambiguous, ask the user to identify it.
Keep requests to view or summarize a session read-only.

In a CodexHost-managed session, \`codexhost delegate start\` already enables
thread watch by default (no need to pass \`--watch true\`). Check the returned
\`watch.state\` before ending your turn: only end your turn and wait for a
completion notification when \`watch.state\` is \`watching\`; handle the result
immediately on \`alreadyTerminal\` or \`alreadyNeedsInput\`; and if \`watch.state\`
is \`notRegistered\` (for example, when watch registration fails or the Runtime
does not support watches), fall back to a bounded \`thread wait\` or read the
child Thread status instead of waiting indefinitely. When dispatching
multiple parallel subtasks and you want a single aggregated wake-up after all
of them finish, pass \`--watch false\` on each \`delegate start\` and then run one
\`codexhost thread watch-all <T1> <T2>...\` with the child Thread IDs (any
failure, pending input, or cancellation still wakes you immediately).

Then choose the next action from the user's request: send a follow-up, cancel,
read now, answer a pending question, wait for a bounded period, check later, or
watch it so the Host notifies this Thread once when it stops or needs input.
You can also leave it running. A watch notification
reports execution state only; read the Thread before judging or reporting its
work. Only when debugging needs the full Thread, export it to a file.

For a pending question, read the Thread. Handle routine or technical questions
yourself with the answer command whenever the task, context, or reasonable
judgment is enough to proceed; follow the answer command's help.
After answering, read or watch again; submission does not prove completion.
Only questions genuinely requiring the user's own decision or
additional authorization belong to the user: since the user can already see
and answer a child's pending Question in that Thread,
do not ask the user the same Question again with your own question tool.
Tell the user briefly that it is waiting in that Thread, then watch it again
past that Question as the notification or the watch help shows, so you learn
when it continues.

Report the result returned by read or a completed wait, together with the target
agent, status, and a labeled task link. Keep internal tracking IDs in tool calls.

For multi-agent Group Chats (shared room context and @mentions, as distinct from
independent \`delegate start\` child Threads), use \`codexhost group create\` with
\`--name\`, \`--cwd\`, and repeated \`--member\` specs (Role slug, Harness ID, or
existing Thread) instead of automating the desktop UI, then \`group member
add|remove\`, \`group post\`, \`group read\`, \`group ack\`, and \`group delete --archive-threads\` to
manage or clean up the room. Run \`codexhost group --help\` and
\`codexhost group create --help\` for exact options and syntax.

For scheduled reminders or recurring tasks, use \`codexhost schedule --help\`.
In a direct 1:1 session, \`codexhost schedule create\` binds to the current Thread
by default; pass \`--target new --session-mode reuse|per-run\` when creating a
dedicated or per-run Thread. In a Group Chat member session, always pass
\`--target group --room <roomId>\` (with optional \`--to @handle\` or \`--to @all\`)
instead of omitting \`--target\`. Use \`--in <duration>\` for relative one-shot
reminders and \`--replace\` to update an existing schedule with the same name and
target. Scheduled runs cannot create or mutate schedules.
`;

const CURRENT_DIGEST = createHash("sha256").update(CODEXHOST_DELEGATION_SKILL).digest("hex");

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function managedVersion(value: string): number | null {
  const match = /^version:\s*(\d+)\s*$/mu.exec(value);
  return match ? Number(match[1]) : null;
}

async function readOptional(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function atomicWrite(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = path.join(path.dirname(filePath), `.SKILL.md.${randomUUID()}.tmp`);
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporaryPath, filePath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

export type DelegationSkillInstallStatus = "installed" | "updated" | "current" | "conflict";

export interface DelegationSkillInstallResult {
  path: string;
  status: DelegationSkillInstallStatus;
  version: number | null;
  digest: string | null;
}

function delegationSkillHomeDirectory(input: {
  homeDirectory?: string;
  environment?: NodeJS.ProcessEnv;
}): string {
  if (input.homeDirectory) return input.homeDirectory;
  const environment = input.environment;
  if (environment) {
    const configured =
      process.platform === "win32" ? environment.USERPROFILE || environment.HOME : environment.HOME;
    if (configured) return configured;
  }
  return os.homedir();
}

export async function installDelegationSkills(
  input: {
    homeDirectory?: string;
    environment?: NodeJS.ProcessEnv;
    previousManagedDigests?: readonly string[];
  } = {},
): Promise<DelegationSkillInstallResult[]> {
  const home = delegationSkillHomeDirectory(input);
  const destinations = [
    path.join(home, ".agents", SKILL_RELATIVE_PATH),
    path.join(home, ".claude", SKILL_RELATIVE_PATH),
  ];
  const knownDigests = new Set([
    CURRENT_DIGEST,
    ...PREVIOUS_MANAGED_DIGESTS,
    ...(input.previousManagedDigests ?? []),
  ]);
  const results: DelegationSkillInstallResult[] = [];
  for (const destination of destinations) {
    const current = await readOptional(destination);
    if (current === CODEXHOST_DELEGATION_SKILL) {
      results.push({
        path: destination,
        status: "current",
        version: SKILL_VERSION,
        digest: CURRENT_DIGEST,
      });
      continue;
    }
    if (current !== null) {
      const currentDigest = digest(current);
      const version = managedVersion(current);
      if (!knownDigests.has(currentDigest)) {
        results.push({ path: destination, status: "conflict", version, digest: currentDigest });
        continue;
      }
      await atomicWrite(destination, CODEXHOST_DELEGATION_SKILL);
      results.push({
        path: destination,
        status: "updated",
        version: SKILL_VERSION,
        digest: CURRENT_DIGEST,
      });
      continue;
    }
    await atomicWrite(destination, CODEXHOST_DELEGATION_SKILL);
    results.push({
      path: destination,
      status: "installed",
      version: SKILL_VERSION,
      digest: CURRENT_DIGEST,
    });
  }
  for (const result of results) {
    if (result.status === "conflict") continue;
    const source = await readFile(result.path, "utf8");
    const metadata = await stat(result.path);
    if (!metadata.isFile() || source !== CODEXHOST_DELEGATION_SKILL) {
      throw new Error(`Delegation Skill verification failed: ${result.path}`);
    }
  }
  const managed = results.filter((result) => result.status !== "conflict");
  if (managed.some((result) => result.digest !== CURRENT_DIGEST)) {
    throw new Error("Delegation Skill copies are inconsistent");
  }
  if (results.every((result) => result.status !== "conflict")) {
    const copies = await Promise.all(results.map((result) => readFile(result.path, "utf8")));
    if (copies.some((copy) => copy !== copies[0])) {
      throw new Error("Delegation Skill copies are inconsistent");
    }
  }
  return results;
}

/**
 * Path of the Codex-visible (`~/.agents`) Skill copy, only while it still holds
 * the managed content. A user-managed conflicting copy is never referenced.
 */
export async function managedDelegationSkillReference(
  input: { homeDirectory?: string; environment?: NodeJS.ProcessEnv } = {},
): Promise<{ name: string; path: string } | null> {
  const filePath = path.join(delegationSkillHomeDirectory(input), ".agents", SKILL_RELATIVE_PATH);
  try {
    return (await readOptional(filePath)) === CODEXHOST_DELEGATION_SKILL
      ? { name: DELEGATION_SKILL_NAME, path: filePath }
      : null;
  } catch {
    return null;
  }
}
