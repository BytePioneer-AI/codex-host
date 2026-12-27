import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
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
import { nativeConversationDbPath } from "../src/native-turn-boundaries.js";
import { sampleAntigravity } from "../src/sample.js";

vi.mock("node:fs/promises", async (load) => {
  const original = await load<typeof import("node:fs/promises")>();
  return { ...original, readdir: vi.fn(original.readdir), stat: vi.fn(original.stat) };
});

const CONVERSATION = "5f8767f6-d8eb-44c7-8576-f890c894dd5f";
const directories: string[] = [];
const samples: Array<{ abort: AbortController; answer: Promise<string> }> = [];
afterEach(async () => {
  for (const { abort } of samples) abort.abort();
  await Promise.allSettled(samples.splice(0).map(({ answer }) => answer));
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true });
});

async function newHome(): Promise<string> {
  const home = await mkdtemp(path.join(os.tmpdir(), "codexhost-agy-home-"));
  directories.push(home);
  return home;
}

/** An `agy acp` process that saves its conversation while it opens it, like the real one. */
async function fixture(
  input: {
    version?: string;
    id?: string;
    home?: string;
    dataDir?: string;
    /** Account that a new process would use at the n-th check. */
    liveAccount?: (check: number) => string | Promise<string>;
    /** Runs after agy saved the conversation, but before it answers with the ID. */
    onOpen?: (sample: { abort: AbortController; dataDir: string; id: string }) => Promise<void>;
    /** Runs in `agy conversations clean`, which fails if this throws. */
    onCleanup?: (abort: AbortController, signal: AbortSignal | undefined) => void | Promise<void>;
  } = {},
) {
  const { version = "1.6.4", id = CONVERSATION, onOpen } = input;
  const home = input.home ?? (await newHome());
  const dataDir = input.dataDir ?? path.join(home, "data");
  const environment = { HOME: home, USERPROFILE: home, CODEXHOST_DATA_DIR: dataDir };
  const records = () =>
    (existsSync(dataDir) ? readdirSync(dataDir, { recursive: true }) : [])
      .map((name) => path.join(dataDir, String(name)))
      .filter((name) => path.basename(name) === id);
  let checks = 0;
  const database = nativeConversationDbPath(id, home);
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
    openSession: async ({ cwd }: { cwd: string }) => {
      log.push("open");
      agent = {
        name: "codexhost-sample",
        definition: await readFile(
          path.join(cwd, ".agents", "agents", "codexhost-sample.md"),
          "utf8",
        ),
      };
      await mkdir(nativeBrainDirPath(id, home), { recursive: true });
      await mkdir(path.dirname(database), { recursive: true });
      await writeFile(database, "");
      await onOpen?.({ abort, dataDir, id });
      if (log.includes("close")) throw new Error("ACP session closed");
      return { opened: { sessionId: id, configOptions: options } };
    },
    setConfigOption: async (id: string, value: string) => {
      log.push(`${id}=${value}`);
      return options;
    },
    prompt: async (parts: Array<{ text: string }>, handler: AntigravityActivePromptHandler) => {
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
    account: "me@example.com",
    liveAccount: async () => input.liveAccount?.(++checks) ?? "me@example.com",
    environment,
    createTransport: (input) => {
      cwd = input.cwd;
      log.push(`agent=${input.agent}`);
      return transport;
    },
    runCli: async (args, signal) => {
      log.push(args.join(" "));
      await input.onCleanup?.(abort, signal);
      await rm(nativeConversationDbPath(args.at(-1) ?? "", home));
    },
  });
  samples.push({ abort, answer });
  answer.catch(() => undefined);
  return {
    home,
    dataDir,
    records,
    abort,
    answer,
    log,
    agent: () => agent,
    prompted: () => vi.waitFor(() => prompted ?? Promise.reject(new Error("Not prompted yet"))),
    finish: () => settle.resolve({ stopReason: "end_turn" }),
    leftovers: () => [cwd, database, nativeBrainDirPath(id, home), ...records()].filter(existsSync),
    /** As if this sample had run an hour ago. */
    age: () => utimes(records()[0] ?? "", new Date(), new Date(Date.now() - 3_600_000)),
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
  expect(sample.leftovers()).toHaveLength(4);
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

it("does not even read the account when it is no longer wanted before agy runs", async () => {
  const liveAccount = vi.fn(() => "me@example.com");
  const sample = await fixture({ liveAccount });
  sample.abort.abort();
  await expect(sample.answer).rejects.toThrow();
  expect(sample.log).toEqual([]);
  expect(liveAccount).not.toHaveBeenCalled();
  expect(sample.leftovers()).toEqual([]);
});

it("answers although agy cannot delete the conversation, and deletes it before the next sample", async () => {
  const onCleanup = () => {
    throw new Error("agy could not delete it");
  };
  const first = await fixture({ onCleanup });
  const { handler } = await first.prompted();
  handler.onEvent({ type: "agent.text", text: "answer" });
  first.finish();
  await expect(first.answer).resolves.toBe("answer");
  // The transcript and the log do not depend on agy and go at once.
  const database = nativeConversationDbPath(CONVERSATION, first.home);
  expect(first.leftovers()).toEqual([database, ...first.records()]);

  // Otherwise every further sample could leave one more conversation behind.
  const blocked = await fixture({ home: first.home, onCleanup });
  await expect(blocked.answer).rejects.toThrow("agy could not delete it");
  expect(blocked.log).toEqual([DISCARD]);

  const next = await fixture({ home: first.home, id: "next" });
  await next.prompted();
  expect(next.log.slice(0, 2)).toEqual([DISCARD, "agent=codexhost-sample"]);
  expect(first.leftovers()).toEqual([]);
});

it("keeps the record while it cannot tell whether agy deleted the conversation", async () => {
  const sample = await fixture();
  await sample.prompted();
  const denied = Object.assign(new Error("permission denied"), { code: "EACCES" });
  vi.mocked(stat).mockRejectedValueOnce(denied);
  sample.finish();
  await sample.answer;
  expect(sample.records()).toHaveLength(1);
});

it("deletes its folder when the temporary directory is a relative path", async () => {
  const [home, temporary] = [await newHome(), await newHome()];
  for (const name of ["TMPDIR", "TEMP", "TMP"])
    vi.stubEnv(name, path.relative(process.cwd(), temporary));
  try {
    const sample = await fixture({ home });
    await sample.prompted();
    sample.finish();
    await sample.answer;
    expect(await readdir(temporary)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("leaves a running sample alone, but cleans up after one whose Host was killed", async () => {
  const first = await fixture();
  await first.prompted();
  const second = await fixture({ home: first.home, id: "second" });
  await second.prompted();
  expect(second.log).not.toContain(DISCARD);

  await first.age();
  const third = await fixture({ home: first.home, id: "third" });
  await third.prompted();
  expect(third.log.slice(0, 2)).toEqual([DISCARD, "agent=codexhost-sample"]);
  expect(first.leftovers()).toEqual([]);
  expect(second.leftovers()).toHaveLength(4);
});

it("leaves the samples of another Antigravity home to a Host that uses that home", async () => {
  const first = await fixture();
  await first.prompted();
  await first.age();
  const other = await fixture({ dataDir: first.dataDir, id: "other-home" });
  await other.prompted();
  expect(other.log).not.toContain(DISCARD);
  expect(first.leftovers()).toHaveLength(4);

  const back = await fixture({ home: first.home, id: "back" });
  await back.prompted();
  expect(back.log[0]).toBe(DISCARD);
  expect(first.leftovers()).toEqual([]);
});

it.each([
  // agy has saved the conversation by then, although its ID is not known yet.
  ["cancelled while agy opens it", async ({ abort }) => abort.abort()],
  [
    "not recorded",
    async ({ dataDir, id }) => {
      const [home = ""] = readdirSync(path.join(dataDir, "antigravity-samples"));
      await mkdir(path.join(dataDir, "antigravity-samples", home, id));
    },
  ],
] satisfies Array<[string, NonNullable<Parameters<typeof fixture>[0]>["onOpen"]]>)(
  "deletes a conversation that was opened but %s",
  async (_, onOpen) => {
    const sample = await fixture({ onOpen });
    await expect(sample.answer).rejects.toThrow();
    expect(sample.log).toContain(DISCARD);
    expect(sample.log).not.toContain("prompt");
    expect(existsSync(nativeConversationDbPath(CONVERSATION, sample.home))).toBe(false);
  },
);

it("skips an earlier sample that another one has cleaned up meanwhile", async () => {
  const first = await fixture();
  const second = await fixture({ home: first.home, id: "second" });
  for (const sample of [first, second]) {
    await sample.prompted();
    await sample.age();
  }
  const onCleanup = async () => {
    // Whichever comes first here, the record of the other one is gone when its turn comes.
    for (const record of [...first.records(), ...second.records()]) await rm(record);
  };
  const next = await fixture({ home: first.home, id: "next", onCleanup });
  await next.prompted();
  expect(next.log.filter((entry) => entry.startsWith("conversations clean"))).toHaveLength(1);
});

it("removes the folder of an earlier sample from the temporary directory of that time", async () => {
  const first = await fixture();
  await first.prompted();
  await first.age();
  const elsewhere = await newHome();
  for (const name of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(name, elsewhere);
  try {
    const next = await fixture({ home: first.home, id: "next" });
    await next.prompted();
    expect(first.leftovers()).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each(["lists earlier samples", "deletes earlier samples", "reads the account"] as const)(
  "stops at once when it is cancelled while it %s",
  async (step) => {
    const first = await fixture();
    await first.prompted();
    await first.age();
    const never = (_?: unknown, signal?: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("killed")), { once: true });
      });
    const started = step === "lists earlier samples" ? [] : [DISCARD];
    if (step === "lists earlier samples") vi.mocked(readdir).mockReturnValueOnce(never());
    const sample = await fixture({
      home: first.home,
      id: "cancelled",
      ...(step === "reads the account" ? { liveAccount: () => never() } : { onCleanup: never }),
    });
    await vi.waitFor(() => expect(sample.log).toEqual(started));
    await new Promise((resolve) => setTimeout(resolve, 20));
    sample.abort.abort();
    await expect(sample.answer).rejects.toThrow();
    expect(sample.log).toEqual(started);
    // What the cancelled sample could not finish is still known to the next one.
    const left = {
      "lists earlier samples": 4,
      "deletes earlier samples": 2,
      "reads the account": 0,
    };
    expect(first.leftovers()).toHaveLength(left[step]);
  },
);

it.each([
  ["before agy runs", 1],
  ["while agy starts", 2],
])("does not send the conversation on another account (switched %s)", async (_, switched) => {
  const sample = await fixture({
    liveAccount: (check) => (check < switched ? "me@example.com" : "other@example.com"),
  });
  await expect(sample.answer).rejects.toThrow("account");
  expect(sample.log).not.toContain("prompt");
  expect(sample.leftovers()).toEqual([]);
});

it("does not run an agy version that cannot delete conversations", async () => {
  const sample = await fixture({ version: "1.5.18" });
  await expect(sample.answer).rejects.toThrow("1.5.19");
  expect(sample.log).toEqual([]);
});

it("selects a lightweight model when preferLightweight is set and model is omitted", async () => {
  const home = await newHome();
  const dataDir = path.join(home, "data");
  const environment = { HOME: home, USERPROFILE: home, CODEXHOST_DATA_DIR: dataDir };
  const selected: Array<{ id: string; value: string }> = [];
  const abort = new AbortController();
  const options: AntigravityAcpConfigOption[] = [
    {
      id: "model",
      category: "model",
      name: "Model",
      currentValue: "gemini-pro",
      options: [
        { value: "gemini-pro", name: "Gemini Pro" },
        { value: "gemini-flash", name: "Gemini Flash" },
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
  const answer = await sampleAntigravity({
    request: { instructions: "Title", input: "hello", signal: abort.signal },
    version: "1.6.4",
    account: "me@example.com",
    liveAccount: async () => "me@example.com",
    model: undefined,
    preferLightweight: true,
    environment,
    createTransport: () =>
      ({
        initialize: async () => ({ protocolVersion: 1 }),
        openSession: async () => ({ opened: { sessionId: CONVERSATION, configOptions: options } }),
        setConfigOption: async (id: string, value: string) => {
          selected.push({ id, value });
          return options;
        },
        prompt: async (_input: unknown, handler: AntigravityActivePromptHandler) => {
          handler.onEvent({ type: "agent.text", text: '{"title":"Hi"}' });
          return { stopReason: "end_turn" };
        },
        close: async () => undefined,
      }) as unknown as AntigravityAcpTransportLike,
    runCli: async () => undefined,
  });
  expect(answer).toBe('{"title":"Hi"}');
  expect(selected).toEqual([
    { id: "model", value: "gemini-flash" },
    { id: "thought_level", value: "low" },
  ]);
});
