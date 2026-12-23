/**
 * 会话内搜索（`chat-find.ts`、`virtual-state-context.tsx`、`buildVirtualRows` 与快捷键域判断）的聚焦单元测试。
 */
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ConversationGroupedView,
  GroupKey,
  GroupSnapshot,
  NodeKey,
  RenderEntry,
  ToolArgs,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatNode } from "../src/client/contract/chat-nodes.ts";
import type {
  ChatNodeProcessSource,
  ChatNodeSource,
  ChatNodeStore,
  ChatTurnProcessPresentation,
} from "../src/client/contract/snapshot.ts";
import type { ChatStoreState } from "../src/client/contract/store.ts";
import { buildVirtualRows } from "../src/client/chat/virtual-rows.ts";
import { ChatVirtualUiState } from "../src/client/chat/virtual-state-context.tsx";
import {
  CHAT_FIND_HIGHLIGHT_ACTIVE,
  CHAT_FIND_HIGHLIGHT_ALL,
  clearChatFindHighlights,
  collectChatFindMatches,
  collectDomTextMatches,
  locateMatchRangeInDom,
  normalizeMarkdownForSearch,
  syncChatFindHighlights,
} from "../src/client/chat/chat-find.ts";
import {
  resolveLoadedTurnMatchIndex,
  shouldHandleChatFindShortcut,
} from "../src/client/chat/use-chat-find.ts";

/** 构造最小可用的 `ToolArgs` 视图，仅暴露模型层摘要检索所需字段。 */
function fakeToolArgs(record: Record<string, unknown>): ToolArgs {
  return {
    has: (key: string) => Object.hasOwn(record, key),
    value: (key: string) => record[key],
    textPrefix: (key: string, limit: number) => {
      const value = record[key];
      return typeof value === "string" ? value.slice(0, limit) : undefined;
    },
    stringExceeds: () => false,
    complete: () => true,
    closed: () => true,
    isSealed: true,
  } as unknown as ToolArgs;
}

/** 构造内存态 `ChatNodeStore`。 */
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

/** 构造内存态 `ConversationGroupedView`。 */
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

/** 构造最小 `ChatStoreState`（默认所有轮次均为折叠态）。 */
function emptyChatStore(): ChatStoreState {
  return { turnProcesses: [] } as unknown as ChatStoreState;
}

/** 构造测试用单轮节点、折叠过程组与最终答复。 */
function buildFoldedTurnFixture() {
  const procSpec = {
    turn: 1,
    controlAnchorSeq: 11,
    processStartSeq: 11,
    answerAnchorSeq: 15,
    answerStep: 2,
    answerSteps: [2],
    inlineReasoning: false,
    messageCount: 1,
    toolCallCount: 1,
    subagentCount: 0,
  };
  const turnProcessPres: ChatTurnProcessPresentation = {
    turn: 1,
    spec: procSpec,
    turnStarted: true,
    turnClosed: true,
    alwaysOpen: false,
    compactAnswer: true,
    hasExternalProcess: true,
  };

  const user = {
    key: "u1",
    kind: "user",
    id: "m-u1",
    anchorSeq: 10,
    location: { kind: "turn", turn: { turn: 1, status: "closed", data: undefined as never } },
    data: {
      seq: 10,
      content: [{ type: "text", text: "请检查宿主兼容性问题" }],
      source: { kind: "user", rpcId: "m-u1" },
      responseAnnotations: [],
    },
  } as unknown as ChatNode;

  const turnProcNode = {
    key: "tp1",
    kind: "turn-process",
    id: "tp1",
    anchorSeq: 11,
    location: { kind: "turn", turn: { turn: 1, status: "closed", data: undefined as never } },
    data: procSpec,
  } as unknown as ChatNode;

  const reasoningNode = {
    key: "a1",
    kind: "assistant-step",
    id: "m-a1",
    anchorSeq: 12,
    location: { kind: "step", turn: { turn: 1, status: "closed", data: undefined as never } },
    data: {
      status: "settled",
      turn: 1,
      step: 1,
      time: 1000,
      blocks: [
        {
          kind: "reasoning",
          text: "原生协议实测确认，**宿主**修复应先确认残留任务。",
        },
      ],
    },
  } as unknown as ChatNode;

  const toolNode = {
    key: "t1",
    kind: "tool-call",
    id: "t1",
    anchorSeq: 13,
    location: { kind: "step", turn: { turn: 1, status: "closed", data: undefined as never } },
    data: {
      root: {
        kind: "tool-result",
        seq: 13,
        time: 1001,
        callId: "call-1",
        name: "grep",
        args: fakeToolArgs({ pattern: "宿主连接", path: "packages/host-runtime" }),
        call: { name: "grep", argsRaw: '{"pattern":"宿主连接"}' },
        callTime: 1000,
        // 故意在工具结果输出中放置噪声关键词，验证 Phase 1 不会索引海量工具结果正文。
        content: [{ type: "text", text: "OUTPUT_ONLY_SECRET 宿主不该从工具输出命中" }],
        isError: false,
        subCalls: [],
      },
    },
  } as unknown as ChatNode;

  const answerNode = {
    key: "a2",
    kind: "assistant-step",
    id: "m-a2",
    anchorSeq: 15,
    location: { kind: "step", turn: { turn: 1, status: "closed", data: undefined as never } },
    data: {
      status: "settled",
      turn: 1,
      step: 2,
      time: 1005,
      blocks: [{ kind: "text", text: "结论：**宿主**暂缓提交 PR。" }],
      finalNode: { messageId: "m-a2", seq: 15 },
    },
  } as unknown as ChatNode;

  const nodes = new Map<string, ChatNode>([
    ["u1", user],
    ["tp1", turnProcNode],
    ["a1", reasoningNode],
    ["t1", toolNode],
    ["a2", answerNode],
  ]);
  const processes = new Map<string, ChatTurnProcessPresentation>([
    ["tp1", turnProcessPres],
    ["a1", turnProcessPres],
    ["t1", turnProcessPres],
    ["a2", turnProcessPres],
  ]);
  const groupKey = "g1" as GroupKey;
  const groups = new Map([
    [
      "g1",
      {
        key: groupKey,
        members: [
          { kind: "node" as const, key: "a1" as NodeKey, groupPart: "reasoning" },
          { kind: "node" as const, key: "t1" as NodeKey },
        ],
        data: { turn: 1, closed: true, revision: 1, summary: {} as never },
      },
    ],
  ]);
  const entries: readonly RenderEntry[] = [
    { kind: "node", key: "u1" as NodeKey },
    { kind: "node", key: "tp1" as NodeKey },
    { kind: "group", key: groupKey },
    { kind: "node", key: "a2" as NodeKey, groupPart: "response" },
  ];

  return {
    entries,
    nodeStore: makeNodeStore(nodes, processes),
    groupedView: makeGroupedView(groups),
    groupKey,
  };
}

describe("in-thread chat find", () => {
  const originalCss = (globalThis as { CSS?: unknown }).CSS;
  const originalHighlight = (globalThis as { Highlight?: unknown }).Highlight;

  afterEach(() => {
    (globalThis as { CSS?: unknown }).CSS = originalCss;
    (globalThis as { Highlight?: unknown }).Highlight = originalHighlight;
  });

  it("collects matches across folded turns, process groups, reasoning bodies, and tool args without indexing tool outputs", () => {
    const { entries, nodeStore, groupedView, groupKey } = buildFoldedTurnFixture();

    const result = collectChatFindMatches({
      entries,
      groupedView,
      nodeStore,
      query: "宿主",
      matchCase: false,
    });

    // 命中应依次覆盖：用户消息(1)、折叠过程组内的推理正文(1)、工具参数摘要(1)、最终答复(1)；不命中工具结果正文。
    expect(result.truncated).toBe(false);
    expect(result.matches).toHaveLength(4);

    // 1. 用户消息（不在折叠过程内，无需展开整轮，但带 bubbleKey）
    expect(result.matches[0]).toMatchObject({
      rowKey: '["node","u1",null]',
      nodeKey: "u1",
      bubbleKey: "u1",
    });
    expect(result.matches[0]?.turnToExpand).toBeUndefined();
    expect(result.matches[0]?.groupKey).toBeUndefined();

    // 2. 折叠整轮 + 过程组内的推理正文（需级联展开 turn 1 -> g1 -> reasoningBlock 0）
    expect(result.matches[1]).toMatchObject({
      rowKey: '["group","g1"]',
      nodeKey: "a1",
      groupKey,
      turnToExpand: 1,
      reasoningBlockIndex: 0,
    });

    // 3. 工具参数摘要命中（需展开 turn 1 -> g1，定位到 call-1）
    expect(result.matches[2]).toMatchObject({
      rowKey: '["group","g1"]',
      nodeKey: "t1",
      groupKey,
      turnToExpand: 1,
      callId: "call-1",
    });

    // 4. 最终答复正文（即使整轮折叠也始终可见，无需展开整轮）
    expect(result.matches[3]).toMatchObject({
      rowKey: '["node","a2","response"]',
      nodeKey: "a2",
    });
    expect(result.matches[3]?.turnToExpand).toBeUndefined();
    expect(result.matches[3]?.groupKey).toBeUndefined();

    // 确认工具结果中的独有文本在 Phase 1 不会被搜到。
    const outputOnly = collectChatFindMatches({
      entries,
      groupedView,
      nodeStore,
      query: "OUTPUT_ONLY_SECRET",
      matchCase: false,
    });
    expect(outputOnly.matches).toHaveLength(0);
  });

  it("temporarily reveals folded turn/group rows in buildVirtualRows and cleanly restores collapsed state on clear", () => {
    const { entries, nodeStore, groupedView, groupKey } = buildFoldedTurnFixture();
    const uiState = new ChatVirtualUiState();

    // 默认折叠状态：过程组 g1 不出现在虚拟行列表中。
    const collapsedRows = buildVirtualRows({
      sessionId: "s1",
      entries,
      nodeStore,
      groupedView,
      chatStoreState: emptyChatStore(),
      foldCompleted: true,
      pendingInputs: [],
      lastInputTurn: 1,
      showHandoffDivider: false,
      showEditRecovery: false,
      showRewindError: false,
      showRunningStatus: false,
      showSyncing: false,
      hasTopChrome: false,
      isGroupOpen: (k) => uiState.isGroupEffectivelyOpen(k),
      searchRevealedTurn: uiState.getSearchReveal()?.turn ?? null,
    });
    expect(collapsedRows.map((row) => row.key)).toEqual([
      '["node","u1",null]',
      '["node","tp1",null]',
      '["node","a2","response"]',
    ]);
    expect(uiState.isGroupEffectivelyOpen(groupKey)).toBe(false);

    // 搜索命中折叠区：临时展开 turn 1 + g1 + reasoning block 0，不修改 chatStore 手动状态。
    uiState.setSearchReveal({
      turn: 1,
      groupKey,
      nodeKey: "a1",
      reasoningBlockIndex: 0,
    });
    expect(uiState.isTurnSearchRevealed(1)).toBe(true);
    expect(uiState.isGroupEffectivelyOpen(groupKey)).toBe(true);
    expect(uiState.isGroupOpen(groupKey)).toBe(false);
    expect(uiState.isReasoningSearchRevealed("a1", 0)).toBe(true);

    const expandedRows = buildVirtualRows({
      sessionId: "s1",
      entries,
      nodeStore,
      groupedView,
      chatStoreState: emptyChatStore(),
      foldCompleted: true,
      pendingInputs: [],
      lastInputTurn: 1,
      showHandoffDivider: false,
      showEditRecovery: false,
      showRewindError: false,
      showRunningStatus: false,
      showSyncing: false,
      hasTopChrome: false,
      isGroupOpen: (k) => uiState.isGroupEffectivelyOpen(k),
      searchRevealedTurn: uiState.getSearchReveal()?.turn ?? null,
    });
    expect(expandedRows.map((row) => row.key)).toEqual([
      '["node","u1",null]',
      '["node","tp1",null]',
      '["group","g1"]',
      '["node","a2","response"]',
    ]);

    // 关闭搜索：清除临时展开态，自动收起过程组与推理块，恢复原始阅读态。
    uiState.setSearchReveal(null);
    expect(uiState.isTurnSearchRevealed(1)).toBe(false);
    expect(uiState.isGroupEffectivelyOpen(groupKey)).toBe(false);
    expect(uiState.isReasoningSearchRevealed("a1", 0)).toBe(false);

    const restoredRows = buildVirtualRows({
      sessionId: "s1",
      entries,
      nodeStore,
      groupedView,
      chatStoreState: emptyChatStore(),
      foldCompleted: true,
      pendingInputs: [],
      lastInputTurn: 1,
      showHandoffDivider: false,
      showEditRecovery: false,
      showRewindError: false,
      showRunningStatus: false,
      showSyncing: false,
      hasTopChrome: false,
      isGroupOpen: (k) => uiState.isGroupEffectivelyOpen(k),
      searchRevealedTurn: uiState.getSearchReveal()?.turn ?? null,
    });
    expect(restoredRows.map((row) => row.key)).toEqual([
      '["node","u1",null]',
      '["node","tp1",null]',
      '["node","a2","response"]',
    ]);
  });

  it("strips inline markdown markers without losing cross-format queries and supports case sensitivity", () => {
    expect(normalizeMarkdownForSearch("先修复**宿主**和`CodexHost`的[链接](https://x)")).toBe(
      "先修复宿主和CodexHost的链接",
    );
    const { entries, nodeStore, groupedView } = buildFoldedTurnFixture();
    const insensitive = collectChatFindMatches({
      entries,
      groupedView,
      nodeStore,
      query: "pr",
      matchCase: false,
    });
    const sensitive = collectChatFindMatches({
      entries,
      groupedView,
      nodeStore,
      query: "pr",
      matchCase: true,
    });
    expect(insensitive.matches).toHaveLength(1);
    expect(sensitive.matches).toHaveLength(0);
  });

  it("locates exact DOM ranges across inline spans and isolates multi-pane CSS.highlights registries", () => {
    const dom = new JSDOM(`
      <div id="col">
        <div data-chat-row-key="a1" data-chat-flow-key='["a1","reasoning"]'>
          <div data-chat-reasoning-index="0">
            <div data-chat-reasoning-body="">
              <p>原生协议确认，<strong>宿</strong>主修复需确认残留。</p>
            </div>
          </div>
        </div>
        <div data-chat-find-bar="">宿主不应被高亮</div>
      </div>
    `);
    const prevDocument = (globalThis as { document?: unknown }).document;
    const prevNodeFilter = (globalThis as { NodeFilter?: unknown }).NodeFilter;
    const prevElement = (globalThis as { Element?: unknown }).Element;
    (globalThis as { document?: unknown }).document = dom.window.document;
    (globalThis as { NodeFilter?: unknown }).NodeFilter = dom.window.NodeFilter;
    (globalThis as { Element?: unknown }).Element = dom.window.Element;

    class FakeHighlight {
      readonly ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    const highlightsMap = new Map<string, FakeHighlight>();
    (globalThis as { CSS?: unknown }).CSS = {
      highlights: highlightsMap,
      escape: (v: string) => v.replace(/(["\\[\]])/gu, "\\$1"),
    };
    (globalThis as { Highlight?: unknown }).Highlight = FakeHighlight;

    try {
      const col = dom.window.document.getElementById("col")!;
      const allRanges = collectDomTextMatches(col, "宿主", false);
      expect(allRanges).toHaveLength(1);
      expect(allRanges[0]?.toString()).toBe("宿主");

      const activeRange = locateMatchRangeInDom(
        col,
        {
          id: "m1",
          rowKey: "a1",
          flowKey: JSON.stringify(["a1", "reasoning"]),
          nodeKey: "a1",
          reasoningBlockIndex: 0,
          occurrenceInTarget: 0,
        },
        "宿主",
        false,
      );
      expect(activeRange?.toString()).toBe("宿主");

      const paneA = {};
      const paneB = {};
      syncChatFindHighlights(paneA, allRanges, activeRange);
      syncChatFindHighlights(paneB, allRanges, undefined);
      expect(highlightsMap.get(CHAT_FIND_HIGHLIGHT_ALL)?.ranges).toHaveLength(2);
      expect(highlightsMap.get(CHAT_FIND_HIGHLIGHT_ACTIVE)?.ranges).toHaveLength(1);

      clearChatFindHighlights(paneA);
      expect(highlightsMap.get(CHAT_FIND_HIGHLIGHT_ALL)?.ranges).toHaveLength(1);
      expect(highlightsMap.has(CHAT_FIND_HIGHLIGHT_ACTIVE)).toBe(false);

      clearChatFindHighlights(paneB);
      expect(highlightsMap.has(CHAT_FIND_HIGHLIGHT_ALL)).toBe(false);
    } finally {
      (globalThis as { document?: unknown }).document = prevDocument;
      (globalThis as { NodeFilter?: unknown }).NodeFilter = prevNodeFilter;
      (globalThis as { Element?: unknown }).Element = prevElement;
    }
  });

  it("scopes Cmd/Ctrl+F away from dockkit previews, modals, and unfocused split panes", () => {
    const dom = new JSDOM(`
      <div>
        <div data-split-pane="true" data-split-focused="true">
          <div id="frameA">
            <button id="btnA">msg</button>
          </div>
        </div>
        <div data-split-pane="true" data-split-focused="false">
          <div id="frameB"></div>
        </div>
        <div data-dockkit-pane="true">
          <div id="previewEl"></div>
        </div>
      </div>
    `);
    const prevDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = dom.window.document;
    try {
      const frameA = dom.window.document.getElementById("frameA");
      const frameB = dom.window.document.getElementById("frameB");
      const btnA = dom.window.document.getElementById("btnA");
      const previewEl = dom.window.document.getElementById("previewEl");

      expect(shouldHandleChatFindShortcut(frameA, btnA)).toBe(true);
      expect(shouldHandleChatFindShortcut(frameB, btnA)).toBe(false);
      expect(shouldHandleChatFindShortcut(frameA, previewEl)).toBe(false);
    } finally {
      (globalThis as { document?: unknown }).document = prevDocument;
    }
  });

  it("lands on the last match of the target turn when jumping backwards and the first match when jumping forwards", () => {
    const matches = [
      { id: "m0", rowKey: "r0", turn: 2, occurrenceInTarget: 0 },
      { id: "m1", rowKey: "r1", turn: 2, occurrenceInTarget: 1 },
      { id: "m2", rowKey: "r2", turn: 4, occurrenceInTarget: 0 },
      { id: "m3", rowKey: "r3", turn: 11, occurrenceInTarget: 0 },
    ];
    expect(resolveLoadedTurnMatchIndex(matches, 2, "prev", 3)).toBe(1);
    expect(resolveLoadedTurnMatchIndex(matches, 2, "next", 3)).toBe(0);
    expect(resolveLoadedTurnMatchIndex(matches, 4, "prev", 3)).toBe(2);
    expect(resolveLoadedTurnMatchIndex(matches, undefined, "prev", 3)).toBe(2);
    expect(resolveLoadedTurnMatchIndex(matches, undefined, "next", 3)).toBe(0);
  });
});
