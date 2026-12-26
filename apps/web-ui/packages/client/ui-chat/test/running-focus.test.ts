// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { brandString } from "@deepseek-ai/dsh-brand";
import type {
  ConversationGroupedView,
  GroupKey,
  GroupSnapshot,
  NodeKey,
  NodeReference,
  RenderEntry,
  ToolArgs,
  TurnLocation,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatNode } from "../src/client/contract/chat-nodes.ts";
import type { ProcessGroupData } from "../src/client/contract/process-groups.ts";
import type { ChatNodeStore, ToolCallBlock } from "../src/client/contract/snapshot.ts";
import type { ChatViewSlotProps } from "../src/client/contract/slots.ts";
import { deriveRunningFocus } from "../src/client/chat/running-focus.ts";
import {
  formatLiveRunElapsed,
  LIVE_RUN_ELAPSED_THRESHOLD_MS,
  LiveRunElapsed,
} from "../src/client/chat/LiveRunElapsed.tsx";
import { RunningStatus } from "../src/client/chat/RunningStatus.tsx";
import en from "../src/client/locales/en.json";
import zh from "../src/client/locales/zh.json";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeTranslator(dict: Record<string, string>): ChatViewSlotProps["t"] {
  return ((key: string, params?: Record<string, unknown>) => {
    const template = dict[key];
    if (template === undefined) throw new Error(`Missing locale key: ${key}`);
    if (!params) return template;
    return template.replace(/\{(\w+)\}/gu, (_, name: string) => String(params[name] ?? ""));
  }) as ChatViewSlotProps["t"];
}

const enT = makeTranslator(en);
const zhT = makeTranslator(zh);

function makeTurn(turn: number, status: "open" | "closed"): TurnLocation {
  return { turn, status, data: undefined as never } as unknown as TurnLocation;
}

function makeToolArgs(values: Record<string, unknown> = {}): ToolArgs {
  return {
    isSealed: true,
    closed: () => true,
    has: (key: string) => key in values,
    complete: (key: string) => key in values,
    value: (key: string) => values[key],
    textPrefix: (key: string) =>
      typeof values[key] === "string" ? (values[key] as string) : undefined,
    stringExceeds: () => false,
  } as unknown as ToolArgs;
}

function makeNodeStore(nodes: ReadonlyMap<string, ChatNode>): ChatNodeStore {
  const noop = () => () => {};
  return {
    get: (key: string) => nodes.get(key) as never,
    source: (key: string) => ({
      getSnapshot: () => nodes.get(key) as never,
      subscribe: noop,
    }),
    processSource: () => ({
      getSnapshot: () => undefined,
      subscribe: noop,
    }),
  } as unknown as ChatNodeStore;
}

function makeGroupedView(
  groups: ReadonlyMap<string, GroupSnapshot<ProcessGroupData>>,
): ConversationGroupedView<"chat"> {
  const noop = () => () => {};
  return {
    entries: [],
    groupSource: (key: GroupKey) => {
      const snap = groups.get(key);
      if (snap === undefined) return undefined;
      return {
        getSnapshot: () => snap,
        subscribe: noop,
      };
    },
  } as unknown as ConversationGroupedView<"chat">;
}

function makeGroupSnapshot(
  key: string,
  turn: number,
  closed: boolean,
  members: readonly NodeReference[],
  groupKind?: "process" | "subagent",
): GroupSnapshot<ProcessGroupData> {
  return {
    key: brandString<GroupKey>(key),
    members,
    data: {
      turn,
      closed,
      summary: { counts: [], running: closed ? undefined : "tools", runningDetail: "" },
      ...(groupKind === undefined ? {} : { groupKind, revision: 1 }),
    },
  };
}

function makeRunningToolNode(
  key: string,
  turn: TurnLocation,
  callId: string,
  name: string,
  time: number,
  subCalls: readonly ToolCallBlock[] = [],
  collab?: Record<string, unknown>,
): ChatNode<"tool-call"> {
  return {
    key,
    kind: "tool-call",
    target: "chat",
    anchorSeq: time,
    visibility: "visible",
    location: { kind: "turn", turn },
    data: {
      root: {
        phase: "start",
        callId,
        name,
        time,
        argsRaw: collab ? JSON.stringify({ codexhostCollab: collab }) : "{}",
        args: makeToolArgs(collab ? { codexhostCollab: collab } : {}),
        subCalls,
      },
    },
  } as unknown as ChatNode<"tool-call">;
}

function makeSettledToolNode(
  key: string,
  turn: TurnLocation,
  callId: string,
  name: string,
  time: number,
  collab?: Record<string, unknown>,
): ChatNode<"tool-call"> {
  return {
    key,
    kind: "tool-call",
    target: "chat",
    anchorSeq: time,
    visibility: "visible",
    location: { kind: "turn", turn },
    data: {
      root: {
        kind: "tool-result",
        seq: time,
        time,
        callId,
        name,
        args: makeToolArgs(collab ? { codexhostCollab: collab } : {}),
        call: { name, argsRaw: collab ? JSON.stringify({ codexhostCollab: collab }) : "{}" },
        callTime: time,
        content: collab ? [{ type: "text", text: JSON.stringify(collab) }] : [],
        isError: false,
        subCalls: [],
      },
    },
  } as unknown as ChatNode<"tool-call">;
}

function makeAssistantNode(
  key: string,
  turn: TurnLocation,
  status: "running" | "settled",
  blocks: readonly ({ kind: "reasoning"; text: string } | { kind: "text"; text: string })[],
  time = 100,
): ChatNode<"assistant-step"> {
  return {
    key,
    kind: "assistant-step",
    target: "chat",
    anchorSeq: time,
    visibility: "visible",
    location: {
      kind: "step",
      turn,
      step: { step: 1, status: status === "running" ? "open" : "closed" },
    },
    data: {
      status,
      turn: turn.turn,
      step: 1,
      blocks,
      time,
    },
  } as unknown as ChatNode<"assistant-step">;
}

function makeRetryNode(
  key: string,
  turn: TurnLocation,
  retryState: "scheduled" | "started" | "cancelled",
): ChatNode<"model-retry"> {
  const attempt = {
    kind: "model-retry",
    seq: 20,
    time: 200,
    retryId: "r-1",
    retry: 1,
    maxRetries: 3,
    mode: "normal",
    delayMs: 3000,
    retryState,
    failure: { message: "rate limited" },
  };
  return {
    key,
    kind: "model-retry",
    target: "chat",
    anchorSeq: 20,
    visibility: "visible",
    location: { kind: "turn", turn },
    data: {
      attempts: [attempt],
      current: attempt,
    },
  } as unknown as ChatNode<"model-retry">;
}

function makeUiCardNode(key: string, turn: TurnLocation, cardId: string): ChatNode {
  return {
    key,
    kind: "ui-card",
    target: "chat",
    anchorSeq: 30,
    visibility: "visible",
    location: { kind: "turn", turn },
    data: { cardId, fallbackText: "", time: 300 },
  } as unknown as ChatNode;
}

function makeManualCompactionNode(
  key: string,
  turn: TurnLocation | undefined,
  running: boolean,
): ChatNode<"manual-compaction"> {
  return {
    key,
    kind: "manual-compaction",
    target: "chat",
    anchorSeq: 40,
    visibility: "visible",
    location: turn ? { kind: "turn", turn } : { kind: "unresolved" },
    data: {
      command: {
        kind: "command",
        seq: 40,
        time: 400,
        commandId: "cmd-compact",
        name: "compact",
        args: null,
        outcome: running ? null : { kind: "success", text: "ok" },
      },
      compaction: null,
    },
  } as unknown as ChatNode<"manual-compaction">;
}

describe("deriveRunningFocus single-shimmer resolution", () => {
  it("falls back to working RunningStatus during TTFT / inter-step gaps when no active carrier exists", () => {
    const openTurn = makeTurn(1, "open");
    const userNode = {
      key: "u1",
      kind: "user",
      target: "chat",
      anchorSeq: 1,
      visibility: "visible",
      location: { kind: "turn", turn: openTurn },
      data: { seq: 1, content: [{ type: "text", text: "hi" }] },
    } as unknown as ChatNode;
    const nodes = new Map<string, ChatNode>([["u1", userNode]]);

    // Waiting for first token (TTFT)
    expect(
      deriveRunningFocus({
        running: true,
        entries: [{ kind: "node", key: brandString<NodeKey>("u1") }],
        nodeStore: makeNodeStore(nodes),
        groupedView: undefined,
        stepGrouping: "collapsed",
      }),
    ).toEqual({ kind: "fallback", mode: "working" });

    // Expanded mode inter-step gap: tool settled while group header is hidden
    const settledTool = makeSettledToolNode("t1", openTurn, "call-1", "read", 10);
    nodes.set("t1", settledTool);
    const groupKey = brandString<GroupKey>("g1");
    const groups = new Map([
      [
        groupKey,
        makeGroupSnapshot(groupKey, 1, false, [{ kind: "node", key: brandString<NodeKey>("t1") }]),
      ],
    ]);
    expect(
      deriveRunningFocus({
        running: true,
        entries: [
          { kind: "node", key: brandString<NodeKey>("u1") },
          { kind: "group", key: groupKey },
        ],
        nodeStore: makeNodeStore(nodes),
        groupedView: makeGroupedView(groups),
        stepGrouping: "history",
      }),
    ).toEqual({ kind: "fallback", mode: "working" });

    // Idle session produces no focus
    expect(
      deriveRunningFocus({
        running: false,
        entries: [{ kind: "node", key: brandString<NodeKey>("u1") }],
        nodeStore: makeNodeStore(nodes),
        groupedView: undefined,
        stepGrouping: "collapsed",
      }),
    ).toEqual({ kind: "none" });
  });

  it("anchors shimmer to the active ProcessGroupHeader in collapsed modes (compact/standard) and hides fallback", () => {
    const openTurn = makeTurn(1, "open");
    const reasoning = makeAssistantNode(
      "a1",
      openTurn,
      "running",
      [{ kind: "reasoning", text: "Thinking through the plan" }],
      100,
    );
    const groupKey = brandString<GroupKey>("g-think");
    const nodes = new Map<string, ChatNode>([["a1", reasoning]]);
    const groups = new Map([
      [
        groupKey,
        makeGroupSnapshot(groupKey, 1, false, [
          { kind: "node", key: brandString<NodeKey>("a1"), groupPart: "reasoning" },
        ]),
      ],
    ]);

    expect(
      deriveRunningFocus({
        running: true,
        entries: [{ kind: "group", key: groupKey }],
        nodeStore: makeNodeStore(nodes),
        groupedView: makeGroupedView(groups),
        stepGrouping: "collapsed",
      }),
    ).toEqual({ kind: "group", groupKey, groupKind: "process" });
  });

  it("grants shimmer strictly to the latest initiated running tool in expanded modes (detailed/verbose) and hands off when it settles", () => {
    const openTurn = makeTurn(1, "open");
    const toolA = makeRunningToolNode("t-a", openTurn, "call-a", "read", 100);
    const toolB = makeRunningToolNode("t-b", openTurn, "call-b", "bash", 200);
    const groupKey = brandString<GroupKey>("g-tools");
    const members: NodeReference[] = [
      { kind: "node", key: brandString<NodeKey>("t-a") },
      { kind: "node", key: brandString<NodeKey>("t-b") },
    ];
    const groups = new Map([[groupKey, makeGroupSnapshot(groupKey, 1, false, members)]]);

    // Both running -> latest initiated call-b wins
    const nodesBoth = new Map<string, ChatNode>([
      ["t-a", toolA],
      ["t-b", toolB],
    ]);
    for (const stepGrouping of ["history", "none"] as const) {
      expect(
        deriveRunningFocus({
          running: true,
          entries: [{ kind: "group", key: groupKey }],
          nodeStore: makeNodeStore(nodesBoth),
          groupedView: makeGroupedView(groups),
          stepGrouping,
        }),
      ).toEqual({
        kind: "node",
        nodeKey: "t-b",
        callId: "call-b",
        nodeKind: "tool-call",
      });
    }

    // Newer tool settles while older tool keeps running -> call-a takes over
    const nodesAfterSettle = new Map<string, ChatNode>([
      ["t-a", toolA],
      ["t-b", makeSettledToolNode("t-b", openTurn, "call-b", "bash", 200)],
    ]);
    expect(
      deriveRunningFocus({
        running: true,
        entries: [{ kind: "group", key: groupKey }],
        nodeStore: makeNodeStore(nodesAfterSettle),
        groupedView: makeGroupedView(groups),
        stepGrouping: "history",
      }),
    ).toEqual({
      kind: "node",
      nodeKey: "t-a",
      callId: "call-a",
      nodeKind: "tool-call",
    });

    // Nested running subcall inside run_code -> child subcall wins by later time/visit order
    const nestedChild: ToolCallBlock = {
      phase: "start",
      callId: "call-child",
      name: "read",
      time: 300,
      argsRaw: "{}",
      args: makeToolArgs(),
      subCalls: [],
    } as unknown as ToolCallBlock;
    const parentRunCode = makeRunningToolNode("t-code", openTurn, "call-parent", "run_code", 250, [
      nestedChild,
    ]);
    const nestedNodes = new Map<string, ChatNode>([["t-code", parentRunCode]]);
    const nestedGroups = new Map([
      [
        groupKey,
        makeGroupSnapshot(groupKey, 1, false, [
          { kind: "node", key: brandString<NodeKey>("t-code") },
        ]),
      ],
    ]);
    expect(
      deriveRunningFocus({
        running: true,
        entries: [{ kind: "group", key: groupKey }],
        nodeStore: makeNodeStore(nestedNodes),
        groupedView: makeGroupedView(nestedGroups),
        stepGrouping: "none",
      }),
    ).toEqual({
      kind: "node",
      nodeKey: "t-code",
      callId: "call-child",
      nodeKind: "tool-call",
    });
  });

  it("returns zero shimmers and hides RunningStatus while visible Assistant prose is streaming", () => {
    const openTurn = makeTurn(1, "open");
    const streamingReply = makeAssistantNode(
      "a-reply",
      openTurn,
      "running",
      [
        { kind: "reasoning", text: "Done analyzing" },
        { kind: "text", text: "Here is the answer so far" },
      ],
      300,
    );
    const closedGroupKey = brandString<GroupKey>("g-closed");
    const nodes = new Map<string, ChatNode>([["a-reply", streamingReply]]);
    const groups = new Map([
      [
        closedGroupKey,
        makeGroupSnapshot(closedGroupKey, 1, true, [
          { kind: "node", key: brandString<NodeKey>("a-reply"), groupPart: "reasoning" },
        ]),
      ],
    ]);

    for (const stepGrouping of ["collapsed", "history", "none"] as const) {
      expect(
        deriveRunningFocus({
          running: true,
          entries: [
            { kind: "group", key: closedGroupKey },
            { kind: "node", key: brandString<NodeKey>("a-reply"), groupPart: "response" },
          ],
          nodeStore: makeNodeStore(nodes),
          groupedView: makeGroupedView(groups),
          stepGrouping,
        }),
      ).toEqual({ kind: "none" });
    }
  });

  it("lets SubagentGroupRow take focus only when main steps are idle, and prioritizes steps over retry / loading ui-card", () => {
    const openTurn = makeTurn(1, "open");
    const mainTool = makeRunningToolNode("t-main", openTurn, "call-main", "bash", 100);
    const activeCollab = makeSettledToolNode(
      "t-sub",
      openTurn,
      "call-sub",
      "subagent_collab",
      110,
      {
        type: "collabAgentToolCall",
        itemId: "sub-1",
        tool: "spawnAgent",
        status: "completed",
        senderThreadId: "p1",
        receiverThreadIds: ["child-1"],
        agentsStates: { "child-1": { status: "running" } },
      },
    );
    const retry = makeRetryNode("r1", openTurn, "scheduled");
    const uiCard = makeUiCardNode("card-node-1", openTurn, "card-1");

    const mainGroupKey = brandString<GroupKey>("g-main");
    const subGroupKey = brandString<GroupKey>("g-sub");
    const entries: RenderEntry[] = [
      { kind: "group", key: mainGroupKey },
      { kind: "group", key: subGroupKey },
      { kind: "node", key: brandString<NodeKey>("r1") },
      { kind: "node", key: brandString<NodeKey>("card-node-1") },
    ];

    const nodes = new Map<string, ChatNode>([
      ["t-main", mainTool],
      ["t-sub", activeCollab],
      ["r1", retry],
      ["card-node-1", uiCard],
    ]);
    const groupsActiveMain = new Map([
      [
        mainGroupKey,
        makeGroupSnapshot(mainGroupKey, 1, false, [
          { kind: "node", key: brandString<NodeKey>("t-main") },
        ]),
      ],
      [
        subGroupKey,
        makeGroupSnapshot(
          subGroupKey,
          1,
          false,
          [{ kind: "node", key: brandString<NodeKey>("t-sub") }],
          "subagent",
        ),
      ],
    ]);

    // Active main group beats subagent, retry, and loading card
    expect(
      deriveRunningFocus({
        running: true,
        entries,
        nodeStore: makeNodeStore(nodes),
        groupedView: makeGroupedView(groupsActiveMain),
        stepGrouping: "collapsed",
        isUiCardLoading: (id) => id === "card-1",
      }),
    ).toEqual({ kind: "group", groupKey: mainGroupKey, groupKind: "process" });

    // Once main group closes, active SubagentGroupRow header takes focus
    const groupsClosedMain = new Map([
      [
        mainGroupKey,
        makeGroupSnapshot(mainGroupKey, 1, true, [
          { kind: "node", key: brandString<NodeKey>("t-main") },
        ]),
      ],
      [
        subGroupKey,
        makeGroupSnapshot(
          subGroupKey,
          1,
          false,
          [{ kind: "node", key: brandString<NodeKey>("t-sub") }],
          "subagent",
        ),
      ],
    ]);
    expect(
      deriveRunningFocus({
        running: true,
        entries,
        nodeStore: makeNodeStore(nodes),
        groupedView: makeGroupedView(groupsClosedMain),
        stepGrouping: "collapsed",
        isUiCardLoading: (id) => id === "card-1",
      }),
    ).toEqual({ kind: "group", groupKey: subGroupKey, groupKind: "subagent" });

    // Without active main or subagent, scheduled retry takes focus (over fallback)
    expect(
      deriveRunningFocus({
        running: true,
        entries: [{ kind: "node", key: brandString<NodeKey>("r1") }],
        nodeStore: makeNodeStore(nodes),
        groupedView: undefined,
        stepGrouping: "collapsed",
      }),
    ).toEqual({ kind: "node", nodeKey: "r1", nodeKind: "model-retry" });

    // Loading ui-card takes focus when nothing higher is active
    expect(
      deriveRunningFocus({
        running: true,
        entries: [{ kind: "node", key: brandString<NodeKey>("card-node-1") }],
        nodeStore: makeNodeStore(nodes),
        groupedView: undefined,
        stepGrouping: "collapsed",
        isUiCardLoading: (id) => id === "card-1",
      }),
    ).toEqual({ kind: "node", nodeKey: "card-node-1", nodeKind: "ui-card" });
  });

  it("handles stale (statusUnconfirmed) and compacting overrides cleanly", () => {
    const openTurn = makeTurn(1, "open");
    const tool = makeRunningToolNode("t1", openTurn, "call-1", "bash", 100);
    const groupKey = brandString<GroupKey>("g1");
    const nodes = new Map<string, ChatNode>([["t1", tool]]);
    const groups = new Map([
      [
        groupKey,
        makeGroupSnapshot(groupKey, 1, false, [{ kind: "node", key: brandString<NodeKey>("t1") }]),
      ],
    ]);

    // Stale suppresses all row shimmers and routes to static fallback
    expect(
      deriveRunningFocus({
        running: true,
        stale: true,
        entries: [{ kind: "group", key: groupKey }],
        nodeStore: makeNodeStore(nodes),
        groupedView: makeGroupedView(groups),
        stepGrouping: "collapsed",
      }),
    ).toEqual({ kind: "fallback", mode: "stale" });

    // Automatic compacting takes fallback compacting focus when no manual /compact row is running
    expect(
      deriveRunningFocus({
        running: true,
        compacting: true,
        entries: [{ kind: "group", key: groupKey }],
        nodeStore: makeNodeStore(nodes),
        groupedView: makeGroupedView(groups),
        stepGrouping: "collapsed",
      }),
    ).toEqual({ kind: "fallback", mode: "compacting" });

    // Running manual /compact node keeps focus on the command row instead of duplicating fallback
    const manualCompact = makeManualCompactionNode("cmd-1", openTurn, true);
    nodes.set("cmd-1", manualCompact);
    expect(
      deriveRunningFocus({
        running: true,
        compacting: true,
        entries: [{ kind: "node", key: brandString<NodeKey>("cmd-1") }],
        nodeStore: makeNodeStore(nodes),
        groupedView: undefined,
        stepGrouping: "collapsed",
      }),
    ).toEqual({ kind: "node", nodeKey: "cmd-1", nodeKind: "manual-compaction" });
  });
});

describe("LiveRunElapsed and RunningStatus presentation", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.useRealTimers();
  });

  it("hides elapsed time below 5 seconds and formats static localized duration once threshold is reached", () => {
    const start = 10_000;
    expect(formatLiveRunElapsed(undefined, start + 10_000, zhT)).toBeNull();
    expect(formatLiveRunElapsed(start, start + LIVE_RUN_ELAPSED_THRESHOLD_MS - 1, zhT)).toBeNull();
    expect(formatLiveRunElapsed(start, start + LIVE_RUN_ELAPSED_THRESHOLD_MS, zhT)).toBe("5秒");
    expect(formatLiveRunElapsed(start, start + 100_000, zhT)).toBe("1分40秒");
    expect(formatLiveRunElapsed(start, start + 100_000, enT)).toBe("1m 40s");
  });

  it("delays rendering LiveRunElapsed until 5 seconds have elapsed", async () => {
    const startTime = Date.now();
    await act(async () => {
      root.render(createElement(LiveRunElapsed, { startTime, t: zhT }));
    });
    expect(host.querySelector("[data-live-run-elapsed]")).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(4_999);
    });
    expect(host.querySelector("[data-live-run-elapsed]")).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    const el = host.querySelector("[data-live-run-elapsed]");
    expect(el).not.toBeNull();
    expect(el?.textContent).toContain("5秒");
  });

  it("renders RunningStatus with elapsed outside TextShimmer in working mode, no elapsed in compacting, and no shimmer in stale", async () => {
    const startTime = Date.now() - 100_000;

    // Working mode: 1 shimmer, static elapsed outside shimmer, no divider
    await act(async () => {
      root.render(createElement(RunningStatus, { startTime, t: zhT }));
    });
    const shimmers = host.querySelectorAll('[data-shimmer="true"]');
    expect(shimmers).toHaveLength(1);
    const elapsed = host.querySelector("[data-live-run-elapsed]");
    expect(elapsed).not.toBeNull();
    expect(elapsed?.textContent).toContain("1分40秒");
    expect(shimmers[0]?.contains(elapsed)).toBe(false);

    // Compacting mode: 1 shimmer, no elapsed
    await act(async () => {
      root.render(createElement(RunningStatus, { startTime, compacting: true, t: zhT }));
    });
    expect(host.querySelectorAll('[data-shimmer="true"]')).toHaveLength(1);
    expect(host.querySelector("[data-live-run-elapsed]")).toBeNull();

    // Stale mode: 0 shimmers, no elapsed, static unconfirmed status copy
    await act(async () => {
      root.render(createElement(RunningStatus, { startTime, stale: true, t: zhT }));
    });
    expect(host.querySelectorAll('[data-shimmer="true"]')).toHaveLength(0);
    expect(host.querySelector("[data-live-run-elapsed]")).toBeNull();
    expect(host.textContent).toContain(zh["chat.statusUnconfirmed"]);
  });
});
