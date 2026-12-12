import { describe, expect, it } from "vitest";
import {
  harnessIdSchema,
  hostThreadIdSchema,
  type ThreadHandoffChainLink,
} from "@codexhost/shared-contracts";
import type { JsonObject } from "@codexhost/protocol-core";
import { buildHandoffReturn, type ReturnHistory } from "../src/thread-handoff-return-package.js";
import { MAX_HANDOFF_BYTES } from "../src/thread-handoff.js";

const origin = hostThreadIdSchema.parse("original");
const middle = hostThreadIdSchema.parse("second");
const source = hostThreadIdSchema.parse("latest");
const at = 1_800_000_000_000;
const edge = (from: typeof origin, to: typeof origin, time: number): ThreadHandoffChainLink => ({
  kind: "handoff",
  sourceThreadId: from,
  targetThreadId: to,
  createdAtMs: at + time,
  provider: "example-plugin",
});
const links = [edge(origin, middle, 10), edge(middle, source, 30)];
function turn(
  id: string,
  time: number,
  user: string,
  reply: string,
  status = "completed",
): JsonObject {
  return {
    id,
    status,
    completedAtMs: at + time,
    items: [
      { type: "userMessage", content: [{ type: "text", text: user }] },
      {
        type: "agentMessage",
        text: reply,
        phase: status === "interrupted" ? "commentary" : "final_answer",
      },
    ],
  };
}
const history = (threadId: typeof origin, turns: JsonObject[]): ReturnHistory => ({
  threadId,
  harnessId: harnessIdSchema.parse("codex"),
  cwd: "/project",
  turns,
  busy: false,
  archived: false,
});
const histories = [
  history(origin, [
    turn("old", 1, "original request", "old answer"),
    turn("parallel", 17, "private followup", "local work"),
  ]),
  history(middle, [
    turn("earlier", 2, "unrelated", "before transfer"),
    turn(
      "partial",
      25,
      "<handoff_context>old packet</handoff_context>\n\nnew requirement",
      "intermediate progress",
      "interrupted",
    ),
  ]),
  history(source, [turn("latest-turn", 40, "verify", "verification passed")]),
];
function build(rows = histories, chain = links, params = {}, targetTurnsAtDeparture?: number) {
  return buildHandoffReturn({
    params: { sourceThreadId: source, targetThreadId: origin, ...params },
    links: chain,
    histories: rows,
    ...(targetTurnsAtDeparture !== undefined ? { targetTurnsAtDeparture } : {}),
    workspace: "Git status: clean",
    children: [{ threadId: "child", title: "Review", harnessId: "pi", status: "waiting" }],
  });
}

describe("handoff return", () => {
  it.each([
    ["source", false],
    ["target", false],
    ["target", true],
  ] as const)(
    "requires a precise completion at a same-second %s boundary (known count: %s)",
    (side, knownCount) => {
      const ambiguous: JsonObject = {
        ...turn("ambiguous", 45, "same-second request", "same-second result"),
        completedAt: at / 1000,
      };
      delete ambiguous.completedAtMs;
      const rows =
        side === "source"
          ? [histories[0]!, histories[1]!, history(source, [ambiguous, ...histories[2]!.turns])]
          : [history(origin, [ambiguous]), ...histories.slice(1)];
      const count = knownCount ? rows[0]!.turns.length : undefined;
      const chain =
        count === undefined ? links : [{ ...links[0]!, provider: undefined }, links[1]!];
      expect(() => build(rows, chain, {}, count)).toThrow(
        expect.objectContaining({ code: "UNSUPPORTED" }),
      );
      ambiguous.completedAtMs = at + 45;
      expect(build(rows, chain, {}, count).handoffReturn.preview).toContain(
        side === "source" ? "same-second result" : "also produced new turns",
      );
    },
  );

  it.each(["startedAt", "startedAtMs"] as const)(
    "invalidates confirmation when a corrected %s changes whether input crosses registration",
    (field) => {
      const work = turn("work", 40, "straddling request", "result");
      const rows = [histories[0]!, histories[1]!, history(source, [work])];
      const first = build(rows);
      expect(first.handoffReturn.preview).toContain("straddling request");
      work[field] = field === "startedAt" ? at / 1000 - 1 : at + 25;
      expect(() => build(rows, links, { previewRevision: first.previewRevision })).toThrow(
        expect.objectContaining({ code: "CONFLICT" }),
      );
      expect(build(rows).handoffReturn.preview).not.toContain("straddling request");
    },
  );
  it("rejects a confirmed packet after an intermediate leg advances with the same source Turn", () => {
    const preview = build();
    const changed = [
      histories[0]!,
      history(middle, [
        ...histories[1]!.turns,
        turn("later-work", 42, "check once more", "new result"),
      ]),
      histories[2]!,
    ];
    expect(() =>
      build(changed, links, {
        lastTurnId: preview.lastTurnId,
        previewRevision: preview.previewRevision,
      }),
    ).toThrow(expect.objectContaining({ code: "CONFLICT" }));
  });

  it("rejects a previous head after its work is handed off again", () => {
    const newest = hostThreadIdSchema.parse("newest");
    expect(() =>
      build([...histories, history(newest, [])], [...links, edge(source, newest, 50)]),
    ).toThrow(expect.objectContaining({ code: "CONFLICT" }));
  });
  it("returns the chronological delta across two legs, retaining interrupted progress and noting parallel work", () => {
    const { handoffReturn, legCount, lastTurnId } = build();
    expect({ legCount, lastTurnId }).toEqual({ legCount: 2, lastTurnId: "latest-turn" });
    expect(handoffReturn).toMatchObject({
      includedTurns: 2,
      omittedTurns: 0,
      sourceThreadId: source,
    });
    const text = handoffReturn.preview;
    expect(text).toMatch(/new requirement[\s\S]*intermediate progress[\s\S]*verification passed/u);
    expect(text).toMatch(/target.*also.*turn/iu);
    expect(text).toContain("Git status: clean");
    expect(text).toContain("thread://child");
    for (const old of ["original request", "private followup", "before transfer", "old packet"])
      expect(text).not.toContain(old);
  });

  it("uses the most recent departure after returning and does not nest previous packets", () => {
    const secondTrip = [
      ...links,
      { ...edge(source, origin, 50), kind: "return" as const },
      edge(origin, source, 60),
    ];
    const rows = [
      ...histories.slice(0, 2),
      history(source, [
        turn("old", 40, "old followup", "first trip"),
        turn("later", 65, "<handoff_context>first trip</handoff_context>", "second trip"),
      ]),
    ];
    const { preview, includedTurns } = build(rows, secondTrip).handoffReturn;
    expect(includedTurns).toBe(1);
    expect(preview).toContain("second trip");
    expect(preview).not.toMatch(/first trip|intermediate progress|also produced/u);
  });

  it.each(["interrupted", "failed"])("pins the preview to the latest %s source Turn", (status) => {
    const last = turn("last-settled", 60, "check progress", "partial output", status);
    const rows = [...histories.slice(0, 2), history(source, [last])];
    expect(build(rows).lastTurnId).toBe("last-settled");
    const prior = build().lastTurnId;
    const advanced = [...histories.slice(0, 2), history(source, [...histories[2]!.turns, last])];
    expect(() => build(advanced, links, { lastTurnId: prior })).toThrow(
      expect.objectContaining({ code: "CONFLICT" }),
    );
  });

  it("retains a plugin Thread's first new user request even when it is a Markdown document", () => {
    const task = "# Changelog\n\n## Scope\nAlso verify the migration guide.";
    const rows = [histories[0]!, histories[1]!, history(source, [turn("work", 40, task, "done")])];
    expect(build(rows).handoffReturn.preview).toContain("Also verify the migration guide.");
  });

  it("preserves the UTF-8 budget and reports dropped turns", () => {
    const rows = [
      ...histories.slice(0, 2),
      history(
        source,
        Array.from({ length: 12 }, (_, i) =>
          turn(String(i), 40 + i, "问题".repeat(1000), "结论".repeat(2000)),
        ),
      ),
    ];
    const packet = build(rows).handoffReturn;
    expect(Buffer.byteLength(packet.preview)).toBeLessThanOrEqual(MAX_HANDOFF_BYTES);
    expect(packet.includedTurns + packet.omittedTurns).toBe(13);
    expect(packet.omittedTurns).toBeGreaterThan(0);
    expect(packet.preview).toContain("thread://child");
  });

  it.each([
    ["identical endpoints", { sourceThreadId: origin }, /different/i],
    ["already returned", { sourceThreadId: middle, targetThreadId: source }, /head/i],
    ["stale turn", { lastTurnId: "earlier" }, /last source Turn/i],
  ])("rejects %s", (_label, params, message) => {
    expect(() => build(histories, links, params as object)).toThrow(message as RegExp);
  });

  it("rejects empty deltas, a busy or archived target, a running source, and disconnected endpoints", () => {
    const [o, n, n2] = histories as [ReturnHistory, ReturnHistory, ReturnHistory];
    expect(() =>
      build([o, { ...n, turns: [] }, { ...n2, turns: [turn("old", 1, "old", "old")] }]),
    ).toThrow(/no new/i);
    expect(() => build([{ ...o, busy: true }, n, n2])).toThrow(/idle/i);
    expect(() => build([{ ...o, archived: true }, n, n2])).toThrow(/archived/i);
    expect(() => build([o, n, { ...n2, busy: true }])).toThrow(/source.*(idle|finished)/i);
    expect(() =>
      build([
        o,
        { ...n, turns: [...n.turns, turn("working", 50, "new work", "", "inProgress")] },
        n2,
      ]),
    ).toThrow(expect.objectContaining({ code: "THREAD_BUSY" }));
    expect(() => build(histories, [links[0]!])).toThrow(/chain/i);
  });
});
