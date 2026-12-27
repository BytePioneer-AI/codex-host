import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HarnessSampleRequest } from "@codexhost/harness-adapter";

import {
  AntigravityTransportError,
  type AntigravityAcpConfigOption,
  type AntigravityAcpTransportLike,
  type AntigravityAcpTransportOptions,
} from "./acp-types.js";
import { nativeBrainDirPath } from "./fork.js";

const SAMPLE_AGENT = "codexhost-sample";
/** First agy with `agy conversations clean`. Older ones would keep every sample in the user's list. */
const MIN_SAMPLE_VERSION = [1, 5, 19] as const;

export interface AntigravitySampleInput {
  readonly request: HarnessSampleRequest;
  /** Version of agy that runs the Session. */
  readonly version: string | undefined;
  /** ACP value of the Session's current Model. */
  readonly model: string | undefined;
  readonly home: string;
  createTransport(
    options: Required<Pick<AntigravityAcpTransportOptions, "cwd" | "agent" | "logFile">>,
  ): AntigravityAcpTransportLike;
  runCli(args: readonly string[]): Promise<unknown>;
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
  const cwd = await mkdtemp(path.join(os.tmpdir(), "codexhost-agy-sample-"));
  const transport = input.createTransport({
    cwd,
    agent: SAMPLE_AGENT,
    logFile: path.join(cwd, "agy.log"),
  });
  const stop = (): void => void transport.close().catch(() => undefined);
  signal.addEventListener("abort", stop, { once: true });
  let conversationId: string | undefined;
  try {
    signal.throwIfAborted();
    const agents = path.join(cwd, ".agents", "agents");
    await mkdir(agents, { recursive: true });
    await writeFile(path.join(agents, `${SAMPLE_AGENT}.md`), agentDefinition(instructions));
    await transport.initialize();
    const { opened } = await transport.openSession({ kind: "create", cwd });
    conversationId = opened.sessionId;
    const options = await select(transport, opened.configOptions ?? [], "model", input.model);
    await select(transport, options, "thought_level", "low");
    let answer = "";
    await transport.prompt([{ type: "text", text }], {
      onEvent: (event) => {
        if (event.type === "agent.text") answer += event.text;
        // This Agent has no tools, so a call means agy runs another one.
        if (event.type === "tool.call") stop();
      },
      onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      onElicitation: async () => ({ action: "cancel" }),
    });
    signal.throwIfAborted();
    return answer;
  } finally {
    signal.removeEventListener("abort", stop);
    await transport.close().catch(() => undefined);
    // Leftovers are no reason to lose the answer.
    if (conversationId) await deleteConversation(conversationId, input).catch(() => undefined);
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

async function deleteConversation(id: string, input: AntigravitySampleInput): Promise<void> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(id)) return;
  await input.runCli(["conversations", "clean", "--yes", id]).catch(() => undefined);
  // The command leaves the transcript folder of a deleted conversation behind.
  await rm(nativeBrainDirPath(id, input.home), { recursive: true, force: true });
}
