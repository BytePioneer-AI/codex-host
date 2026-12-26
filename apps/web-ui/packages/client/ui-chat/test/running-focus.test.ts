// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { brandString } from "@deepseek-ai/dsh-brand";
import type {
  ConversationGroupedView,
  ConversationMatch,
  ConversationNodeContext,
  GroupKey,
  GroupSnapshot,
  NodeKey,
  NodeReference,
  RenderEntry,
  ToolArgs,
  TurnLocation,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { StreamChunk } from "@deepseek-ai/dsh-llm";
import type { AssistantChatData, ChatNode } from "../src/client/contract/chat-nodes.ts";
import type { ProcessGroupData } from "../src/client/contract/process-groups.ts";
import type { ChatNodeStore, ToolCallBlock } from "../src/client/contract/snapshot.ts";
import type { ChatViewSlotProps } from "../src/client/contract/slots.ts";
import { assistantDefinition } from "../src/client/conversation-nodes/assistant.ts";
import { deriveRunningFocus } from "../src/client/chat/running-focus.ts";
import { useRunningFocus } from "../src/client/chat/running-focus-context.tsx";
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
  hasOpenReplyBlock?: boolean,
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
      ...(hasOpenReplyBlock === undefined ? {} : { hasOpenReplyBlock }),
    },
  } as unknown as ChatNode<"assistant-step">;
}

function makeReactiveNodeStore(initial: ReadonlyMap<string, ChatNode>): {
  readonly store: ChatNodeStore;
  setNode: (key: string, node: ChatNode) => void;
} {
  const nodes = new Map(initial);
  const listeners = new Map<string, Set<() => void>>();
  const store = {
    get: (key: string) => nodes.get(key) as never,
    source: (key: string) => ({
      getSnapshot: () => nodes.get(key) as never,
      subscribe: (listener: () => void) => {
        let bucket = listeners.get(key);
        if (bucket === undefined) {
          bucket = new Set();
          listeners.set(key, bucket);
        }
        bucket.add(listener);
        return () => {
          bucket?.delete(listener);
        };
      },
    }),
    processSource: () => ({
      getSnapshot: () => undefined,
      subscribe: () => () => {},
    }),
  } as unknown as ChatNodeStore;
  return {
    store,
    setNode: (key, node) => {
      nodes.set(key, node);
      for (const listener of listeners.get(key) ?? []) listener();
    },
  };
}

function projectAssistantChunkSequence(chunks: readonly StreamChunk[]): AssistantChatData {
  const openTurn = makeTurn(1, "open");
  const openStepLocation = {
    kind: "step",
    turn: openTurn,
    step: { step: 1, status: "open", data: new Map() },
  };
  let seq = 1;
  const startMatch = {
    event: {
      seq,
      time: 100,
      type: "step/start",
      data: { turn: 1, step: 1 },
    },
    location: openStepLocation,
  } as unknown as ConversationMatch;
  const matches: ConversationMatch[] = [startMatch];
  let state = assistantDefinition.start!(
    { start: startMatch, matches } as unknown as ConversationNodeContext<never>,
    startMatch,
  );
  for (const chunk of chunks) {
    seq += 1;
    const match = {
      event: {
        seq,
        time: 100 + seq * 10,
        type: "assistant/live-chunk",
        data: { turn: 1, step: 1, chunk },
      },
      location: openStepLocation,
    } as unknown as ConversationMatch;
    matches.push(match);
    state = assistantDefinition.update!(
      { start: startMatch, matches, state } as unknown as ConversationNodeContext<typeof state>,
      match,
    );
  }
  const locationData = assistantDefinition.buildLocationData!(
    { start: startMatch, matches, state } as unknown as ConversationNodeContext<typeof state>,
    "step",
  );
  return (locationData as { readonly value: AssistantChatData }).value;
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

  it("releases streaming reply focus immediately on block-end via assistant projection while keeping active text streaming at zero shimmer", () => {
    const openTurn = makeTurn(1, "open");

    // Reasoning block alone never opens a reply block
    const reasoningData = projectAssistantChunkSequence([
      { type: "block-start", index: 0, blockType: "reasoning" },
      { type: "reasoning-delta", index: 0, text: "Inspecting docs" },
      { type: "block-end", index: 0, block: { type: "reasoning", text: "Inspecting docs" } },
    ]);
    expect(reasoningData.hasOpenReplyBlock).toBe(false);

    // Active commentary text block -> hasOpenReplyBlock is true, focus is none
    const streamingData = projectAssistantChunkSequence([
      { type: "block-start", index: 0, blockType: "reasoning" },
      { type: "reasoning-delta", index: 0, text: "Inspecting docs" },
      { type: "block-end", index: 0, block: { type: "reasoning", text: "Inspecting docs" } },
      { type: "block-start", index: 1, blockType: "text" },
      { type: "text-delta", index: 1, text: "我已理清核心文档，接下来深入核对…" },
    ]);
    expect(streamingData.status).toBe("running");
    expect(streamingData.hasOpenReplyBlock).toBe(true);

    const streamingNode = {
      ...makeAssistantNode("a-commentary", openTurn, "running", [], 300),
      data: streamingData,
    } as unknown as ChatNode<"assistant-step">;
    expect(
      deriveRunningFocus({
        running: true,
        entries: [
          { kind: "node", key: brandString<NodeKey>("a-commentary"), groupPart: "response" },
        ],
        nodeStore: makeNodeStore(new Map([["a-commentary", streamingNode]])),
        groupedView: undefined,
        stepGrouping: "collapsed",
      }),
    ).toEqual({ kind: "none" });

    // Commentary receives block-end before next tool call -> hasOpenReplyBlock flips false,
    // releasing focus to fallback working RunningStatus with zero delay
    const endedData = projectAssistantChunkSequence([
      { type: "block-start", index: 0, blockType: "reasoning" },
      { type: "reasoning-delta", index: 0, text: "Inspecting docs" },
      { type: "block-end", index: 0, block: { type: "reasoning", text: "Inspecting docs" } },
      { type: "block-start", index: 1, blockType: "text" },
      { type: "text-delta", index: 1, text: "我已理清核心文档，接下来深入核对…" },
      {
        type: "block-end",
        index: 1,
        block: { type: "text", text: "我已理清核心文档，接下来深入核对…" },
      },
    ]);
    expect(endedData.status).toBe("running");
    expect(endedData.hasOpenReplyBlock).toBe(false);

    const endedNode = {
      ...makeAssistantNode("a-commentary", openTurn, "running", [], 300),
      data: endedData,
    } as unknown as ChatNode<"assistant-step">;
    for (const stepGrouping of ["collapsed", "history", "none"] as const) {
      expect(
        deriveRunningFocus({
          running: true,
          entries: [
            { kind: "node", key: brandString<NodeKey>("a-commentary"), groupPart: "response" },
          ],
          nodeStore: makeNodeStore(new Map([["a-commentary", endedNode]])),
          groupedView: undefined,
          stepGrouping,
        }),
      ).toEqual({ kind: "fallback", mode: "working" });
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

describe("useRunningFocus streaming reply idle fallback", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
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

  it("keeps focus hidden while deltas flow, falls back to working after 1.5s stall, and yields immediately on resumed text or block-end", async () => {
    const openTurn = makeTurn(1, "open");
    const entryKey = brandString<NodeKey>("a-stream");
    const entries: readonly RenderEntry[] = [
      { kind: "node", key: entryKey, groupPart: "response" },
    ];
    const { store, setNode } = makeReactiveNodeStore(
      new Map([
        [
          "a-stream",
          makeAssistantNode(
            "a-stream",
            openTurn,
            "running",
            [{ kind: "text", text: "第一段" }],
            100,
            true,
          ),
        ],
      ]),
    );

    let latestFocus: ReturnType<typeof useRunningFocus> | undefined;
    let renderCount = 0;

    function Harness({ tick }: { readonly tick: number }) {
      renderCount += 1;
      latestFocus = useRunningFocus({
        running: true,
        entries,
        nodeStore: store,
        groupedView: undefined,
        stepGrouping: "collapsed",
      });
      return createElement("div", { "data-tick": tick });
    }

    await act(async () => {
      root.render(createElement(Harness, { tick: 0 }));
    });
    expect(latestFocus).toEqual({ kind: "none" });
    const initialRenders = renderCount;

    // Continuous deltas within 1.5s keep focus at none with zero extra parent re-renders
    await act(async () => {
      vi.advanceTimersByTime(1_000);
      setNode(
        "a-stream",
        makeAssistantNode(
          "a-stream",
          openTurn,
          "running",
          [{ kind: "text", text: "第一段继续输出" }],
          100,
          true,
        ),
      );
      vi.advanceTimersByTime(1_000);
    });
    expect(latestFocus).toEqual({ kind: "none" });
    expect(renderCount).toBe(initialRenders);

    // Unrelated parent re-render during the stall does not reset the 1.5s countdown
    await act(async () => {
      root.render(createElement(Harness, { tick: 1 }));
    });
    expect(latestFocus).toEqual({ kind: "none" });

    await act(async () => {
      vi.advanceTimersByTime(499);
    });
    expect(latestFocus).toEqual({ kind: "none" });

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(latestFocus).toEqual({ kind: "fallback", mode: "working" });

    // Resuming text immediately yields fallback back to none
    await act(async () => {
      setNode(
        "a-stream",
        makeAssistantNode(
          "a-stream",
          openTurn,
          "running",
          [{ kind: "text", text: "第一段继续输出，补充新字" }],
          100,
          true,
        ),
      );
    });
    expect(latestFocus).toEqual({ kind: "none" });

    // Receiving block-end releases focus immediately without waiting 1.5s
    await act(async () => {
      setNode(
        "a-stream",
        makeAssistantNode(
          "a-stream",
          openTurn,
          "running",
          [{ kind: "text", text: "第一段继续输出，补充新字" }],
          100,
          false,
        ),
      );
    });
    expect(latestFocus).toEqual({ kind: "fallback", mode: "working" });
  });

  it("does not rescan closed historical turns on every open-turn streaming delta", async () => {
    const closedTurn = makeTurn(1, "closed");
    const openTurn = makeTurn(2, "open");
    const closedKey = brandString<NodeKey>("closed-1");
    const openKey = brandString<NodeKey>("open-stream");
    const entries: readonly RenderEntry[] = [
      { kind: "node", key: closedKey },
      { kind: "node", key: openKey, groupPart: "response" },
    ];
    const { store, setNode } = makeReactiveNodeStore(
      new Map([
        [
          "closed-1",
          makeAssistantNode("closed-1", closedTurn, "done", [{ kind: "text", text: "old" }], 10),
        ],
        [
          "open-stream",
          makeAssistantNode(
            "open-stream",
            openTurn,
            "running",
            [{ kind: "text", text: "hello" }],
            100,
            true,
          ),
        ],
      ]),
    );
    let closedReads = 0;
    const baseGet = store.get.bind(store);
    const trackedStore: ChatNodeStore = {
      ...store,
      get: (key: string) => {
        if (key === "closed-1") closedReads += 1;
        return baseGet(key);
      },
    };

    function Harness() {
      useRunningFocus({
        running: true,
        entries,
        nodeStore: trackedStore,
        groupedView: undefined,
        stepGrouping: "collapsed",
      });
      return createElement("div");
    }

    await act(async () => {
      root.render(createElement(Harness));
    });
    const readsAfterMount = closedReads;

    await act(async () => {
      for (let i = 0; i < 10; i += 1) {
        setNode(
          "open-stream",
          makeAssistantNode(
            "open-stream",
            openTurn,
            "running",
            [{ kind: "text", text: `hello ${i}` }],
            100,
            true,
          ),
        );
      }
    });
    expect(closedReads).toBe(readsAfterMount);
  });
});
