import { expect, it } from "vitest";
import type { NativeThreadProgress, NativeThreadProgressStage } from "@codexhost/shared-contracts";
import en from "../src/client/locales/en.json";
import zh from "../src/client/locales/zh.json";
import { formatMessageClock } from "../src/client/chat/message-chrome.ts";
import {
  runningProgressView,
  type RunningProgressTranslateSeat,
} from "../src/client/chat/running-progress.ts";

function translator(dictionary: Record<string, string>): RunningProgressTranslateSeat {
  const translate = (key: string, params?: Record<string, string | number>) => {
    const template = dictionary[key];
    if (template === undefined) throw new Error(`Missing locale key: ${key}`);
    return template.replace(/\{(\w+)\}/g, (_, name: string) => {
      const value = params?.[name];
      return value === undefined ? `{${name}}` : String(value);
    });
  };
  return translate as unknown as RunningProgressTranslateSeat;
}

const zhT = translator(zh);
const enT = translator(en);

it("renders the stage label and elapsed time in Chinese and English", () => {
  const now = 1_000 + 14 * 60 * 1_000 + 20_000;
  expect(runningProgressView({ stage: "commandCompleted", atMs: 1_000 }, now, zhT)).toEqual({
    kind: "progress",
    text: "上个命令已结束",
    elapsed: "14分20秒前",
  });
  expect(runningProgressView({ stage: "toolStarted", atMs: 1_000 }, 61_001, enT)).toEqual({
    kind: "progress",
    text: "Running a tool",
    elapsed: "1m 0s ago",
  });
});

it("shows no second line without an explicit stage", () => {
  for (const t of [zhT, enT]) {
    expect(runningProgressView({}, 61_000, t)).toBeUndefined();
    expect(runningProgressView({ atMs: 1_000 }, 61_000, t)).toBeUndefined();
    expect(runningProgressView({}, 61_000, t, true)).toBeUndefined();
  }
  expect("chat.progress.none" in zh).toBe(false);
  expect("chat.progress.none" in en).toBe(false);
});

it("shows regular stages only after more than 60 seconds without progress", () => {
  const progress = { stage: "toolStarted" as const, atMs: 1_000 };
  expect(runningProgressView(progress, 61_000, zhT)).toBeUndefined();
  expect(runningProgressView(progress, 61_001, zhT)).toEqual({
    kind: "progress",
    text: "正在执行工具",
    elapsed: "1分0秒前",
  });
  // Without a reliable timestamp the quiet period cannot be proven.
  expect(runningProgressView({ stage: "toolStarted" }, 61_001, zhT)).toBeUndefined();
});

it("shows awaiting input and sleeping immediately regardless of quiet time", () => {
  expect(runningProgressView({ stage: "awaitingInput", atMs: 1_000 }, 2_000, zhT)).toEqual({
    kind: "progress",
    text: "正在等待用户输入",
    elapsed: "1秒前",
  });
  expect(runningProgressView({ stage: "awaitingInput" }, 2_000, zhT)).toEqual({
    kind: "progress",
    text: "正在等待用户输入",
  });
  const startedAt = 1_000;
  const sleeping = {
    stage: "sleeping" as const,
    atMs: startedAt,
    sleep: { startedAtMs: startedAt, durationMs: 60_000, expectedWakeAtMs: 61_000 },
  };
  expect(runningProgressView(sleeping, 2_000, zhT)).toEqual({
    kind: "sleep",
    text: `定时等待中 · 预计 ${formatMessageClock(61_000, zhT)} 唤醒`,
  });
});

it("prefers awaiting input over a retained sleep", () => {
  const waiting = {
    stage: "awaitingInput" as const,
    atMs: 1_000,
    sleep: { startedAtMs: 1_000, durationMs: 60_000, expectedWakeAtMs: 61_000 },
  };
  for (const t of [zhT, enT]) {
    const view = runningProgressView(waiting, 2_000, t);
    expect(view).toMatchObject({ kind: "progress" });
    expect(view?.text).not.toMatch(/定时等待|唤醒|Scheduled wait|wake at/);
  }
  expect(runningProgressView(waiting, 2_000, zhT)).toEqual({
    kind: "progress",
    text: "正在等待用户输入",
    elapsed: "1秒前",
  });
});

it("keeps the per-second age out of the stable wording", () => {
  const progress = { stage: "commandCompleted" as const, atMs: 1_000 };
  const first = runningProgressView(progress, 61_001, zhT);
  const next = runningProgressView(progress, 62_001, zhT);
  expect(first?.text).toBe(next?.text);
  expect(first?.elapsed).toBe("1分0秒前");
  expect(next?.elapsed).toBe("1分1秒前");

  // A wake time does not move, so the whole sleep line is stable between ticks.
  const sleeping = {
    stage: "sleeping" as const,
    sleep: { startedAtMs: 1_000, durationMs: 3_600_000 },
  };
  expect(runningProgressView(sleeping, 2_000, zhT)).toEqual(
    runningProgressView(sleeping, 9_000, zhT),
  );
});

it("shows the wake time in local clock format without a timezone name", () => {
  const wakeAt = Date.now() + 3_600_000;
  const startedAt = wakeAt - 3_600_000;
  const sleeping = {
    stage: "sleeping" as const,
    atMs: startedAt,
    sleep: {
      itemId: "sleep-1",
      startedAtMs: startedAt,
      durationMs: 3_600_000,
      expectedWakeAtMs: wakeAt,
    },
  };
  expect(runningProgressView(sleeping, Date.now(), zhT)).toEqual({
    kind: "sleep",
    text: `定时等待中 · 预计 ${formatMessageClock(wakeAt, zhT)} 唤醒`,
  });
  expect(runningProgressView(sleeping, Date.now(), enT)).toEqual({
    kind: "sleep",
    text: `Scheduled wait · Expected to wake at ${formatMessageClock(wakeAt, enT)}`,
  });
  for (const t of [zhT, enT]) {
    const text = runningProgressView(sleeping, Date.now(), t)?.text ?? "";
    expect(text).not.toMatch(/Asia\/Shanghai|America\/New_York|UTC|[（(]/);
  }
  // Missing duration never invents a wake time.
  expect(
    runningProgressView(
      { stage: "sleeping", atMs: startedAt, sleep: { startedAtMs: startedAt } },
      Date.now(),
      zhT,
    ),
  ).toEqual({ kind: "sleep", text: "定时等待中" });
});

it("omits the wake time when native sleep timing is missing or not a representable date", () => {
  const waiting: NativeThreadProgress = { stage: "sleeping" };
  // Without a native start time the wait is known, but not when it began or ends.
  expect(runningProgressView(waiting, 5_000, zhT)).toEqual({
    kind: "sleep",
    text: "定时等待中",
  });
  const cases: NativeThreadProgress[] = [
    { stage: "sleeping", sleep: { startedAtMs: -1, durationMs: 60_000 } },
    { stage: "sleeping", sleep: { startedAtMs: 8e15, durationMs: 8.64e15 } },
    { stage: "sleeping", sleep: { startedAtMs: 1_000, durationMs: Number.MAX_VALUE } },
    {
      stage: "sleeping",
      sleep: { startedAtMs: 1_000, durationMs: 60_000, expectedWakeAtMs: Infinity },
    },
  ];
  for (const progress of cases) {
    const view = runningProgressView(progress, 5_000, enT);
    expect(view).toEqual({ kind: "sleep", text: "Scheduled wait" });
    expect(view?.text).not.toMatch(/NaN|Infinity/);
  }
});

it("reports cached progress as history only while the connection is unconfirmed", () => {
  const sleeping: NativeThreadProgress = {
    stage: "sleeping",
    atMs: 1_000,
    sleep: {
      itemId: "sleep-1",
      startedAtMs: 1_000,
      durationMs: 3_600_000,
      expectedWakeAtMs: 3_601_000,
    },
  };
  // A cached sleep no longer proves that the wait continues or when it ends.
  expect(runningProgressView(sleeping, 121_000, zhT, true)).toEqual({
    kind: "progress",
    text: "已开始定时等待",
    elapsed: "2分0秒前",
  });
  expect(runningProgressView(sleeping, 122_000, enT, true)).toEqual({
    kind: "progress",
    text: "Scheduled wait started",
    elapsed: "2m 1s ago",
  });
  for (const t of [zhT, enT]) {
    const view = runningProgressView(sleeping, 121_000, t, true);
    expect(`${view?.text}${view?.elapsed ?? ""}`).not.toMatch(
      /定时等待中|唤醒|Scheduled wait ·|wake at/,
    );
  }
  expect(runningProgressView({ stage: "sleeping" }, 121_000, zhT, true)).toEqual({
    kind: "progress",
    text: "已开始定时等待",
  });
  // Unconfirmed regular progress is always shown, even before the quiet threshold.
  expect(runningProgressView({ stage: "toolStarted", atMs: 1_000 }, 2_000, zhT, true)).toEqual({
    kind: "progress",
    text: "正在执行工具",
    elapsed: "1秒前",
  });
  expect(runningProgressView({ stage: "toolStarted" }, 2_000, zhT, true)).toEqual({
    kind: "progress",
    text: "正在执行工具",
  });

  // The age of ordinary progress follows the real clock instead of freezing.
  const progress = { stage: "commandCompleted" as const, atMs: 1_000 };
  expect(runningProgressView(progress, 61_000, zhT, true)?.elapsed).toBe("1分0秒前");
  expect(runningProgressView(progress, 361_000, zhT, true)?.elapsed).toBe("6分0秒前");
});

it("localizes every progress stage in both Chinese and English", () => {
  const stages: NativeThreadProgressStage[] = [
    "replyStarted",
    "replyReceived",
    "toolStarted",
    "toolCompleted",
    "commandCompleted",
    "awaitingInput",
    "sleeping",
  ];
  for (const stage of stages) {
    for (const t of [zhT, enT]) {
      const view = runningProgressView({ stage, atMs: 1_000 }, 61_001, t);
      expect(view?.text).not.toContain("Missing locale key");
      expect(view?.text.length).toBeGreaterThan(0);
    }
  }
});
