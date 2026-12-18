import { expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { NativeThreadProgress, NativeThreadProgressStage } from "@codexhost/shared-contracts";
import { en, zh } from "../src/client/locale.ts";
import { formatMessageClock } from "../src/client/chat/message-chrome.ts";
import {
  runningProgressView,
  type RunningProgressTranslateSeat,
} from "../src/client/chat/running-progress.ts";
import { RunningStatus } from "../src/client/chat/RunningStatus.tsx";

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

it("renders last confirmed progress with elapsed time and missing-stage fallback", () => {
  const now = 1_000 + 14 * 60 * 1_000;
  expect(
    runningProgressView({ stage: "commandCompleted", atMs: 1_000 }, now, zhT, "Asia/Shanghai"),
  ).toEqual({
    kind: "progress",
    text: "上次可确认进展：上个命令已结束",
    elapsed: "14分0秒前",
  });
  expect(runningProgressView({}, now, zhT, "Asia/Shanghai")).toEqual({
    kind: "none",
    text: "暂无新进展",
  });
  expect(runningProgressView({}, now, enT, "UTC")).toEqual({
    kind: "none",
    text: "No new progress yet",
  });
  // No stage with a timestamp still falls back to "no new progress yet".
  expect(runningProgressView({ atMs: 1_000 }, now, zhT, "Asia/Shanghai").kind).toBe("none");
  const phaseOnly = runningProgressView({ stage: "toolStarted" }, now, zhT, "Asia/Shanghai");
  expect(phaseOnly).toEqual({ kind: "progress", text: "上次可确认进展：正在执行工具" });
});

it("keeps the per-second age out of the stable wording", () => {
  const progress = { stage: "commandCompleted" as const, atMs: 1_000 };
  const first = runningProgressView(progress, 61_000, zhT, "UTC");
  const next = runningProgressView(progress, 62_000, zhT, "UTC");
  expect(first.text).toBe(next.text);
  expect(first.elapsed).toBe("1分0秒前");
  expect(next.elapsed).toBe("1分1秒前");

  // A wake time does not move, so the whole sleep line is stable between ticks.
  const sleeping = {
    stage: "sleeping" as const,
    sleep: { startedAtMs: 1_000, durationMs: 3_600_000 },
  };
  expect(runningProgressView(sleeping, 2_000, zhT, "UTC")).toEqual(
    runningProgressView(sleeping, 9_000, zhT, "UTC"),
  );
});

it("renders scheduled sleep with expected wake time and timezone only when reliable", () => {
  const wakeAt = Date.now() + 3_600_000;
  const startedAt = wakeAt - 3_600_000;
  const time = formatMessageClock(wakeAt, zhT);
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
  expect(runningProgressView(sleeping, Date.now(), zhT, "Asia/Shanghai")).toEqual({
    kind: "sleep",
    text: `定时等待中 · 预计 ${time} 唤醒（Asia/Shanghai）`,
  });
  // Missing duration never invents a wake time.
  expect(
    runningProgressView(
      { stage: "sleeping", atMs: startedAt, sleep: { startedAtMs: startedAt } },
      Date.now(),
      zhT,
      "Asia/Shanghai",
    ),
  ).toEqual({ kind: "sleep", text: "定时等待中" });
});

it("omits the wake time when native sleep timing is missing or not a representable date", () => {
  const waiting: NativeThreadProgress = { stage: "sleeping" };
  // Without a native start time the wait is known, but not when it began or ends.
  expect(runningProgressView(waiting, 5_000, zhT, "UTC")).toEqual({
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
    const view = runningProgressView(progress, 5_000, enT, "UTC");
    expect(view).toEqual({ kind: "sleep", text: "Scheduled wait" });
    expect(view.text).not.toMatch(/NaN|Infinity/);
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
  expect(runningProgressView(sleeping, 121_000, zhT, "UTC", true)).toEqual({
    kind: "progress",
    text: "上次可确认进展：已开始定时等待",
    elapsed: "2分0秒前",
  });
  expect(runningProgressView(sleeping, 122_000, enT, "UTC", true)).toEqual({
    kind: "progress",
    text: "Last confirmed progress: Scheduled wait started",
    elapsed: "2m 1s ago",
  });
  for (const t of [zhT, enT]) {
    const view = runningProgressView(sleeping, 121_000, t, "UTC", true);
    expect(`${view.text}${view.elapsed ?? ""}`).not.toMatch(
      /定时等待中|唤醒|Scheduled wait ·|wake at/,
    );
  }
  expect(runningProgressView({ stage: "sleeping" }, 121_000, zhT, "UTC", true)).toEqual({
    kind: "progress",
    text: "上次可确认进展：已开始定时等待",
  });

  // The age of ordinary progress follows the real clock instead of freezing.
  const progress = { stage: "commandCompleted" as const, atMs: 1_000 };
  expect(runningProgressView(progress, 61_000, zhT, "UTC", true).elapsed).toBe("1分0秒前");
  expect(runningProgressView(progress, 361_000, zhT, "UTC", true).elapsed).toBe("6分0秒前");
  expect(runningProgressView({}, 61_000, zhT, "UTC", true)).toEqual({
    kind: "none",
    text: "暂无新进展",
  });
});

it("keeps the ticking age out of the live status region", () => {
  const region = (html: string, attribute: string) =>
    html.match(new RegExp(`<span[^>]*${attribute}[^>]*>(.*?)</span>`))?.[1] ?? "";
  const render = (progress: NativeThreadProgress, stale = false) =>
    renderToStaticMarkup(
      createElement(RunningStatus, {
        startTime: undefined,
        stale,
        progress,
        t: zhT as never,
      }),
    );
  const progress = { stage: "commandCompleted" as const, atMs: Date.now() - 61_000 };
  const html = render(progress);
  // Only stable wording is announced; the age changes every second.
  expect(region(html, 'role="status"')).toBe("正在处理 · 上次可确认进展：上个命令已结束");
  expect(region(html, 'data-chat-progress="progress"')).toMatch(
    /^上次可确认进展：上个命令已结束 · 1分\d秒前$/,
  );

  const sleeping: NativeThreadProgress = {
    stage: "sleeping",
    atMs: Date.now() - 61_000,
    sleep: { startedAtMs: Date.now() - 61_000, durationMs: 3_600_000 },
  };
  const unconfirmed = render(sleeping, true);
  expect(region(unconfirmed, 'role="status"')).toBe(
    "任务状态待确认 · 上次可确认进展：已开始定时等待",
  );
  expect(unconfirmed).not.toContain("定时等待中");
  expect(unconfirmed).not.toContain("唤醒");
  // While connected, the same cache still reports the scheduled wait with its wake time.
  expect(render(sleeping)).toContain("定时等待中 · 预计");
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
      const view = runningProgressView({ stage, atMs: 1_000 }, 61_000, t, "UTC");
      expect(view.text).not.toContain("Missing locale key");
      expect(view.text.length).toBeGreaterThan(0);
    }
  }
  expect(runningProgressView({ stage: "toolStarted", atMs: 1_000 }, 61_000, enT, "UTC")).toEqual({
    kind: "progress",
    text: "Last confirmed progress: Running a tool",
    elapsed: "1m 0s ago",
  });
  expect(
    runningProgressView(
      {
        stage: "sleeping",
        sleep: {
          startedAtMs: 1_000,
          durationMs: 60_000,
          expectedWakeAtMs: 61_000,
        },
      },
      2_000,
      enT,
      "America/New_York",
    ).text,
  ).toContain("America/New_York");
});
