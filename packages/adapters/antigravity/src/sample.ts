import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessSampleRequest } from "@codexhost/harness-adapter";

import { AntigravityAcpTransport } from "./acp-transport.js";
import {
  AntigravityTransportError,
  type AntigravityAcpConfigOption,
  type AntigravityAcpTransportLike,
  type AntigravityAcpTransportOptions,
} from "./acp-types.js";
import { detectAntigravityEnvOverrides } from "./antigravity-auth-storage.js";
import { resolveAntigravityExecutable, runCli as runAntigravityCli } from "./command.js";
import { ANTIGRAVITY_CLI_APP_DATA_DIR } from "./native-app-data.js";
import { nativeBrainDirPath } from "./fork.js";
import { nativeConversationDbPath } from "./native-turn-boundaries.js";
import { codexhostDataDirectory } from "./prompt-windows.js";
import { antigravityHome } from "./usage-statistics.js";

const SAMPLE_AGENT = "codexhost-sample";
const VALID_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u;
const SAMPLE_FOLDER = /^codexhost-agy-sample-\w+$/u;
/** Longer than a sample can run: the Host gives up after 60 s, and each step of the clean-up has a limit. */
const ABANDONED_AFTER_MS = 10 * 60_000;
/** How long a cancelled sample still waits for agy to open its conversation. */
const OPEN_GRACE_MS = 20_000;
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
  /** Pick a lightweight Model from the opened ACP options when `model` is omitted. */
  readonly preferLightweight?: boolean;
  readonly environment: NodeJS.ProcessEnv;
  createTransport(
    options: Required<Pick<AntigravityAcpTransportOptions, "cwd" | "agent" | "logFile">>,
  ): AntigravityAcpTransportLike;
  runCli(args: readonly string[], signal?: AbortSignal): Promise<unknown>;
}

const LIGHTWEIGHT_MODEL_TIERS: readonly RegExp[] = [
  /(?:^|[^a-z0-9])flash(?:[^a-z0-9]|$)/iu,
  /(?:^|[^a-z0-9])nano(?:[^a-z0-9]|$)/iu,
  /(?:^|[^a-z0-9])mini(?:[^a-z0-9]|$)/iu,
  /(?:^|[^a-z0-9])haiku(?:[^a-z0-9]|$)/iu,
  /(?:^|[^a-z0-9])luna(?:[^a-z0-9]|$)/iu,
  /(?:^|[^a-z0-9])lite(?:[^a-z0-9]|$)/iu,
];

export function findModelConfigOption(
  configOptions: readonly AntigravityAcpConfigOption[],
): AntigravityAcpConfigOption | undefined {
  return configOptions.find((entry) => entry.category === "model" || entry.id === "model");
}

function pickLightweightModel(options: readonly AntigravityAcpConfigOption[]): string | undefined {
  const modelOption = findModelConfigOption(options);
  if (!modelOption) return undefined;
  for (const tier of LIGHTWEIGHT_MODEL_TIERS) {
    const match = modelOption.options.find((choice) => tier.test(`${choice.name} ${choice.value}`));
    if (match) return match.value;
  }
  return undefined;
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
  const cwd = path.resolve(await mkdtemp(path.join(os.tmpdir(), "codexhost-agy-sample-")));
  const transport = input.createTransport({
    cwd,
    agent: SAMPLE_AGENT,
    logFile: path.join(cwd, "agy.log"),
  });
  // agy saves a conversation just before it answers with the ID. Closing it in between would leave a
  // conversation behind that nobody knows, so a cancellation waits for that answer.
  let opening: Promise<unknown> = Promise.resolve();
  const close = (): Promise<void> => transport.close().catch(() => undefined);
  const stop = (): void => {
    const grace = delay(OPEN_GRACE_MS, undefined, { ref: false });
    void Promise.race([opening, grace]).then(close, close);
  };
  signal.addEventListener("abort", stop, { once: true });
  let conversationId: string | undefined;
  let answer = "";
  try {
    signal.throwIfAborted();
    const agents = path.join(cwd, ".agents", "agents");
    await mkdir(agents, { recursive: true });
    await writeFile(path.join(agents, `${SAMPLE_AGENT}.md`), agentDefinition(instructions));
    await transport.initialize();
    const answered = transport.openSession({ kind: "create", cwd });
    opening = answered;
    const { opened } = await answered;
    if (!VALID_ID.test(opened.sessionId))
      throw new AntigravityTransportError("protocolError", "Antigravity returned an invalid ID");
    conversationId = opened.sessionId;
    await writeFile(path.join(pendingDirectory(input), conversationId), cwd);
    signal.throwIfAborted();
    const configOptions = opened.configOptions ?? [];
    const targetModel =
      input.model ?? (input.preferLightweight ? pickLightweightModel(configOptions) : undefined);
    const options = await select(transport, configOptions, "model", targetModel);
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
    await close();
    // Leftovers are no reason to lose the answer.
    await discardSample(conversationId, cwd, input).catch(() => undefined);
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
  const names = await unlessAborted(async () => {
    await mkdir(pending, { recursive: true });
    return readdir(pending);
  }, signal);
  for (const id of names.filter((name) => VALID_ID.test(name))) {
    const folder = await unlessAborted(() => abandonedFolder(path.join(pending, id)), signal);
    if (folder !== undefined) await discardSample(id, folder, input, signal);
  }
}

/** Folder of a recorded sample that no longer runs, unless another sample finishes it meanwhile. */
async function abandonedFolder(record: string): Promise<string | undefined> {
  const found = await unlessMissing(stat(record));
  if (!found || Date.now() - found.mtimeMs <= ABANDONED_AFTER_MS) return undefined;
  return unlessMissing(readFile(record, "utf8"));
}

async function unlessMissing<T>(reading: Promise<T>): Promise<T | undefined> {
  return reading.catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

/** Deletes every part even if another one fails. The record goes last, once nothing else is left. */
async function discardSample(
  id: string | undefined,
  folder: string,
  input: AntigravitySampleInput,
  signal?: AbortSignal,
): Promise<void> {
  const failures: unknown[] = [];
  const attempt = async (deletion: Promise<void>): Promise<void> =>
    deletion.catch((error: unknown) => void failures.push(error));
  if (id) {
    await attempt(deleteConversation(id, input, signal));
    // `agy conversations clean` leaves the transcript folder of a deleted conversation behind.
    const transcripts = nativeBrainDirPath(id, antigravityHome(input.environment));
    await attempt(rm(transcripts, { recursive: true, force: true }));
  }
  if (path.isAbsolute(folder) && SAMPLE_FOLDER.test(path.basename(folder)))
    await attempt(rm(folder, { recursive: true, force: true, maxRetries: 3 }));
  const record = id && path.join(pendingDirectory(input), id);
  if (record && failures.length === 0) await attempt(rm(record, { force: true }));
  if (failures.length === 0) return;
  // No longer in use: the next sample may retry at once.
  if (record) await utimes(record, 0, 0).catch(() => undefined);
  throw failures[0];
}

async function deleteConversation(
  id: string,
  input: AntigravitySampleInput,
  signal: AbortSignal | undefined,
): Promise<void> {
  let failure: unknown = new Error("Antigravity kept a sampling conversation");
  await input.runCli(["conversations", "clean", "--yes", id], signal).catch((error: unknown) => {
    failure = error;
  });
  // agy also fails for a conversation that an earlier attempt has already deleted.
  const database = nativeConversationDbPath(id, antigravityHome(input.environment));
  if (await unlessMissing(stat(database))) throw failure;
}

export interface AntigravitySessionSampleInput {
  readonly request: HarnessSampleRequest;
  readonly version: string | undefined;
  readonly account: string | undefined;
  readonly liveAccount: (() => Promise<string | undefined>) | undefined;
  readonly model: string | undefined;
  readonly environment: NodeJS.ProcessEnv;
  readonly adapter: {
    readonly command?: string;
    readonly commandTimeoutMs?: number;
    readonly closeTimeoutMs?: number;
    readonly createTransport?: (
      options: AntigravityAcpTransportOptions,
    ) => AntigravityAcpTransportLike;
  };
  readonly createTransport: (
    options: Required<Pick<AntigravityAcpTransportOptions, "cwd" | "agent" | "logFile">>,
  ) => AntigravityAcpTransportLike;
}

/** Session-level sample helper sharing executable resolution and cleanup with `sampleAntigravity`. */
export function sampleAntigravitySession(input: AntigravitySessionSampleInput): Promise<string> {
  const { adapter, environment } = input;
  return sampleAntigravity({
    request: input.request,
    version: input.version,
    account: input.account,
    liveAccount: input.liveAccount,
    model: input.model,
    environment,
    createTransport: input.createTransport,
    runCli: async (args, cancel) => {
      const executable = resolveAntigravityExecutable({ ...adapter, environment });
      const signal = AbortSignal.any([AbortSignal.timeout(20_000), ...(cancel ? [cancel] : [])]);
      if (executable)
        await runAntigravityCli(executable, args, os.tmpdir(), environment, 20_000, signal);
    },
  });
}

export interface AntigravityAdapterSampleInput {
  readonly request: HarnessSampleRequest;
  readonly environment: NodeJS.ProcessEnv;
  readonly command?: string;
  readonly commandTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  readonly cachedVersion?: string;
  readonly liveAccount: () => Promise<string | undefined>;
  readonly createTransport?: (
    options: AntigravityAcpTransportOptions,
  ) => AntigravityAcpTransportLike;
}

/** Adapter-level ephemeral sample using a lightweight Model and low thinking. */
export async function sampleAntigravityAdapter(
  input: AntigravityAdapterSampleInput,
): Promise<string> {
  const { request, environment, command, commandTimeoutMs, closeTimeoutMs } = input;
  request.signal.throwIfAborted();
  const resolveExecutable = () =>
    resolveAntigravityExecutable({ ...(command ? { command } : {}), environment });
  const executable = resolveExecutable();
  if (!executable) {
    throw new AntigravityTransportError("notInstalled", "Antigravity CLI (agy) is not installed");
  }
  let version = input.cachedVersion;
  if (!version) {
    const output = await runAntigravityCli(
      executable,
      ["--version"],
      os.tmpdir(),
      environment,
      20_000,
      AbortSignal.any([AbortSignal.timeout(20_000), request.signal]),
    );
    version = /\b(\d+\.\d+\.\d+)\b/u.exec(output)?.[1];
  }
  const hasEnvOverrides = detectAntigravityEnvOverrides(environment).length > 0;
  const account = hasEnvOverrides
    ? undefined
    : await unlessAborted(() => input.liveAccount(), request.signal);
  if (!hasEnvOverrides && !account) {
    throw new AntigravityTransportError(
      "unavailable",
      "The signed-in Antigravity account is unavailable",
    );
  }
  return sampleAntigravity({
    request,
    version,
    account,
    liveAccount: input.liveAccount,
    model: undefined,
    preferLightweight: true,
    environment,
    createTransport: (options) => {
      const transportOptions: AntigravityAcpTransportOptions = {
        ...options,
        environment,
        appDataDir: ANTIGRAVITY_CLI_APP_DATA_DIR,
        skipPermissions: false,
        ...(command ? { command } : {}),
        ...(commandTimeoutMs !== undefined ? { commandTimeoutMs } : {}),
        ...(closeTimeoutMs !== undefined ? { closeTimeoutMs } : {}),
        onFault: () => undefined,
      };
      return (
        input.createTransport?.(transportOptions) ?? new AntigravityAcpTransport(transportOptions)
      );
    },
    runCli: async (args, cancel) => {
      const resolved = resolveExecutable();
      if (!resolved) return;
      const signal = AbortSignal.any([AbortSignal.timeout(20_000), ...(cancel ? [cancel] : [])]);
      await runAntigravityCli(resolved, args, os.tmpdir(), environment, 20_000, signal);
    },
  });
}
