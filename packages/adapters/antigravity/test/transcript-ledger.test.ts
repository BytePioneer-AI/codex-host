import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { TranscriptLedger } from "../src/transcript-ledger.js";

let file: string;
let ledger: TranscriptLedger;
beforeEach(async () => {
  file = path.join(await mkdtemp(path.join(os.tmpdir(), "agy-ledger-")), "transcript.jsonl");
  ledger = new TranscriptLedger(file);
});
afterEach(async () => {
  ledger.close();
  await rm(path.dirname(file), { recursive: true, force: true });
});

function row(step_index: number, type: string, content = "", tool_calls: unknown[] = []) {
  return JSON.stringify({ step_index, type, content, tool_calls, status: "DONE" }) + "\n";
}
function start(step: number, id: string, description = "sleep 8") {
  return row(
    step,
    "GENERIC",
    `Tool is running as a background task with task id: session/${id}\nTask Description: ${description}`,
  );
}
function finish(step: number, id: string) {
  return row(step, "SYSTEM_MESSAGE", `Task id "session/${id}" finished with result:\nok`);
}
const filler = Array.from({ length: 100 }, (_, i) => row(20 + i, "GENERIC", "x".repeat(5000))).join(
  "",
);

it("distinguishes ENOENT from an empty transcript and respects checkpoint and input boundaries", async () => {
  expect(await ledger.sync()).toBeNull();
  await writeFile(file, "");
  expect(await ledger.sync()).toMatchObject({ latest: undefined });
  await appendFile(
    file,
    row(1, "PLANNER_RESPONSE") +
      row(2, "GENERIC") +
      row(3, "SYSTEM_MESSAGE") +
      row(4, "CHECKPOINT"),
  );
  expect(await ledger.sync()).toMatchObject({
    latest: { stepIndex: 3, type: "SYSTEM_MESSAGE" },
    planner: { stepIndex: 1, status: "DONE", hasToolCalls: false },
  });
  await appendFile(file, row(5, "USER_INPUT") + row(6, "SYSTEM_MESSAGE"));
  expect((await ledger.sync())?.planner).toBeUndefined();
});

it("shares a scan and joins raw UTF-8 fragments across syncs without accepting partial records", async () => {
  const bytes = Buffer.from(
    row(1, "PLANNER_RESPONSE", "x".repeat(90000), [
      { name: "run_command", args: { CommandLine: '"echo 中文"', IsDaemon: "true" } },
    ]),
  );
  const split = bytes.indexOf("中") + 1;
  await writeFile(file, bytes.subarray(0, split));
  const first = ledger.sync();
  expect(ledger.sync()).toBe(first);
  expect(await first).toMatchObject({ latest: undefined, incomplete: true });
  await appendFile(file, bytes.subarray(split));
  await appendFile(file, start(2, "daemon", "echo 中文"));
  expect(await ledger.sync()).toMatchObject({
    planner: { hasToolCalls: true },
    incomplete: false,
    pending: false,
  });
});

it.each(["cold", "incremental"])(
  "retains cross-turn tasks and unconsumed results across long gaps (%s)",
  async (mode) => {
    await writeFile(file, start(1, "cmd") + row(2, "PLANNER_RESPONSE"));
    if (mode === "incremental") expect((await ledger.sync())?.pending).toBe(true);
    await appendFile(file, row(3, "USER_INPUT") + filler + row(120, "PLANNER_RESPONSE"));
    expect((await ledger.sync())?.pending).toBe(true);
    await appendFile(
      file,
      finish(121, "cmd") + row(122, "GENERIC", "No background tasks are currently running."),
    );
    expect(await ledger.sync()).toMatchObject({ pending: true, completedTaskIds: ["session/cmd"] });
    await appendFile(file, row(121, "PLANNER_RESPONSE"));
    expect((await ledger.sync())?.pending).toBe(true);
    await appendFile(file, row(123, "PLANNER_RESPONSE"));
    expect(await ledger.sync()).toMatchObject({
      pending: false,
      completedTaskIds: ["session/cmd"],
    });
  },
);

it("retains cancellations beyond a scan block and clears only older active tasks on an empty list", async () => {
  await writeFile(
    file,
    start(1, "a") +
      start(2, "b") +
      row(3, "GENERIC", 'Task "a" cancelled.') +
      row(4, "GENERIC", "No background tasks are currently running.") +
      filler,
  );
  expect(await ledger.sync()).toMatchObject({ pending: true, completedTaskIds: ["a"] });
  await appendFile(file, row(120, "PLANNER_RESPONSE"));
  expect((await ledger.sync())?.pending).toBe(false);
  await appendFile(
    file,
    start(130, "c") + row(130, "GENERIC", "No background tasks are currently running."),
  );
  expect((await ledger.sync())?.pending).toBe(true);
});

it("exempts daemon commands, timers and crons even when their completions are far from the starts", async () => {
  await writeFile(
    file,
    row(1, "PLANNER_RESPONSE", "", [
      { name: "run_command", args: { commandLine: "serve", isDaemon: true } },
    ]) +
      start(2, "server", "serve") +
      start(3, "timer", "Timer: 30s") +
      start(4, "cron", "Cron: daily") +
      filler,
  );
  expect((await ledger.sync())?.pending).toBe(false);
  await appendFile(file, finish(120, "server") + finish(121, "timer") + finish(122, "cron"));
  expect(await ledger.sync()).toMatchObject({
    pending: false,
    completedTaskIds: ["session/server", "session/timer", "session/cron"],
  });
  await appendFile(file, start(123, "foreground", "serve"));
  expect((await ledger.sync())?.pending).toBe(true);
});

it("rebuilds all summaries and discards fragments after truncation or inode replacement", async () => {
  await writeFile(file, start(1, "old") + finish(2, "old") + '{"step_');
  expect((await ledger.sync())?.pending).toBe(true);
  await writeFile(file, row(0, "USER_INPUT"));
  expect(await ledger.sync()).toMatchObject({
    pending: false,
    completedTaskIds: [],
    latest: { stepIndex: 0 },
  });
  await rename(file, file + ".old");
  await writeFile(file, start(1, "new") + filler);
  expect(await ledger.sync()).toMatchObject({ pending: true, latest: { stepIndex: 119 } });
});

it("preserves invocation counts for identical daemon commands", async () => {
  await writeFile(
    file,
    row(1, "PLANNER_RESPONSE", "", [
      { name: "run_command", args: { CommandLine: "npm run dev", IsDaemon: true } },
      { name: "run_command", args: { CommandLine: "npm run dev", IsDaemon: true } },
    ]) +
      start(2, "dev-1", "npm run dev") +
      start(3, "dev-2", "npm run dev"),
  );
  expect((await ledger.sync())?.pending).toBe(false);
  await appendFile(file, start(4, "dev-3", "npm run dev"));
  expect((await ledger.sync())?.pending).toBe(true);
});

it("resets history when bigint inode changes even if IEEE-754 Number values collide", async () => {
  const firstContent = Buffer.from(start(1, "old"));
  const secondContent = Buffer.from(row(0, "USER_INPUT", " ".repeat(firstContent.length)));
  let currentContent = firstContent;
  let currentIno = 9007199254740992n;

  vi.resetModules();
  vi.doMock("node:fs/promises", () => ({
    open: async () => ({
      stat: async (opts?: { bigint?: boolean }) =>
        opts?.bigint
          ? { dev: 1n, ino: currentIno, size: BigInt(currentContent.length) }
          : { dev: 1, ino: Number(currentIno), size: currentContent.length },
      read: async (target: Buffer, offset: number, length: number, position: number) => {
        const bytesRead = currentContent.copy(target, offset, position, position + length);
        return { bytesRead, buffer: target };
      },
      close: async () => {},
    }),
  }));
  try {
    const { TranscriptLedger: MockedLedger } = await import("../src/transcript-ledger.js");
    const mocked = new MockedLedger(file);
    try {
      expect(await mocked.sync()).toMatchObject({ pending: true, latest: { stepIndex: 1 } });
      currentContent = secondContent;
      currentIno = 9007199254740993n;
      expect(await mocked.sync()).toMatchObject({ pending: false, latest: { stepIndex: 0 } });
    } finally {
      mocked.close();
    }
  } finally {
    vi.doUnmock("node:fs/promises");
    vi.resetModules();
  }
});
