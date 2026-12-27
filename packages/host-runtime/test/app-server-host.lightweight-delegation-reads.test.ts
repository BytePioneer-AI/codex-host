import { describe, expect, it } from "vitest";
import type { JsonObject } from "@codexhost/protocol-core";
import type { DelegationControlApi } from "../src/delegation-types.js";
import { readOfficialThreadWithRecentTurns } from "../src/official-thread-read.js";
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
});
