import { describe, expect, it } from "vitest";
import type { JsonObject } from "@codexhost/protocol-core";
import type { DelegationControlApi } from "../src/delegation-types.js";
import {
  readOfficialThreadForDelegationMessages,
  readOfficialThreadWithRecentTurns,
} from "../src/official-thread-read.js";
import { bindOfficialThread, createFixture, stopFixture } from "./app-server-host-fixture.js";

type RecordedRequest = {
  method: string;
  params: JsonObject;
};

function attachOfficialResponder(
  fixture: ReturnType<typeof createFixture>,
  handler: (req: {
    id?: number | string;
    method?: string;
    params?: JsonObject;
  }) => JsonObject | null,
): RecordedRequest[] {
  const recorded: RecordedRequest[] = [];
  let buffer = "";
  fixture.official.stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        const req = JSON.parse(line) as {
          id?: number | string;
          method?: string;
          params?: JsonObject;
        };
        if (req.method) {
          recorded.push({ method: req.method, params: (req.params ?? {}) as JsonObject });
        }
        const reply = handler(req);
        if (reply && req.id !== undefined) {
          fixture.official.stdout.write(`${JSON.stringify({ id: req.id, ...reply })}\n`);
        }
      }
      newline = buffer.indexOf("\n");
    }
  });
  return recorded;
}

describe("Lightweight delegation and interrupt official Thread reads", () => {
  it("loads recent turns for a notLoaded Thread when idle turns are requested", async () => {
    const recorded: RecordedRequest[] = [];
    const read = await readOfficialThreadWithRecentTurns(
      async (method, params) => {
        recorded.push({ method, params });
        if (method === "thread/read") {
          return {
            result: {
              thread: {
                id: "cold-thread",
                status: { type: "notLoaded" },
                turns: [],
              },
            },
          };
        }
        if (method === "thread/turns/list") {
          return {
            result: {
              data: [{ id: "cold-latest-turn", status: "inProgress" }],
            },
          };
        }
        throw new Error(`Unexpected official method ${method}`);
      },
      "cold-thread",
      { turnLimit: 1, includeIdleTurns: true },
    );

    expect(recorded.map((request) => request.method)).toEqual(["thread/read", "thread/turns/list"]);
    expect(read).toMatchObject({
      result: {
        thread: {
          id: "cold-thread",
          turns: [{ id: "cold-latest-turn", status: "inProgress" }],
        },
      },
    });
  });

  it("steers and cancels active official Threads via includeTurns:false and thread/turns/list(notLoaded) without full thread/read", async () => {
    let api: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (value) => {
        api = value;
        return undefined;
      },
    });
    await bindOfficialThread(fixture, "huge-active-thread");
    if (!api) throw new Error("Missing Delegation API");

    let status: "active" | "idle" = "active";
    let failInterrupt = false;
    const recorded = attachOfficialResponder(fixture, (req) => {
      if (req.method === "initialize") return { result: {} };
      if (req.method === "thread/read") {
        // Real codex.exe returns empty turns when includeTurns is false.
        if (req.params?.includeTurns === true) {
          throw new Error("Unexpected full thread/read with includeTurns: true");
        }
        return {
          result: {
            thread: {
              id: req.params?.threadId,
              status: { type: status },
              turns: [],
            },
          },
        };
      }
      if (req.method === "thread/turns/list") {
        // Desc order: newest turn is index 0, older completed turn is index 1.
        return {
          result: {
            data: [
              { id: "turn-newest", status: status === "active" ? "inProgress" : "completed" },
              { id: "turn-older", status: "completed" },
            ],
            nextCursor: null,
          },
        };
      }
      if (req.method === "turn/steer") {
        return { result: { turnId: req.params?.expectedTurnId } };
      }
      if (req.method === "turn/interrupt") {
        if (failInterrupt) {
          status = "idle";
          return { error: { code: -32600, message: "no active turn to interrupt" } };
        }
        return { result: {} };
      }
      return null;
    });

    try {
      const steered = await api.send({
        threadId: "huge-active-thread",
        message: "steer without loading full rollout",
        steer: true,
      });
      expect(steered).toMatchObject({
        threadId: "huge-active-thread",
        turnId: "turn-newest",
        harnessId: "codex",
      });

      const cancelled = await api.cancel({ threadId: "huge-active-thread" });
      expect(cancelled).toEqual({
        threadId: "huge-active-thread",
        turnId: "turn-newest",
        harnessId: "codex",
        cancelled: true,
      });

      // Failed interrupt recheck also checks the newest header when the lightweight
      // thread status is notLoaded, without ever loading full Turn items.
      failInterrupt = true;
      const raced = await api.cancel({ threadId: "huge-active-thread" });
      expect(raced).toEqual({
        threadId: "huge-active-thread",
        turnId: null,
        harnessId: "codex",
        cancelled: false,
      });

      expect(
        recorded.filter((r) => r.method === "thread/read" && r.params.includeTurns === true),
      ).toHaveLength(0);
      expect(recorded.filter((r) => r.method === "thread/turns/list")).toEqual([
        {
          method: "thread/turns/list",
          params: {
            threadId: "huge-active-thread",
            limit: 5,
            sortDirection: "desc",
            itemsView: "notLoaded",
          },
        },
        {
          method: "thread/turns/list",
          params: {
            threadId: "huge-active-thread",
            limit: 1,
            sortDirection: "desc",
            itemsView: "notLoaded",
          },
        },
        {
          method: "thread/turns/list",
          params: {
            threadId: "huge-active-thread",
            limit: 1,
            sortDirection: "desc",
            itemsView: "notLoaded",
          },
        },
        {
          method: "thread/turns/list",
          params: {
            threadId: "huge-active-thread",
            limit: 1,
            sortDirection: "desc",
            itemsView: "notLoaded",
          },
        },
      ]);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("refreshes a stale live Turn before an ordinary send", async () => {
    let api: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (value) => {
        api = value;
        return undefined;
      },
    });
    await bindOfficialThread(fixture, "stale-live-thread");
    if (!api) throw new Error("Missing Delegation API");

    let completed = false;
    const recorded = attachOfficialResponder(fixture, (req) => {
      if (req.method === "initialize") return { result: {} };
      if (req.method === "thread/read") {
        return {
          result: {
            thread: {
              id: "stale-live-thread",
              status: { type: "idle" },
              turns: [],
            },
          },
        };
      }
      if (req.method === "thread/turns/list") {
        return {
          result: {
            data: [
              {
                id: "stale-turn",
                status: completed ? "completed" : "inProgress",
              },
            ],
            nextCursor: null,
          },
        };
      }
      if (req.method === "thread/resume") {
        return {
          result: {
            thread: { id: "stale-live-thread", status: { type: "idle" }, turns: [] },
          },
        };
      }
      if (req.method === "turn/start") {
        return { result: { turn: { id: completed ? "replacement-turn" : "stale-turn" } } };
      }
      return null;
    });

    try {
      await expect(
        api.send({ threadId: "stale-live-thread", message: "first" }),
      ).resolves.toMatchObject({ turnId: "stale-turn" });

      // The completion notification is intentionally lost. The next lightweight read
      // still reports idle without history, so send must query recent Turn headers.
      completed = true;
      await expect(
        api.send({ threadId: "stale-live-thread", message: "continue" }),
      ).resolves.toMatchObject({ turnId: "replacement-turn" });

      expect(recorded.filter((request) => request.method === "thread/turns/list")).toEqual([
        {
          method: "thread/turns/list",
          params: {
            threadId: "stale-live-thread",
            limit: 5,
            sortDirection: "desc",
            itemsView: "notLoaded",
          },
        },
      ]);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("keeps ordinary send busy when recent history omits the live Turn", async () => {
    let api: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (value) => {
        api = value;
        return undefined;
      },
    });
    await bindOfficialThread(fixture, "unmatched-live-thread");
    if (!api) throw new Error("Missing Delegation API");

    const recorded = attachOfficialResponder(fixture, (req) => {
      if (req.method === "initialize") return { result: {} };
      if (req.method === "thread/read") {
        return {
          result: {
            thread: {
              id: "unmatched-live-thread",
              status: { type: "idle" },
              turns: [],
            },
          },
        };
      }
      if (req.method === "thread/turns/list") {
        return {
          result: {
            data: [{ id: "newer-completed-turn", status: "completed" }],
            nextCursor: null,
          },
        };
      }
      if (req.method === "thread/resume") {
        return {
          result: {
            thread: { id: "unmatched-live-thread", status: { type: "idle" }, turns: [] },
          },
        };
      }
      if (req.method === "turn/start") {
        return { result: { turn: { id: "live-turn" } } };
      }
      return null;
    });

    try {
      await expect(
        api.send({ threadId: "unmatched-live-thread", message: "first" }),
      ).resolves.toMatchObject({ turnId: "live-turn" });

      await expect(
        api.send({ threadId: "unmatched-live-thread", message: "continue" }),
      ).rejects.toMatchObject({ code: "THREAD_BUSY" });
      expect(recorded.filter((request) => request.method === "turn/start")).toHaveLength(1);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("preserves systemError quota retry via thread/turns/list desc->asc reversal and falls back when thread/turns/list is unsupported", async () => {
    let api: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (value) => {
        api = value;
        return undefined;
      },
    });
    await bindOfficialThread(fixture, "quota-thread");
    await bindOfficialThread(fixture, "legacy-backend-thread");
    if (!api) throw new Error("Missing Delegation API");

    const recorded = attachOfficialResponder(fixture, (req) => {
      if (req.method === "initialize") return { result: {} };
      if (req.method === "thread/read") {
        const tid = String(req.params?.threadId ?? "");
        if (tid === "quota-thread") {
          return {
            result: {
              thread: { id: tid, status: { type: "systemError" }, turns: [] },
            },
          };
        }
        // Legacy backend only populates turns when includeTurns: true.
        return {
          result: {
            thread: {
              id: tid,
              status: { type: "active" },
              turns:
                req.params?.includeTurns === true
                  ? [{ id: "legacy-active-turn", status: "inProgress", items: [] }]
                  : [],
            },
          },
        };
      }
      if (req.method === "thread/turns/list") {
        const tid = String(req.params?.threadId ?? "");
        if (tid === "quota-thread") {
          return {
            result: {
              data: [
                {
                  id: "turn-quota-failed",
                  status: "failed",
                  error: { codexErrorInfo: "rateLimitExceeded" },
                },
                { id: "turn-old-ok", status: "completed", error: null },
              ],
            },
          };
        }
        return { error: { code: -32601, message: "Method not found: thread/turns/list" } };
      }
      if (req.method === "thread/resume") {
        return {
          result: {
            thread: { id: req.params?.threadId, status: { type: "systemError" }, turns: [] },
          },
        };
      }
      if (req.method === "turn/start") {
        return { result: { turn: { id: "turn-retried", status: "inProgress" } } };
      }
      if (req.method === "turn/interrupt") {
        return { result: {} };
      }
      return null;
    });

    try {
      const retried = await api.send({ threadId: "quota-thread", message: "retry after quota" });
      expect(retried).toMatchObject({
        threadId: "quota-thread",
        turnId: "turn-retried",
        harnessId: "codex",
      });
      expect(
        recorded.filter(
          (r) =>
            r.method === "thread/read" &&
            r.params.threadId === "quota-thread" &&
            r.params.includeTurns === true,
        ),
      ).toHaveLength(0);

      const legacyCancel = await api.cancel({ threadId: "legacy-backend-thread" });
      expect(legacyCancel).toEqual({
        threadId: "legacy-backend-thread",
        turnId: "legacy-active-turn",
        harnessId: "codex",
        cancelled: true,
      });
      expect(
        recorded.filter(
          (r) =>
            r.method === "thread/read" &&
            r.params.threadId === "legacy-backend-thread" &&
            r.params.includeTurns === true,
        ),
      ).toHaveLength(1);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("paginates long official Thread message reads without full thread/read for default and explicit ranges", async () => {
    let api: DelegationControlApi | undefined;
    const fixture = createFixture({
      onDelegationApi: (value) => {
        api = value;
        return undefined;
      },
    });
    await bindOfficialThread(fixture, "long-official-thread");
    if (!api) throw new Error("Missing Delegation API");

    const allTurns: JsonObject[] = Array.from({ length: 260 }, (_, index) => {
      const turnNumber = index + 1;
      const items: JsonObject[] = [
        {
          id: `u-${turnNumber}`,
          type: "userMessage",
          content: [{ type: "text", text: `Prompt ${turnNumber}` }],
        },
        {
          id: `a-${turnNumber}`,
          type: "agentMessage",
          phase: "final",
          text: `Answer ${turnNumber}`,
        },
      ];
      if (turnNumber === 258) {
        items.push({
          id: "async-q-258",
          type: "agentMessage",
          delivery: "async",
          text: "",
          questions: [{ title: "Ship patch?", options: ["Yes", "No"] }],
        });
      }
      return { id: `turn-${turnNumber}`, status: "completed", items };
    });

    const paginate = (params: JsonObject): JsonObject => {
      const limit = typeof params.limit === "number" ? params.limit : 25;
      const itemsView = typeof params.itemsView === "string" ? params.itemsView : "summary";
      const cursor = typeof params.cursor === "string" ? params.cursor : null;
      let startIndex = allTurns.length - 1;
      if (cursor !== null) {
        const anchorIndex = allTurns.findIndex((turn) => turn.id === cursor);
        if (anchorIndex < 0) {
          return { error: { code: -32602, message: "cursor anchor is no longer present" } };
        }
        startIndex = anchorIndex - 1;
      }
      const slice: JsonObject[] = [];
      for (let i = startIndex; i >= 0 && slice.length < limit; i -= 1) {
        const turn = allTurns[i];
        if (!turn) break;
        slice.push(
          itemsView === "full"
            ? { ...turn, itemsView: "full" }
            : { id: turn.id, status: turn.status, items: [], itemsView: "notLoaded" },
        );
      }
      const last = slice.at(-1);
      const lastIndex = last ? allTurns.findIndex((turn) => turn.id === last.id) : -1;
      const nextCursor = lastIndex > 0 && typeof last?.id === "string" ? last.id : null;
      return { result: { data: slice, nextCursor } };
    };

    const recorded = attachOfficialResponder(fixture, (req) => {
      if (req.method === "initialize") return { result: {} };
      if (req.method === "thread/read") {
        if (req.params?.includeTurns === true) {
          throw new Error("Unexpected full thread/read with includeTurns: true");
        }
        return {
          result: {
            thread: {
              id: req.params?.threadId,
              status: { type: "notLoaded" },
              updatedAt: 260,
              turns: [],
            },
          },
        };
      }
      if (req.method === "thread/turns/list") {
        return paginate(req.params ?? {});
      }
      return null;
    });

    try {
      // Seed an out-of-window live async question on turn-10; paginated notLoaded headers must
      // still supply turn-10 to evictedTurnIds so it is expired while turn-258 remains pending.
      fixture.official.stdout.write(
        `${JSON.stringify({
          method: "item/completed",
          params: {
            threadId: "long-official-thread",
            turnId: "turn-10",
            item: {
              id: "async-q-10",
              type: "agentMessage",
              delivery: "async",
              text: "",
              questions: [{ title: "Stale question?", options: ["Old"] }],
            },
          },
        })}\n`,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));

      const latest = await api.read({ threadId: "long-official-thread", view: "messages" });
      expect(latest).toMatchObject({
        totalTurns: 260,
        from: 251,
        to: 260,
        status: "completed",
        turn: { turnId: "turn-260", status: "completed" },
        result: { availability: "available", text: "Answer 260" },
      });
      expect(latest.turns?.map((turn) => turn.turnNumber)).toEqual([
        260, 259, 258, 257, 256, 255, 254, 253, 252, 251,
      ]);
      expect(latest.turns?.[0]?.messages.map((message) => message.text)).toEqual([
        "Prompt 260",
        "Answer 260",
      ]);
      expect(latest.pendingQuestions).toHaveLength(1);
      expect(latest.pendingQuestions).toMatchObject([
        { kind: "requestUserInputAsync", turnId: "turn-258" },
      ]);
      expect(
        recorded.filter(
          (request) =>
            request.method === "thread/turns/list" && request.params.itemsView === "full",
        ),
      ).toEqual([
        {
          method: "thread/turns/list",
          params: {
            threadId: "long-official-thread",
            limit: 10,
            sortDirection: "desc",
            itemsView: "full",
          },
        },
      ]);

      recorded.length = 0;
      const middle = await api.read({
        threadId: "long-official-thread",
        view: "messages",
        from: 118,
        to: 123,
      });
      expect(middle).toMatchObject({
        totalTurns: 260,
        from: 118,
        to: 123,
        turn: { turnId: "turn-260", status: "completed" },
        result: { availability: "available", text: "Answer 260" },
      });
      expect(middle.turns?.map((turn) => turn.turnNumber)).toEqual([123, 122, 121, 120, 119, 118]);
      expect(middle.turns?.at(-1)?.messages.map((message) => message.text)).toEqual([
        "Prompt 118",
        "Answer 118",
      ]);
      expect(
        recorded
          .filter(
            (request) =>
              request.method === "thread/turns/list" && request.params.itemsView === "full",
          )
          .map((request) => request.params.limit),
      ).toEqual([5, 6]);

      recorded.length = 0;
      const earliest = await api.read({
        threadId: "long-official-thread",
        view: "messages",
        from: 1,
        to: 3,
      });
      expect(earliest).toMatchObject({ totalTurns: 260, from: 1, to: 3 });
      expect(earliest.turns?.map((turn) => turn.turnNumber)).toEqual([3, 2, 1]);
      expect(earliest.turns?.at(-1)?.messages.map((message) => message.text)).toEqual([
        "Prompt 1",
        "Answer 1",
      ]);

      recorded.length = 0;
      const overlappingTail = await api.read({
        threadId: "long-official-thread",
        view: "messages",
        from: 253,
        to: 260,
      });
      expect(overlappingTail).toMatchObject({ totalTurns: 260, from: 253, to: 260 });
      expect(overlappingTail.turns?.map((turn) => turn.turnNumber)).toEqual([
        260, 259, 258, 257, 256, 255, 254, 253,
      ]);
      expect(
        recorded
          .filter(
            (request) =>
              request.method === "thread/turns/list" && request.params.itemsView === "full",
          )
          .map((request) => request.params.limit),
      ).toEqual([5, 3]);

      recorded.length = 0;
      const singleSidedTo = await api.read({
        threadId: "long-official-thread",
        view: "messages",
        to: 12,
      });
      expect(singleSidedTo).toMatchObject({ totalTurns: 260, from: 3, to: 12 });
      expect(singleSidedTo.turns?.map((turn) => turn.turnNumber)).toEqual([
        12, 11, 10, 9, 8, 7, 6, 5, 4, 3,
      ]);

      recorded.length = 0;
      const exactMaxRange = await api.read({
        threadId: "long-official-thread",
        view: "messages",
        from: 101,
        to: 150,
      });
      expect(exactMaxRange).toMatchObject({ totalTurns: 260, from: 101, to: 150 });
      expect(exactMaxRange.turns).toHaveLength(50);

      recorded.length = 0;
      await expect(
        api.read({ threadId: "long-official-thread", view: "messages", from: 101, to: 151 }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(
        recorded.filter(
          (request) =>
            request.method === "thread/turns/list" && request.params.itemsView === "full",
        ),
      ).toHaveLength(1);

      const beyondEnd = await api.read({
        threadId: "long-official-thread",
        view: "messages",
        from: 300,
      });
      expect(beyondEnd).toMatchObject({
        totalTurns: 260,
        from: null,
        to: null,
        turns: [],
        turn: { turnId: "turn-260", status: "completed" },
        result: { availability: "available", text: "Answer 260" },
      });

      expect(
        recorded.filter((r) => r.method === "thread/read" && r.params.includeTurns === true),
      ).toHaveLength(0);
    } finally {
      await stopFixture(fixture);
    }
  });

  it("handles capped pages, concurrent append, mid-read mutation fallback, unmaterialized, missing, and ephemeral Threads", async () => {
    const makeTurns = (count: number): JsonObject[] =>
      Array.from({ length: count }, (_, index) => ({
        id: `t-${index + 1}`,
        status: "completed",
        items: [
          {
            id: `u-${index + 1}`,
            type: "userMessage",
            content: [{ type: "text", text: `U${index + 1}` }],
          },
        ],
      }));

    // 1. Server caps each page to 3 turns (forcing multi-page Step 1 + Step 2 + Step 3)
    // AND appends t-15 mid-read after Call 1.
    const growingTurns = makeTurns(14);
    let listCalls = 0;
    let initialFullCalls = 0;
    const cappedRead = await readOfficialThreadForDelegationMessages(
      async (method, params) => {
        if (method === "thread/read") {
          if (params.includeTurns === true) throw new Error("Unexpected full fallback");
          return { result: { thread: { id: "capped", status: { type: "idle" }, turns: [] } } };
        }
        listCalls += 1;
        if (params.itemsView === "full" && listCalls <= 2) initialFullCalls += 1;
        if (listCalls === 2) {
          growingTurns.push({
            id: "t-15",
            status: "inProgress",
            items: [{ id: "u-15", type: "userMessage", content: [{ type: "text", text: "U15" }] }],
          });
        }
        const limit = Math.min(3, typeof params.limit === "number" ? params.limit : 3);
        const cursor = typeof params.cursor === "string" ? params.cursor : null;
        const startIndex =
          cursor === null
            ? growingTurns.length - 1
            : growingTurns.findIndex((turn) => turn.id === cursor) - 1;
        const data: JsonObject[] = [];
        for (let i = startIndex; i >= 0 && data.length < limit; i -= 1) {
          const turn = growingTurns[i];
          if (!turn) break;
          data.push(
            params.itemsView === "full"
              ? { ...turn, itemsView: "full" }
              : { id: turn.id, status: turn.status, items: [], itemsView: "notLoaded" },
          );
        }
        const last = data.at(-1);
        const lastIndex = last ? growingTurns.findIndex((turn) => turn.id === last.id) : -1;
        return {
          result: {
            data,
            nextCursor: lastIndex > 0 && typeof last?.id === "string" ? last.id : null,
          },
        };
      },
      "capped",
      { from: 4, to: 8, newestFullTurnCount: 5 },
    );
    expect(initialFullCalls).toBe(2);
    const cappedTurns = ((cappedRead.result as JsonObject).thread as JsonObject)
      .turns as JsonObject[];
    expect(cappedTurns).toHaveLength(14);
    expect(cappedTurns.slice(3, 8).map((turn) => turn.id)).toEqual([
      "t-4",
      "t-5",
      "t-6",
      "t-7",
      "t-8",
    ]);
    expect(
      cappedTurns.slice(3, 8).every((turn) => Array.isArray(turn.items) && turn.items.length === 1),
    ).toBe(true);
    expect(cappedTurns.at(-1)?.id).toBe("t-14");

    // 2. Empty page + non-null nextCursor, duplicate Turn IDs, and non-full itemsView fall back immediately.
    for (const anomaly of [
      "emptyWithCursor",
      "duplicateTurnId",
      "summaryView",
      "missingItems",
    ] as const) {
      const calls: RecordedRequest[] = [];
      let pageIdx = 0;
      const read = await readOfficialThreadForDelegationMessages(async (method, params) => {
        calls.push({ method, params });
        if (method === "thread/read") {
          return {
            result: {
              thread: {
                id: anomaly,
                status: { type: "idle" },
                turns: params.includeTurns === true ? makeTurns(2) : [],
              },
            },
          };
        }
        pageIdx += 1;
        if (anomaly === "emptyWithCursor") {
          return { result: { data: [], nextCursor: `c-${pageIdx}` } };
        }
        if (anomaly === "duplicateTurnId") {
          return pageIdx === 1
            ? { result: { data: makeTurns(10).reverse(), nextCursor: "dup-anchor" } }
            : {
                result: {
                  data: [{ id: "t-1", status: "completed", items: [], itemsView: "notLoaded" }],
                  nextCursor: null,
                },
              };
        }
        if (anomaly === "summaryView") {
          return {
            result: {
              data: [{ id: "t-1", status: "completed", items: [], itemsView: "summary" }],
              nextCursor: null,
            },
          };
        }
        return {
          result: {
            data: [{ id: "t-1", status: "completed", itemsView: "full" }],
            nextCursor: null,
          },
        };
      }, anomaly);
      expect(((read.result as JsonObject).thread as JsonObject).turns).toHaveLength(2);
      expect(calls.filter((r) => r.method === "thread/turns/list").length).toBeLessThanOrEqual(2);
      expect(
        calls.filter((r) => r.method === "thread/read" && r.params.includeTurns === true),
      ).toHaveLength(1);
    }

    // 3. Torn idle -> inProgress metadata refreshes lightweight thread/read once without full fallback;
    // legacy inline turns and empty 0-turn threads avoid extra RPCs; transport rejections propagate.
    const tornCalls: RecordedRequest[] = [];
    let metadataReadCount = 0;
    const tornRead = await readOfficialThreadForDelegationMessages(async (method, params) => {
      tornCalls.push({ method, params });
      if (method === "thread/read") {
        if (params.includeTurns === true) throw new Error("Unexpected full fallback");
        metadataReadCount += 1;
        return {
          result: {
            thread: {
              id: "torn",
              status: { type: metadataReadCount === 1 ? "idle" : "active" },
              updatedAt: metadataReadCount === 1 ? 10 : 11,
              turns: [],
            },
          },
        };
      }
      return {
        result: {
          data: [{ id: "t-live", status: "inProgress", items: [], itemsView: "full" }],
          nextCursor: null,
        },
      };
    }, "torn");
    expect((tornRead.result as JsonObject).thread).toMatchObject({
      status: { type: "active" },
      updatedAt: 11,
    });
    expect(tornCalls.filter((r) => r.method === "thread/read")).toHaveLength(2);

    const inlineCalls: RecordedRequest[] = [];
    const inlineRead = await readOfficialThreadForDelegationMessages(async (method, params) => {
      inlineCalls.push({ method, params });
      return {
        result: { thread: { id: "inline", status: { type: "idle" }, turns: makeTurns(2) } },
      };
    }, "inline");
    expect(((inlineRead.result as JsonObject).thread as JsonObject).turns).toHaveLength(2);
    expect(inlineCalls.filter((r) => r.method === "thread/turns/list")).toHaveLength(0);

    const zeroTurns = await readOfficialThreadForDelegationMessages(async (method) => {
      if (method === "thread/read") {
        return { result: { thread: { id: "zero", status: { type: "idle" }, turns: [] } } };
      }
      return { result: { data: [], nextCursor: null } };
    }, "zero");
    expect(((zeroTurns.result as JsonObject).thread as JsonObject).turns).toEqual([]);

    const timeoutCalls: RecordedRequest[] = [];
    await expect(
      readOfficialThreadForDelegationMessages(async (method, params) => {
        timeoutCalls.push({ method, params });
        if (method === "thread/read") {
          return { result: { thread: { id: "slow", status: { type: "idle" }, turns: [] } } };
        }
        throw new Error("Official internal request timed out");
      }, "slow"),
    ).rejects.toThrow("Official internal request timed out");
    expect(
      timeoutCalls.filter((r) => r.method === "thread/read" && r.params.includeTurns === true),
    ).toHaveLength(0);

    // 4. Concurrent mutation shifts turn IDs during Step 3 -> falls back cleanly to includeTurns:true.
    let fullFallbackCount = 0;
    const mutatedTurns = makeTurns(12);
    let mutated = false;
    const mutatedRead = await readOfficialThreadForDelegationMessages(
      async (method, params) => {
        if (method === "thread/read") {
          if (params.includeTurns === true) {
            fullFallbackCount += 1;
            return {
              result: { thread: { id: "mutated", status: { type: "idle" }, turns: mutatedTurns } },
            };
          }
          return { result: { thread: { id: "mutated", status: { type: "idle" }, turns: [] } } };
        }
        const limit = typeof params.limit === "number" ? params.limit : 100;
        const cursor = typeof params.cursor === "string" ? params.cursor : null;
        if (params.itemsView === "full" && cursor !== null && !mutated) {
          mutated = true;
          mutatedTurns.splice(4, 1);
        }
        const startIndex =
          cursor === null
            ? mutatedTurns.length - 1
            : mutatedTurns.findIndex((turn) => turn.id === cursor) - 1;
        const data: JsonObject[] = [];
        for (let i = startIndex; i >= 0 && data.length < limit; i -= 1) {
          const turn = mutatedTurns[i];
          if (!turn) break;
          data.push(
            params.itemsView === "full"
              ? { ...turn, itemsView: "full" }
              : { id: turn.id, status: turn.status, items: [], itemsView: "notLoaded" },
          );
        }
        const last = data.at(-1);
        const lastIndex = last ? mutatedTurns.findIndex((turn) => turn.id === last.id) : -1;
        return {
          result: {
            data,
            nextCursor: lastIndex > 0 && typeof last?.id === "string" ? last.id : null,
          },
        };
      },
      "mutated",
      { from: 3, to: 6, newestFullTurnCount: 2 },
    );
    expect(fullFallbackCount).toBe(1);
    expect(((mutatedRead.result as JsonObject).thread as JsonObject).turns).toHaveLength(11);

    // 5. Unmaterialized thread returns empty turns without full fallback.
    const unmaterializedCalls: RecordedRequest[] = [];
    const unmaterialized = await readOfficialThreadForDelegationMessages(async (method, params) => {
      unmaterializedCalls.push({ method, params });
      if (method === "thread/read") {
        return { result: { thread: { id: "fresh", status: { type: "idle" }, turns: [] } } };
      }
      return {
        error: {
          code: -32600,
          message:
            "thread fresh is not materialized yet; thread/turns/list is unavailable before first user message",
        },
      };
    }, "fresh");
    expect(((unmaterialized.result as JsonObject).thread as JsonObject).turns).toEqual([]);
    expect(
      unmaterializedCalls.filter(
        (r) => r.method === "thread/read" && r.params.includeTurns === true,
      ),
    ).toHaveLength(0);

    // 6. Missing thread propagates error without full fallback; ephemeral and -32601 fall back.
    const missingCalls: RecordedRequest[] = [];
    const missing = await readOfficialThreadForDelegationMessages(async (method, params) => {
      missingCalls.push({ method, params });
      if (method === "thread/read") {
        return { result: { thread: { id: "gone", status: { type: "idle" }, turns: [] } } };
      }
      return { error: { code: -32600, message: "no rollout found for thread id gone" } };
    }, "gone");
    expect(missing).toMatchObject({ error: { message: "no rollout found for thread id gone" } });
    expect(
      missingCalls.filter((r) => r.method === "thread/read" && r.params.includeTurns === true),
    ).toHaveLength(0);

    for (const mode of ["ephemeral", "unsupported"] as const) {
      const calls: RecordedRequest[] = [];
      const read = await readOfficialThreadForDelegationMessages(async (method, params) => {
        calls.push({ method, params });
        if (method === "thread/read") {
          return {
            result: {
              thread: {
                id: mode,
                ephemeral: mode === "ephemeral",
                status: { type: "idle" },
                turns: params.includeTurns === true ? makeTurns(2) : [],
              },
            },
          };
        }
        return { error: { code: -32601, message: "Method not found: thread/turns/list" } };
      }, mode);
      expect(((read.result as JsonObject).thread as JsonObject).turns).toHaveLength(2);
      expect(
        calls.filter((r) => r.method === "thread/read" && r.params.includeTurns === true),
      ).toHaveLength(1);
    }
  });
});
