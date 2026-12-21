// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupMember, GroupRoom } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { GroupAvatarPickerContent } from "../src/client/groups/GroupAvatarPopover.tsx";
import {
  GroupMobileControlSheet,
  type GroupMobileControlSheetProps,
} from "../src/client/groups/GroupMobileControlSheet.tsx";
import { GroupSettingsContent } from "../src/client/groups/GroupSettingsPopover.tsx";
import type { GroupPendingDeliveryItem } from "../src/client/groups/message-queue.ts";
import type { GroupStore } from "../src/client/groups/store.ts";

function makeMember(index: number): GroupMember {
  return {
    memberId: `00000000-0000-4000-8000-00000000000${index}`,
    threadId: `thread-${index}` as GroupMember["threadId"],
    handle: `m${index}`,
    displayName: `Member ${index}`,
    harnessId: "codex" as GroupMember["harnessId"],
    status: "active",
    joinedAtSeq: 0,
    lastDeliveredSeq: 0,
    lastRosterVersion: 1,
    lastMemoryVersion: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeRoom(members: readonly GroupMember[], overrides: Partial<GroupRoom> = {}): GroupRoom {
  return {
    roomId: "room-1",
    title: "Initial Room",
    defaultCwd: "/tmp/project",
    members: [...members],
    rosterVersion: 1,
    memoryVersion: 0,
    lastSeq: 1,
    pinned: false,
    allowAgentMentions: true,
    maxAgentHops: 4,
    unmentionedPolicy: "none",
    relayPaused: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as GroupRoom;
}

const t = ((key: string, params?: Record<string, string>) => {
  if (!params) return key;
  return `${key}:${Object.values(params).join(",")}`;
}) as unknown as TranslateNS<"codexhostGroups">;

function makeSheetProps(
  overrides: Partial<GroupMobileControlSheetProps> & {
    readonly room: GroupRoom;
    readonly members: readonly GroupMember[];
    readonly groupStore: GroupStore;
  },
): GroupMobileControlSheetProps {
  return {
    open: true,
    initialView: "home",
    onClose: vi.fn(),
    workspaceName: "project",
    delegatedThreads: {
      items: [],
      activeCount: 0,
      runningCount: 0,
      needsYouCount: 0,
      totalCount: 0,
      activeSubsessionsByMember: {},
    },
    usageSummary: {
      totalCostUsd: undefined,
      isCostLowerBound: false,
      totalCredits: undefined,
      maxContextPercent: undefined,
      maxContextTone: "normal",
      pricedMemberCount: 0,
      activeMemberCount: 0,
      highContextCount: 0,
    },
    usageSnapshotsByMemberId: new Map(),
    usageLoading: false,
    usageError: null,
    compactingMemberIds: new Set(),
    memberCompactErrors: new Map(),
    runningMemberIds: new Set(),
    workspacesSnapshot: undefined,
    peersByHostId: new Map(),
    harnessLabelOf: () => "Codex",
    onRefreshUsage: vi.fn(),
    onCompactMember: vi.fn(),
    onJumpMemberThread: vi.fn(),
    onOpenSubsession: vi.fn(),
    canOpenWorkspaceSidebar: false,
    workspaceSidebarExpanded: false,
    sharedMemorySupported: false,
    sharedMemoryActive: false,
    showSummaryIslandToggle: false,
    pendingDeliveries: [],
    queueItems: [],
    queuePaused: false,
    leaderModeSupported: false,
    leaderError: null,
    onSelectLeader: vi.fn(),
    addMemberDisabled: false,
    onOpenAddMember: vi.fn(),
    onRequestDeleteRoom: vi.fn(),
    onNotify: vi.fn(),
    t,
    ...overrides,
  };
}

describe("GroupSettingsContent, GroupAvatarPickerContent, and GroupMobileControlSheet regressions", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("mounts GroupSettingsContent without TDZ error and flushes unsaved title edits via mobile back button", () => {
    const members = [makeMember(1)];
    const room = makeRoom(members);
    const updateRoom = vi.fn(async (_patch: Record<string, unknown>) => undefined);
    const groupStore = { updateRoom } as unknown as GroupStore;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      act(() => {
        root.render(
          createElement(
            GroupMobileControlSheet,
            makeSheetProps({
              initialView: "settings",
              room,
              members,
              groupStore,
            }),
          ),
        );
      });

      const input = document.body.querySelector(
        "[data-group-mobile-sheet-settings] input[type='text']",
      ) as HTMLInputElement | null;
      expect(input).not.toBeNull();
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      act(() => {
        valueSetter?.call(input, "Renamed Room");
        input!.dispatchEvent(new Event("input", { bubbles: true }));
      });

      const backBtn = document.body.querySelector(
        "[data-group-mobile-sheet-back]",
      ) as HTMLButtonElement | null;
      expect(backBtn).not.toBeNull();
      act(() => {
        backBtn!.click();
      });

      expect(updateRoom).toHaveBeenCalledWith({ roomId: "room-1", title: "Renamed Room" });
    } finally {
      act(() => root.unmount());
    }
  });

  it("serializes avatar saves across unmount/remount instances for the same room", async () => {
    const members = [makeMember(1), makeMember(2)];
    const room = makeRoom(members, { avatar: "mosaic" });
    let resolveFirst: (() => void) | null = null;
    const updateRoom = vi.fn(
      (_patch: Record<string, unknown>) =>
        new Promise<void>((resolve) => {
          if (resolveFirst === null) {
            resolveFirst = resolve;
          } else {
            resolve();
          }
        }),
    );
    const groupStore = { updateRoom } as unknown as GroupStore;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      act(() => {
        root.render(
          createElement(GroupAvatarPickerContent, {
            room,
            members,
            groupStore,
            onNotify: vi.fn(),
            t,
          }),
        );
      });

      const stackBtn = host.querySelector(
        "[data-group-avatar-option='stack']",
      ) as HTMLButtonElement | null;
      expect(stackBtn).not.toBeNull();

      // Instance 1 starts save A ("stack"), then queues B ("mosaic") before unmounting.
      act(() => stackBtn!.click());
      const mosaicBtn = host.querySelector(
        "[data-group-avatar-option='mosaic']",
      ) as HTMLButtonElement | null;
      act(() => mosaicBtn!.click());

      act(() => root.unmount());

      // Instance 2 mounts while A is still in-flight and selects C ("stack"), replacing queued B.
      const root2 = createRoot(host);
      try {
        act(() => {
          root2.render(
            createElement(GroupAvatarPickerContent, {
              room,
              members,
              groupStore,
              onNotify: vi.fn(),
              t,
            }),
          );
        });
        const stackBtn2 = host.querySelector(
          "[data-group-avatar-option='stack']",
        ) as HTMLButtonElement | null;
        act(() => stackBtn2!.click());

        await act(async () => {
          resolveFirst?.();
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(updateRoom.mock.calls.map((c) => c[0])).toEqual([
          { roomId: "room-1", avatar: "stack" },
          { roomId: "room-1", avatar: "stack" },
        ]);
      } finally {
        act(() => root2.unmount());
      }
    } finally {
      act(() => root.unmount());
    }
  });

  it("renders human-readable pending delivery preview text from entry.message.content in mobile queue subview", () => {
    const members = [makeMember(1)];
    const room = makeRoom(members);
    const groupStore = {
      updateRoom: vi.fn(async () => undefined),
    } as unknown as GroupStore;
    const pendingDeliveries: GroupPendingDeliveryItem[] = [
      {
        id: "pending-1",
        triggerSeq: 7,
        isRelay: false,
        message: {
          messageId: "msg-7",
          seq: 7,
          roomId: "room-1",
          senderType: "user",
          content: "Please check\n  the release notes soon",
          mentionedMemberIds: [],
          hopCount: 0,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        waitingMembers: [{ member: members[0]!, reason: "running" }],
      },
    ];

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      act(() => {
        root.render(
          createElement(
            GroupMobileControlSheet,
            makeSheetProps({
              initialView: "queue",
              room,
              members,
              groupStore,
              pendingDeliveries,
            }),
          ),
        );
      });

      const queueEl = document.body.querySelector("[data-group-mobile-sheet-queue]");
      expect(queueEl?.textContent).toContain("Please check the release notes soon");
      expect(queueEl?.textContent).not.toContain("queue.pendingFallback");
    } finally {
      act(() => root.unmount());
    }
  });

  it("completes queued reply policy updates after GroupSettingsContent unmounts", async () => {
    const members = [makeMember(1)];
    const room = makeRoom(members, { unmentionedPolicy: "none" });
    let resolveFirst: (() => void) | null = null;
    const updateRoom = vi.fn(
      (_patch: Record<string, unknown>) =>
        new Promise<void>((resolve) => {
          if (resolveFirst === null) {
            resolveFirst = resolve;
          } else {
            resolve();
          }
        }),
    );
    const groupStore = { updateRoom } as unknown as GroupStore;

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const selectPolicyOption = (label: string): void => {
      const trigger = host.querySelector(
        "button[aria-label='settings.unmentioned']",
      ) as HTMLButtonElement | null;
      expect(trigger).not.toBeNull();
      act(() => {
        trigger!.click();
      });
      const options = Array.from(document.body.querySelectorAll("button[role^='menuitem']"));
      const option = options.find((el) => el.textContent?.trim() === label) as
        HTMLButtonElement | undefined;
      expect(option).toBeDefined();
      act(() => {
        option!.click();
      });
    };

    try {
      act(() => {
        root.render(
          createElement(GroupSettingsContent, {
            open: true,
            embedded: true,
            room,
            members,
            leaderModeSupported: false,
            leaderError: null,
            onSelectLeader: vi.fn(),
            groupStore,
            onOpenAddMember: vi.fn(),
            onRequestDeleteRoom: vi.fn(),
            onNotify: vi.fn(),
            onClose: vi.fn(),
            t,
          }),
        );
      });

      const disclosureToggle = host.querySelector(
        "[data-group-advanced-routing-toggle]",
      ) as HTMLButtonElement | null;
      expect(disclosureToggle).not.toBeNull();
      act(() => {
        disclosureToggle!.click();
      });

      // First choice starts an in-flight update; second choice is queued behind it.
      selectPolicyOption("settings.unmentioned.last_speaker");
      selectPolicyOption("settings.unmentioned.all");
      expect(updateRoom.mock.calls.map((c) => c[0])).toEqual([
        { roomId: "room-1", unmentionedPolicy: "last_speaker" },
      ]);

      // Unmount while the first request is still in-flight; the queued update must still flush.
      act(() => root.unmount());

      await act(async () => {
        resolveFirst?.();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(updateRoom.mock.calls.map((c) => c[0])).toEqual([
        { roomId: "room-1", unmentionedPolicy: "last_speaker" },
        { roomId: "room-1", unmentionedPolicy: "all" },
      ]);
    } finally {
      act(() => root.unmount());
    }
  });
});
