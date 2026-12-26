import { describe, expect, it, vi } from "vitest";
import type {
  ISessions,
  SessionBinding,
  SessionReference,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { IConversation } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { handleBoundDraftSession } from "../src/client/bind-draft-session.ts";

const DRAFT_ID = "draft-1" as SessionId;
const THREAD_ID = "thread-1" as SessionId;

describe("handleBoundDraftSession", () => {
  it("hands off voice, submissions, and unsent composer draft before switching mainView", () => {
    const order: string[] = [];
    const sessions = {
      handoffSubmissions: vi.fn(() => {
        order.push("handoffSubmissions");
      }),
      binding: vi.fn((id: SessionId) => (id === THREAD_ID ? ({} as SessionBinding) : undefined)),
      retain: vi.fn(),
      list: {
        getSnapshot: () => ({
          byId: {
            [DRAFT_ID]: { retainedBy: { mainView: 1 } },
            [THREAD_ID]: { retainedBy: {} },
          },
        }),
      },
    } as unknown as ISessions;
    const conversation = {
      handoffDraft: vi.fn(() => {
        order.push("handoffDraft");
        return true;
      }),
    } as unknown as IConversation;

    handleBoundDraftSession(
      {
        sessions,
        bindVoice: () => {
          order.push("bindVoice");
        },
        getConversation: () => conversation,
        openSession: () => {
          order.push("openSession");
        },
      },
      DRAFT_ID,
      THREAD_ID,
    );

    expect(order).toEqual(["bindVoice", "handoffSubmissions", "handoffDraft", "openSession"]);
    expect(sessions.retain).not.toHaveBeenCalled();
  });

  it("temporarily retains canonical thread via syncSummary when no submission retain exists yet", () => {
    const order: string[] = [];
    let threadBound = false;
    const release = vi.fn(() => {
      order.push("releaseTempRetain");
    });
    const syncSummary = vi.fn(() => {
      order.push("syncSummary");
      return true;
    });
    const sessions = {
      handoffSubmissions: vi.fn(() => {
        order.push("handoffSubmissions");
      }),
      binding: vi.fn((id: SessionId) =>
        id === THREAD_ID && threadBound ? ({} as SessionBinding) : undefined,
      ),
      syncSummary,
      retain: vi.fn((id: SessionId) => {
        order.push(`retain:${id}`);
        threadBound = true;
        return { sessionId: id, release } as unknown as SessionReference;
      }),
      list: {
        getSnapshot: () => ({
          byId: {
            [DRAFT_ID]: { retainedBy: { mainView: 1 } },
          },
        }),
      },
    } as unknown as ISessions;
    const conversation = {
      handoffDraft: vi.fn(() => {
        order.push(`handoffDraft:bound=${String(threadBound)}`);
        return true;
      }),
    } as unknown as IConversation;

    handleBoundDraftSession(
      {
        sessions,
        bindVoice: () => {
          order.push("bindVoice");
        },
        getConversation: () => conversation,
        openSession: (id) => {
          order.push(`openSession:${id}`);
        },
      },
      DRAFT_ID,
      THREAD_ID,
    );

    expect(order).toEqual([
      "bindVoice",
      "handoffSubmissions",
      "syncSummary",
      `retain:${THREAD_ID}`,
      "handoffDraft:bound=true",
      `openSession:${THREAD_ID}`,
      "releaseTempRetain",
    ]);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("still hands off the draft without opening mainView when the draft is not active", () => {
    const openSession = vi.fn();
    const handoffDraft = vi.fn(() => true);
    const sessions = {
      handoffSubmissions: vi.fn(),
      binding: vi.fn(() => undefined),
      retain: vi.fn(),
      list: {
        getSnapshot: () => ({
          byId: {
            [DRAFT_ID]: { retainedBy: { mainView: 0 } },
            [THREAD_ID]: { retainedBy: {} },
          },
        }),
      },
    } as unknown as ISessions;

    handleBoundDraftSession(
      {
        sessions,
        bindVoice: vi.fn(),
        getConversation: () => ({ handoffDraft }) as unknown as IConversation,
        openSession,
      },
      DRAFT_ID,
      THREAD_ID,
    );

    expect(handoffDraft).toHaveBeenCalledWith(DRAFT_ID, THREAD_ID, undefined);
    expect(openSession).not.toHaveBeenCalled();
    expect(sessions.retain).not.toHaveBeenCalled();
  });

  it("defers mainView switch when draft handoff is rejected or deferred, and respects later user navigation", () => {
    const OTHER_ID = "thread-other" as SessionId;
    let deferredCallback: (() => void) | undefined;
    let byId: Record<string, { retainedBy: { mainView?: number } }> = {
      [DRAFT_ID]: { retainedBy: { mainView: 1 } },
      [THREAD_ID]: { retainedBy: {} },
    };
    const openSession = vi.fn();
    const handoffDraft = vi.fn(
      (_source: SessionId, _target: SessionId, options?: { onDeferredComplete?: () => void }) => {
        deferredCallback = options?.onDeferredComplete;
        return false;
      },
    );
    const sessions = {
      handoffSubmissions: vi.fn(),
      binding: vi.fn((id: SessionId) => (id === THREAD_ID ? ({} as SessionBinding) : undefined)),
      retain: vi.fn(),
      list: {
        getSnapshot: () => ({ byId }),
      },
    } as unknown as ISessions;

    handleBoundDraftSession(
      {
        sessions,
        bindVoice: vi.fn(),
        getConversation: () => ({ handoffDraft }) as unknown as IConversation,
        openSession,
      },
      DRAFT_ID,
      THREAD_ID,
    );

    // Refused/deferred handoff must not switch mainView immediately.
    expect(openSession).not.toHaveBeenCalled();
    expect(deferredCallback).toBeDefined();

    // Even after api-session/removed clears draftId from the list, completing the
    // deferred handoff still opens threadId when no other session took mainView.
    byId = { [THREAD_ID]: { retainedBy: {} } };
    deferredCallback?.();
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledWith(THREAD_ID);

    // If the user opened another session while waiting, do not hijack mainView.
    openSession.mockClear();
    byId = {
      [OTHER_ID]: { retainedBy: { mainView: 1 } },
      [THREAD_ID]: { retainedBy: {} },
    };
    deferredCallback?.();
    expect(openSession).not.toHaveBeenCalled();
  });
});
