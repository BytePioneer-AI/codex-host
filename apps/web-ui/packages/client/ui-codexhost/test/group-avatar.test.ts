// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { GroupMember, GroupRoom } from "@codexhost/shared-contracts";
import { groupAvatarUrl, setGroupAvatarUrlResolver } from "@deepseek-ai/dsh-client-ui-primitives";
import { canConfigureGroupRoomAvatar } from "../src/client/groups/derive.ts";
import { tabForGroupAvatar } from "../src/client/groups/GroupAvatarPopover.tsx";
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
    expect(groupAvatarUrl("stack")).toBe("");

    expect(tabForGroupAvatar("mosaic")).toBe("auto");
    expect(tabForGroupAvatar("stack")).toBe("auto");
    expect(tabForGroupAvatar("builtin:otter-core-dev")).toBe("otter");
    expect(tabForGroupAvatar("builtin:studio-core-dev")).toBe("studio");
  });
});
