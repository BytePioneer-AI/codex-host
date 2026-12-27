import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HarnessSampleRequest } from "@codexhost/harness-adapter";

import {
  AntigravityTransportError,
  type AntigravityAcpConfigOption,
  type AntigravityAcpTransportLike,
  type AntigravityAcpTransportOptions,
} from "./acp-types.js";
import { detectAntigravityEnvOverrides } from "./antigravity-auth-storage.js";
import { nativeBrainDirPath } from "./fork.js";
import { nativeConversationDbPath } from "./native-turn-boundaries.js";
import { codexhostDataDirectory } from "./prompt-windows.js";
import { antigravityHome } from "./usage-statistics.js";

const SAMPLE_AGENT = "codexhost-sample";
const VALID_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u;
const SAMPLE_FOLDER = /^codexhost-agy-sample-\w+$/u;
/** Longer than a sample can run: the Host gives up after 60 s, and each step of the clean-up has a limit. */
const ABANDONED_AFTER_MS = 10 * 60_000;
/** First agy with `agy conversations clean`. Older ones would keep every sample in the user's list. */
const MIN_SAMPLE_VERSION = [1, 5, 19] as const;

export interface AntigravitySampleInput {
  readonly request: HarnessSampleRequest;
  /** Version of agy that runs the Session. */
  readonly version: string | undefined;
  /** Account that the Session's process started with. */
  readonly account: string | undefined;
  /** Account that a new process would use now. */
  readonly liveAccount: (() => Promise<string | undefined>) | undefined;
  /** ACP value of the Session's current Model. */
  readonly model: string | undefined;
  readonly environment: NodeJS.ProcessEnv;
  createTransport(
    options: Required<Pick<AntigravityAcpTransportOptions, "cwd" | "agent" | "logFile">>,
  ): AntigravityAcpTransportLike;
  runCli(args: readonly string[], signal?: AbortSignal): Promise<unknown>;
}

/** Without the default components, agy sends neither its own prompt nor any tool. */
function agentDefinition(instructions: string): string {
  return `---
name: ${SAMPLE_AGENT}
description: Answers one CodexHost request without tools.
mainAgent: true
subagent: false
hidden: true
inheritMcp: false
excludeDefaultComponents: true
tools: []
---

# System prompt

${instructions}
`;
}

function canDeleteConversations(version: string | undefined): boolean {
  const parts = /^(\d+)\.(\d+)\.(\d+)/u
    .exec(version ?? "")
    ?.slice(1)
    .map(Number);
  if (!parts) return false;
  const different = MIN_SAMPLE_VERSION.findIndex((minimum, index) => parts[index] !== minimum);
  return different === -1 || (parts[different] ?? 0) > (MIN_SAMPLE_VERSION[different] ?? 0);
}

async function select(
  transport: AntigravityAcpTransportLike,
  options: readonly AntigravityAcpConfigOption[],
  id: string,
  value: string | undefined,
): Promise<readonly AntigravityAcpConfigOption[]> {
  const option = options.find((entry) => entry.category === id || entry.id === id);
  const offered = option?.options.some((choice) => choice.value === value);
  if (!option || !value || !offered || option.currentValue === value) return options;
  return transport.setConfigOption(option.id, value);
}

/**
 * Asks one question in a conversation of its own and deletes that conversation afterwards. A native
 * fork would see the whole Session but misses its prompt cache, so its cost grows with the history.
 */
export async function sampleAntigravity(input: AntigravitySampleInput): Promise<string> {
  const { instructions, input: text, signal } = input.request;
  if (!canDeleteConversations(input.version))
    throw new AntigravityTransportError(
      "unsupported",
      `Antigravity samples require agy >= ${MIN_SAMPLE_VERSION.join(".")}`,
    );
  await discardAbandonedSamples(input);
  await confirmAccount(input);
  const cwd = await mkdtemp(path.join(os.tmpdir(), "codexhost-agy-sample-"));
  const transport = input.createTransport({
    cwd,
    agent: SAMPLE_AGENT,
    logFile: path.join(cwd, "agy.log"),
  });
  const stop = (): void => void transport.close().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  let conversationId: string | undefined;
  let answer = "";
  try {
    signal.throwIfAborted();
    const agents = path.join(cwd, ".agents", "agents");
    await mkdir(agents, { recursive: true });
    await writeFile(path.join(agents, `${SAMPLE_AGENT}.md`), agentDefinition(instructions));
    await transport.initialize();
    const { opened } = await transport.openSession({ kind: "create", cwd });
    if (!VALID_ID.test(opened.sessionId))
      throw new AntigravityTransportError("protocolError", "Antigravity returned an invalid ID");
    // From the first prompt on, agy keeps the conversation until it is told to delete it.
    await writeFile(path.join(pendingDirectory(input), opened.sessionId), path.basename(cwd));
    conversationId = opened.sessionId;
    const options = await select(transport, opened.configOptions ?? [], "model", input.model);
    await select(transport, options, "thought_level", "low");
    await confirmAccount(input);
    await transport.prompt([{ type: "text", text }], {
      onEvent: (event) => {
        if (event.type === "agent.text") answer += event.text;
        // This Agent has no tools, so a call means agy runs another one.
        if (event.type === "tool.call") stop();
      },
      onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      onElicitation: async () => ({ action: "cancel" }),
    });
  } finally {
    signal.removeEventListener("abort", stop);
    await transport.close().catch(() => undefined);
    // Leftovers are no reason to lose the answer.
    await discardSample(conversationId, path.basename(cwd), input).catch(() => undefined);
  }
  signal.throwIfAborted();
  return answer;
}

/** `agy acp` reads the Keyring when it starts, so a sample could send the conversation on another account. */
async function confirmAccount({
  request,
  account,
  liveAccount,
  environment,
}: AntigravitySampleInput): Promise<void> {
  // These credentials are the same for every process.
  if (detectAntigravityEnvOverrides(environment).length > 0) return;
  const live = await unlessAborted(async () => liveAccount?.(), request.signal);
  if (!live || live !== account)
    throw new AntigravityTransportError(
      "unavailable",
      "The signed-in Antigravity account is unknown or not that of this Session",
    );
}

/** Stops waiting when the sample is cancelled, because closing the Session waits for the sample. */
async function unlessAborted<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let stop = (): void => undefined;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason as Error);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([work(), aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/**
 * One file per sampling conversation, named after it and holding its folder, until both are deleted.
 * Each home has its own agy store, and only a Host that uses it can tell whether a deletion worked.
 */
function pendingDirectory({ environment }: AntigravitySampleInput): string {
  const home = createHash("sha256").update(path.resolve(antigravityHome(environment)));
  return path.join(
    codexhostDataDirectory(environment),
    "antigravity-samples",
    home.digest("hex").slice(0, 16),
  );
}

/** Finishes the clean-up of earlier samples. While that fails, no further conversation is created. */
async function discardAbandonedSamples(input: AntigravitySampleInput): Promise<void> {
  const { signal } = input.request;
  const pending = pendingDirectory(input);
  await mkdir(pending, { recursive: true });
  for (const id of await readdir(pending)) {
    signal.throwIfAborted();
    if (!VALID_ID.test(id)) continue;
    const { mtimeMs } = await stat(path.join(pending, id));
    if (Date.now() - mtimeMs > ABANDONED_AFTER_MS)
      await discardSample(id, await readFile(path.join(pending, id), "utf8"), input, signal);
  }
}

async function discardSample(
  id: string | undefined,
  folder: string,
  input: AntigravitySampleInput,
  signal?: AbortSignal,
): Promise<void> {
  const record = id && path.join(pendingDirectory(input), id);
  try {
    if (id) await deleteConversation(id, input, signal);
    if (SAMPLE_FOLDER.test(folder))
      await rm(path.join(os.tmpdir(), folder), { recursive: true, force: true, maxRetries: 3 });
    if (record) await rm(record, { force: true });
  } catch (error) {
    // No longer in use: the next sample may retry at once.
    if (record) await utimes(record, 0, 0).catch(() => undefined);
    throw error;
  }
}

async function deleteConversation(
  id: string,
  input: AntigravitySampleInput,
  signal: AbortSignal | undefined,
): Promise<void> {
  const home = antigravityHome(input.environment);
  let failure: unknown = new Error("Antigravity kept a sampling conversation");
  await input.runCli(["conversations", "clean", "--yes", id], signal).catch((error: unknown) => {
    failure = error;
  });
  // agy also fails for a conversation that it never saved, such as that of a cancelled sample.
  if (existsSync(nativeConversationDbPath(id, home))) throw failure;
  // The command leaves the transcript folder of a deleted conversation behind.
  await rm(nativeBrainDirPath(id, home), { recursive: true, force: true });
}
