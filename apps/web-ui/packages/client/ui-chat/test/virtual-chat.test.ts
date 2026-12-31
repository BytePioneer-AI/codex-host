import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import type {
  ConversationGroupedView,
  GroupKey,
  GroupSnapshot,
  NodeKey,
  RenderEntry,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { PendingSubmission } from "@deepseek-ai/dsh-api-session-controller/client";
import type { ChatNode } from "../src/client/contract/chat-nodes.ts";
import type {
  ChatNodeProcessSource,
  ChatNodeSource,
  ChatNodeStore,
  ChatTurnProcessPresentation,
  TurnNavigationItem,
} from "../src/client/contract/snapshot.ts";
import {
  buildVirtualRows,
  estimateChatRowSize,
  findAnnotationRevealTarget,
  findMessageRevealTarget,
  findSurvivingAnchorFallbackIndex,
  resolveDisappearedAnchorFallbackIndex,
} from "../src/client/chat/virtual-rows.ts";
import { messageIdOfNode } from "../src/client/chat/chat-row-visibility.ts";
import {
  readSideChatVisibleTurn,
  scrollSideChatToTurn,
} from "../src/client/chat/SideChatTurnNavigator.tsx";
import { WideTableRegistry } from "../src/client/chat/wide-table-registry.ts";
import { readViewportAndColumnResize } from "../src/client/chat/reading-anchor.ts";
import { SessionRowSizeCache } from "../src/client/chat/session-row-sizes.ts";
import {
  measureRowWithTopOverscanSync,
  measureVirtualRowHeight,
  readResizeObserverBoxSize,
  type TopOverscanSyncVirtualizer,
  type VirtualRowMeasurerInstance,
} from "@deepseek-ai/dsh-client-ui-primitives";

function makeNodeStore(
  nodes: ReadonlyMap<string, ChatNode>,
  processes: ReadonlyMap<string, ChatTurnProcessPresentation> = new Map(),
): ChatNodeStore {
  const noop = () => () => {};
  return {
    get: (key) => nodes.get(key) as never,
    source: (key): ChatNodeSource => ({
      getSnapshot: () => nodes.get(key) as never,
      subscribe: noop,
    }),
    processSource: (key): ChatNodeProcessSource => ({
      getSnapshot: () => processes.get(key),
      subscribe: noop,
    }),
  } as unknown as ChatNodeStore;
}

function makeGroupedView(
  groups: ReadonlyMap<
    string,
    GroupSnapshot<{
      turn?: number;
      closed: boolean;
      groupKind?: string;
      revision: number;
      summary: never;
    }>
  >,
): ConversationGroupedView<"chat"> {
  const noop = () => () => {};
  return {
    entries: [],
    groupSource: (key: GroupKey) => {
      const snap = groups.get(key);
      if (snap === undefined) return undefined;
      return {
        getSnapshot: () => snap as never,
        subscribe: noop,
      };
    },
  } as unknown as ConversationGroupedView<"chat">;
}

function userNode(key: string, id: string, turn: number, text: string, seq = turn * 10): ChatNode {
  return {
    key,
    kind: "user",
    id,
    anchorSeq: seq,
    location: { kind: "turn", turn: { turn, status: "closed", data: undefined as never } },
    data: {
      seq,
      content: [{ type: "text", text }],
      source: { kind: "user", rpcId: id },
      responseAnnotations: [],
    },
  } as unknown as ChatNode;
}

function assistantNode(
  key: string,
  messageId: string,
  turn: number,
  step: number,
  text: string,
  seq = turn * 10 + step,
): ChatNode {
  return {
    key,
    kind: "assistant-step",
    id: messageId,
    anchorSeq: seq,
    location: { kind: "step", turn: { turn, status: "closed", data: undefined as never } },
    data: {
      step,
      status: "done",
      blocks: [{ kind: "text", text }],
      finalNode: { messageId },
    },
  } as unknown as ChatNode;
}

function turnProcessNode(
  key: string,
  turn: number,
  status: "open" | "closed",
  seq = turn * 10,
): ChatNode {
  return {
    key,
    kind: "turn-process",
    id: key,
    anchorSeq: seq,
    location: { kind: "turn", turn: { turn, status, data: undefined as never } },
    data: {},
  } as unknown as ChatNode;
}

describe("virtual-rows semantic projection", () => {
  it("interleaves distinct speech events with regular rows", () => {
    const nodes = new Map<string, ChatNode>([
      ["original", assistantNode("original", "original", 1, 1, "Same text", 12)],
      ["typed", userNode("typed", "typed", 2, "<xml>typed</xml>", 20)],
    ]);
    const rows = buildVirtualRows({
      sessionId: "voice",
      entries: [...nodes.keys()].map((key) => ({ kind: "node", key: key as NodeKey })),
      nodeStore: makeNodeStore(nodes),
      groupedView: undefined,
      chatStoreState: {} as Parameters<typeof buildVirtualRows>[0]["chatStoreState"],
      foldCompleted: false,
      realtimeTranscript: {
        messages: [
          { id: "spoken-user", role: "user", text: "Spoken words", afterSeq: 10 },
          { id: "spoken-assistant", role: "assistant", text: "Same text", afterSeq: 12 },
          { id: "spoken-user-again", role: "user", text: "Spoken words", afterSeq: 12 },
        ],
      },
      pendingInputs: [],
      lastInputTurn: undefined,
      showHandoffDivider: false,
      showEditRecovery: false,
      showRewindError: false,
      showRunningStatus: false,
      showSyncing: false,
      hasTopChrome: false,
    });
    expect(rows.map((row) => (row.kind === "node" ? row.nodeKey : row.key))).toEqual([
      "voice:spoken-user",
      "original",
      "voice:spoken-assistant",
      "voice:spoken-user-again",
      "typed",
    ]);
  });

  it("splices a local transcript echo before an empty opening turn-process control, omitting steering", () => {
    const nodes = new Map<string, ChatNode>([
      ["u1", userNode("u1", "msg-u1", 1, "First question", 10)],
      ["a1", assistantNode("a1", "msg-a1", 1, 1, "First answer", 11)],
      ["tp2", turnProcessNode("tp2", 2, "open", 20)],
    ]);
    const entries: RenderEntry[] = [
      { kind: "node", key: "u1" as NodeKey },
      { kind: "node", key: "a1" as NodeKey, groupPart: "response" },
      { kind: "node", key: "tp2" as NodeKey },
    ];
    const pendingTranscript: PendingSubmission = {
      requestId: "req-1",
      placement: "transcript",
      text: "Second question",
      attachments: [],
      time: 1000,
    } as unknown as PendingSubmission;
    const pendingSteering: PendingSubmission = {
      requestId: "req-steer",
      placement: "steering",
      text: "Side steer",
      attachments: [],
      time: 1001,
    } as unknown as PendingSubmission;

    const openTurn2Presentation: ChatTurnProcessPresentation = {
      turn: 2,
      turnStarted: true,
      turnClosed: false,
      alwaysOpen: false,
      compactAnswer: false,
      hasExternalProcess: false,
      spec: {
        turn: 2,
        answerStep: undefined,
        answerSteps: [],
        processStartSeq: 20,
        inlineReasoning: false,
      },
    };
    const rows = buildVirtualRows({
      sessionId: "s1",
      entries,
      nodeStore: makeNodeStore(nodes, new Map([["tp2", openTurn2Presentation]])),
      groupedView: undefined,
      chatStoreState: { turnProcesses: [] },
      foldCompleted: true,
      pendingInputs: [pendingSteering, pendingTranscript],
      lastInputTurn: 1,
      showHandoffDivider: false,
      showEditRecovery: false,
      showRewindError: false,
      showRunningStatus: true,
      showSyncing: false,
      hasTopChrome: false,
    });

    // Spliced order: u1 -> a1 -> pending:req-1 -> tp2 -> pending:req-steer -> status:running
    expect(rows.map((row) => row.key)).toEqual([
      '["node","u1",null]',
      '["node","a1","response"]',
      "pending:req-1",
      '["node","tp2",null]',
      "pending:req-steer",
      "status:running",
    ]);

    // Semantic spacing: first row has 0, response has 12, after response has 12, turn-process has 16, after turn-process has 16, running has 12.
    expect(rows.map((row) => row.gapBefore)).toEqual([0, 12, 12, 16, 16, 12]);

    // Only the final user/pending input row is latest user input.
    expect(rows.map((row) => row.isLatestUserInput)).toEqual([
      false,
      false,
      false,
      false,
      true,
      false,
    ]);

    // Running row follows a steering input so showRunningDivider is false.
    const runningRow = rows.at(-1);
    expect(runningRow?.kind === "running" && runningRow.showRunningDivider).toBe(false);
  });

  it("estimates row heights proportionally to message content rather than a flat constant", () => {
    const shortReply = "OK.";
    const longReply = [
      "## Architecture Analysis",
      "",
      ...Array.from(
        { length: 18 },
        (_, i) =>
          `- Bullet ${i + 1}: detailed explanation of virtualizer geometry and scroll anchoring.`,
      ),
      "",
      "```ts",
      ...Array.from({ length: 14 }, (_, i) => `const line${i} = ${i};`),
      "```",
    ].join("\n");
    const nodes = new Map<string, ChatNode>([
      ["u1", userNode("u1", "msg-u1", 1, "Short", 10)],
      ["a1", assistantNode("a1", "msg-a1", 1, 1, shortReply, 11)],
      ["a2", assistantNode("a2", "msg-a2", 2, 1, longReply, 21)],
      ["a3", assistantNode("a3", "msg-a3", 3, 1, "文字".repeat(22), 31)],
    ]);
    const entries: RenderEntry[] = [
      { kind: "node", key: "u1" as NodeKey },
      { kind: "node", key: "a1" as NodeKey, groupPart: "response" },
      { kind: "node", key: "a2" as NodeKey, groupPart: "response" },
      { kind: "node", key: "a3" as NodeKey, groupPart: "response" },
    ];
    const rows = buildVirtualRows({
      sessionId: "s-est",
      entries,
      nodeStore: makeNodeStore(nodes),
      groupedView: undefined,
      chatStoreState: { turnProcesses: [] },
      foldCompleted: true,
      pendingInputs: [],
      lastInputTurn: 1,
      showHandoffDivider: false,
      showEditRecovery: false,
      showRewindError: false,
      showRunningStatus: false,
      showSyncing: false,
      hasTopChrome: false,
    });
    const desktop = { width: 748, fontSize: 14, coarsePointer: false };
    const phone = { width: 326, fontSize: 14, coarsePointer: true };
    expect(estimateChatRowSize(rows[0]!, phone)).toBeGreaterThan(
      estimateChatRowSize(rows[0]!, desktop),
    );
    expect(estimateChatRowSize(rows[3]!, phone)).toBeGreaterThan(
      estimateChatRowSize(rows[3]!, desktop),
    );
    // A plain reply has no action bar of its own. The turn tail is a separate row.
    expect(estimateChatRowSize(rows[1]!, desktop)).toBe(rows[1]!.gapBefore + 23);
    expect(estimateChatRowSize(rows[1]!, desktop)).toBeLessThan(160);
    expect(estimateChatRowSize(rows[2]!, desktop)).toBeGreaterThan(500);

    // Rich markdown images, ui-card nodes, and edit tool calls receive realistic non-tiny estimates.
    const richNodes = new Map<string, ChatNode>([
      [
        "img-reply",
        {
          ...assistantNode("img-reply", "msg-img", 4, 1, "Preview:\n![chart](/tmp/chart.png)", 41),
          data: {
            step: 1,
            status: "done",
            blocks: [
              { kind: "text", text: "Preview:\n![chart](/tmp/chart.png)" },
              { kind: "image", attachment: { id: "att-1" } },
            ],
            finalNode: { messageId: "msg-img" },
          },
        } as unknown as ChatNode,
      ],
      [
        "card-1",
        {
          key: "card-1",
          kind: "ui-card",
          id: "card-1",
          anchorSeq: 42,
          location: { kind: "turn", turn: { turn: 4, status: "closed", data: undefined as never } },
          data: { cardId: "c1" },
        } as unknown as ChatNode,
      ],
    ]);
    const richRows = buildVirtualRows({
      sessionId: "s-rich",
      entries: [
        { kind: "node", key: "img-reply" as NodeKey, groupPart: "response" },
        { kind: "node", key: "card-1" as NodeKey },
      ],
      nodeStore: makeNodeStore(richNodes),
      groupedView: undefined,
      chatStoreState: { turnProcesses: [] },
      foldCompleted: false,
      pendingInputs: [],
      lastInputTurn: 4,
      showHandoffDivider: false,
      showEditRecovery: false,
      showRewindError: false,
      showRunningStatus: false,
      showSyncing: false,
      hasTopChrome: false,
    });
    expect(estimateChatRowSize(richRows[0]!, phone)).toBeGreaterThan(450);
    expect(estimateChatRowSize(richRows[1]!, phone)).toBeGreaterThanOrEqual(280);
  });

  it("omits folded Turn-process members and hidden groups from virtual rows until the Turn is expanded", () => {
    const processSpec = {
      turn: 1,
      answerStep: 2,
      answerSteps: [2],
      processStartSeq: 11,
      inlineReasoning: false,
    };
    const closedPresentation: ChatTurnProcessPresentation = {
      turn: 1,
      turnStarted: true,
      turnClosed: true,
      alwaysOpen: false,
      compactAnswer: true,
      hasExternalProcess: true,
      spec: processSpec,
    };

    const nodes = new Map<string, ChatNode>([
      ["u1", userNode("u1", "msg-u1", 1, "Run checks", 10)],
      ["step1", assistantNode("step1", "msg-s1", 1, 1, "Working...", 11)],
      ["ans1", assistantNode("ans1", "msg-a1", 1, 2, "Done!", 15)],
    ]);
    const processes = new Map<string, ChatTurnProcessPresentation>([
      ["step1", closedPresentation],
      ["ans1", closedPresentation],
    ]);
    const groups = new Map([
      [
        "g1",
        {
          members: [{ kind: "node", key: "step1" as NodeKey }],
          data: { turn: 1, closed: true, revision: 1, summary: {} as never },
        },
      ],
    ]);
    const entries: RenderEntry[] = [
      { kind: "node", key: "u1" as NodeKey },
      { kind: "group", key: "g1" as GroupKey },
      { kind: "node", key: "ans1" as NodeKey, groupPart: "response" },
    ];

    const foldedRows = buildVirtualRows({
      sessionId: "s1",
      entries,
      nodeStore: makeNodeStore(nodes, processes),
      groupedView: makeGroupedView(groups),
      chatStoreState: { turnProcesses: [] },
      foldCompleted: true,
      pendingInputs: [],
      lastInputTurn: 1,
      showHandoffDivider: false,
      showEditRecovery: false,
      showRewindError: false,
      showRunningStatus: true,
      showSyncing: false,
      hasTopChrome: true,
    });
    // Folded group g1 is omitted completely! And running divider shows after ans1 output.
    expect(foldedRows.map((row) => row.key)).toEqual([
      '["node","u1",null]',
      '["node","ans1","response"]',
      "status:running",
    ]);
    // Because hasTopChrome is true (e.g. older banner above), row 0 keeps its top gap.
    expect(foldedRows[0]?.gapBefore).toBe(6);
    // Compact answer gets 16px clearance.
    expect(foldedRows[1]?.gapBefore).toBe(16);
    expect(foldedRows[2]?.kind === "running" && foldedRows[2].showRunningDivider).toBe(true);

    // Expanding the Turn brings g1 back into the virtual rows.
    const expandedRows = buildVirtualRows({
      sessionId: "s1",
      entries,
      nodeStore: makeNodeStore(nodes, processes),
      groupedView: makeGroupedView(groups),
      chatStoreState: { turnProcesses: [{ turn: 1, answerStep: 2 }] },
      foldCompleted: true,
      pendingInputs: [],
      lastInputTurn: 1,
      showHandoffDivider: false,
      showEditRecovery: false,
      showRewindError: false,
      showRunningStatus: false,
      showSyncing: false,
      hasTopChrome: false,
    });
    expect(expandedRows.map((row) => row.key)).toEqual([
      '["node","u1",null]',
      '["group","g1"]',
      '["node","ans1","response"]',
    ]);
  });

  it("resolves semantic message and annotation reveal targets across folded groups without mis-highlighting missing IDs", () => {
    const closedPresentation: ChatTurnProcessPresentation = {
      turn: 1,
      turnStarted: true,
      turnClosed: true,
      alwaysOpen: false,
      compactAnswer: true,
      hasExternalProcess: true,
      spec: {
        turn: 1,
        answerStep: 2,
        answerSteps: [2],
        processStartSeq: 11,
        inlineReasoning: false,
      },
    };
    const nodes = new Map<string, ChatNode>([
      ["u1", userNode("u1", "msg-u1", 1, "Check cache eviction policy", 10)],
      ["step1", assistantNode("step1", "msg-step-hidden", 1, 1, "Inspecting cache token", 11)],
      ["ans1", assistantNode("ans1", "msg-a1", 1, 2, "Final response text", 15)],
    ]);
    const processes = new Map<string, ChatTurnProcessPresentation>([
      ["step1", closedPresentation],
      ["ans1", closedPresentation],
    ]);
    const groups = new Map([
      [
        "g1",
        {
          members: [{ kind: "node", key: "step1" as NodeKey }],
          data: { turn: 1, closed: true, revision: 1, summary: {} as never },
        },
      ],
    ]);
    const entries: RenderEntry[] = [
      { kind: "node", key: "u1" as NodeKey },
      { kind: "group", key: "g1" as GroupKey },
      { kind: "node", key: "ans1" as NodeKey, groupPart: "response" },
    ];
    const nodeStore = makeNodeStore(nodes, processes);
    const groupedView = makeGroupedView(groups);

    // Exact messageId inside a collapsed group resolves groupKey + turnToExpand.
    expect(
      findMessageRevealTarget({
        entries,
        groupedView,
        nodeStore,
        messageId: "msg-step-hidden",
        query: "cache",
        snippet: "Inspecting cache token",
      }),
    ).toEqual({
      rowKey: '["group","g1"]',
      turnToExpand: { turn: 1, answerStep: 2 },
      groupKeyToExpand: "g1",
    });

    // Missing explicit messageId MUST return null (never highlight another message).
    expect(
      findMessageRevealTarget({
        entries,
        groupedView,
        nodeStore,
        messageId: "msg-not-loaded",
        query: "cache",
        snippet: "Check cache eviction policy",
      }),
    ).toBeNull();

    // Without messageId, text/snippet match resolves the right row.
    expect(
      findMessageRevealTarget({
        entries,
        groupedView,
        nodeStore,
        query: "eviction",
        snippet: "Check cache eviction policy",
      }),
    ).toEqual({
      rowKey: '["node","u1",null]',
      turnToExpand: undefined,
    });

    // Annotation target inside collapsed group resolves both Turn and group expansion.
    expect(
      findAnnotationRevealTarget({
        entries,
        groupedView,
        nodeStore,
        nodeKey: "step1",
      }),
    ).toEqual({
      rowKey: '["group","g1"]',
      turnToExpand: { turn: 1, answerStep: 2 },
      groupKeyToExpand: "g1",
    });
  });

  it("recognizes ui-card nodes in messageIdOfNode and findMessageRevealTarget", () => {
    const uiCardNode = {
      key: "card-node-1",
      kind: "ui-card",
      id: "ui-card:card-abc",
      target: "chat",
      anchorSeq: 20,
      location: { kind: "unresolved" },
      visibility: "visible",
      data: {
        cardId: "card-abc",
        fallbackText: "",
        time: 2000,
      },
    } as unknown as ChatNode;

    expect(messageIdOfNode(uiCardNode)).toBe("ui-card:card-abc");

    const nodes = new Map<string, ChatNode>([
      ["u1", userNode("u1", "msg-u1", 1, "Compare options", 10)],
      ["card-node-1", uiCardNode],
    ]);
    const entries: RenderEntry[] = [
      { kind: "node", key: "u1" as NodeKey },
      { kind: "node", key: "card-node-1" as NodeKey },
    ];
    const nodeStore = makeNodeStore(nodes);

    expect(
      findMessageRevealTarget({
        entries,
        groupedView: undefined,
        nodeStore,
        messageId: "ui-card:card-abc",
        query: "",
        snippet: "",
      }),
    ).toEqual({
      rowKey: '["node","card-node-1",null]',
      turnToExpand: undefined,
    });
  });
});

describe("SideChatTurnNavigator direct-DOM helpers & WideTableRegistry", () => {
  it("reads active turn at reading line and jumps directly without ChatViewport", () => {
    const dom = new JSDOM(`
      <div id="scroll">
        <div id="column">
          <div data-chat-turn="1">Turn 1</div>
          <div data-chat-turn="2">Turn 2</div>
          <div data-chat-turn="3">Turn 3</div>
        </div>
      </div>
    `);
    const scroller = dom.window.document.getElementById("scroll") as HTMLElement;
    const column = dom.window.document.getElementById("column") as HTMLElement;
    const rows = Array.from(column.querySelectorAll<HTMLElement>("[data-chat-turn]"));

    Object.defineProperty(scroller, "clientHeight", { value: 500, configurable: true });
    Object.defineProperty(scroller, "scrollHeight", { value: 2000, configurable: true });
    scroller.scrollTop = 400;
    scroller.getBoundingClientRect = () =>
      ({ top: 0, bottom: 500, left: 0, right: 400, width: 400, height: 500 }) as DOMRect;

    rows[0]!.getBoundingClientRect = () =>
      ({ top: -400, bottom: -50, left: 0, right: 400, width: 400, height: 350 }) as DOMRect;
    rows[1]!.getBoundingClientRect = () =>
      ({ top: -50, bottom: 350, left: 0, right: 400, width: 400, height: 400 }) as DOMRect;
    rows[2]!.getBoundingClientRect = () =>
      ({ top: 350, bottom: 1100, left: 0, right: 400, width: 400, height: 750 }) as DOMRect;

    const turns: TurnNavigationItem[] = [
      { turn: 1, anchorKey: "t1", prompt: "One", response: "" },
      { turn: 2, anchorKey: "t2", prompt: "Two", response: "" },
      { turn: 3, anchorKey: "t3", prompt: "Three", response: "" },
    ];

    expect(readSideChatVisibleTurn(scroller, column, turns)).toBe(2);

    // Jump to turn 3: delta = 350 - 0 - 24 = 326 -> new scrollTop = 726.
    expect(scrollSideChatToTurn(scroller, column, 3)).toBe(true);
    expect(scroller.scrollTop).toBe(726);

    // At floor, active turn resolves to latest turn.
    scroller.scrollTop = 1500;
    expect(readSideChatVisibleTurn(scroller, column, turns)).toBe(3);
  });

  it("publishes --dsh-chat-viewport-width to registered wide tables and cleans up on unregister/clear", () => {
    const dom = new JSDOM(`<div id="t1"></div><div id="t2"></div>`);
    const t1 = dom.window.document.getElementById("t1") as HTMLElement;
    const t2 = dom.window.document.getElementById("t2") as HTMLElement;
    const registry = new WideTableRegistry();

    const off1 = registry.register(t1);
    registry.setViewportWidth(960);
    expect(t1.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("960px");

    const off2 = registry.register(t2);
    expect(t2.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("960px");

    registry.setViewportWidth(1120);
    expect(t1.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("1120px");
    expect(t2.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("1120px");

    off1();
    expect(t1.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("");

    registry.clear();
    expect(t2.style.getPropertyValue("--dsh-chat-viewport-width")).toBe("");
    off2();
  });

  it("reads viewport padding-box client dimensions instead of contentBoxSize for wide tables", () => {
    const dom = new JSDOM(`<div id="vp"><div id="col"></div></div>`);
    const vp = dom.window.document.getElementById("vp") as HTMLElement;
    const col = dom.window.document.getElementById("col") as HTMLElement;
    Object.defineProperty(vp, "clientWidth", { value: 960 });
    Object.defineProperty(vp, "clientHeight", { value: 640 });
    const entries = [
      {
        target: vp,
        contentBoxSize: [{ inlineSize: 880, blockSize: 600 }],
        borderBoxSize: [{ inlineSize: 975, blockSize: 640 }],
        contentRect: { width: 880, height: 600 },
      },
      {
        target: col,
        contentBoxSize: [{ inlineSize: 700, blockSize: 500 }],
        borderBoxSize: [{ inlineSize: 748, blockSize: 500 }],
        contentRect: { width: 700, height: 500 },
      },
    ] as unknown as ResizeObserverEntry[];

    expect(readViewportAndColumnResize(entries, vp, col)).toEqual({
      viewportHeight: 640,
      viewportWidth: 960,
      colWidth: 748,
    });
  });

  it("retains measured row sizes per session at matching widths with bounded LRU eviction", () => {
    const cache = new SessionRowSizeCache(2);
    const sourceA = new Map<string | number, number>([
      ["sess-a:row-1", 120.5],
      ["sess-a:row-2", 640.25],
      ["sess-other:ignored", 88],
      [99, 50], // numeric fallback key ignored
    ]);
    cache.capture("sess-a", 720, sourceA);
    cache.capture("sess-b", 720, new Map([["sess-b:b-1", 210]]));
    expect(cache.size).toBe(2);

    // Render-time `getSize` matches within 2px width tolerance and rejects width mismatch.
    expect(cache.getSize("sess-a", "row-1", 721)).toBe(120.5);
    expect(cache.getSize("sess-a", "row-2", null)).toBe(640.25);
    expect(cache.getSize("sess-a", "ignored", 720)).toBeUndefined();
    expect(cache.getSize("sess-a", "row-1", 390)).toBeUndefined();

    // Repeated capture at matching width merges new measurements without wiping previously measured offscreen rows.
    cache.capture("sess-a", 720, new Map([["sess-a:row-3", 280]]));
    expect(cache.getSize("sess-a", "row-1", 720)).toBe(120.5);
    expect(cache.getSize("sess-a", "row-3", 720)).toBe(280);

    // Seed hit at matching width refreshes LRU order for sess-a.
    const target = new Map<string | number, number>([["stale", 999]]);
    expect(cache.seed("sess-a", 721, target)).toBe(true);
    expect(Array.from(target.entries())).toEqual([
      ["row-1", 120.5],
      ["row-2", 640.25],
      ["row-3", 280],
    ]);

    // Evicting past maxSessions drops least-recently-used sess-b, keeping refreshed sess-a.
    cache.capture("sess-c", 720, new Map([["sess-c:c-1", 300]]));
    expect(cache.has("sess-a")).toBe(true);
    expect(cache.has("sess-b")).toBe(false);
    expect(cache.has("sess-c")).toBe(true);

    // Excluded (unmeasured deferred) keys are never persisted, and namespaced seeding prefixes keys.
    const excluded = new Set<string | number | bigint>(["sess-d:deferred"]);
    cache.capture(
      "sess-d",
      720,
      new Map([
        ["sess-d:measured", 190],
        ["sess-d:deferred", 96],
      ]),
      excluded,
    );
    expect(cache.getSize("sess-d", "measured", 720)).toBe(190);
    expect(cache.getSize("sess-d", "deferred", 720)).toBeUndefined();
    const namespacedTarget = new Map<string | number | bigint, number>();
    expect(cache.seed("sess-d", 720, namespacedTarget, "sess-d:")).toBe(true);
    expect(Array.from(namespacedTarget.entries())).toEqual([["sess-d:measured", 190]]);
  });

  it("defers uncached ref-mount row measurement to ResizeObserver without synchronous getBoundingClientRect", () => {
    const dom = new JSDOM(`<div data-index="0">Row 0</div><div data-index="1">Row 1</div>`);
    const row0 = dom.window.document.querySelector('[data-index="0"]') as HTMLElement;
    const row1 = dom.window.document.querySelector('[data-index="1"]') as HTMLElement;
    let rectCalls = 0;
    const stubRect = (height: number) => () => {
      rectCalls += 1;
      return { height } as DOMRect;
    };
    row0.getBoundingClientRect = stubRect(240.5);
    row1.getBoundingClientRect = stubRect(310);

    const itemSizeCache = new Map<string | number | bigint, number>([["s1:row-1", 310]]);
    const deferredKeys = new Set<string | number | bigint>();
    const instance: VirtualRowMeasurerInstance<HTMLElement> = {
      options: {
        useCachedMeasurements: false,
        getItemKey: (index) => `s1:row-${index}`,
        estimateSize: () => 128,
      },
      itemSizeCache,
      indexFromElement: (el) => Number(el.getAttribute("data-index")),
    };

    const previousRO = globalThis.ResizeObserver;
    try {
      // With ResizeObserver available, uncached sync ref-mount defers without reading layout.
      globalThis.ResizeObserver = class {} as unknown as typeof ResizeObserver;
      expect(measureVirtualRowHeight(row0, undefined, instance, deferredKeys, () => 0)).toBe(128);
      expect(rectCalls).toBe(0);
      expect(deferredKeys.has("s1:row-0")).toBe(true);
      // Simulate TanStack recording the estimate in itemSizeCache when delta === 0.
      itemSizeCache.set("s1:row-0", 128);

      // Cached row returns its seeded size without reading layout or marking deferred.
      expect(measureVirtualRowHeight(row1, undefined, instance, deferredKeys, () => 0)).toBe(310);
      expect(rectCalls).toBe(0);
      expect(deferredKeys.has("s1:row-1")).toBe(false);

      // First real ResizeObserver delivery clears the deferred estimate so isFirstMeasure stays true.
      const entry = {
        borderBoxSize: [{ blockSize: 240.5, inlineSize: 640 }],
        contentBoxSize: [{ blockSize: 224.5, inlineSize: 640 }],
      } as unknown as ResizeObserverEntry;
      expect(measureVirtualRowHeight(row0, entry, instance, deferredKeys, () => 0)).toBe(240.5);
      expect(rectCalls).toBe(0);
      expect(deferredKeys.has("s1:row-0")).toBe(false);
      expect(itemSizeCache.has("s1:row-0")).toBe(false);

      // Helper extracts border-box and content-box dimensions without DOM reads.
      expect(readResizeObserverBoxSize(entry, "border-box")).toEqual({
        inlineSize: 640,
        blockSize: 240.5,
      });
      expect(readResizeObserverBoxSize(entry, "content-box")).toEqual({
        inlineSize: 640,
        blockSize: 224.5,
      });

      // Without ResizeObserver (e.g. jsdom), sync ref-mount falls back to getBoundingClientRect().
      Reflect.deleteProperty(globalThis, "ResizeObserver");
      expect(measureVirtualRowHeight(row0, undefined, instance, deferredKeys, () => 0)).toBe(240.5);
      expect(rectCalls).toBe(1);
    } finally {
      if (previousRO === undefined) {
        Reflect.deleteProperty(globalThis, "ResizeObserver");
      } else {
        globalThis.ResizeObserver = previousRO;
      }
      dom.window.close();
    }
  });

  it("synchronously measures uncached top-overscan rows before paint while keeping visible/below rows deferred", () => {
    const dom = new JSDOM(`<div data-index="2">Top</div><div data-index="5">Visible</div>`);
    const topRow = dom.window.document.querySelector('[data-index="2"]') as HTMLElement;
    const visRow = dom.window.document.querySelector('[data-index="5"]') as HTMLElement;
    topRow.getBoundingClientRect = () => ({ height: 412.5 }) as DOMRect;
    visRow.getBoundingClientRect = () => ({ height: 320 }) as DOMRect;

    const itemSizeCache = new Map<string | number | bigint, number>();
    const deferredKeys = new Set<string | number | bigint>();
    const instance: TopOverscanSyncVirtualizer<HTMLElement> = {
      isScrolling: true,
      range: { startIndex: 4, endIndex: 8 },
      options: {
        useCachedMeasurements: false,
        getItemKey: (index) => `s1:row-${index}`,
        estimateSize: () => 96,
      },
      itemSizeCache,
      indexFromElement: (el) => Number(el.getAttribute("data-index")),
      measureElement: () => {},
    };

    const previousRO = globalThis.ResizeObserver;
    try {
      globalThis.ResizeObserver = class {} as unknown as typeof ResizeObserver;
      // Top overscan (index 2 < startIndex 4) measures synchronously when syncTopOverscan is enabled.
      expect(
        measureVirtualRowHeight(topRow, undefined, instance, deferredKeys, () => 0, {
          syncTopOverscan: true,
        }),
      ).toBe(412.5);
      expect(deferredKeys.has("s1:row-2")).toBe(false);

      // Visible row (index 5 >= startIndex 4) still defers to ResizeObserver.
      expect(
        measureVirtualRowHeight(visRow, undefined, instance, deferredKeys, () => 0, {
          syncTopOverscan: true,
        }),
      ).toBe(96);
      expect(deferredKeys.has("s1:row-5")).toBe(true);

      // Wrapper clears `isScrolling` only while synchronously measuring uncached top-overscan rows.
      const seenScrollingStates: boolean[] = [];
      let syncHooks = 0;
      const baseMeasure = (node: HTMLElement | null) => {
        if (node) seenScrollingStates.push(instance.isScrolling);
      };
      measureRowWithTopOverscanSync(
        topRow,
        instance,
        baseMeasure,
        true,
        () => {
          syncHooks += 1;
        },
        () => {
          syncHooks += 1;
        },
      );
      measureRowWithTopOverscanSync(visRow, instance, baseMeasure, true);
      expect(seenScrollingStates).toEqual([false, true]);
      expect(instance.isScrolling).toBe(true);
      expect(syncHooks).toBe(2);
    } finally {
      if (previousRO === undefined) {
        Reflect.deleteProperty(globalThis, "ResizeObserver");
      } else {
        globalThis.ResizeObserver = previousRO;
      }
      dom.window.close();
    }
  });

  it("resolves a surviving same-Turn disclosure or row when the released anchor row folds away", () => {
    const mkRow = (key: string, turn: number, nodeKind = "assistant-step") =>
      ({
        kind: "node",
        key,
        nodeKey: key,
        nodeKind,
        compactAnswer: false,
        gapBefore: 12,
        turn,
        isLatestUserInput: false,
        estimatedSize: 100,
      }) as unknown as ReturnType<typeof buildVirtualRows>[number];

    const prevRows = [
      mkRow("u1", 1, "user"),
      mkRow("tp2", 2, "turn-process"),
      mkRow("step2-a", 2, "tool-call"),
      mkRow("step2-b", 2, "tool-call"),
      mkRow("ans2", 2, "assistant-step"),
    ];
    const nextRows = [
      mkRow("u1", 1, "user"),
      mkRow("tp2", 2, "turn-process"),
      mkRow("ans2", 2, "assistant-step"),
    ];
    const nextIndex = new Map(nextRows.map((r, i) => [r.key, i]));

    // Surviving anchor returns -1 (no override needed).
    expect(findSurvivingAnchorFallbackIndex(prevRows, 0, nextRows, nextIndex)).toBe(-1);
    // Disappeared process step in Turn 2 falls back to Turn 2's turn-process header.
    expect(findSurvivingAnchorFallbackIndex(prevRows, 2, nextRows, nextIndex)).toBe(1);
    // A reply folds the process before the virtualizer observes the reader scrolling up.
    const virtualizer = {
      scrollOffset: 210,
      getVirtualItemForOffset: (offset: number) => ({ index: Math.floor(offset / 100) }),
    };
    const fallbackAt = (scrollTop: number, scrollHeight = 500, holdOffset = 0) =>
      resolveDisappearedAnchorFallbackIndex(
        {
          ...virtualizer,
          measurementsCache: [{ start: 0 }, { start: 100 }],
          getVirtualItems: () => [{ index: 1, start: 100 - holdOffset }],
        },
        { scrollTop, scrollHeight, clientHeight: 250 },
        20,
        prevRows,
        nextRows,
        nextIndex,
      );
    expect(fallbackAt(210)).toBe(1);
    expect(fallbackAt(30)).toBe(-1);
    expect(fallbackAt(30, 280)).toBe(1); // Passive floor clamp, not a reader scroll.
    // During iOS momentum the virtualizer can hold a signed adjustment above the DOM offset.
    expect(fallbackAt(60, 500, 150)).toBe(1); // Layout offset is still 210.
    expect(fallbackAt(100, 500, 150)).toBe(1); // Live layout offset 250 still folds.
    expect(fallbackAt(225, 500, -100)).toBe(-1); // Live layout offset 125 survives.
    // When no turn-process header exists, falls back to first surviving row of the same Turn.
    const nextWithoutHeader = [mkRow("u1", 1, "user"), mkRow("ans2", 2, "assistant-step")];
    const nextWithoutHeaderIdx = new Map(nextWithoutHeader.map((r, i) => [r.key, i]));
    expect(
      findSurvivingAnchorFallbackIndex(prevRows, 2, nextWithoutHeader, nextWithoutHeaderIdx),
    ).toBe(1);
    // When the entire Turn disappears, falls back to the nearest surviving preceding row.
    const nextOnlyTurn1 = [mkRow("u1", 1, "user")];
    const nextOnlyTurn1Idx = new Map(nextOnlyTurn1.map((r, i) => [r.key, i]));
    expect(findSurvivingAnchorFallbackIndex(prevRows, 2, nextOnlyTurn1, nextOnlyTurn1Idx)).toBe(0);
  });
});
