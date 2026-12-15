// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GroupMember, GroupRoom } from "@codexhost/shared-contracts";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import { GroupQueueDock } from "../src/client/groups/GroupQueueDock.tsx";
import type {
  GroupPendingDeliveryItem,
  GroupQueuedMessage,
} from "../src/client/groups/message-queue.ts";
import { en as groupsEn } from "../src/client/groups/locales.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createTranslator() {
  const dict = groupsEn as unknown as Record<string, string>;
  return ((key: string, params?: Record<string, string>) => {
    let text = dict[key] ?? key;
    if (params) {
      for (const [paramKey, paramValue] of Object.entries(params)) {
        text = text.replaceAll(`{${paramKey}}`, paramValue);
      }
    }
    return text;
  }) as unknown as Parameters<typeof GroupQueueDock>[0]["t"];
}

function makeMember(id: string, displayName: string): GroupMember {
  return {
    memberId: id,
    threadId: `thread-${id}`,
    handle: id,
    displayName,
    harnessId: "codex",
    status: "active",
    joinedAtSeq: 0,
    lastDeliveredSeq: 0,
    lastRosterVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("GroupQueueDock", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders icon-only steer buttons and hides retry button when item.error is null", async () => {
    const alice = makeMember("m-alice", "Alice");
    const bob = makeMember("m-bob", "Bob");
    const room: GroupRoom = {
      roomId: "room-1",
      title: "Room 1",
      unmentionedPolicy: "none",
      rosterVersion: 1,
      lastSeq: 5,
      humanEpoch: 1,
      memoryVersion: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      members: [alice, bob],
      steerTargets: [
        { memberId: "m-alice", expectedTurnId: "turn-1" },
        { memberId: "m-bob", expectedTurnId: "turn-2" },
      ],
    };
    const pendingDeliveries: readonly GroupPendingDeliveryItem[] = [
      {
        id: "pending-1",
        triggerSeq: 5,
        isRelay: false,
        message: {
          roomId: "room-1",
          seq: 5,
          messageId: "msg-5",
          senderType: "user",
          senderName: "You",
          content: "@Alice check",
          mentionedMemberIds: ["m-alice"],
          hopCount: 0,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        waitingMembers: [{ member: alice, reason: "running", triggerSeq: 5 }],
      },
    ];
    const items: readonly GroupQueuedMessage[] = [
      {
        id: "q-null-err",
        roomId: "room-1",
        draft: { text: "@Bob follow up", spans: [] },
        content: "@Bob follow up",
        bodyContent: "@Bob follow up",
        attachments: [],
        annotations: [],
        createdAt: 1000,
        error: null,
      },
      {
        id: "q-real-err",
        roomId: "room-1",
        draft: { text: "@Bob retry me", spans: [] },
        content: "@Bob retry me",
        bodyContent: "@Bob retry me",
        attachments: [],
        annotations: [],
        createdAt: 2000,
        error: "Network timeout",
      },
    ];
    const sessionList = { byId: {}, order: [] } as unknown as SessionListState;
    const sessionStatuses = new Map([
      ["thread-m-alice", { running: true }],
      ["thread-m-bob", { running: true }],
    ]) as unknown as SessionStatusSnapshot;

    await act(async () => {
      root.render(
        createElement(GroupQueueDock, {
          room,
          pendingDeliveries,
          items,
          dispatching: false,
          editingId: null,
          sessionList,
          sessionStatuses,
          onCancelPendingMember: () => {},
          onCancelPendingMembers: () => {},
          onStartEdit: () => {},
          onCancelEdit: () => {},
          onSaveEdit: () => {},
          onRemove: () => {},
          onMove: () => {},
          onReorder: () => {},
          onRetry: () => {},
          onSteer: async () => {},
          t: createTranslator(),
        }),
      );
    });

    const steerBtn = container.querySelector<HTMLButtonElement>(
      '[data-group-queue-steer="m-alice"]',
    );
    expect(steerBtn).not.toBeNull();
    expect(steerBtn?.textContent).toBe("");
    expect(steerBtn?.getAttribute("aria-label")).toBe(
      "Steer @Alice's current turn (or type @!Alice)",
    );
    expect(steerBtn?.querySelector("svg")).not.toBeNull();

    expect(container.querySelector('[data-group-queue-retry="q-null-err"]')).toBeNull();
    expect(container.querySelector('[data-group-queue-retry="q-real-err"]')).not.toBeNull();
  });
});
