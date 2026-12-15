import assert from "node:assert/strict";
import { it } from "node:test";
import { deflateRawSync } from "node:zlib";
import { SessionLog, type WireEvent } from "../src/session-log.ts";

function journal(start = 0) {
  return new SessionLog(
    { version: 4, id: "resume", createdAt: 0, isSeeded: false },
    {
      readLines: () => [],
      readJson: (_path, fallback) => fallback,
      writeLines: () => {},
      writeJson: () => {},
      appendLine: () => {},
    },
    () => {},
    start,
  );
}
interface Opening {
  epoch: string;
  cursor: number;
  resumedAfter?: number;
  hasMore: boolean;
  records: Array<{ type: "event"; event: WireEvent }>;
  projections: { values: Record<string, unknown> };
  assistantStream: { revision: number; activeAttempt?: { nextIndex: number; stream: unknown[] } };
}
function open(
  log: SessionLog,
  resume?: { epoch: string; cursor: number },
  window?: { maxMessages?: number; turnWindow?: { minMessages: number; minTurns: number } },
) {
  const frames: unknown[] = [];
  let close = () => {};
  log.follow(
    {
      id: "test",
      closed: false,
      push: (frame) => frames.push(structuredClone(frame)),
      end: () => close(),
      fail: () => close(),
      onClose: (listener) => {
        close = listener;
      },
    },
    { assistantStream: true, ...(resume ? { resume } : {}), ...(window ?? {}) },
  );
  close();
  return frames[0] as Opening;
}

it("resumes only a continuous generation and keeps the epoch across prepended pages", () => {
  const log = journal(100);
  log.append("turn/start", { turn: 0 });
  log.append("user/message", { text: "old" });
  const snapshot = open(log);
  const resume = { epoch: snapshot.epoch, cursor: snapshot.cursor };
  assert.deepEqual(open(log, resume).records, []);
  log.append("assistant/message", { text: "new" });
  assert.deepEqual(
    open(log, resume).records.map((r) => r.event.seq),
    [102],
  );
  log.prepend([{ type: "turn/end", seq: 0, time: 0, data: { turn: -1 } }]);
  assert.equal(open(log, resume).resumedAfter, 101);
  for (const cursor of [97, 104, 101.5]) {
    assert.equal(open(log, { epoch: resume.epoch, cursor }).resumedAfter, undefined);
  }
  const restarted = journal(100);
  restarted.append("turn/start", { turn: 0 });
  restarted.append("user/message", { text: "same length, different history" });
  assert.equal(open(restarted, resume).resumedAfter, undefined);
  log.reset();
  log.append("turn/start", { turn: 1 });
  log.append("user/message", { text: "rewritten" });
  assert.equal(open(log, resume).resumedAfter, undefined);
});

it("restores non-durable assistant and tool baselines even at an unchanged durable cursor", () => {
  const log = journal();
  log.append("turn/start", { turn: 0 });
  log.startAttempt(0, 0);
  const snapshot = open(log);
  log.chunk({ type: "text-delta", text: "while away" });
  log.setProjection("codexhostToolOutput", { tool: "latest live output" });
  const resumed = open(log, snapshot);
  assert.deepEqual(resumed.records, []);
  assert.equal(resumed.assistantStream.activeAttempt?.nextIndex, 1);
  assert.equal(resumed.assistantStream.revision, 2);
  assert.deepEqual(resumed.projections.values.codexhostToolOutput, { tool: "latest live output" });
  log.endAttempt(undefined);
  assert.equal(open(log, snapshot).assistantStream.activeAttempt, undefined);
});

it("measures complete opening bytes before and after resuming", () => {
  const log = journal();
  for (let i = 0; i < 60; i++) {
    log.append("turn/start", { turn: i }, {}, i);
    log.append("user/message", { text: `question ${i}` }, { surfaceOp: "append" }, i);
    log.append(
      "assistant/message",
      { text: `answer ${i}: ${"history ".repeat(500)}` },
      { surfaceOp: "append" },
      i,
    );
    log.append("turn/end", { turn: i }, {}, i);
  }
  const held = open(log);
  const bytes = (frame: Opening) => {
    const body = JSON.stringify(frame);
    return { json: Buffer.byteLength(body), deflate: deflateRawSync(body, { level: 3 }).length };
  };
  for (const scenario of ["unchanged", "new-message", "stream-only"]) {
    const cache = open(log);
    if (scenario === "new-message")
      log.append("user/message", { text: "new since leaving" }, { surfaceOp: "append" }, 100);
    if (scenario === "stream-only") {
      log.startAttempt(60, 0);
      log.chunk({ type: "text-delta", text: "streaming while away" });
    }
    const full = open(log),
      resumed = open(log, cache);
    console.log(
      "RESUME_BYTES",
      scenario,
      JSON.stringify({ before: bytes(full), after: bytes(resumed) }),
    );
    assert.ok(bytes(resumed).json < bytes(full).json / 10);
    assert.equal(resumed.records.length, scenario === "new-message" ? 1 : 0);
  }
  assert.ok(held.records.length > 0);
});

it("bounds initial snapshot bytes on turn boundaries, keeps at least one full turn, and paginates backward", () => {
  const log = journal();
  const chunk = "x".repeat(1_200_000);
  for (let turn = 0; turn < 6; turn += 1) {
    log.append("turn/start", { turn }, {}, turn);
    log.append("user/message", { text: `prompt ${turn}` }, { surfaceOp: "append" }, turn);
    log.append("tool/result", { turn, output: chunk }, {}, turn);
    log.append("assistant/message", { text: `reply ${turn}` }, { surfaceOp: "append" }, turn);
    log.append("turn/end", { turn }, {}, turn);
  }

  const snapshot = open(log, undefined, {
    maxMessages: 500,
    turnWindow: { minMessages: 50, minTurns: 2 },
  });
  assert.equal(snapshot.hasMore, true);
  assert.equal(snapshot.records[0]?.event.type, "turn/start");
  assert.ok(
    Buffer.byteLength(JSON.stringify(snapshot.records), "utf8") <= 4 * 1024 * 1024,
    "initial snapshot records should stay within the 4 MiB byte budget",
  );

  // Page backwards until the entire history is recovered in order without gaps or mid-turn splits.
  let collected = [...snapshot.records];
  let hasMore = snapshot.hasMore;
  while (hasMore) {
    const firstSeq = collected[0]?.event.seq;
    assert.ok(firstSeq !== undefined);
    const page = log.page(snapshot.cursor, firstSeq, { maxMessages: 500 });
    const records = page.records as Array<{ type: "event"; event: WireEvent }>;
    assert.ok(records.length > 0);
    assert.equal(records[0]?.event.type, "turn/start");
    collected = [...records, ...collected];
    hasMore = page.hasMore;
  }
  assert.deepEqual(
    collected.map((r) => r.event.seq),
    log.events.map((e) => e.seq),
  );

  // When the latest turn alone exceeds the byte budget, preserve that full turn and mark hasMore.
  const oversized = journal();
  oversized.append("turn/start", { turn: 0 }, {}, 0);
  oversized.append("user/message", { text: "older" }, { surfaceOp: "append" }, 0);
  oversized.append("assistant/message", { text: "older reply" }, { surfaceOp: "append" }, 0);
  oversized.append("turn/end", { turn: 0 }, {}, 0);
  oversized.append("turn/start", { turn: 1 }, {}, 1);
  oversized.append("user/message", { text: "huge turn" }, { surfaceOp: "append" }, 1);
  oversized.append("tool/result", { turn: 1, output: "y".repeat(5 * 1024 * 1024) }, {}, 1);
  oversized.append("assistant/message", { text: "huge reply" }, { surfaceOp: "append" }, 1);
  oversized.append("turn/end", { turn: 1 }, {}, 1);

  const hugeSnapshot = open(oversized, undefined, {
    maxMessages: 500,
    turnWindow: { minMessages: 50, minTurns: 2 },
  });
  assert.equal(hugeSnapshot.hasMore, true);
  assert.equal(hugeSnapshot.records[0]?.event.type, "turn/start");
  assert.deepEqual(hugeSnapshot.records[0]?.event.data, { turn: 1 });
  assert.equal(hugeSnapshot.records.length, 5);
  const older = oversized.page(hugeSnapshot.cursor, hugeSnapshot.records[0]?.event.seq, {
    maxMessages: 500,
  });
  assert.equal(older.hasMore, false);
  assert.equal(older.records.length, 4);
});
