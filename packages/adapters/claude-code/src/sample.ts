import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { query, Query, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessSampleRequest } from "@codexhost/harness-adapter";
import type { HarnessModelCatalog } from "@codexhost/shared-contracts";

import { loadClaudeSdk } from "./claude-sdk.js";
import { resolveClaudeCodeExecutable, spawnClaudeCli, withNodeRuntimeOnPath } from "./command.js";
import { CLIENT_APP } from "./sdk-transport.js";

const LIGHTWEIGHT_MODEL_TIERS: readonly RegExp[] = [
  /(?:^|[^a-z0-9])haiku(?:[^a-z0-9]|$)/iu,
  /(?:^|[^a-z0-9])mini(?:[^a-z0-9]|$)/iu,
  /(?:^|[^a-z0-9])flash(?:[^a-z0-9]|$)/iu,
  /(?:^|[^a-z0-9])nano(?:[^a-z0-9]|$)/iu,
  /(?:^|[^a-z0-9])lite(?:[^a-z0-9]|$)/iu,
];

/** Picks a lightweight Model from an already-inspected catalog without guessing custom gateway IDs. */
export function pickLightweightClaudeModel(
  catalog: HarnessModelCatalog | undefined,
): string | undefined {
  if (!catalog) return undefined;
  const candidates = catalog.models
    .filter((entry) => entry.ref.id !== "default")
    .map((entry) => ({
      id: entry.ref.id,
      text: `${entry.label} ${entry.ref.id} ${entry.resolvedModelLabel ?? ""}`,
    }));
  for (const tier of LIGHTWEIGHT_MODEL_TIERS) {
    const matched = candidates.find((candidate) => tier.test(candidate.text));
    if (matched) return matched.id;
  }
  return undefined;
}

export interface ClaudeSampleInput {
  readonly request: HarnessSampleRequest;
  readonly command?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly closeTimeoutMs: number;
  readonly model?: string;
  readonly queryFactory?: typeof query;
}

function processExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    timer.unref?.();
  });
}

function waitForExit(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (processExited(child)) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
}

async function stopChildren(
  children: readonly ChildProcessWithoutNullStreams[],
  closeTimeoutMs: number,
): Promise<void> {
  for (const child of children) {
    if (!processExited(child)) {
      try {
        child.kill("SIGTERM");
      } catch {
        // Child may exit between the check and kill.
      }
    }
  }
  await Promise.race([Promise.all(children.map(waitForExit)), delay(closeTimeoutMs)]);
  for (const child of children) {
    if (!processExited(child)) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Child may exit between the check and kill.
      }
    }
  }
  await Promise.race([
    Promise.all(children.map(waitForExit)),
    delay(Math.min(closeTimeoutMs, 1_000)),
  ]);
}

function extractAssistantText(message: unknown): string {
  if (typeof message !== "object" || message === null || Array.isArray(message)) return "";
  const record = message as Record<string, unknown>;
  if (record.type !== "assistant" || record.parent_tool_use_id != null) return "";
  const body = record.message;
  if (
    typeof body !== "object" ||
    body === null ||
    !Array.isArray((body as { content?: unknown }).content)
  )
    return "";
  let text = "";
  for (const block of (body as { content: unknown[] }).content) {
    if (
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      text += (block as { text: string }).text;
    }
  }
  return text;
}

/**
 * Runs one isolated, tool-free, non-persisted Claude Code request (`persistSession: false`,
 * `tools: []`, `strictMcpConfig: true`) so no `.jsonl` transcript or MCP state is created.
 */
export async function sampleClaude(input: ClaudeSampleInput): Promise<string> {
  const { instructions, input: promptText, signal } = input.request;
  signal.throwIfAborted();
  const environment = input.environment ?? process.env;
  const executable = resolveClaudeCodeExecutable({
    ...(input.command ? { command: input.command } : {}),
    environment,
  });
  const queryFactory = input.queryFactory ?? (await loadClaudeSdk()).query;
  signal.throwIfAborted();
  const cwd = path.resolve(await mkdtemp(path.join(os.tmpdir(), "codexhost-claude-sample-")));
  const children: ChildProcessWithoutNullStreams[] = [];
  const abortController = new AbortController();
  let activeQuery: Query | null = null;
  const onAbort = (): void => {
    abortController.abort(signal.reason);
    try {
      activeQuery?.close();
    } catch {
      // Child termination in finally still runs.
    }
  };
  signal.addEventListener("abort", onAbort, { once: true });
  let assistantText = "";
  let resultText = "";
  let succeeded = false;
  try {
    signal.throwIfAborted();
    activeQuery = queryFactory({
      prompt: promptText,
      options: {
        cwd,
        pathToClaudeCodeExecutable: executable,
        ...(input.model ? { model: input.model } : {}),
        systemPrompt: instructions,
        settingSources: ["user"],
        permissionMode: "default",
        tools: [],
        strictMcpConfig: true,
        mcpServers: {},
        persistSession: false,
        maxTurns: 1,
        thinking: { type: "disabled" },
        includePartialMessages: false,
        abortController,
        canUseTool: async (_toolName, _toolInput, { toolUseID }) => ({
          behavior: "deny",
          message: "Sampling cannot use tools",
          toolUseID,
          decisionClassification: "user_reject",
        }),
        env: withNodeRuntimeOnPath({
          ...environment,
          CLAUDE_AGENT_SDK_CLIENT_APP: CLIENT_APP,
        }),
        spawnClaudeCodeProcess: (options: SpawnOptions) => {
          const child = spawnClaudeCli(options.command, options.args, {
            cwd: options.cwd,
            env: options.env,
            signal: options.signal,
            windowsHide: true,
          });
          children.push(child);
          return child;
        },
      },
    });
    for await (const message of activeQuery) {
      signal.throwIfAborted();
      const chunk = extractAssistantText(message);
      if (chunk) assistantText += chunk;
      if (
        typeof message === "object" &&
        message !== null &&
        (message as { type?: unknown }).type === "result"
      ) {
        const result = message as {
          subtype?: unknown;
          is_error?: unknown;
          result?: unknown;
        };
        if (result.subtype === "success" && result.is_error !== true) {
          succeeded = true;
          if (typeof result.result === "string") resultText = result.result;
        }
        break;
      }
    }
    signal.throwIfAborted();
    if (!succeeded) throw new Error("Claude Code sample did not complete successfully");
    return resultText || assistantText;
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      activeQuery?.close();
    } catch {
      // Child termination below still runs if close throws.
    }
    await stopChildren(children, input.closeTimeoutMs);
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

/** Finds a cached catalog across any inspected directory without starting a probe. */
export function findCachedClaudeCatalog(
  cache: ReadonlyMap<string, { status: string; catalog?: HarnessModelCatalog }>,
): HarnessModelCatalog | undefined {
  for (const entry of cache.values()) {
    if (entry.status === "ready" && entry.catalog && entry.catalog.models.length > 0)
      return entry.catalog;
  }
  return undefined;
}
