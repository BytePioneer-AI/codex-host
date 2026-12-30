import { describe, expect, it } from "vitest";
import {
  SCHEDULE_MAX_PROMPT_BYTES,
  computeNextScheduleRunAt,
  formatScheduleDeliveryMessage,
  formatZonedDatetimeLocal,
  groupMessageSchema,
  isScheduleNoReply,
  isValidIanaTimezone,
  parseCronExpression,
  parseScheduleDeliveryMessage,
  parseZonedIsoTimestamp,
  previewScheduleRuns,
  sameNewThreadCreationConfig,
  scheduleRecordSchema,
  validateScheduleTrigger,
  type ScheduleTrigger,
} from "../src/index.js";

describe("schedules-pure time engine & contracts", () => {
  it("validates IANA timezones and rejects invalid identifiers", () => {
    expect(isValidIanaTimezone("UTC")).toBe(true);
    expect(isValidIanaTimezone("Asia/Shanghai")).toBe(true);
    expect(isValidIanaTimezone("America/New_York")).toBe(true);
    expect(isValidIanaTimezone("Invalid/Timezone")).toBe(false);
    expect(isValidIanaTimezone("+08:00")).toBe(false);
    expect(isValidIanaTimezone("")).toBe(false);
    expect(isValidIanaTimezone(" UTC ")).toBe(false);
  });

  it("computes once, every, daily, weekly, and cron schedules accurately", () => {
    const base = Date.parse("2026-06-15T10:00:00Z"); // Monday

    // once
    expect(
      computeNextScheduleRunAt({ kind: "once", runAt: base + 60_000, timezone: "UTC" }, base),
    ).toBe(base + 60_000);
    expect(computeNextScheduleRunAt({ kind: "once", runAt: base, timezone: "UTC" }, base)).toBe(
      null,
    );

    // every (with anchorAt)
    const everyTrigger: ScheduleTrigger = {
      kind: "every",
      intervalMinutes: 15,
      anchorAt: Date.parse("2026-06-15T00:00:00Z"),
      timezone: "UTC",
    };
    expect(computeNextScheduleRunAt(everyTrigger, base)).toBe(Date.parse("2026-06-15T10:15:00Z"));
    expect(previewScheduleRuns(everyTrigger, base, 3)).toEqual([
      Date.parse("2026-06-15T10:15:00Z"),
      Date.parse("2026-06-15T10:30:00Z"),
      Date.parse("2026-06-15T10:45:00Z"),
    ]);

    // daily in Asia/Shanghai (UTC+8)
    const dailyTrigger: ScheduleTrigger = {
      kind: "daily",
      hour: 9,
      minute: 30,
      timezone: "Asia/Shanghai",
    };
    // 2026-06-15T01:00:00Z is 09:00 Asia/Shanghai -> next is 09:30 same day (01:30Z)
    expect(computeNextScheduleRunAt(dailyTrigger, Date.parse("2026-06-15T01:00:00Z"))).toBe(
      Date.parse("2026-06-15T01:30:00Z"),
    );
    // At 01:30Z (09:30 Shanghai) -> next is next day 01:30Z
    expect(computeNextScheduleRunAt(dailyTrigger, Date.parse("2026-06-15T01:30:00Z"))).toBe(
      Date.parse("2026-06-16T01:30:00Z"),
    );

    // weekly (Wednesday=3, Friday=5 at 08:00 UTC)
    const weeklyTrigger: ScheduleTrigger = {
      kind: "weekly",
      weekdays: [3, 5],
      hour: 8,
      minute: 0,
      timezone: "UTC",
    };
    expect(previewScheduleRuns(weeklyTrigger, base, 3)).toEqual([
      Date.parse("2026-06-17T08:00:00Z"), // Wed
      Date.parse("2026-06-19T08:00:00Z"), // Fri
      Date.parse("2026-06-24T08:00:00Z"), // next Wed
    ]);

    // cron macros & expressions
    expect(parseCronExpression("@hourly")?.minutes).toEqual([0]);
    expect(parseCronExpression("@daily")?.hours).toEqual([0]);
    expect(parseCronExpression("@weekly")?.daysOfWeek).toEqual([0]);
    expect(
      computeNextScheduleRunAt(
        { kind: "cron", expression: "30 14 * * MON-FRI", timezone: "UTC" },
        base,
      ),
    ).toBe(Date.parse("2026-06-15T14:30:00Z"));
  });

  it.each([
    ["0 9 */2 * MON-FRI", "2026-06-23T09:00:00Z"], // Skip Sunday the 21st and Monday the 22nd.
    ["0 9 21 * */2", "2026-06-21T09:00:00Z"], // Sunday the 21st, not Saturday the 20th.
    ["0 9 */7 MAY FRI", "2037-05-01T09:00:00Z"], // The next May starting on a Friday.
  ])("requires both day fields to match a stepped star in %s", (expression, expected) => {
    const after = Date.parse("2026-06-19T10:00:00Z");
    expect(computeNextScheduleRunAt({ kind: "cron", expression, timezone: "UTC" }, after)).toBe(
      Date.parse(expected),
    );
  });

  it("handles DST spring-forward gap and fall-back overlap cleanly in America/New_York", () => {
    // 2026-03-08: America/New_York springs forward 02:00 EST -> 03:00 EDT (07:00Z).
    // 02:30 local does not exist; Temporal "compatible" shifts forward by the 1h gap to 03:30 EDT (07:30Z).
    const springDaily: ScheduleTrigger = {
      kind: "daily",
      hour: 2,
      minute: 30,
      timezone: "America/New_York",
    };
    const beforeGap = Date.parse("2026-03-08T06:30:00Z"); // 01:30 EST
    const springRun = computeNextScheduleRunAt(springDaily, beforeGap);
    expect(springRun).toBe(Date.parse("2026-03-08T07:30:00Z")); // 03:30 EDT
    // Next day returns to 02:30 EDT (06:30Z)
    expect(computeNextScheduleRunAt(springDaily, springRun!)).toBe(
      Date.parse("2026-03-09T06:30:00Z"),
    );

    // 2026-11-01: America/New_York falls back 02:00 EDT -> 01:00 EST.
    // 01:30 occurs twice: 05:30Z (EDT) and 06:30Z (EST). Must fire ONCE at the first occurrence (05:30Z).
    const fallDaily: ScheduleTrigger = {
      kind: "daily",
      hour: 1,
      minute: 30,
      timezone: "America/New_York",
    };
    const beforeOverlap = Date.parse("2026-11-01T05:00:00Z"); // 01:00 EDT
    const firstOverlapRun = computeNextScheduleRunAt(fallDaily, beforeOverlap);
    expect(firstOverlapRun).toBe(Date.parse("2026-11-01T05:30:00Z")); // 01:30 EDT
    // After firing at 05:30Z, must NOT fire again at 06:30Z (01:30 EST); jumps to Nov 2 01:30 EST (06:30Z).
    expect(computeNextScheduleRunAt(fallDaily, firstOverlapRun!)).toBe(
      Date.parse("2026-11-02T06:30:00Z"),
    );
  });

  it("enforces the 5-minute minimum interval on every and cron triggers", () => {
    const now = Date.parse("2026-06-15T10:00:00Z");
    expect(
      validateScheduleTrigger({ kind: "every", intervalMinutes: 4, timezone: "UTC" }, now).ok,
    ).toBe(false);
    expect(
      validateScheduleTrigger({ kind: "every", intervalMinutes: 5, timezone: "UTC" }, now).ok,
    ).toBe(true);

    expect(
      validateScheduleTrigger({ kind: "cron", expression: "* * * * *", timezone: "UTC" }, now).ok,
    ).toBe(false);
    expect(
      validateScheduleTrigger({ kind: "cron", expression: "*/2 * * * *", timezone: "UTC" }, now).ok,
    ).toBe(false);
    expect(
      validateScheduleTrigger({ kind: "cron", expression: "0,4 * * * *", timezone: "UTC" }, now).ok,
    ).toBe(false);
    expect(
      validateScheduleTrigger({ kind: "cron", expression: "*/5 * * * *", timezone: "UTC" }, now).ok,
    ).toBe(true);
    expect(
      validateScheduleTrigger({ kind: "cron", expression: "@hourly", timezone: "UTC" }, now).ok,
    ).toBe(true);

    // The first occurrence is in May 2037. The interval still applies on that day.
    const sparse = { kind: "cron", timezone: "UTC" } as const;
    expect(validateScheduleTrigger({ ...sparse, expression: "0,1 9 */7 MAY FRI" }, now).ok).toBe(
      false,
    );
    expect(validateScheduleTrigger({ ...sparse, expression: "0,5 9 */7 MAY FRI" }, now).ok).toBe(
      true,
    );

    // Prototype property names must never throw TypeError when looked up in CRON_MACROS
    expect(parseCronExpression("constructor")).toBeNull();
    expect(parseCronExpression("__proto__")).toBeNull();
    expect(
      validateScheduleTrigger({ kind: "cron", expression: "constructor", timezone: "UTC" }, now).ok,
    ).toBe(false);

    // DST spring-forward gap: after 02:00 runs at 07:00Z (local 03:00), 02:30 (07:30Z) must not be skipped
    expect(
      computeNextScheduleRunAt(
        { kind: "cron", expression: "0,30 2 * * *", timezone: "America/New_York" },
        Date.parse("2026-03-08T07:00:00Z"),
      ),
    ).toBe(Date.parse("2026-03-08T07:30:00Z"));

    // Offset-less ISO timestamps honor the explicit IANA timezone
    expect(parseZonedIsoTimestamp("2026-12-25T09:00:00", "Asia/Shanghai")).toBe(
      Date.parse("2026-12-25T01:00:00Z"),
    );
    expect(formatZonedDatetimeLocal(Date.parse("2026-12-25T01:00:00Z"), "Asia/Shanghai")).toBe(
      "2026-12-25T09:00",
    );
    expect(
      sameNewThreadCreationConfig(
        { kind: "new_thread", sessionMode: "reuse", harnessId: "codex", cwd: "/a" },
        { kind: "new_thread", sessionMode: "reuse", harnessId: "codex", cwd: "/b" },
      ),
    ).toBe(false);
  });

  it.each(["2027-02-29T09:00:00Z", "2027-02-30T09:00:00Z", "2027-04-31T09:00:00+08:00"])(
    "rejects impossible calendar dates with explicit offsets: %s",
    (stamp) => {
      expect(parseZonedIsoTimestamp(stamp, "Asia/Shanghai")).toBeNull();
    },
  );

  it("does not let a space separator reinterpret a pre-epoch year as a future year", () => {
    expect(parseZonedIsoTimestamp("0049-03-31 09:00:00+08:00", "UTC")).toBeNull();
    expect(parseZonedIsoTimestamp("0049-03-31T09:00:00+08:00", "UTC")).toBeNull();
  });

  it.each([
    ["2028-02-29T09:00:00Z", "2028-02-29T09:00:00Z"],
    ["2028-02-29 09:00:00+0800", "2028-02-29T01:00:00Z"],
    ["2027-04-30 09:00:00+08:00", "2027-04-30T01:00:00Z"],
    ["2027-04-30T09:00:00+08:00", "2027-04-30T01:00:00Z"],
  ])("preserves valid absolute timestamps: %s", (stamp, utc) => {
    expect(parseZonedIsoTimestamp(stamp, "America/New_York")).toBe(Date.parse(utc));
  });

  it("jumps directly across multi-year offline gaps without stalling", () => {
    const start = performance.now();
    // 10 years offline on a 5-minute interval
    const anchor = Date.parse("2020-01-01T00:00:00Z");
    const tenYearsLater = Date.parse("2030-06-15T12:03:00Z");
    expect(
      computeNextScheduleRunAt(
        { kind: "every", intervalMinutes: 5, anchorAt: anchor, timezone: "UTC" },
        tenYearsLater,
      ),
    ).toBe(Date.parse("2030-06-15T12:05:00Z"));

    // Leap-day cron expression (Feb 29) jumping across 4 years
    expect(
      computeNextScheduleRunAt(
        { kind: "cron", expression: "0 0 29 2 *", timezone: "UTC" },
        Date.parse("2024-03-01T00:00:00Z"),
      ),
    ).toBe(Date.parse("2028-02-29T00:00:00Z"));

    expect(performance.now() - start).toBeLessThan(200);
  });

  it("formats and parses direct-thread schedule delivery envelopes and silent markers", () => {
    const formatted = formatScheduleDeliveryMessage({
      id: "11111111-1111-4111-8111-111111111111",
      runNumber: 42,
      name: 'Daily "Ops" \\ Check',
      prompt: "Check service health\nand report anomalies.",
    });
    expect(formatted).toBe(
      '[codexhost schedule id=11111111-1111-4111-8111-111111111111 run=#42 name="Daily \\"Ops\\" \\\\ Check"]\nCheck service health\nand report anomalies.',
    );
    expect(parseScheduleDeliveryMessage(formatted)).toEqual({
      id: "11111111-1111-4111-8111-111111111111",
      runNumber: 42,
      name: 'Daily "Ops" \\ Check',
      prompt: "Check service health\nand report anomalies.",
    });
    expect(parseScheduleDeliveryMessage("normal message")).toBeNull();

    expect(isScheduleNoReply("[[NO_REPLY]]")).toBe(true);
    expect(isScheduleNoReply("  `[[NO_REPLY]]`  ")).toBe(true);
    expect(isScheduleNoReply("```\n[[NO_REPLY]]\n```")).toBe(true);
    expect(isScheduleNoReply("All clear [[NO_REPLY]]")).toBe(false);
  });

  it("validates GroupMessage optional schedule metadata while preserving senderType enum", () => {
    const roomId = "22222222-2222-4222-8222-222222222222";
    const parsed = groupMessageSchema.parse({
      roomId,
      seq: 1,
      messageId: "msg-1",
      senderType: "user",
      content: "Run daily check",
      mentionedMemberIds: [],
      hopCount: 0,
      schedule: {
        id: "11111111-1111-4111-8111-111111111111",
        name: "Daily check",
        runId: "run-1",
        runNumber: 3,
      },
      createdAt: "2026-06-15T00:00:00.000Z",
    });
    expect(parsed.senderType).toBe("user");
    expect(parsed.schedule?.runNumber).toBe(3);

    // Must reject adding non-standard senderType values
    expect(
      groupMessageSchema.safeParse({
        roomId,
        seq: 2,
        messageId: "msg-2",
        senderType: "schedule",
        content: "bad",
        mentionedMemberIds: [],
        hopCount: 0,
        createdAt: "2026-06-15T00:00:00.000Z",
      }).success,
    ).toBe(false);

    // Prompt size ceiling enforced on scheduleRecordSchema
    expect(
      scheduleRecordSchema.safeParse({
        formatVersion: 1,
        id: "11111111-1111-4111-8111-111111111111",
        name: "Too large",
        prompt: "a".repeat(SCHEDULE_MAX_PROMPT_BYTES + 1),
        enabled: true,
        status: "active",
        trigger: { kind: "every", intervalMinutes: 5, timezone: "UTC" },
        target: { kind: "thread", threadId: "thread-1" },
        busyPolicy: "queue",
        misfirePolicy: "skip",
        silentNoReply: true,
        completedRuns: 0,
        consecutiveFailures: 0,
        runNumber: 0,
        checkedThrough: 1,
        nextRunAt: 2,
        createdBy: "user",
        createdAt: 1,
        updatedAt: 1,
      }).success,
    ).toBe(false);
  });
});
