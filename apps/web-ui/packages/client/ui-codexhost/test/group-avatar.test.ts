// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { GroupMember, GroupRoom } from "@codexhost/shared-contracts";
import { groupAvatarUrl, setGroupAvatarUrlResolver } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  computeCropPreviewLayout,
  computeSquareCropRect,
  GroupAvatarUploadError,
  setGroupAvatarUploadEnabled,
  validateGroupAvatarSourceFile,
} from "../src/client/groups/avatar-api.ts";
import { canConfigureGroupRoomAvatar } from "../src/client/groups/derive.ts";
import {
  GroupAvatarPickerContent,
  tabForGroupAvatar,
} from "../src/client/groups/GroupAvatarPopover.tsx";
import type { GroupStore } from "../src/client/groups/store.ts";
import {
  GroupAvatarStack,
  partitionGroupMosaicRows,
} from "../src/client/groups/GroupAvatarStack.tsx";

function makeMember(index: number, overrides: Partial<GroupMember> = {}): GroupMember {
  return {
    memberId: `00000000-0000-4000-8000-00000000000${index}`,
    threadId: `thread-${index}` as GroupMember["threadId"],
    handle: `m${index}`,
    displayName: `Member ${index}`,
    harnessId: "codex",
    status: "active",
    joinedAtSeq: 0,
    lastDeliveredSeq: 0,
    lastRosterVersion: 1,
    lastMemoryVersion: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("GroupAvatarStack modes & presets", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  afterEach(() => {
    setGroupAvatarUrlResolver(undefined);
    setGroupAvatarUploadEnabled(true);
    document.body.innerHTML = "";
  });

  it("partitions 0–5 members into 1 / 1x2 / pyramid 1+2 / 2x2 mosaic rows", () => {
    expect(partitionGroupMosaicRows([])).toEqual([]);
    expect(partitionGroupMosaicRows(["a"])).toEqual([["a"]]);
    expect(partitionGroupMosaicRows(["a", "b"])).toEqual([["a", "b"]]);
    expect(partitionGroupMosaicRows(["a", "b", "c"])).toEqual([["a"], ["b", "c"]]);
    expect(partitionGroupMosaicRows(["a", "b", "c", "d"])).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(partitionGroupMosaicRows(["a", "b", "c", "d", "e"])).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  it("renders mosaic by default, stack when selected, preset webp for built-in IDs, and falls back to mosaic on unknown ID or broken image", () => {
    const members = [makeMember(1), makeMember(2), makeMember(3), makeMember(4), makeMember(5)];
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const render = (node: ReturnType<typeof createElement>) => {
      act(() => {
        root.render(node);
      });
    };

    try {
      // Default (undefined) -> 4-tile mosaic
      render(createElement(GroupAvatarStack, { members, size: "xs" }));
      let rootEl = host.firstElementChild as HTMLElement;
      expect(rootEl.dataset.groupAvatarMode).toBe("mosaic");
      expect(rootEl.dataset.groupMosaicCount).toBe("4");

      // Explicit stack -> classic overlapping stack
      render(createElement(GroupAvatarStack, { members, avatar: "stack", size: "xs" }));
      rootEl = host.firstElementChild as HTMLElement;
      expect(rootEl.dataset.groupAvatarMode).toBe("stack");
      expect(rootEl.children).toHaveLength(3);

      // Curated built-in preset -> <img> with resolved webp URL
      render(
        createElement(GroupAvatarStack, {
          members,
          avatar: "builtin:otter-core-dev",
          size: "md",
        }),
      );
      rootEl = host.firstElementChild as HTMLElement;
      expect(rootEl.dataset.groupAvatarMode).toBe("preset");
      expect(rootEl.dataset.groupAvatarId).toBe("builtin:otter-core-dev");
      const img = rootEl.querySelector("img");
      expect(img?.getAttribute("src")).toBe("group-avatars/builtin/otter-core-dev.webp?v=1");

      // Broken preset image falls back cleanly to mosaic
      act(() => {
        img?.dispatchEvent(new Event("error"));
      });
      rootEl = host.firstElementChild as HTMLElement;
      expect(rootEl.dataset.groupAvatarMode).toBe("mosaic");

      // Unknown preset ID falls back directly to mosaic without emitting a preset group-avatar <img>
      render(
        createElement(GroupAvatarStack, {
          members,
          avatar: "builtin:non-existent",
          size: "md",
        }),
      );
      rootEl = host.firstElementChild as HTMLElement;
      expect(rootEl.dataset.groupAvatarMode).toBe("mosaic");
      expect(rootEl.querySelector('img[src*="group-avatars"]')).toBeNull();
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });

  it("gates room avatar configuration by remote peer capability and resolves URLs safely", () => {
    expect(canConfigureGroupRoomAvatar({ remote: undefined })).toBe(true);
    expect(
      canConfigureGroupRoomAvatar({
        remote: { hostId: "remote-peer:p1", displayName: "P1", roomAvatar: true },
      } as Pick<GroupRoom, "remote">),
    ).toBe(true);
    expect(
      canConfigureGroupRoomAvatar({
        remote: { hostId: "remote-peer:p1", displayName: "P1" },
      } as Pick<GroupRoom, "remote">),
    ).toBe(false);

    expect(groupAvatarUrl("builtin:studio-qa-debug")).toBe(
      "group-avatars/builtin/studio-qa-debug.webp?v=1",
    );
    expect(groupAvatarUrl("builtin:invalid")).toBe("");
    expect(groupAvatarUrl("custom:team-q.webp")).toBe("group-avatars/custom/team-q.webp");
    expect(groupAvatarUrl("custom:team-q.webp", "remote-peer:p1")).toBe("");
    expect(groupAvatarUrl("custom:../secret.png")).toBe("");
    expect(groupAvatarUrl("custom:bad.svg")).toBe("");
    expect(groupAvatarUrl("stack")).toBe("");

    expect(tabForGroupAvatar("mosaic")).toBe("auto");
    expect(tabForGroupAvatar("stack")).toBe("auto");
    expect(tabForGroupAvatar("builtin:otter-core-dev")).toBe("otter");
    expect(tabForGroupAvatar("builtin:studio-core-dev")).toBe("studio");
    expect(tabForGroupAvatar("custom:team-q.webp")).toBe("custom");
    expect(tabForGroupAvatar("custom:team-q.webp", false)).toBe("auto");
  });

  it("renders uploaded custom group avatars, blocks local custom lookup for remote hosts, and falls back to mosaic on error", () => {
    const members = [makeMember(1), makeMember(2)];
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    const render = (node: ReturnType<typeof createElement>) => {
      act(() => {
        root.render(node);
      });
    };

    try {
      render(
        createElement(GroupAvatarStack, {
          members,
          avatar: "custom:team-avatar.webp",
          size: "md",
        }),
      );
      let rootEl = host.firstElementChild as HTMLElement;
      expect(rootEl.dataset.groupAvatarMode).toBe("custom");
      expect(rootEl.dataset.groupAvatarId).toBe("custom:team-avatar.webp");
      const img = rootEl.querySelector("img");
      expect(img?.getAttribute("src")).toBe("group-avatars/custom/team-avatar.webp");

      // Broken custom image falls back cleanly to mosaic
      act(() => {
        img?.dispatchEvent(new Event("error"));
      });
      rootEl = host.firstElementChild as HTMLElement;
      expect(rootEl.dataset.groupAvatarMode).toBe("mosaic");

      // Remote-peer room must never fetch local /group-avatars/custom/<file>
      render(
        createElement(GroupAvatarStack, {
          members,
          avatar: "custom:team-avatar.webp",
          hostId: "remote-peer:peer-1",
          size: "md",
        }),
      );
      rootEl = host.firstElementChild as HTMLElement;
      expect(rootEl.dataset.groupAvatarMode).toBe("mosaic");
      expect(rootEl.querySelector('img[src*="group-avatars/custom"]')).toBeNull();
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });

  it("computes clamped square crop rectangles and pixel-exact preview layouts", () => {
    // Wide 400x200 image at zoom 1 -> centered 200x200 crop at sx=100, sy=0
    expect(computeSquareCropRect(400, 200)).toEqual({ sx: 100, sy: 0, sw: 200, sh: 200 });
    // Pan right (+1 shifts image right -> shows left edge sx=0)
    expect(computeSquareCropRect(400, 200, { panX: 1, panY: 0, zoom: 1 })).toEqual({
      sx: 0,
      sy: 0,
      sw: 200,
      sh: 200,
    });
    // Pan left (-1 shifts image left -> shows right edge sx=200)
    expect(computeSquareCropRect(400, 200, { panX: -1, panY: 0, zoom: 1 })).toEqual({
      sx: 200,
      sy: 0,
      sw: 200,
      sh: 200,
    });
    // Zoom 2x on 400x200 -> 100x100 square centered at (150, 50)
    expect(computeSquareCropRect(400, 200, { panX: 0, panY: 0, zoom: 2 })).toEqual({
      sx: 150,
      sy: 50,
      sw: 100,
      sh: 100,
    });

    // Preview layout matches drawImage crop rectangle at frameSize=100
    const layout = computeCropPreviewLayout(400, 200, 100, { panX: 0, panY: 0, zoom: 2 });
    expect(layout.width).toBe(400);
    expect(layout.height).toBe(200);
    expect(layout.left).toBe(-150);
    expect(layout.top).toBe(-50);

    // Source file validation rejects SVG and empty files cleanly
    expect(() =>
      validateGroupAvatarSourceFile(new File(["<svg/>"], "x.svg", { type: "image/svg+xml" })),
    ).toThrow(GroupAvatarUploadError);
    expect(() =>
      validateGroupAvatarSourceFile(new File([], "empty.png", { type: "image/png" })),
    ).toThrow(GroupAvatarUploadError);
    expect(() =>
      validateGroupAvatarSourceFile(new File(["ok"], "ok.webp", { type: "image/webp" })),
    ).not.toThrow();
  });

  it("shows the 4th custom upload tab for local rooms and hides it for remote rooms or when uploads are disabled", () => {
    const members = [makeMember(1), makeMember(2)];
    const baseRoom: GroupRoom = {
      roomId: "11111111-1111-4111-8111-111111111111",
      title: "Team",
      avatar: "custom:team-q.webp",
      defaultCwd: "/workspace",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 10,
      lastSeq: 0,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 0,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      members,
    };
    const updates: Array<Record<string, unknown>> = [];
    const fakeStore = {
      updateRoom: async (params: Record<string, unknown>) => {
        updates.push(params);
        return baseRoom;
      },
    } as unknown as GroupStore;
    const t = ((key: string) => key) as unknown as Parameters<
      typeof GroupAvatarPickerContent
    >[0]["t"];
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      // Local room opens directly on the Custom tab when room.avatar is custom:*, with current preview & reset button.
      act(() => {
        root.render(
          createElement(GroupAvatarPickerContent, {
            room: baseRoom,
            members,
            groupStore: fakeStore,
            onNotify: () => {},
            t,
          }),
        );
      });
      expect(host.querySelectorAll('[role="tab"]')).toHaveLength(4);
      expect(host.querySelector('[data-group-avatar-series="custom"]')).not.toBeNull();
      expect(host.querySelector("[data-group-avatar-dropzone]")).not.toBeNull();
      const resetBtn = host.querySelector("[data-group-avatar-reset]") as HTMLButtonElement | null;
      expect(resetBtn).not.toBeNull();
      act(() => {
        resetBtn?.click();
      });
      expect(updates).toEqual([{ roomId: baseRoom.roomId, avatar: "mosaic" }]);

      // Remote room hides the Custom tab and stays on the 3-tab picker.
      act(() => {
        root.render(
          createElement(GroupAvatarPickerContent, {
            room: {
              ...baseRoom,
              roomId: "remote:peer-1:room-1",
              remote: { hostId: "remote-peer:peer-1", displayName: "Peer 1", roomAvatar: true },
            },
            members,
            groupStore: fakeStore,
            onNotify: () => {},
            t,
          }),
        );
      });
      expect(host.querySelectorAll('[role="tab"]')).toHaveLength(3);
      expect(host.querySelector('[data-group-avatar-series="custom"]')).toBeNull();

      // Desktop Shadow DOM (upload disabled) also hides the Custom tab cleanly.
      setGroupAvatarUploadEnabled(false);
      act(() => {
        root.render(
          createElement(GroupAvatarPickerContent, {
            room: { ...baseRoom, roomId: "22222222-2222-4222-8222-222222222222" },
            members,
            groupStore: fakeStore,
            onNotify: () => {},
            t,
          }),
        );
      });
      expect(host.querySelectorAll('[role="tab"]')).toHaveLength(3);
    } finally {
      act(() => {
        root.unmount();
      });
    }
  });
});
