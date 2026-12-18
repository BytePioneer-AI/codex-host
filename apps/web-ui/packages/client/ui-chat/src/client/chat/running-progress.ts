import type { Translate } from "@deepseek-ai/dsh-client-ui-slots";
import type { NativeThreadProgress, NativeThreadProgressStage } from "@codexhost/shared-contracts";
import {
  formatMessageClock,
  formatRunDuration,
  type ClockTranslate,
  type RunDurationTranslate,
} from "./message-chrome.ts";

export type RunningProgressTranslate = Translate<
  | "chat.progress.none"
  | "chat.progress.lastPhase"
  | "chat.progress.elapsedAgo"
  | "chat.progress.sleepWakeAt"
  | "chat.progress.stage.replyStarted"
  | "chat.progress.stage.replyReceived"
  | "chat.progress.stage.toolStarted"
  | "chat.progress.stage.toolCompleted"
  | "chat.progress.stage.commandCompleted"
  | "chat.progress.stage.awaitingInput"
  | "chat.progress.stage.sleeping"
  | "chat.progress.stage.sleepStarted"
>;

export type RunningProgressTranslateSeat = RunningProgressTranslate &
  ClockTranslate &
  RunDurationTranslate;

export interface RunningProgressView {
  readonly kind: "progress" | "sleep" | "none";
  /** Stable wording: it changes only when a progress event arrives, so it is safe to announce. */
  readonly text: string;
  /** Age of the confirmed event. It changes every second, so it must stay outside live regions. */
  readonly elapsed?: string;
}

/** Local IANA timezone name for expected wake-up labels; UTC when unavailable. */
export function localTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone && zone.length > 0 ? zone : "UTC";
  } catch {
    return "UTC";
  }
}

function stageLabel(
  stage: NativeThreadProgressStage | "sleepStarted",
  t: RunningProgressTranslate,
): string {
  switch (stage) {
    case "replyStarted":
      return t("chat.progress.stage.replyStarted");
    case "replyReceived":
      return t("chat.progress.stage.replyReceived");
    case "toolStarted":
      return t("chat.progress.stage.toolStarted");
    case "toolCompleted":
      return t("chat.progress.stage.toolCompleted");
    case "commandCompleted":
      return t("chat.progress.stage.commandCompleted");
    case "awaitingInput":
      return t("chat.progress.stage.awaitingInput");
    case "sleeping":
      return t("chat.progress.stage.sleeping");
    case "sleepStarted":
      return t("chat.progress.stage.sleepStarted");
  }
}

/** Largest timestamp a JS `Date` can represent. */
const MAX_DATE_MS = 8.64e15;
/** A millisecond value that is finite, non-negative and representable as a date. */
const isDateMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_DATE_MS;

/**
 * Describe the last confirmed progress of a running native Codex Turn. A wake
 * time is shown only when the native start time and duration are reliable and
 * their sum is a representable date.
 * @param progress - Last progress published by the Host.
 * @param now - Current wall-clock time in milliseconds.
 * @param t - Translate seat supplying progress, clock and duration templates.
 * @param timeZone - IANA timezone named next to the wake time.
 * @param stale - The connection is unconfirmed, so cached progress is reported as history only.
 * @returns stable wording plus the per-second age of the confirmed event.
 */
export function runningProgressView(
  progress: NativeThreadProgress,
  now: number,
  t: RunningProgressTranslateSeat,
  timeZone: string = localTimeZone(),
  stale = false,
): RunningProgressView {
  const sleep = progress.sleep;
  if (!stale && (sleep || progress.stage === "sleeping")) {
    const text = stageLabel("sleeping", t);
    const startedAtMs = sleep?.startedAtMs;
    const durationMs = sleep?.durationMs;
    const expectedWakeAtMs =
      sleep?.expectedWakeAtMs ??
      (isDateMs(startedAtMs) && isDateMs(durationMs) ? startedAtMs + durationMs : undefined);
    if (!isDateMs(expectedWakeAtMs)) return { kind: "sleep", text };
    const time = formatMessageClock(expectedWakeAtMs, t);
    return {
      kind: "sleep",
      text: `${text} · ${t("chat.progress.sleepWakeAt", { time, timezone: timeZone })}`,
    };
  }
  if (progress.stage === undefined) return { kind: "none", text: t("chat.progress.none") };
  // While unconfirmed, a cached sleep only proves that the wait began, not that it continues.
  const phase =
    stale && progress.stage === "sleeping"
      ? stageLabel("sleepStarted", t)
      : stageLabel(progress.stage, t);
  const text = t("chat.progress.lastPhase", { phase });
  if (!isDateMs(progress.atMs)) return { kind: "progress", text };
  const duration = formatRunDuration(Math.max(0, now - progress.atMs), t)
    .map((part) => part.text)
    .join("");
  return { kind: "progress", text, elapsed: t("chat.progress.elapsedAgo", { duration }) };
}
