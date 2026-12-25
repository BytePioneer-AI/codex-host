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
    const handoffDraft = vi.fn();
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

    expect(handoffDraft).toHaveBeenCalledWith(DRAFT_ID, THREAD_ID);
    expect(openSession).not.toHaveBeenCalled();
    expect(sessions.retain).not.toHaveBeenCalled();
  });
});
