// @vitest-environment jsdom

import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { brandString } from "@deepseek-ai/dsh-brand";
import type {
  GroupKey,
  NodeKey,
  NodeReference,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatNode } from "../src/client/contract/chat-nodes.ts";
import type {
  ChatNodeStore,
  ChatTurnProcessPresentation,
} from "../src/client/contract/snapshot.ts";
import type { ChatViewSlotProps } from "../src/client/contract/slots.ts";
import type { ChatStoreState } from "../src/client/contract/store.ts";
import {
  ChatGroupSeat,
  GROUP_MEMBER_CHUNK_STEP,
  GROUP_MEMBER_INITIAL_VISIBLE,
  computeExpandedGroupVisibleWindowForReveal,
  computeGroupMemberSlice,
  computeNextGroupVisibleCount,
  computeNextGroupVisibleWindow,
  computeRequiredVisibleCountForReveal,
  createGroupVisibleWindow,
} from "../src/client/chat/ChatGroupSeat.tsx";
import {
  ChatVirtualStateContext,
  ChatVirtualUiState,
} from "../src/client/chat/virtual-state-context.tsx";
import { ProcessScrollController } from "../src/client/chat/use-process-scroll.ts";
import en from "../src/client/locales/en.json";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = ((key: string, params?: Record<string, unknown>) => {
  const raw = (en as Record<string, string>)[key] ?? key;
  if (!params) return raw;
  return raw.replace(/\{(\w+)\}/gu, (_, name: string) => String(params[name] ?? ""));
}) as ChatViewSlotProps["t"];

function makeMembers(count: number, prefix = "n"): NodeReference[] {
  return Array.from({ length: count }, (_, index) => ({
    kind: "node" as const,
    key: brandString<NodeKey>(`${prefix}-${index}`),
  }));
}

function makeToolNodes(members: readonly NodeReference[], turn: number, closed: boolean) {
  const map = new Map<string, ChatNode>();
  members.forEach((member, index) => {
    map.set(member.key, {
      key: member.key,
      kind: "tool-call",
      id: member.key,
      anchorSeq: turn * 1000 + index + 1,
      location: {
        kind: "turn",
        turn: {
          turn,
          status: closed ? "closed" : "open",
          data: undefined as never,
        },
      },
      data: { label: member.key },
    } as unknown as ChatNode);
  });
  return map;
}

interface RenderSeatOptions {
  readonly groupKey?: string;
  readonly members: readonly NodeReference[];
  readonly closed: boolean;
  readonly groupKind?: "subagent" | undefined;
  readonly stepGrouping?: "collapsed" | "history" | "expanded";
  readonly revealNodeKey?: string | undefined;
  readonly virtualState?: ChatVirtualUiState | null;
  readonly onSubagentSlot?: (props: { readonly members: readonly NodeReference[] }) => void;
}

function renderChatGroupSeat(options: RenderSeatOptions) {
  const groupKey = brandString<GroupKey>(options.groupKey ?? "group-1");
  const turn = 1;
  const nodes = makeToolNodes(options.members, turn, options.closed);
  const groupSnapshot = {
    members: options.members,
    data: {
      turn,
      closed: options.closed,
      groupKind: options.groupKind,
      revision: 1,
      summary: {
        counts: [{ kind: "tools", count: options.members.length }],
        running: options.closed ? undefined : "tools",
        runningDetail: "",
        preparing: false,
      },
    },
  };
  const processPresentation: ChatTurnProcessPresentation = {
    turn,
    turnStarted: true,
    turnClosed: options.closed,
    alwaysOpen: true,
    compactAnswer: false,
    hasExternalProcess: true,
    spec: {
      turn,
      answerStep: undefined,
      answerSteps: [],
      processStartSeq: 1,
      inlineReasoning: false,
    },
  };
  const emptyTurnUsers: readonly unknown[] = [];
  const nodeStore = {
    get: (key: string) => nodes.get(key) as never,
    source: (key: string) => ({
      getSnapshot: () => nodes.get(key) as never,
      subscribe: () => () => {},
    }),
    processSource: () => ({
      getSnapshot: () => processPresentation,
      subscribe: () => () => {},
    }),
    turnDataSource: () => ({
      getSnapshot: () => emptyTurnUsers,
      subscribe: () => () => {},
    }),
  } as unknown as ChatNodeStore;

  const storeState: Readonly<ChatStoreState> = { turnProcesses: [] };
  const policy = {
    stepGrouping: options.stepGrouping ?? "collapsed",
    foldCompletedTurns: false,
    liveProcessDetail: false,
  };

  const seat = createElement(ChatGroupSeat, {
    groupKey,
    useChatGroup: ((key: GroupKey, selector: (group: unknown) => unknown) =>
      selector(key === groupKey ? groupSnapshot : undefined)) as ChatViewSlotProps["useChatGroup"],
    nodeStore,
    useChatNode: ((key: string, selector?: (node: unknown) => unknown) => {
      const node = nodes.get(key);
      return selector ? selector(node) : node;
    }) as ChatViewSlotProps["useChatNode"],
    useChatNodeProcess: (() => processPresentation) as ChatViewSlotProps["useChatNodeProcess"],
    usePresentation: ((selector: (p: typeof policy) => unknown) =>
      selector(policy)) as ChatViewSlotProps["usePresentation"],
    useStore: ((selector: (s: Readonly<ChatStoreState>) => unknown) =>
      selector(storeState)) as ChatViewSlotProps["useStore"],
    actions: {
      setTurnProcessOpen: vi.fn(),
    } as unknown as ChatViewSlotProps["actions"],
    renderSlot: ((name: string, props: unknown) => {
      if (name === "conversation.chat.subagentGroup") {
        const subagentProps = props as { readonly members: readonly NodeReference[] };
        options.onSubagentSlot?.(subagentProps);
        return createElement(
          "div",
          { "data-test-subagent-slot": String(subagentProps.members.length) },
          `subagent:${subagentProps.members.length}`,
        );
      }
      const owner = props as { readonly node: { readonly key: string } };
      return createElement("div", { "data-test-member": owner.node.key }, owner.node.key);
    }) as ChatViewSlotProps["renderSlot"],
    revealNodeKey: options.revealNodeKey,
    t,
  } as unknown as ComponentProps<typeof ChatGroupSeat>);

  if (options.virtualState === undefined || options.virtualState === null) {
    return seat;
  }
  return createElement(ChatVirtualStateContext.Provider, { value: options.virtualState }, seat);
}

describe("ChatGroupSeat progressive member chunking pure helpers", () => {
  it("slices head-first for closed groups and tail-first for running groups with 24-item steps", () => {
    const members = makeMembers(60);

    const closedInitial = computeGroupMemberSlice(members, GROUP_MEMBER_INITIAL_VISIBLE, true);
    expect(closedInitial.anchor).toBe("head");
    expect(closedInitial.visibleMembers.map((m) => m.key)).toEqual(
      members.slice(0, 24).map((m) => m.key),
    );
    expect(closedInitial.hiddenCount).toBe(36);
    expect(closedInitial.nextStepCount).toBe(24);

    const runningInitial = computeGroupMemberSlice(members, GROUP_MEMBER_INITIAL_VISIBLE, false);
    expect(runningInitial.anchor).toBe("tail");
    expect(runningInitial.visibleMembers.map((m) => m.key)).toEqual(
      members.slice(36, 60).map((m) => m.key),
    );
    expect(runningInitial.hiddenCount).toBe(36);
    expect(runningInitial.nextStepCount).toBe(24);

    expect(computeNextGroupVisibleCount(24, 60)).toBe(48);
    expect(computeNextGroupVisibleCount(48, 60)).toBe(60);

    expect(computeRequiredVisibleCountForReveal(members, "n-10", 24, true)).toBeNull();
    expect(computeRequiredVisibleCountForReveal(members, "n-30", 24, true)).toBe(31);
    expect(computeRequiredVisibleCountForReveal(members, "n-50", 24, false)).toBeNull();
    expect(computeRequiredVisibleCountForReveal(members, "n-10", 24, false)).toBe(50);
  });

  it("preserves original array reference when member count is within threshold", () => {
    const small = makeMembers(GROUP_MEMBER_INITIAL_VISIBLE);
    const slice = computeGroupMemberSlice(small, GROUP_MEMBER_INITIAL_VISIBLE, true);
    expect(slice.visibleMembers).toBe(small);
    expect(slice.hiddenCount).toBe(0);
    expect(slice.nextStepCount).toBe(0);
  });
});

describe("ChatGroupSeat progressive member mounting", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mountedMemberKeys(): string[] {
    return Array.from(host.querySelectorAll<HTMLElement>("[data-test-member]")).map(
      (el) => el.getAttribute("data-test-member") ?? "",
    );
  }

  function loadMoreButton(): HTMLButtonElement | null {
    return host.querySelector<HTMLButtonElement>("[data-step-process-load-more]");
  }

  it("renders all members with no load-more button when count is <= 24", async () => {
    const members = makeMembers(24);
    await act(async () => {
      root.render(
        renderChatGroupSeat({
          members,
          closed: true,
          stepGrouping: "collapsed",
        }),
      );
    });

    const toggle = host.querySelector<HTMLButtonElement>("button[aria-expanded]");
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle!.click();
    });

    expect(mountedMemberKeys()).toEqual(members.map((m) => m.key));
    expect(loadMoreButton()).toBeNull();
  });

  it("mounts 24 members initially for > 24 closed groups, expands 24 -> 48 -> 60 on click, and removes the button", async () => {
    const members = makeMembers(60);
    await act(async () => {
      root.render(
        renderChatGroupSeat({
          members,
          closed: true,
          stepGrouping: "collapsed",
        }),
      );
    });

    const toggle = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => {
      toggle.click();
    });

    expect(mountedMemberKeys()).toEqual(members.slice(0, 24).map((m) => m.key));
    let moreBtn = loadMoreButton();
    expect(moreBtn).not.toBeNull();
    expect(moreBtn!.getAttribute("data-step-process-load-more")).toBe("head");
    expect(moreBtn!.textContent).toContain("36");
    // Button sits after mounted members in head-first mode.
    const content = host.querySelector("[data-step-process-content]")!;
    expect(content.lastElementChild).toBe(moreBtn);

    await act(async () => {
      moreBtn!.click();
    });
    expect(mountedMemberKeys()).toEqual(
      members.slice(0, GROUP_MEMBER_INITIAL_VISIBLE + GROUP_MEMBER_CHUNK_STEP).map((m) => m.key),
    );
    moreBtn = loadMoreButton();
    expect(moreBtn).not.toBeNull();
    expect(moreBtn!.textContent).toContain("12");

    await act(async () => {
      moreBtn!.click();
    });
    expect(mountedMemberKeys()).toEqual(members.map((m) => m.key));
    expect(loadMoreButton()).toBeNull();
  });

  it("keeps the latest tail 24 members visible immediately for running groups (closed: false) with top show-earlier button", async () => {
    const members = makeMembers(60);
    await act(async () => {
      root.render(
        renderChatGroupSeat({
          members,
          closed: false,
          stepGrouping: "expanded",
        }),
      );
    });

    expect(mountedMemberKeys()).toEqual(members.slice(36, 60).map((m) => m.key));
    const moreBtn = loadMoreButton();
    expect(moreBtn).not.toBeNull();
    expect(moreBtn!.getAttribute("data-step-process-load-more")).toBe("tail");
    expect(moreBtn!.textContent).toContain("36");
    // Button sits before mounted members in tail-first mode so newest steps stay at the bottom.
    const content = host.querySelector("[data-step-process-content]")!;
    expect(content.firstElementChild).toBe(moreBtn);

    // Streaming a new step appends at the bottom while preserving already-mounted earlier members.
    const nextMembers = makeMembers(61);
    await act(async () => {
      root.render(
        renderChatGroupSeat({
          members: nextMembers,
          closed: false,
          stepGrouping: "expanded",
        }),
      );
    });
    expect(mountedMemberKeys()).toEqual(nextMembers.slice(36, 61).map((m) => m.key));
    expect(mountedMemberKeys()[0]).toBe("n-36");
    expect(mountedMemberKeys().at(-1)).toBe("n-60");
  });

  it("keeps tail anchor and mounted reading window intact when a 150-step running group finishes (closed: false -> true)", async () => {
    const virtualState = new ChatVirtualUiState();
    const members = makeMembers(150);

    await act(async () => {
      root.render(
        renderChatGroupSeat({
          groupKey: "long-running-group",
          members,
          closed: false,
          stepGrouping: "collapsed",
          virtualState,
        }),
      );
    });

    // Open while running -> tail 24 items (127..150, 0-based 126..149).
    await act(async () => {
      host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
    });
    expect(mountedMemberKeys()).toEqual(members.slice(126, 150).map((m) => m.key));
    expect(loadMoreButton()?.getAttribute("data-step-process-load-more")).toBe("tail");

    // Load 24 earlier items -> 103..150 (0-based 102..149), reading item 130 (n-129).
    await act(async () => {
      loadMoreButton()!.click();
    });
    expect(mountedMemberKeys()).toEqual(members.slice(102, 150).map((m) => m.key));
    expect(mountedMemberKeys()).toContain("n-129");
    expect(virtualState.getGroupVisibleWindow("long-running-group")).toEqual({
      anchor: "tail",
      pinnedStartKey: "n-102",
      visibleCount: 48,
    });

    // Task completes while the group stays open -> must NOT flip to head 1..48!
    await act(async () => {
      root.render(
        renderChatGroupSeat({
          groupKey: "long-running-group",
          members,
          closed: true,
          stepGrouping: "collapsed",
          virtualState,
        }),
      );
    });
    expect(mountedMemberKeys()).toEqual(members.slice(102, 150).map((m) => m.key));
    expect(mountedMemberKeys()).toContain("n-129");
    expect(loadMoreButton()?.getAttribute("data-step-process-load-more")).toBe("tail");
  });

  it("preserves previously loaded earlier steps when new steps append to a running group", async () => {
    const virtualState = new ChatVirtualUiState();
    const initialMembers = makeMembers(150);

    await act(async () => {
      root.render(
        renderChatGroupSeat({
          groupKey: "append-stable-group",
          members: initialMembers,
          closed: false,
          stepGrouping: "collapsed",
          virtualState,
        }),
      );
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
    });
    await act(async () => {
      loadMoreButton()!.click();
    });
    expect(mountedMemberKeys()).toEqual(initialMembers.slice(102, 150).map((m) => m.key));

    // Append 10 live steps -> new steps appear at the tail and item 103 (n-102) is NOT evicted.
    const appendedMembers = makeMembers(160);
    await act(async () => {
      root.render(
        renderChatGroupSeat({
          groupKey: "append-stable-group",
          members: appendedMembers,
          closed: false,
          stepGrouping: "collapsed",
          virtualState,
        }),
      );
    });
    expect(mountedMemberKeys()).toEqual(appendedMembers.slice(102, 160).map((m) => m.key));
    expect(mountedMemberKeys()[0]).toBe("n-102");
    expect(mountedMemberKeys().at(-1)).toBe("n-159");

    // Clicking "Show earlier 24" steps back 24 items from pinnedStartKey (102 -> 78).
    await act(async () => {
      loadMoreButton()!.click();
    });
    expect(mountedMemberKeys()).toEqual(appendedMembers.slice(78, 160).map((m) => m.key));
    expect(virtualState.getGroupVisibleWindow("append-stable-group")?.pinnedStartKey).toBe("n-78");
  });

  it("pins the earliest visible step when a running group opens at <=24 items (12->24->25->40) or starts empty (0->1->25->40)", async () => {
    const virtualState = new ChatVirtualUiState();

    // Case 1: Opens running with 12 items, grows across the 24->25 threshold to 40 -> n-0 must never be evicted!
    await act(async () => {
      root.render(
        renderChatGroupSeat({
          groupKey: "short-growing-group",
          members: makeMembers(12),
          closed: false,
          stepGrouping: "collapsed",
          virtualState,
        }),
      );
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
    });
    expect(virtualState.getGroupVisibleWindow("short-growing-group")).toEqual({
      anchor: "tail",
      pinnedStartKey: "n-0",
      visibleCount: 24,
    });
    expect(mountedMemberKeys()).toEqual(makeMembers(12).map((m) => m.key));

    for (const count of [24, 25, 40]) {
      const grown = makeMembers(count);
      await act(async () => {
        root.render(
          renderChatGroupSeat({
            groupKey: "short-growing-group",
            members: grown,
            closed: false,
            stepGrouping: "collapsed",
            virtualState,
          }),
        );
      });
      expect(mountedMemberKeys()).toEqual(grown.map((m) => m.key));
      expect(loadMoreButton()).toBeNull();
    }

    // Complete -> collapse -> reopen -> resets cleanly to closed head 1..24.
    const final40 = makeMembers(40);
    await act(async () => {
      root.render(
        renderChatGroupSeat({
          groupKey: "short-growing-group",
          members: final40,
          closed: true,
          stepGrouping: "collapsed",
          virtualState,
        }),
      );
    });
    expect(mountedMemberKeys()).toEqual(final40.map((m) => m.key));
    await act(async () => {
      host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
    });
    expect(mountedMemberKeys()).toEqual(final40.slice(0, 24).map((m) => m.key));

    // Case 2: Opens running with 0 items, first item arrives, then grows to 25 and 40 -> n-0 stays mounted!
    await act(async () => {
      root.render(
        renderChatGroupSeat({
          groupKey: "empty-then-growing-group",
          members: [],
          closed: false,
          stepGrouping: "expanded",
          virtualState,
        }),
      );
    });
    for (const count of [1, 25, 40]) {
      const grown = makeMembers(count);
      await act(async () => {
        root.render(
          renderChatGroupSeat({
            groupKey: "empty-then-growing-group",
            members: grown,
            closed: false,
            stepGrouping: "expanded",
            virtualState,
          }),
        );
      });
      expect(mountedMemberKeys()).toEqual(grown.map((m) => m.key));
    }
    expect(virtualState.getGroupVisibleWindow("empty-then-growing-group")?.pinnedStartKey).toBe(
      "n-0",
    );
  });

  it("clears window state on collapse and reopens a closed 150-step group from head 1..24", async () => {
    const virtualState = new ChatVirtualUiState();
    const members = makeMembers(150);

    await act(async () => {
      root.render(
        renderChatGroupSeat({
          groupKey: "reopen-head-group",
          members,
          closed: false,
          stepGrouping: "collapsed",
          virtualState,
        }),
      );
    });

    const toggle = () => host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => {
      toggle().click();
    });
    await act(async () => {
      loadMoreButton()!.click();
    });
    expect(mountedMemberKeys()).toEqual(members.slice(102, 150).map((m) => m.key));

    // Group finishes while open, then user collapses it.
    await act(async () => {
      root.render(
        renderChatGroupSeat({
          groupKey: "reopen-head-group",
          members,
          closed: true,
          stepGrouping: "collapsed",
          virtualState,
        }),
      );
    });
    await act(async () => {
      toggle().click();
    });
    expect(mountedMemberKeys()).toHaveLength(0);
    expect(virtualState.getGroupVisibleWindow("reopen-head-group")).toBeUndefined();

    // Reopening the now-closed group resets to head 1..24 (0-based 0..23).
    await act(async () => {
      toggle().click();
    });
    expect(mountedMemberKeys()).toEqual(members.slice(0, 24).map((m) => m.key));
    expect(loadMoreButton()?.getAttribute("data-step-process-load-more")).toBe("head");
    expect(virtualState.getGroupVisibleWindow("reopen-head-group")).toEqual({
      anchor: "head",
      visibleCount: 24,
    });
  });

  it("auto-expands visibleCount in layout effect when revealNodeKey targets an unmounted member", async () => {
    const members = makeMembers(60);

    // Closed head-anchored group: target at index 40 is outside initial 0..23.
    await act(async () => {
      root.render(
        renderChatGroupSeat({
          members,
          closed: true,
          stepGrouping: "collapsed",
          revealNodeKey: "n-40",
        }),
      );
    });
    expect(mountedMemberKeys()).toEqual(members.slice(0, 41).map((m) => m.key));
    expect(mountedMemberKeys()).toContain("n-40");

    // Running tail-anchored group: target at index 5 is outside initial 36..59.
    await act(async () => {
      root.render(
        renderChatGroupSeat({
          groupKey: "group-running",
          members,
          closed: false,
          stepGrouping: "expanded",
          revealNodeKey: "n-5",
        }),
      );
    });
    expect(mountedMemberKeys()).toEqual(members.slice(5, 60).map((m) => m.key));
    expect(mountedMemberKeys()).toContain("n-5");
  });

  it("never slices members passed to the conversation.chat.subagentGroup slot", async () => {
    const members = makeMembers(60, "sub");
    let receivedMembers: readonly NodeReference[] = [];
    await act(async () => {
      root.render(
        renderChatGroupSeat({
          members,
          closed: true,
          groupKind: "subagent",
          stepGrouping: "collapsed",
          onSubagentSlot: (props) => {
            receivedMembers = props.members;
          },
        }),
      );
    });

    expect(receivedMembers).toBe(members);
    expect(receivedMembers).toHaveLength(60);
    expect(host.querySelector("[data-test-subagent-slot='60']")).not.toBeNull();
    expect(loadMoreButton()).toBeNull();
  });

  it("persists expanded chunk count in ChatVirtualStateContext across unmount and remount", async () => {
    const virtualState = new ChatVirtualUiState();
    const members = makeMembers(60);

    await act(async () => {
      root.render(
        renderChatGroupSeat({
          groupKey: "virtual-group",
          members,
          closed: true,
          stepGrouping: "collapsed",
          virtualState,
        }),
      );
    });

    // Open group and expand once: 24 -> 48.
    await act(async () => {
      host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click();
    });
    expect(mountedMemberKeys()).toHaveLength(24);

    await act(async () => {
      loadMoreButton()!.click();
    });
    expect(mountedMemberKeys()).toHaveLength(48);
    expect(virtualState.getGroupVisibleCount("virtual-group")).toBe(48);
    expect(virtualState.getGroupVisibleWindow("virtual-group")).toEqual({
      anchor: "head",
      visibleCount: 48,
    });

    // Verify pure helpers agree on window expansion and reveal.
    const initialTail = createGroupVisibleWindow(makeMembers(60), false);
    expect(initialTail).toEqual({ anchor: "tail", pinnedStartKey: "n-36", visibleCount: 24 });
    expect(computeNextGroupVisibleWindow(makeMembers(60), initialTail)).toEqual({
      anchor: "tail",
      pinnedStartKey: "n-12",
      visibleCount: 48,
    });
    expect(
      computeExpandedGroupVisibleWindowForReveal(makeMembers(60), "n-5", initialTail, false),
    ).toEqual({
      anchor: "tail",
      pinnedStartKey: "n-5",
      visibleCount: 55,
    });

    // Simulate virtual row unmount.
    await act(async () => {
      root.render(null);
    });
    expect(mountedMemberKeys()).toHaveLength(0);

    // Simulate virtual row remount with the same ChatVirtualUiState.
    await act(async () => {
      root.render(
        renderChatGroupSeat({
          groupKey: "virtual-group",
          members,
          closed: true,
          stepGrouping: "collapsed",
          virtualState,
        }),
      );
    });
    expect(mountedMemberKeys()).toHaveLength(48);
    expect(loadMoreButton()?.textContent).toContain("12");
  });

  it("preserves native column-reverse anchor when clicking show-earlier on a running tail-anchored group", async () => {
    const bodyEl = document.createElement("div");
    bodyEl.setAttribute("data-process-scroll-reversed", "");
    let scrollHeight = 1000;
    const clientHeight = 400;
    let rawScrollTop = -600; // scrolled to logical top (floor = 600, rawTop = -600)
    Object.defineProperty(bodyEl, "scrollHeight", {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(bodyEl, "clientHeight", {
      configurable: true,
      get: () => clientHeight,
    });
    Object.defineProperty(bodyEl, "scrollTop", {
      configurable: true,
      get: () => rawScrollTop,
      set: (value: number) => {
        rawScrollTop = value;
      },
    });

    const controller = new ProcessScrollController();
    controller.initialize("bottom");
    controller.sync(bodyEl, "resize");
    rawScrollTop = -600;
    controller.sync(bodyEl, "scroll");

    // Head-prepending 24 earlier items grows floor from 600 -> 1100 while native column-reverse keeps rawTop = -600.
    controller.preserveAnchorOnNextResize();
    scrollHeight = 1500;
    controller.sync(bodyEl, "resize");
    expect(rawScrollTop).toBe(-600);

    // Subsequent bottom append (without preserveAnchorOnNextResize) resumes anti-drift compensation normally.
    // Reading at rawTop = -600 (logicalTop = 500), floor grows 1100 -> 1300 -> compensates rawTop to -800.
    scrollHeight = 1700;
    controller.sync(bodyEl, "resize");
    expect(rawScrollTop).toBe(-800);
  });
});
