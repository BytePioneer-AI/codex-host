import { describe, expect, it } from "vitest";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import enDict from "../src/client/schedules/locales/en.json";
import zhDict from "../src/client/schedules/locales/zh.json";
import { formatNextRunTime } from "../src/client/schedules/format.ts";

function makeTranslator(dict: Record<string, string>): TranslateNS<"codexhostSchedules"> {
  return ((key: string, params?: Record<string, string | number>) => {
    let text = dict[key] ?? key;
    if (params) {
      for (const [paramKey, value] of Object.entries(params)) {
        text = text.replaceAll(`{${paramKey}}`, String(value));
      }
    }
    return text;
  }) as TranslateNS<"codexhostSchedules">;
}

const tEn = makeTranslator(enDict);
const tZh = makeTranslator(zhDict);

describe("formatNextRunTime", () => {
  // Base reference: Wednesday, 2026-04-22 08:00:00 in Asia/Shanghai (UTC+8)
  const shanghaiNowMs = Date.parse("2026-04-22T08:00:00+08:00");

  it("formats same-day times as Today in Chinese and English", () => {
    const targetMs = Date.parse("2026-04-22T09:30:00+08:00");
    expect(
      formatNextRunTime(targetMs, tZh, {
        timezone: "Asia/Shanghai",
        locale: "zh",
        nowMs: shanghaiNowMs,
      }),
    ).toBe("今天 09:30");
    expect(
      formatNextRunTime(targetMs, tEn, {
        timezone: "Asia/Shanghai",
        locale: "en",
        nowMs: shanghaiNowMs,
      }),
    ).toBe("Today 09:30");
  });

  it("formats next-day times as Tomorrow in Chinese and English", () => {
    const targetMs = Date.parse("2026-04-23T09:30:00+08:00");
    expect(
      formatNextRunTime(targetMs, tZh, {
        timezone: "Asia/Shanghai",
        locale: "zh",
        nowMs: shanghaiNowMs,
      }),
    ).toBe("明天 09:30");
    expect(
      formatNextRunTime(targetMs, tEn, {
        timezone: "Asia/Shanghai",
        locale: "en",
        nowMs: shanghaiNowMs,
      }),
    ).toBe("Tomorrow 09:30");
  });

  it("formats midnight as 00:00 using 24-hour h23 clock", () => {
    const targetMs = Date.parse("2026-04-23T00:00:00+08:00");
    expect(
      formatNextRunTime(targetMs, tZh, {
        timezone: "Asia/Shanghai",
        locale: "zh",
        nowMs: shanghaiNowMs,
      }),
    ).toBe("明天 00:00");
  });

  it("formats 2 to 6 days ahead as weekday + HH:mm in Chinese and English", () => {
    // 2026-04-24 is Friday (+2d), 2026-04-26 is Sunday (+4d), 2026-04-27 is Monday (+5d), 2026-04-28 is Tuesday (+6d)
    const fridayMs = Date.parse("2026-04-24T09:30:00+08:00");
    const sundayMs = Date.parse("2026-04-26T18:05:00+08:00");
    const mondayMs = Date.parse("2026-04-27T09:30:00+08:00");
    const tuesdayMs = Date.parse("2026-04-28T09:30:00+08:00");

    expect(
      formatNextRunTime(fridayMs, tZh, {
        timezone: "Asia/Shanghai",
        locale: "zh",
        nowMs: shanghaiNowMs,
      }),
    ).toBe("周五 09:30");
    expect(
      formatNextRunTime(sundayMs, tZh, {
        timezone: "Asia/Shanghai",
        locale: "zh",
        nowMs: shanghaiNowMs,
      }),
    ).toBe("周日 18:05");
    expect(
      formatNextRunTime(mondayMs, tZh, {
        timezone: "Asia/Shanghai",
        locale: "zh",
        nowMs: shanghaiNowMs,
      }),
    ).toBe("周一 09:30");
    expect(
      formatNextRunTime(tuesdayMs, tZh, {
        timezone: "Asia/Shanghai",
        locale: "zh",
        nowMs: shanghaiNowMs,
      }),
    ).toBe("周二 09:30");

    expect(
      formatNextRunTime(mondayMs, tEn, {
        timezone: "Asia/Shanghai",
        locale: "en",
        nowMs: shanghaiNowMs,
      }),
    ).toBe("Mon 09:30");
    expect(
      formatNextRunTime(sundayMs, tEn, {
        timezone: "Asia/Shanghai",
        locale: "en",
        nowMs: shanghaiNowMs,
      }),
    ).toBe("Sun 18:05");
  });

  it("falls back to date + time without year when 7+ days ahead in the same year", () => {
    const sevenDaysMs = Date.parse("2026-04-29T09:30:00+08:00");
    const mayFirstMs = Date.parse("2026-05-01T09:30:00+08:00");

    const zhSeven = formatNextRunTime(sevenDaysMs, tZh, {
      timezone: "Asia/Shanghai",
      locale: "zh",
      nowMs: shanghaiNowMs,
    });
    expect(zhSeven).toBe("04/29 09:30");

    const zhMay = formatNextRunTime(mayFirstMs, tZh, {
      timezone: "Asia/Shanghai",
      locale: "zh",
      nowMs: shanghaiNowMs,
    });
    expect(zhMay).toBe("05/01 09:30");

    const enMay = formatNextRunTime(mayFirstMs, tEn, {
      timezone: "Asia/Shanghai",
      locale: "en",
      nowMs: shanghaiNowMs,
    });
    expect(enMay).toContain("05/01");
    expect(enMay).toContain("09:30");
    expect(enMay).not.toContain("2026");
  });

  it("includes year when falling back across a year boundary", () => {
    const decNowMs = Date.parse("2026-12-28T10:00:00+08:00");
    const janTargetMs = Date.parse("2027-01-05T09:30:00+08:00");

    const zhCrossYear = formatNextRunTime(janTargetMs, tZh, {
      timezone: "Asia/Shanghai",
      locale: "zh",
      nowMs: decNowMs,
    });
    expect(zhCrossYear).toContain("2027");
    expect(zhCrossYear).toContain("01/05");
    expect(zhCrossYear).toContain("09:30");

    const enCrossYear = formatNextRunTime(janTargetMs, tEn, {
      timezone: "Asia/Shanghai",
      locale: "en",
      nowMs: decNowMs,
    });
    expect(enCrossYear).toContain("2027");
    expect(enCrossYear).toContain("09:30");
  });

  it("falls back to timestamp when target day is in the past", () => {
    const pastMs = Date.parse("2026-04-21T09:30:00+08:00");
    expect(
      formatNextRunTime(pastMs, tZh, {
        timezone: "Asia/Shanghai",
        locale: "zh",
        nowMs: shanghaiNowMs,
      }),
    ).toBe("04/21 09:30");
  });

  it("computes natural day boundaries in the target timezone across UTC midnight", () => {
    // 2026-04-20T17:00:00Z is Apr 20 17:00 in UTC, but Apr 21 01:00 in Asia/Shanghai.
    // 2026-04-21T01:30:00Z is Apr 21 01:30 in UTC (Tomorrow), and Apr 21 09:30 in Asia/Shanghai (Today).
    const nowMs = Date.parse("2026-04-20T17:00:00Z");
    const targetMs = Date.parse("2026-04-21T01:30:00Z");

    expect(
      formatNextRunTime(targetMs, tZh, {
        timezone: "UTC",
        locale: "zh",
        nowMs,
      }),
    ).toBe("明天 01:30");
    expect(
      formatNextRunTime(targetMs, tEn, {
        timezone: "UTC",
        locale: "en",
        nowMs,
      }),
    ).toBe("Tomorrow 01:30");

    expect(
      formatNextRunTime(targetMs, tZh, {
        timezone: "Asia/Shanghai",
        locale: "zh",
        nowMs,
      }),
    ).toBe("今天 09:30");
    expect(
      formatNextRunTime(targetMs, tEn, {
        timezone: "Asia/Shanghai",
        locale: "en",
        nowMs,
      }),
    ).toBe("Today 09:30");
  });

  it("handles DST spring-forward and fall-back natural day boundaries accurately", () => {
    // America/New_York springs forward on 2026-03-08 (23-hour day)
    const beforeSpringMs = Date.parse("2026-03-07T14:00:00-05:00");
    const springDayMs = Date.parse("2026-03-08T09:30:00-04:00");
    expect(
      formatNextRunTime(springDayMs, tEn, {
        timezone: "America/New_York",
        locale: "en",
        nowMs: beforeSpringMs,
      }),
    ).toBe("Tomorrow 09:30");

    // America/New_York falls back on 2026-11-01 (25-hour day)
    const beforeFallMs = Date.parse("2026-10-31T08:00:00-04:00");
    const fallDayMs = Date.parse("2026-11-01T09:30:00-05:00");
    expect(
      formatNextRunTime(fallDayMs, tEn, {
        timezone: "America/New_York",
        locale: "en",
        nowMs: beforeFallMs,
      }),
    ).toBe("Tomorrow 09:30");
  });
});
