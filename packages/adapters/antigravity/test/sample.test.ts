import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import type {
  AntigravityAcpConfigOption,
  AntigravityAcpTransportLike,
  AntigravityActivePromptHandler,
  AntigravityPromptResult,
} from "../src/acp-types.js";
import { nativeBrainDirPath } from "../src/fork.js";
import { sampleAntigravity } from "../src/sample.js";

const CONVERSATION = "5f8767f6-d8eb-44c7-8576-f890c894dd5f";
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true });
});

/** An `agy acp` process that saves its conversation on the first prompt, like the real one. */
async function fixture({ version = "1.6.4", onCleanup = (_: AbortController) => {} } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "codexhost-agy-home-"));
  directories.push(home);
  const abort = new AbortController();
  const log: string[] = [];
  const options: AntigravityAcpConfigOption[] = [
    {
      id: "model",
      category: "model",
      name: "Model",
      currentValue: "default-model",
      options: [
        { value: "default-model", name: "Default" },
        { value: "session-model", name: "Session" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
  ];
  let cwd = "";
  let agent: { name: string; definition: string } | undefined;
  let prompted: { text: string; handler: AntigravityActivePromptHandler } | undefined;
  let settle: { resolve(value: AntigravityPromptResult): void; reject(error: Error): void };
  const transport = {
    initialize: async () => ({ protocolVersion: 1 }),
    openSession: async (input: { cwd: string }) => {
      log.push("open");
      agent = {
        name: "codexhost-sample",
        definition: await readFile(
          path.join(input.cwd, ".agents", "agents", "codexhost-sample.md"),
          "utf8",
        ),
      };
      return { opened: { sessionId: CONVERSATION, configOptions: options } };
    },
    setConfigOption: async (id: string, value: string) => {
      log.push(`${id}=${value}`);
      return options;
    },
    prompt: async (parts: Array<{ text: string }>, handler: AntigravityActivePromptHandler) => {
      await mkdir(nativeBrainDirPath(CONVERSATION, home), { recursive: true });
      prompted = { text: parts[0]?.text ?? "", handler };
      log.push("prompt");
      return new Promise<AntigravityPromptResult>((resolve, reject) => {
        settle = { resolve, reject };
      });
    },
    close: async () => {
      if (log.includes("close")) return;
      log.push("close");
      settle?.reject(new Error("ACP session closed"));
    },
  } as unknown as AntigravityAcpTransportLike;
  const answer = sampleAntigravity({
    request: { instructions: "Predict it.", input: "[conversation]", signal: abort.signal },
    version,
    model: "session-model",
    home,
    createTransport: (input) => {
      cwd = input.cwd;
      log.push(`agent=${input.agent}`);
      return transport;
    },
    runCli: async (args) => {
      log.push(args.join(" "));
      onCleanup(abort);
    },
  });
  answer.catch(() => undefined);
  return {
    abort,
    answer,
    log,
    agent: () => agent,
    prompted: () => vi.waitFor(() => prompted ?? Promise.reject(new Error("Not prompted yet"))),
    finish: () => settle.resolve({ stopReason: "end_turn" }),
    leftovers: () => [cwd, nativeBrainDirPath(CONVERSATION, home)].filter(existsSync),
  };
}

const DISCARD = `conversations clean --yes ${CONVERSATION}`;

it("asks an Agent without tools on the Session's Model and leaves nothing behind", async () => {
  const sample = await fixture();
  const { text, handler } = await sample.prompted();
  expect(text).toBe("[conversation]");
  handler.onEvent({ type: "agent.text", text: '{"suggestion":' });
  handler.onEvent({ type: "agent.thought", text: "not part of the answer" });
  handler.onEvent({ type: "agent.text", text: '"run the tests"}' });
  sample.finish();

  await expect(sample.answer).resolves.toBe('{"suggestion":"run the tests"}');
  expect(sample.agent()?.definition).toMatch(/excludeDefaultComponents: true\ntools: \[\]/u);
  expect(sample.agent()?.definition).toMatch(/\n# System prompt\n\nPredict it\.\n$/u);
  expect(sample.log).toEqual([
    "agent=codexhost-sample",
    "open",
    "model=session-model",
    "thought_level=low",
    "prompt",
    "close",
    DISCARD,
  ]);
  expect(sample.leftovers()).toEqual([]);
});

it("stops the native request and discards the conversation when it is no longer wanted", async () => {
  const sample = await fixture();
  await sample.prompted();
  expect(sample.leftovers()).toHaveLength(2);
  sample.abort.abort();
  await expect(sample.answer).rejects.toThrow();
  expect(sample.log.slice(-2)).toEqual(["close", DISCARD]);
  expect(sample.leftovers()).toEqual([]);
});

it("rejects a request that is cancelled while it cleans up", async () => {
  const sample = await fixture({ onCleanup: (abort) => abort.abort() });
  const { handler } = await sample.prompted();
  handler.onEvent({ type: "agent.text", text: "too late" });
  sample.finish();
  await expect(sample.answer).rejects.toThrow();
  expect(sample.leftovers()).toEqual([]);
});

it("stops an Agent that calls a tool, because the sampling Agent has none", async () => {
  const sample = await fixture();
  const { handler } = await sample.prompted();
  handler.onEvent({ type: "tool.call", toolCallId: "call-1", name: "run_command" });
  await expect(sample.answer).rejects.toThrow();
  expect(sample.leftovers()).toEqual([]);
});

it("starts no conversation when it is no longer wanted before agy runs", async () => {
  const sample = await fixture();
  sample.abort.abort();
  await expect(sample.answer).rejects.toThrow();
  expect(sample.log).toEqual(["agent=codexhost-sample", "close"]);
  expect(sample.leftovers()).toEqual([]);
});

it("still answers when it cannot remove what agy left behind", async () => {
  const sample = await fixture();
  const { handler } = await sample.prompted();
  handler.onEvent({ type: "agent.text", text: "answer" });
  const transcripts = path.dirname(sample.leftovers()[1] ?? "");
  await chmod(transcripts, 0o500);
  sample.finish();
  await expect(sample.answer.finally(() => chmod(transcripts, 0o700))).resolves.toBe("answer");
});

it("does not run an agy version that cannot delete conversations", async () => {
  const sample = await fixture({ version: "1.5.18" });
  await expect(sample.answer).rejects.toThrow("1.5.19");
  expect(sample.log).toEqual([]);
});
