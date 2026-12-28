import assert from "node:assert/strict";
import { it } from "node:test";
import {
  AUTO_RESUME_AFTER_UPDATE_EXTERNAL_TEXT,
  AUTO_RESUME_AFTER_UPDATE_NATIVE_INPUT,
  UPDATE_RECOVERY_DISMISS_METHOD,
  UPDATE_RECOVERY_GET_METHOD,
  type UpdateRecoveryRecord,
} from "@codexhost/shared-contracts";
import { EXTERNAL_RESUME_TEXT, isAutoResumeMessage } from "../src/ch-resume.ts";
import { displayItems } from "../src/ch-thread-display.ts";
import { formatThreadAsMarkdown } from "../src/ch-thread-markdown.ts";
import type { ChTurn } from "../src/ch-thread-types.ts";
import { ChUpdateRecoveryCache, resolveResumableTurnId } from "../src/ch-update-recovery.ts";
import { RpcRegistry } from "../src/transport.ts";

it("hides update auto-resume messages across official Codex and external Harnesses in displayItems and Markdown export", () => {
  const codexTurn: ChTurn = {
    id: "turn-codex-resume",
    status: "completed",
    items: [
      {
        id: "u-auto-codex",
        type: "userMessage",
        content: [AUTO_RESUME_AFTER_UPDATE_NATIVE_INPUT],
      },
      {
        id: "a-codex",
        type: "agentMessage",
        phase: "final_answer",
        text: "Continued and finished the Codex task.",
      },
    ],
  };

  const externalTurn: ChTurn = {
    id: "turn-ext-resume",
    status: "completed",
    items: [
      {
        id: "u-auto-ext",
        type: "userMessage",
        content: [
          { type: "text", text: AUTO_RESUME_AFTER_UPDATE_EXTERNAL_TEXT, text_elements: [] },
        ],
      },
      {
        id: "a-ext",
        type: "agentMessage",
        text: "Continued and finished the Antigravity task.",
      },
    ],
  };

  const manualExternalResumeTurn: ChTurn = {
    id: "turn-manual-ext",
    status: "completed",
    items: [
      {
        id: "u-manual-ext",
        type: "userMessage",
        content: [{ type: "text", text: EXTERNAL_RESUME_TEXT }],
      },
      {
        id: "a-manual-ext",
        type: "agentMessage",
        text: "Manual resume answer.",
      },
    ],
  };

  assert.equal(isAutoResumeMessage(codexTurn.items[0]!), true);
  assert.equal(isAutoResumeMessage(externalTurn.items[0]!), true);
  assert.equal(isAutoResumeMessage(manualExternalResumeTurn.items[0]!), false);

  // displayItems hides auto-resume for both codex and external harnesses (e.g. antigravity / claude-code).
  assert.deepEqual(
    displayItems(codexTurn, "codex").map((item) => item.id),
    ["a-codex"],
  );
  for (const harnessId of ["antigravity", "claude-code"]) {
    assert.deepEqual(
      displayItems(externalTurn, harnessId).map((item) => item.id),
      ["a-ext"],
    );
    // Manual EXTERNAL_RESUME_TEXT remains visible in displayItems to preserve existing behavior.
    assert.deepEqual(
      displayItems(manualExternalResumeTurn, harnessId).map((item) => item.id),
      ["u-manual-ext", "a-manual-ext"],
    );
  }

  // Markdown export hides both native and external auto-resume messages while keeping assistant output.
  const codexMd = formatThreadAsMarkdown({ name: "Codex Task", preview: "" }, [codexTurn]);
  assert.equal(codexMd.markdown.includes("CodexHost restarted"), false);
  assert.equal(codexMd.markdown.includes("Continued and finished the Codex task."), true);

  const extMd = formatThreadAsMarkdown({ name: "External Task", preview: "" }, [externalTurn]);
  assert.equal(extMd.markdown.includes("[CodexHost Auto-Resume]"), false);
  assert.equal(extMd.markdown.includes("Continued and finished the Antigravity task."), true);
});

it("lights up codexhostResumableTurnId for manual/failed update recovery threads and proxies recovery RPCs", async () => {
  const recovery: UpdateRecoveryRecord = {
    fromVersion: "1.0.0",
    toVersion: "1.1.0",
    createdAtMs: 2_000_000,
    autoResume: false,
    dismissed: false,
    threads: [
      {
        threadId: "thread-manual",
        harnessId: "claude-code",
        title: "Interrupted build",
        turnId: "turn-9",
        parentThreadId: null,
        wasWaitingForInteraction: false,
        status: "manual",
      },
      {
        threadId: "thread-failed",
        harnessId: "antigravity",
        title: "Failed auto-resume",
        turnId: "turn-10",
        parentThreadId: null,
        wasWaitingForInteraction: false,
        status: "failed",
        error: "timeout",
      },
      {
        threadId: "thread-resumed",
        harnessId: "codex",
        title: "Already resumed",
        turnId: "turn-11",
        parentThreadId: null,
        wasWaitingForInteraction: false,
        status: "resumed",
      },
    ],
  };

  // Even if the last turn reads as "completed" after restart, manual/failed recovery threads light up.
  assert.equal(
    resolveResumableTurnId(
      {
        thread: {
          id: "thread-manual",
          archived: false,
          status: { type: "idle" },
          turns: [{ id: "turn-9", status: "completed", items: [] }],
        },
      },
      recovery,
    ),
    "turn-9",
  );
  assert.equal(
    resolveResumableTurnId(
      {
        thread: {
          id: "thread-failed",
          archived: false,
          status: { type: "idle" },
          turns: [],
        },
      },
      recovery,
    ),
    "turn-10",
  );
  // Already resumed threads do not light up.
  assert.equal(
    resolveResumableTurnId(
      {
        thread: {
          id: "thread-resumed",
          archived: false,
          status: { type: "idle" },
          turns: [{ id: "turn-11", status: "completed", items: [] }],
        },
      },
      recovery,
    ),
    null,
  );
  // Once a newer turn exists after the interrupted turn, stop lighting up.
  assert.equal(
    resolveResumableTurnId(
      {
        thread: {
          id: "thread-manual",
          archived: false,
          status: { type: "idle" },
          turns: [
            { id: "turn-9", status: "completed", items: [] },
            { id: "turn-12", status: "completed", items: [] },
          ],
        },
      },
      recovery,
    ),
    null,
  );
  // Dismissed recovery does not light up.
  assert.equal(
    resolveResumableTurnId(
      {
        thread: {
          id: "thread-manual",
          archived: false,
          status: { type: "idle" },
          turns: [{ id: "turn-9", status: "completed", items: [] }],
        },
      },
      { ...recovery, dismissed: true },
    ),
    null,
  );

  // RPC pass-through + dismiss clears open view projections.
  let dismissed = false;
  const calls: string[] = [];
  const cache = new ChUpdateRecoveryCache({
    request: async <T>(method: string): Promise<T> => {
      calls.push(method);
      if (method === UPDATE_RECOVERY_GET_METHOD) {
        return { recovery: { ...recovery, dismissed } } as T;
      }
      if (method === UPDATE_RECOVERY_DISMISS_METHOD) {
        dismissed = true;
        return { dismissed: true } as T;
      }
      throw new Error(`Unexpected method ${method}`);
    },
  });
  const rpc = new RpcRegistry();
  const projections = new Map<string, unknown>();
  const fakeView = {
    thread: {
      id: "thread-manual",
      archived: false,
      status: { type: "idle" as const },
      turns: [{ id: "turn-9", status: "completed" as const, items: [] }],
    },
    log: {
      setProjection: (key: string, value: unknown) => projections.set(key, value),
    },
  };
  cache.register(rpc, () => [["thread-manual", fakeView]]);

  await cache.projectResumableTurn(fakeView);
  assert.equal(projections.get("codexhostResumableTurnId"), "turn-9");

  const getResult = await rpc.dispatch(UPDATE_RECOVERY_GET_METHOD, {});
  assert.deepEqual(getResult, { ok: true, value: { recovery } });

  const dismissResult = await rpc.dispatch(UPDATE_RECOVERY_DISMISS_METHOD, {});
  assert.deepEqual(dismissResult, { ok: true, value: { dismissed: true } });
  assert.equal(projections.get("codexhostResumableTurnId"), null);
  assert.deepEqual(calls, [
    UPDATE_RECOVERY_GET_METHOD,
    UPDATE_RECOVERY_GET_METHOD,
    UPDATE_RECOVERY_DISMISS_METHOD,
  ]);
});

it("hides manual resume for interrupted native turns while auto-recovery is pending or resuming", async () => {
  const baseRecovery: UpdateRecoveryRecord = {
    fromVersion: "1.0.0",
    toVersion: "1.1.0",
    createdAtMs: 2_000_000,
    autoResume: true,
    dismissed: false,
    threads: [
      {
        threadId: "thread-pending",
        harnessId: "codex",
        title: "Pending auto-resume",
        turnId: "turn-1",
        parentThreadId: null,
        wasWaitingForInteraction: false,
        status: "pending",
      },
      {
        threadId: "thread-resuming",
        harnessId: "codex",
        title: "Resuming auto-resume",
        turnId: "turn-2",
        parentThreadId: null,
        wasWaitingForInteraction: false,
        status: "resuming",
      },
      {
        threadId: "thread-failed",
        harnessId: "codex",
        title: "Failed auto-resume",
        turnId: "turn-3",
        parentThreadId: null,
        wasWaitingForInteraction: false,
        status: "failed",
        error: "boom",
      },
      {
        threadId: "thread-manual",
        harnessId: "codex",
        title: "Manual recovery",
        turnId: "turn-4",
        parentThreadId: null,
        wasWaitingForInteraction: true,
        status: "manual",
      },
    ],
  };

  for (const [threadId, turnId] of [
    ["thread-pending", "turn-1"],
    ["thread-resuming", "turn-2"],
  ] as const) {
    assert.equal(
      resolveResumableTurnId(
        {
          thread: {
            id: threadId,
            archived: false,
            status: { type: "idle" },
            turns: [{ id: turnId, status: "interrupted", items: [] }],
          },
        },
        baseRecovery,
      ),
      null,
    );
    // Even if the banner was dismissed, do not expose manual resume while runner is still active.
    assert.equal(
      resolveResumableTurnId(
        {
          thread: {
            id: threadId,
            archived: false,
            status: { type: "idle" },
            turns: [{ id: turnId, status: "interrupted", items: [] }],
          },
        },
        { ...baseRecovery, dismissed: true },
      ),
      null,
    );
  }

  assert.equal(
    resolveResumableTurnId(
      {
        thread: {
          id: "thread-failed",
          archived: false,
          status: { type: "idle" },
          turns: [{ id: "turn-3", status: "interrupted", items: [] }],
        },
      },
      baseRecovery,
    ),
    "turn-3",
  );
  assert.equal(
    resolveResumableTurnId(
      {
        thread: {
          id: "thread-manual",
          archived: false,
          status: { type: "idle" },
          turns: [{ id: "turn-4", status: "interrupted", items: [] }],
        },
      },
      baseRecovery,
    ),
    "turn-4",
  );

  const cache = new ChUpdateRecoveryCache({
    request: async <T>(): Promise<T> => ({ recovery: baseRecovery }) as T,
  });
  assert.equal(await cache.isAutoResuming("thread-pending", true), true);
  assert.equal(await cache.isAutoResuming("thread-resuming"), true);
  assert.equal(await cache.isAutoResuming("thread-failed"), false);
  assert.equal(await cache.isAutoResuming("thread-manual"), false);
});

it("keeps pending threads hidden on dismiss and continues refreshing active recovery state after dismiss", async () => {
  let status: "pending" | "failed" = "pending";
  let dismissed = false;
  let getCalls = 0;
  const cache = new ChUpdateRecoveryCache({
    request: async <T>(method: string): Promise<T> => {
      if (method === UPDATE_RECOVERY_GET_METHOD) {
        getCalls += 1;
        return {
          recovery: {
            fromVersion: "1.0.0",
            toVersion: "1.1.0",
            createdAtMs: 2_000_000,
            autoResume: true,
            dismissed,
            threads: [
              {
                threadId: "thread-pending",
                harnessId: "codex",
                title: "Pending auto-resume",
                turnId: "turn-1",
                parentThreadId: null,
                wasWaitingForInteraction: false,
                status,
                ...(status === "failed" ? { error: "boom" } : {}),
              },
            ],
          },
        } as T;
      }
      if (method === UPDATE_RECOVERY_DISMISS_METHOD) {
        dismissed = true;
        return { dismissed: true } as T;
      }
      throw new Error(`Unexpected method ${method}`);
    },
  });

  const rpc = new RpcRegistry();
  const projections = new Map<string, unknown>();
  const fakeView = {
    thread: {
      id: "thread-pending",
      archived: false,
      status: { type: "idle" as const },
      turns: [{ id: "turn-1", status: "interrupted" as const, items: [] }],
    },
    log: {
      setProjection: (key: string, value: unknown) => projections.set(key, value),
    },
  };
  cache.register(rpc, () => [["thread-pending", fakeView]]);

  await cache.projectResumableTurn(fakeView);
  assert.equal(projections.get("codexhostResumableTurnId"), null);
  assert.equal(getCalls, 1);

  const dismissResult = await rpc.dispatch(UPDATE_RECOVERY_DISMISS_METHOD, {});
  assert.deepEqual(dismissResult, { ok: true, value: { dismissed: true } });
  // Must stay hidden while the thread is still pending.
  assert.equal(projections.get("codexhostResumableTurnId"), null);

  // Advance beyond ACTIVE_RECOVERY_REFRESH_TTL_MS (2_000 ms) while dismissed; cache must still refresh.
  const originalNow = Date.now;
  status = "failed";
  Date.now = () => originalNow() + 2_500;
  try {
    assert.equal(await cache.isAutoResuming("thread-pending"), false);
    assert.equal(getCalls, 2);
    await cache.projectResumableTurn(fakeView);
    assert.equal(projections.get("codexhostResumableTurnId"), "turn-1");
  } finally {
    Date.now = originalNow;
  }
});
