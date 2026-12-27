// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type {
  ConversationGroupedView,
  GroupKey,
  GroupSnapshot,
  NodeKey,
  RenderEntry,
  ToolArgs,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type { ChatNode } from "../src/client/contract/chat-nodes.ts";
import type {
  ChatNodeProcessSource,
  ChatNodeSource,
  ChatNodeStore,
  ChatTurnProcessPresentation,
} from "../src/client/contract/snapshot.ts";
import type { ChatViewSlotProps } from "../src/client/contract/slots.ts";
import type { ChatStoreState } from "../src/client/contract/store.ts";
import en from "../src/client/locales/en.json";
import { ChatSnapshotBuilder } from "../src/client/conversation-nodes/chat-snapshot-builder.ts";
import { ReasoningRow } from "../src/client/chat/ReasoningRow.tsx";
import { useUserBubbleCollapse } from "../src/client/chat/use-user-bubble-collapse.ts";
import { buildVirtualRows } from "../src/client/chat/virtual-rows.ts";
import {
  ChatVirtualStateContext,
  ChatVirtualUiState,
} from "../src/client/chat/virtual-state-context.tsx";
import {
  ChatFindBar,
  useChatFind,
  type ChatFindState,
} from "../src/client/chat/find/ChatFindBar.tsx";
import {
  consumeChatMessageJump,
  dispatchChatMessageJump,
  extractSelectionPrefill,
  findVirtualIndexForMessage,
  foldFindQuery,
  isFindNextShortcutEvent,
  isFindShortcutEvent,
  needsHistoryLoadForSeq,
  resolveVirtualTarget,
  stepFindIndex,
  type RemoteFindMessageHit,
} from "../src/client/chat/find/find-model.ts";
import {
  collectLoadedChatMatches,
  normalizeMarkdownForSearch,
  revealTargetForLoadedMatch,
} from "../src/client/chat/find/find-loaded-model.ts";
import {
  applyFindHighlights,
  clearFindHighlights,
  collectConversationMatches,
  collectVisibleFindRanges,
  expandCollapsedAncestors,
  expandTransientCodeBlocks,
  findMessageElement,
  findRangesInElement,
  hasBlockingOverlayAboveConversation,
  locateLoadedMatchRange,
  scrollRangeIntoViewWithMargin,
  shouldHandleChatFindKeyEvent,
} from "../src/client/chat/find/find-dom.ts";

describe("find-model pure logic", () => {
  it("folds whitespace and case consistently with backend", () => {
    expect(foldFindQuery("  Foo\n\tBAR  ===  1  ")).toBe("foo bar === 1");
    expect(foldFindQuery("   ")).toBe("");
  });

  it("steps match index with wraparound", () => {
    expect(stepFindIndex(-1, 0, 1)).toBe(-1);
    expect(stepFindIndex(-1, 3, 1)).toBe(0);
    expect(stepFindIndex(-1, 3, -1)).toBe(2);
    expect(stepFindIndex(0, 3, -1)).toBe(2);
    expect(stepFindIndex(2, 3, 1)).toBe(0);
    expect(stepFindIndex(1, 3, 1)).toBe(2);
  });

  it("maps flat virtual indices across per-message hit counts", () => {
    const items: RemoteFindMessageHit[] = [
      { seq: 4, messageId: "m-4", role: "user", matchCount: 2 },
      { seq: 12, messageId: "m-12", role: "assistant", matchCount: 1 },
      { seq: 25, role: "user", matchCount: 3 },
    ];
    expect(resolveVirtualTarget(items, 0)).toEqual({
      seq: 4,
      messageId: "m-4",
      role: "user",
      occurrenceInMessage: 0,
    });
    expect(resolveVirtualTarget(items, 1)).toEqual({
      seq: 4,
      messageId: "m-4",
      role: "user",
      occurrenceInMessage: 1,
    });
    expect(resolveVirtualTarget(items, 2)).toEqual({
      seq: 12,
      messageId: "m-12",
      role: "assistant",
      occurrenceInMessage: 0,
    });
    expect(resolveVirtualTarget(items, 5)).toEqual({
      seq: 25,
      role: "user",
      occurrenceInMessage: 2,
    });
    expect(resolveVirtualTarget(items, 6)).toBeNull();
    expect(findVirtualIndexForMessage(items, { messageId: "m-12" })).toBe(2);
    expect(findVirtualIndexForMessage(items, { seq: 25 })).toBe(3);
  });

  it("decides when on-demand pagination loadThrough is required", () => {
    expect(needsHistoryLoadForSeq(false, 50, 10)).toBe(false);
    expect(needsHistoryLoadForSeq(true, null, 10)).toBe(true);
    expect(needsHistoryLoadForSeq(true, 50, 49)).toBe(true);
    expect(needsHistoryLoadForSeq(true, 50, 50)).toBe(false);
    expect(needsHistoryLoadForSeq(true, 50, 80)).toBe(false);
  });

  it("sanitizes selection prefill and gates Cmd/Ctrl+F without hijacking Shift+F", () => {
    expect(extractSelectionPrefill("  exact token  ")).toBe("exact token");
    expect(extractSelectionPrefill("line1\nline2")).toBeNull();
    expect(extractSelectionPrefill("a".repeat(121))).toBeNull();
    expect(extractSelectionPrefill("   ")).toBeNull();

    // macOS Cmd+F
    expect(
      isFindShortcutEvent(
        { key: "f", code: "KeyF", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        true,
      ),
    ).toBe(true);
    // Never hijack Cmd+Shift+F
    expect(
      isFindShortcutEvent(
        { key: "F", code: "KeyF", metaKey: true, ctrlKey: false, shiftKey: true, altKey: false },
        true,
      ),
    ).toBe(false);
    // Windows/Linux Ctrl+F
    expect(
      isFindShortcutEvent(
        { key: "f", code: "KeyF", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
        false,
      ),
    ).toBe(true);
    // Never hijack Ctrl+Shift+F
    expect(
      isFindShortcutEvent(
        { key: "F", code: "KeyF", metaKey: false, ctrlKey: true, shiftKey: true, altKey: false },
        false,
      ),
    ).toBe(false);
  });

  it("queues and consumes pending cross-package Cmd+K message jumps by sessionId", () => {
    dispatchChatMessageJump({
      sessionId: "sess-target",
      query: "needle",
      snippet: "…needle…",
      messageId: "m-1",
      seq: 42,
    });
    expect(consumeChatMessageJump("other-sess")).toBeNull();
    expect(consumeChatMessageJump("sess-target")).toEqual({
      sessionId: "sess-target",
      query: "needle",
      snippet: "…needle…",
      messageId: "m-1",
      seq: 42,
    });
    expect(consumeChatMessageJump("sess-target")).toBeNull();
  });
});

describe("find-dom visible text walker, auto-expand, and highlight guards", () => {
  it("excludes KaTeX MathML, code banners, bubble toggles, and hidden rows from matching", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <div data-chat-flow-kind="user" data-chat-seq="10" data-message-id="u-10">
        <div data-user-bubble="" data-user-bubble-collapsed="true">
          <div>Hello <strong>foo.bar</strong> === 1</div>
          <div data-user-bubble-toggle-row>
            <button data-user-bubble-toggle aria-expanded="false">foo.bar</button>
          </div>
        </div>
      </div>
      <div data-chat-flow-kind="assistant-step" data-chat-seq="11" data-message-id="a-11">
        <p>Formula <span class="katex-mathml"><math><annotation>foo.bar</annotation></math></span> and foo.bar</p>
        <div class="md-code-block">
          <div data-code-block-banner><span>foo.bar</span></div>
          <div data-code-block-content><pre><code>const x = foo.bar;</code></pre></div>
          <div data-code-block-controls>
            <button data-code-fold-toggle aria-expanded="false">Expand foo.bar</button>
          </div>
        </div>
      </div>
      <div data-chat-flow-kind="assistant-step" data-chat-seq="12" hidden>
        <p>hidden foo.bar</p>
      </div>
    `;

    const matches = collectConversationMatches(container, "foo.bar");
    expect(matches.length).toBe(3);
    expect(
      matches.map((m) => ({ seq: m.seq, messageId: m.messageId, occ: m.occurrenceInMessage })),
    ).toEqual([
      { seq: 10, messageId: "u-10", occ: 0 },
      { seq: 11, messageId: "a-11", occ: 0 },
      { seq: 11, messageId: "a-11", occ: 1 },
    ]);
    expect(matches[0]?.range.toString().toLowerCase()).toBe("foo.bar");
    expect(
      findMessageElement(container, { messageId: "a-11" })?.getAttribute("data-chat-seq"),
    ).toBe("11");
    expect(findMessageElement(container, { seq: 10 })?.getAttribute("data-message-id")).toBe(
      "u-10",
    );

    // Full-width CJK space (\u3000) folds identically to query whitespace
    const cjkRow = document.createElement("div");
    cjkRow.setAttribute("data-chat-flow-kind", "assistant-step");
    cjkRow.setAttribute("data-chat-seq", "20");
    cjkRow.textContent = "你好\u3000世界";
    const cjkWrap = document.createElement("div");
    cjkWrap.appendChild(cjkRow);
    expect(collectConversationMatches(cjkWrap, foldFindQuery("你好 世界")).length).toBe(1);
  });

  it("expands collapsed user bubbles and collapsed code blocks when navigating to a match", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <div data-chat-flow-kind="user" data-chat-seq="1">
        <div data-user-bubble="" data-user-bubble-collapsed="true">
          <p id="target-p">collapsed needle</p>
          <button data-user-bubble-toggle aria-expanded="false">Expand</button>
        </div>
      </div>
      <div data-chat-flow-kind="assistant-step" data-chat-seq="2">
        <div class="md-code-block">
          <div data-code-block-content><pre><code id="target-code">folded needle</code></pre></div>
          <div data-code-block-controls>
            <button data-code-fold-toggle aria-expanded="false">Expand code</button>
          </div>
        </div>
      </div>
    `;

    const bubbleToggle = container.querySelector<HTMLButtonElement>("[data-user-bubble-toggle]");
    const codeToggle = container.querySelector<HTMLButtonElement>("[data-code-fold-toggle]");
    const targetP = container.querySelector("#target-p");
    const targetCode = container.querySelector("#target-code");
    if (!bubbleToggle || !codeToggle || !targetP || !targetCode) {
      throw new Error("Expected test DOM fixtures");
    }
    const onBubbleClick = vi.fn();
    const onCodeClick = vi.fn();
    bubbleToggle.addEventListener("click", onBubbleClick);
    codeToggle.addEventListener("click", onCodeClick);

    const pRanges = findRangesInElement(targetP, "needle");
    expect(pRanges.length).toBe(1);
    const firstPRange = pRanges[0];
    if (!firstPRange) throw new Error("Expected paragraph range");
    expect(expandCollapsedAncestors(firstPRange.startContainer)).toBe(true);
    expect(onBubbleClick).toHaveBeenCalledTimes(1);

    const codeRanges = findRangesInElement(targetCode, "needle");
    expect(codeRanges.length).toBe(1);
    const firstCodeRange = codeRanges[0];
    if (!firstCodeRange) throw new Error("Expected code range");
    expect(expandCollapsedAncestors(firstCodeRange.startContainer)).toBe(true);
    expect(onCodeClick).toHaveBeenCalledTimes(1);
  });

  it("detects blocking modal/popover overlays and safely no-ops CSS.highlights in jsdom", () => {
    document.body.innerHTML = `<div data-chat-find-bar="" role="search"></div>`;
    expect(hasBlockingOverlayAboveConversation(document)).toBe(false);

    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    expect(hasBlockingOverlayAboveConversation(document)).toBe(true);
    dialog.remove();

    // jsdom lacks CSS.highlights — must guard without throwing, including scoped owners.
    const ownerA = Symbol("pane-a");
    const ownerB = Symbol("pane-b");
    expect(() => applyFindHighlights([], null, ownerA)).not.toThrow();
    expect(() => clearFindHighlights(ownerB)).not.toThrow();
    expect(() => clearFindHighlights()).not.toThrow();
  });

  it("yields Cmd/Ctrl+F to right-sidebar dockkit panes and inactive split-view scopes", () => {
    document.body.innerHTML = "";
    const paneA = document.createElement("div");
    paneA.setAttribute("data-chat-find-scope", "");
    const inputA = document.createElement("button");
    paneA.appendChild(inputA);

    const paneB = document.createElement("div");
    paneB.setAttribute("data-chat-find-scope", "");
    const inputB = document.createElement("button");
    paneB.appendChild(inputB);

    const dockPane = document.createElement("div");
    dockPane.setAttribute("data-dockkit-pane", "");
    const previewInput = document.createElement("button");
    dockPane.appendChild(previewInput);

    document.body.append(paneA, paneB, dockPane);

    // Already handled (defaultPrevented) -> stand down.
    expect(
      shouldHandleChatFindKeyEvent(
        { defaultPrevented: true, target: inputA },
        document,
        paneA,
        "open",
      ),
    ).toBe(false);

    // Focus inside external dockkit preview pane -> stand down.
    expect(shouldHandleChatFindKeyEvent({ target: previewInput }, document, paneA, "open")).toBe(
      false,
    );

    // Focus inside paneB -> only paneB handles open, paneA yields.
    expect(shouldHandleChatFindKeyEvent({ target: inputB }, document, paneA, "open")).toBe(false);
    expect(shouldHandleChatFindKeyEvent({ target: inputB }, document, paneB, "open")).toBe(true);

    // Focus on document.body -> primary paneA handles open, paneB yields.
    expect(shouldHandleChatFindKeyEvent({ target: document.body }, document, paneA, "open")).toBe(
      true,
    );
    expect(shouldHandleChatFindKeyEvent({ target: document.body }, document, paneB, "open")).toBe(
      false,
    );
  });

  it("inserts spaces across block boundaries and <br> while keeping inline elements joined", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <div data-chat-flow-kind="assistant-step" data-chat-seq="30" data-message-id="a-30">
        <p>hello</p><p>world</p>
        <ul><li>alpha</li><li>beta</li></ul>
        <p>intro</p><pre><code>tail</code></pre>
        <p>line1<br>line2</p>
        <p><strong>hel</strong>lo_inline</p>
      </div>
    `;

    expect(collectConversationMatches(container, "hello world").length).toBe(1);
    expect(collectConversationMatches(container, "helloworld").length).toBe(0);
    expect(collectConversationMatches(container, "alpha beta").length).toBe(1);
    expect(collectConversationMatches(container, "alphabeta").length).toBe(0);
    expect(collectConversationMatches(container, "intro tail").length).toBe(1);
    expect(collectConversationMatches(container, "introtail").length).toBe(0);
    expect(collectConversationMatches(container, "line1 line2").length).toBe(1);
    expect(collectConversationMatches(container, "line1line2").length).toBe(0);
    expect(collectConversationMatches(container, "hello_inline").length).toBe(1);
    expect(collectConversationMatches(container, "hel lo_inline").length).toBe(0);
  });

  it("prefers visible body message nodes over [data-variant='think'] reasoning nodes in findMessageElement", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <div data-chat-flow-kind="assistant-step" data-variant="think" data-chat-seq="40" data-message-id="a-40">
        <p>reasoning block</p>
      </div>
      <div data-chat-flow-kind="assistant-step" data-chat-seq="40" data-message-id="a-40" data-test-body="1">
        <p>visible body</p>
      </div>
    `;

    expect(
      findMessageElement(container, { messageId: "a-40" })?.getAttribute("data-test-body"),
    ).toBe("1");
    expect(findMessageElement(container, { seq: 40 })?.getAttribute("data-test-body")).toBe("1");
  });

  it("matches Cmd/Ctrl+G and F3 find-step shortcuts and routes portaled bars, xterm, and split focus", () => {
    expect(
      isFindNextShortcutEvent(
        { key: "g", code: "KeyG", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        true,
      ),
    ).toBe(1);
    expect(
      isFindNextShortcutEvent(
        { key: "G", code: "KeyG", metaKey: true, ctrlKey: false, shiftKey: true, altKey: false },
        true,
      ),
    ).toBe(-1);
    expect(
      isFindNextShortcutEvent(
        { key: "F3", code: "F3", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false },
        false,
      ),
    ).toBe(1);
    expect(
      isFindNextShortcutEvent(
        { key: "F3", code: "F3", metaKey: false, ctrlKey: false, shiftKey: true, altKey: false },
        false,
      ),
    ).toBe(-1);

    document.body.innerHTML = `
      <div data-split-pane="true" data-split-focused="false">
        <div data-conversation-content="">
          <div id="scopeA" data-chat-find-scope=""></div>
          <div data-chat-find-bar=""><input id="barA" /></div>
        </div>
      </div>
      <div data-split-pane="true" data-split-focused="true">
        <div data-conversation-content="">
          <div id="scopeB" data-chat-find-scope=""></div>
          <div data-chat-find-bar=""><input id="barB" /></div>
        </div>
      </div>
      <div class="xterm"><textarea id="term"></textarea></div>
    `;
    const scopeA = document.getElementById("scopeA");
    const scopeB = document.getElementById("scopeB");
    const barB = document.getElementById("barB");
    const term = document.getElementById("term");

    expect(shouldHandleChatFindKeyEvent({ target: term }, document, scopeB, "open")).toBe(false);
    expect(shouldHandleChatFindKeyEvent({ target: document.body }, document, scopeA, "open")).toBe(
      false,
    );
    expect(shouldHandleChatFindKeyEvent({ target: document.body }, document, scopeB, "open")).toBe(
      true,
    );
    // Focus inside portaled find bar belongs to its sibling scope inside the same [data-conversation-content].
    expect(shouldHandleChatFindKeyEvent({ target: barB }, document, scopeB, "open")).toBe(true);
    expect(shouldHandleChatFindKeyEvent({ target: barB }, document, scopeA, "open")).toBe(false);
  });

  it("highlights expanded reasoning bodies, locates exact reasoning ranges, and supports transient code fold/scroll", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <div data-chat-flow-kind="assistant-step" data-chat-flow-key='["a1","reasoning"]' data-chat-node-key="a1">
        <div data-chat-reasoning-index="0">
          <div data-variant="think" data-expanded="true">
            <button>思考 连接池摘要</button>
            <div data-chat-reasoning-body="">
              <p>检查 <strong>连接池</strong> 超时配置与回滚路径。</p>
            </div>
          </div>
        </div>
      </div>
      <div data-chat-flow-kind="assistant-step" data-chat-flow-key="a2" data-chat-node-key="a2">
        <div class="md-code-block">
          <div data-code-block-content><pre><code id="code-hit">const pool = "连接池";</code></pre></div>
          <div data-code-block-controls>
            <button data-code-fold-toggle aria-expanded="false">Expand</button>
          </div>
        </div>
      </div>
    `;

    const allRanges = collectVisibleFindRanges(container, foldFindQuery("连接池"));
    expect(allRanges).toHaveLength(2);

    const reasoningRange = locateLoadedMatchRange(
      container,
      {
        id: "r1",
        rowKey: '["group","g1"]',
        flowKey: JSON.stringify(["a1", "reasoning"]),
        nodeKey: "a1",
        reasoningBlockIndex: 0,
        occurrenceInTarget: 0,
      },
      foldFindQuery("连接池"),
    );
    expect(reasoningRange?.toString()).toBe("连接池");

    const codeToggle = container.querySelector<HTMLButtonElement>("[data-code-fold-toggle]")!;
    const onToggle = vi.fn(() => {
      codeToggle.setAttribute(
        "aria-expanded",
        codeToggle.getAttribute("aria-expanded") === "true" ? "false" : "true",
      );
    });
    codeToggle.addEventListener("click", onToggle);
    const codeHit = container.querySelector("#code-hit")!;
    const toggled = expandTransientCodeBlocks(codeHit);
    expect(toggled).toEqual([codeToggle]);
    expect(codeToggle.getAttribute("aria-expanded")).toBe("true");
    // Re-collapsing via the returned button restores original collapsed state.
    toggled[0]?.click();
    expect(codeToggle.getAttribute("aria-expanded")).toBe("false");
    expect(onToggle).toHaveBeenCalledTimes(2);

    // Dual-layer scroll adjusts an overflowing inner [data-step-process-body] before the outer scroller.
    const processBody = document.createElement("div");
    processBody.setAttribute("data-step-process-body", "");
    const innerTarget = document.createElement("p");
    innerTarget.textContent = "hit";
    processBody.appendChild(innerTarget);
    Object.defineProperty(processBody, "scrollHeight", { value: 600 });
    Object.defineProperty(processBody, "clientHeight", { value: 200 });
    processBody.scrollTop = 0;
    processBody.getBoundingClientRect = () =>
      ({ top: 100, bottom: 300, height: 200, width: 400, left: 0, right: 400 }) as DOMRect;
    innerTarget.getBoundingClientRect = () =>
      ({ top: 420, bottom: 440, height: 20, width: 100, left: 0, right: 100 }) as DOMRect;
    const scrollToSpy = vi.fn(({ top }: { top: number }) => {
      processBody.scrollTop = top;
    });
    processBody.scrollTo = scrollToSpy as unknown as typeof processBody.scrollTo;
    innerTarget.scrollIntoView = vi.fn();

    scrollRangeIntoViewWithMargin(innerTarget, 76);
    expect(scrollToSpy).toHaveBeenCalled();
    expect(processBody.scrollTop).toBeGreaterThan(0);

    processBody.setAttribute("data-process-scroll-reversed", "");
    processBody.scrollTop = 0;
    innerTarget.getBoundingClientRect = () =>
      ({ top: 20, bottom: 40, height: 20, width: 100, left: 0, right: 100 }) as DOMRect;
    scrollRangeIntoViewWithMargin(innerTarget, 76);
    expect(processBody.scrollTop).toBe(-160);
  });
});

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
      content: [{ type: "text", text: "排查数据库连接池超时问题" }],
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
          text: "先检查 **连接池** 回滚释放路径与空闲回收。",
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
        args: fakeToolArgs({
          pattern: "连接池配置",
          path: "src/db/pool.ts",
          description: "overview\nHIDDEN_SECOND_LINE",
        }),
        call: { name: "grep", argsRaw: '{"pattern":"连接池配置"}' },
        callTime: 1000,
        content: [{ type: "text", text: "OUTPUT_ONLY_NOISE 连接池工具输出不应命中" }],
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
      blocks: [{ kind: "text", text: "结论：已修复 **连接池** 泄漏。" }],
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
  const noop = () => () => {};
  const nodeStore = {
    get: (key: string) => nodes.get(key) as never,
    source: (key: string): ChatNodeSource => ({
      getSnapshot: () => nodes.get(key) as never,
      subscribe: noop,
    }),
    processSource: (key: string): ChatNodeProcessSource => ({
      getSnapshot: () => processes.get(key),
      subscribe: noop,
    }),
  } as unknown as ChatNodeStore;

  const groupKey = "g1" as GroupKey;
  const groupSnap: GroupSnapshot<{
    turn?: number;
    closed: boolean;
    groupKind?: string;
    revision: number;
    summary: never;
  }> = {
    key: groupKey,
    members: [
      { kind: "node", key: "a1" as NodeKey, groupPart: "reasoning" },
      { kind: "node", key: "t1" as NodeKey },
    ],
    data: { turn: 1, closed: true, revision: 1, summary: {} as never },
  };
  const groupedView = {
    entries: [],
    groupSource: (key: GroupKey) =>
      key === groupKey ? { getSnapshot: () => groupSnap as never, subscribe: noop } : undefined,
  } as unknown as ConversationGroupedView<"chat">;

  const entries: readonly RenderEntry[] = [
    { kind: "node", key: "u1" as NodeKey },
    { kind: "node", key: "tp1" as NodeKey },
    { kind: "group", key: groupKey },
    { kind: "node", key: "a2" as NodeKey, groupPart: "response" },
  ];
  const emptyChatStore = { turnProcesses: [] } as unknown as ChatStoreState;
  return { entries, nodeStore, groupedView, groupKey, emptyChatStore };
}

describe("find-loaded-model and transient search reveal", () => {
  it("indexes folded turns, process groups, reasoning bodies, and tool arg summaries while excluding tool outputs", () => {
    expect(normalizeMarkdownForSearch("修复**连接池**与`pool.ts`的[文档](https://x)")).toBe(
      "修复连接池与pool.ts的文档",
    );
    expect(normalizeMarkdownForSearch("a *pool* b\n```ts\nconst x = '**pool**';\n```")).toBe(
      "a pool b\nconst x = '**pool**';\n",
    );
    const { entries, nodeStore, groupedView, groupKey } = buildFoldedTurnFixture();
    const result = collectLoadedChatMatches({
      entries,
      groupedView,
      nodeStore,
      query: "连接池",
    });
    expect(result.truncated).toBe(false);
    expect(result.matches).toHaveLength(4);
    expect(result.matches[0]).toMatchObject({ nodeKey: "u1", bubbleKey: "u1" });
    expect(result.matches[0]?.turnToExpand).toBeUndefined();
    expect(result.matches[1]).toMatchObject({
      rowKey: '["group","g1"]',
      nodeKey: "a1",
      groupKey,
      turnToExpand: 1,
      reasoningBlockIndex: 0,
    });
    expect(result.matches[2]).toMatchObject({
      rowKey: '["group","g1"]',
      nodeKey: "t1",
      groupKey,
      turnToExpand: 1,
      callId: "call-1",
    });
    expect(result.matches[3]).toMatchObject({ nodeKey: "a2" });
    expect(result.matches[3]?.turnToExpand).toBeUndefined();

    expect(
      collectLoadedChatMatches({ entries, groupedView, nodeStore, query: "HIDDEN_SECOND_LINE" })
        .matches,
    ).toHaveLength(0);
    expect(
      collectLoadedChatMatches({ entries, groupedView, nodeStore, query: "OUTPUT_ONLY_NOISE" })
        .matches,
    ).toHaveLength(0);
  });

  it("transiently reveals folded virtual rows without mutating manual fold state and auto-collapses on clear", () => {
    const { entries, nodeStore, groupedView, groupKey, emptyChatStore } = buildFoldedTurnFixture();
    const uiState = new ChatVirtualUiState();
    const buildRows = () =>
      buildVirtualRows({
        sessionId: "s1",
        entries,
        nodeStore,
        groupedView,
        chatStoreState: emptyChatStore,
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

    expect(buildRows().map((r) => r.key)).toEqual([
      '["node","u1",null]',
      '["node","tp1",null]',
      '["node","a2","response"]',
    ]);

    const matches = collectLoadedChatMatches({
      entries,
      groupedView,
      nodeStore,
      query: "连接池",
    }).matches;
    uiState.setSearchReveal(revealTargetForLoadedMatch(matches[1]));
    expect(uiState.isTurnSearchRevealed(1)).toBe(true);
    expect(uiState.isGroupEffectivelyOpen(groupKey)).toBe(true);
    expect(uiState.isGroupOpen(groupKey)).toBe(false);
    expect(uiState.isReasoningSearchRevealed("a1", 0)).toBe(true);
    expect(uiState.getSearchReveal()?.groupMemberKey).toBe("a1");
    expect(buildRows().map((r) => r.key)).toEqual([
      '["node","u1",null]',
      '["node","tp1",null]',
      '["group","g1"]',
      '["node","a2","response"]',
    ]);

    // Moving to a non-folded match or closing search cleanly restores the collapsed fold state.
    uiState.setSearchReveal(revealTargetForLoadedMatch(matches[3]));
    expect(uiState.isTurnSearchRevealed(1)).toBe(false);
    expect(uiState.isGroupEffectivelyOpen(groupKey)).toBe(false);
    expect(uiState.isReasoningSearchRevealed("a1", 0)).toBe(false);
    expect(buildRows().map((r) => r.key)).toEqual([
      '["node","u1",null]',
      '["node","tp1",null]',
      '["node","a2","response"]',
    ]);
  });

  it("locates clickable file-path buttons in tool summary rows and excludes expanded tool output panels", () => {
    const container = document.createElement("div");
    container.innerHTML = `
      <div data-chat-flow-kind="tool-call" data-chat-flow-key="t1" data-chat-node-key="t1">
        <div data-chat-call-id="call-1">
          <div data-variant="read" data-tool="read_file">
            <div data-open="true">
              <div data-disclosure-row>
                <span>Read</span>
                <button type="button" class="fileLink"><span>src/order/pool.ts</span></button>
              </div>
              <div data-phase="open">
                <div class="bodyWrap">
                  <pre>const outputNoise = "src/order/pool.ts";</pre>
                </div>
              </div>
            </div>
          </div>
          <div data-subcalls>
            <div data-chat-call-id="call-2">
              <div data-variant="others" data-tool="ask_user_question">
                <div data-disclosure-row>
                  <span>Ask</span>
                  <button type="button"><svg></svg>pool.ts panel</button>
                </div>
              </div>
            </div>
            <div data-chat-call-id="call-3">
              <div class="card">
                <div data-sample="bash" data-variant="bash"><span>cat pool.ts</span></div>
                <div class="bodyWrap"><pre>expanded terminal output pool.ts</pre></div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    // Visible highlights match only tool summary headers (read path button + bash header),
    // excluding expanded tool output panels and action buttons.
    const visible = collectVisibleFindRanges(container, foldFindQuery("pool.ts"));
    expect(visible).toHaveLength(2);
    expect(visible[0]?.toString()).toBe("pool.ts");
    expect(visible[1]?.toString()).toBe("pool.ts");

    const mixed = document.createElement("div");
    mixed.innerHTML =
      '<div data-chat-flow-key="mixed"><div><div data-code-block-content>preview</div><button data-code-fold-toggle aria-expanded="false"></button></div><p>needle</p></div>';
    expect(
      locateLoadedMatchRange(
        mixed,
        { id: "mixed-0", rowKey: "mixed", flowKey: "mixed", occurrenceInTarget: 0 },
        "needle",
        { strictOccurrence: true },
      ),
    ).toBeNull();
    const located = locateLoadedMatchRange(
      container,
      {
        id: "t1|t1||call-1|0",
        rowKey: '["node","t1",null]',
        flowKey: "t1",
        nodeKey: "t1",
        callId: "call-1",
        occurrenceInTarget: 0,
      },
      foldFindQuery("pool.ts"),
    );
    expect(located?.toString()).toBe("pool.ts");
    expect(located?.startContainer.parentElement?.closest("button.fileLink")).not.toBeNull();
  });
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const testT = ((key: string, params?: Record<string, unknown>) => {
  const raw = (en as Record<string, string>)[key] ?? key;
  if (!params) return raw;
  return raw.replace(/\{(\w+)\}/gu, (_, name: string) => String(params[name] ?? ""));
}) as ChatViewSlotProps["t"];

function dispatchOpenFindShortcut(): void {
  const mac = /mac|iphone|ipad|ipod/iu.test(navigator.platform || navigator.userAgent);
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "f",
      metaKey: mac,
      ctrlKey: !mac,
      bubbles: true,
    }),
  );
}

describe("useChatFind, fold toggle, and bar layout regressions", () => {
  it("refreshes match count on in-place streaming updates and keeps local focus pinned when remote older hits arrive", async () => {
    document.body.innerHTML = "";
    vi.useFakeTimers();

    // Verify real ChatSnapshotBuilder notifies store-wide subscribers on in-place apply + publish.
    const builder = new ChatSnapshotBuilder();
    const emptyTimeline = { turnOrder: [], turns: new Map() };
    const snap1 = builder.replace({
      nodes: [
        {
          key: "n1",
          kind: "assistant-step",
          id: "m1",
          anchorSeq: 1,
          visibility: "visible",
          location: { kind: "turn", turn: { turn: 1, status: "open", data: undefined as never } },
          data: {
            status: "streaming",
            turn: 1,
            step: 1,
            time: 100,
            blocks: [{ kind: "text", text: "first" }],
          },
        } as unknown as ChatNode,
      ],
      timeline: emptyTimeline,
    });
    builder.publish();
    const storeNotified = vi.fn();
    const unsubStore = snap1.nodes.subscribe?.(storeNotified);
    builder.apply({
      upserts: [
        {
          key: "n1",
          kind: "assistant-step",
          id: "m1",
          anchorSeq: 1,
          visibility: "visible",
          location: { kind: "turn", turn: { turn: 1, status: "open", data: undefined as never } },
          data: {
            status: "streaming",
            turn: 1,
            step: 1,
            time: 100,
            blocks: [{ kind: "text", text: "first pool" }],
          },
        } as unknown as ChatNode,
      ],
      timeline: emptyTimeline,
    });
    builder.publish();
    expect(storeNotified).toHaveBeenCalledTimes(1);
    unsubStore?.();
    const listeners = new Set<() => void>();
    const uiState = new ChatVirtualUiState();
    let turnPresentation = {
      turnClosed: false,
      alwaysOpen: false,
      spec: { turn: 2, answerSteps: [2] },
    } as ChatTurnProcessPresentation;
    let currentText = "Initial pool status";
    const assistantNode = (): ChatNode =>
      ({
        key: "a1",
        kind: "assistant-step",
        id: "m-a1",
        anchorSeq: 20,
        location: { kind: "step", turn: { turn: 2, status: "open", data: undefined as never } },
        data: {
          status: "streaming",
          turn: 2,
          step: 1,
          time: 2000,
          blocks: [{ kind: "text", text: currentText }],
          finalNode: { messageId: "m-a1", seq: 20 },
        },
      }) as unknown as ChatNode;
    let nodeSnapshot = assistantNode();
    const noop = () => () => {};
    const nodeStore = {
      get: (key: string) => (key === "a1" ? (nodeSnapshot as never) : undefined),
      source: (): ChatNodeSource => ({ getSnapshot: () => nodeSnapshot as never, subscribe: noop }),
      processSource: (): ChatNodeProcessSource => ({
        getSnapshot: () => turnPresentation,
        subscribe: noop,
      }),
      values: () => [nodeSnapshot as never],
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    } as unknown as ChatNodeStore;
    const stableEntries: readonly RenderEntry[] = [{ kind: "node", key: "a1" as NodeKey }];

    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        result: {
          ok: true,
          value: {
            items: [{ seq: 5, messageId: "m-old", role: "user", matchCount: 3 }],
            totalMatches: 3,
          },
        },
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);
    let latestFind: ChatFindState | null = null;

    function Harness() {
      const columnRef = useRef<HTMLDivElement | null>(null);
      const scopeRef = useRef<HTMLDivElement | null>(null);
      const find = useChatFind({
        sessionId: "s-stream" as SessionId,
        openState: "open",
        hasMore: true,
        firstSeq: 15,
        renderedCount: 1,
        entries: stableEntries,
        groupedView: undefined,
        nodeStore,
        virtualUiState: uiState,
        scopeRef,
        columnRef,
        loadThrough: async () => {},
        flushTailHydration: () => {},
      });
      latestFind = find;
      return createElement(
        "div",
        { ref: scopeRef, "data-chat-find-scope": "" },
        createElement(
          "div",
          { ref: columnRef },
          createElement(
            "div",
            { "data-chat-flow-kind": "assistant-step", "data-chat-flow-key": "a1" },
            currentText,
          ),
        ),
      );
    }

    try {
      act(() => {
        root.render(createElement(Harness));
      });
      act(() => {
        dispatchOpenFindShortcut();
      });
      act(() => {
        latestFind!.setQuery("pool");
      });
      expect(latestFind!.totalMatches).toBe(1);
      expect(latestFind!.activeIndex).toBe(0);

      // Remote older hits arrive after debounce: activeIndex must shift to keep the local hit pinned (index 3 -> 4/4).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(latestFind!.totalMatches).toBe(4);
      expect(latestFind!.activeIndex).toBe(3);

      // Multiple in-place streaming chunks coalesce via throttle without changing entries or nodeStore identity.
      act(() => {
        currentText = "Initial pool status, second pool";
        nodeSnapshot = assistantNode();
        for (const listener of listeners) listener();
        currentText = "Initial pool status, second pool and third pool";
        nodeSnapshot = assistantNode();
        for (const listener of listeners) listener();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(latestFind!.totalMatches).toBe(6);
      expect(latestFind!.activeIndex).toBe(3);

      // Same active match acquires an outer reveal ancestor as the running Turn settles.
      expect(uiState.isTurnSearchRevealed(2)).toBe(false);
      act(() => {
        turnPresentation = { ...turnPresentation, turnClosed: true };
        for (const listener of listeners) listener();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(latestFind!.activeIndex).toBe(3);
      expect(uiState.isTurnSearchRevealed(2)).toBe(true);

      // An explicit manual collapse must still survive further reindexing.
      act(() => {
        uiState.clearSearchRevealTurn(2);
        for (const listener of listeners) listener();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(uiState.isTurnSearchRevealed(2)).toBe(false);

      // A history jump may still await its DOM row after pagination completes.
      // Changing the search must prevent that row from stealing the viewport.
      act(() => latestFind!.step(-1));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      act(() => latestFind!.setQuery("initial"));
      const oldRow = document.createElement("div");
      oldRow.setAttribute("data-message-id", "m-old");
      oldRow.setAttribute("data-chat-flow-kind", "user");
      oldRow.scrollIntoView = vi.fn();
      host.querySelector("[data-chat-flow-kind]")!.parentElement!.appendChild(oldRow);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60);
      });
      expect(oldRow.scrollIntoView).not.toHaveBeenCalled();
    } finally {
      act(() => {
        root.unmount();
      });
      host.remove();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("expands truncated folded code blocks when a match lies beyond the collapsed preview and re-collapses on close", async () => {
    document.body.innerHTML = "";
    const originalRaf = globalThis.requestAnimationFrame;
    const originalCancelRaf = globalThis.cancelAnimationFrame;
    const rafQueue = new Map<number, FrameRequestCallback>();
    let rafSeq = 0;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = ++rafSeq;
      rafQueue.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      rafQueue.delete(id);
    }) as typeof cancelAnimationFrame;
    const flushRaf = () => {
      const batch = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of batch) cb(16);
    };

    const fullCode =
      "intro needle\n```ts\nline1\nline2\nfolded needle below preview\n```\nfirst prose needle\n\nsecond prose needle";
    const registry = new Map<string, Set<Range>>();
    vi.stubGlobal("CSS", { highlights: registry });
    vi.stubGlobal(
      "Highlight",
      class extends Set<Range> {
        constructor(...ranges: Range[]) {
          super(ranges);
        }
      },
    );
    const assistantNode = {
      key: "a-code",
      kind: "assistant-step",
      id: "m-code",
      anchorSeq: 10,
      location: { kind: "step", turn: { turn: 1, status: "closed", data: undefined as never } },
      data: {
        status: "settled",
        turn: 1,
        step: 1,
        time: 1000,
        blocks: [{ kind: "text", text: fullCode }],
        finalNode: { messageId: "m-code", seq: 10 },
      },
    } as unknown as ChatNode;
    const noop = () => () => {};
    const nodeStore = {
      get: (key: string) => (key === "a-code" ? (assistantNode as never) : undefined),
      source: (): ChatNodeSource => ({
        getSnapshot: () => assistantNode as never,
        subscribe: noop,
      }),
      processSource: (): ChatNodeProcessSource => ({
        getSnapshot: () => undefined,
        subscribe: noop,
      }),
      values: () => [assistantNode as never],
    } as unknown as ChatNodeStore;
    const entries: readonly RenderEntry[] = [{ kind: "node", key: "a-code" as NodeKey }];

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);
    let latestFind: ChatFindState | null = null;
    let codeExpanded = false;

    function Harness() {
      const columnRef = useRef<HTMLDivElement | null>(null);
      const scopeRef = useRef<HTMLDivElement | null>(null);
      const find = useChatFind({
        sessionId: "s-code" as SessionId,
        openState: "open",
        hasMore: false,
        firstSeq: 10,
        renderedCount: 1,
        entries,
        groupedView: undefined,
        nodeStore,
        scopeRef,
        columnRef,
        loadThrough: async () => {},
        flushTailHydration: () => {},
      });
      latestFind = find;
      return createElement(
        "div",
        { ref: scopeRef, "data-chat-find-scope": "" },
        createElement(
          "div",
          { ref: columnRef },
          createElement(
            "div",
            { "data-chat-flow-kind": "assistant-step", "data-chat-flow-key": "a-code" },
            createElement("p", null, "intro needle"),
            createElement(
              "div",
              { className: "md-code-block" },
              createElement(
                "div",
                { "data-code-block-content": "" },
                createElement(
                  "pre",
                  null,
                  createElement(
                    "code",
                    { id: "code-body" },
                    codeExpanded ? "line1\nline2\nfolded needle below preview" : "line1\nline2",
                  ),
                ),
              ),
              createElement(
                "div",
                { "data-code-block-controls": "" },
                createElement(
                  "button",
                  {
                    type: "button",
                    "data-code-fold-toggle": "",
                    "aria-expanded": String(codeExpanded),
                    onClick: (event: MouseEvent) => {
                      codeExpanded = !codeExpanded;
                      const btn = event.currentTarget as HTMLButtonElement;
                      btn.setAttribute("aria-expanded", String(codeExpanded));
                      const codeEl = host.querySelector("#code-body");
                      if (codeEl !== null) {
                        codeEl.textContent = codeExpanded
                          ? "line1\nline2\nfolded needle below preview"
                          : "line1\nline2";
                      }
                    },
                  },
                  "Toggle",
                ),
              ),
            ),
            createElement("p", { id: "first-prose" }, "first prose needle"),
            createElement("p", { id: "second-prose" }, "second prose needle"),
          ),
        ),
      );
    }

    try {
      act(() => {
        root.render(createElement(Harness));
      });
      act(() => {
        dispatchOpenFindShortcut();
      });
      act(() => {
        latestFind!.setQuery("needle");
      });
      // First match is in the intro paragraph; folded code block stays collapsed.
      expect(latestFind!.totalMatches).toBe(4);
      expect(latestFind!.activeIndex).toBe(0);
      expect(codeExpanded).toBe(false);

      // Stepping to the 2nd match (beyond collapsed preview) expands the folded code block and locates it.
      act(() => {
        latestFind!.step(1);
      });
      act(() => {
        flushRaf();
      });
      expect(latestFind!.activeIndex).toBe(1);
      expect(codeExpanded).toBe(true);

      // Navigating back to prose in this message releases only the search-owned fold.
      act(() => latestFind!.step(-1));
      act(() => flushRaf());
      expect(latestFind!.activeIndex).toBe(0);
      expect(codeExpanded).toBe(false);
      act(() => latestFind!.step(1));
      act(() => flushRaf());
      expect(codeExpanded).toBe(true);

      // Moving to the first prose hit after a hidden code hit re-collapses the code.
      // The observer must not resolve model ordinal 2 against the now-shifted visible ranges.
      act(() => latestFind!.step(1));
      await act(async () => {
        await Promise.resolve();
        flushRaf();
      });
      expect(latestFind!.activeIndex).toBe(2);
      expect(codeExpanded).toBe(false);
      // Simulate asynchronous DOM-only syntax-highlight replacement after the fold.
      await act(async () => {
        host.querySelector("#code-body")!.textContent = "line1\nline2";
        await Promise.resolve();
      });
      act(() => flushRaf());
      const activeHighlights = [...(registry.get("codexhost-find-active") ?? [])];
      expect(
        activeHighlights.every((r) => r.startContainer.parentElement?.id !== "second-prose"),
      ).toBe(true);
      act(() => latestFind!.step(-1));
      act(() => flushRaf());
      expect(codeExpanded).toBe(true);

      // Closing find automatically re-collapses the transiently expanded code block.
      act(() => {
        latestFind!.close();
      });
      expect(codeExpanded).toBe(false);

      // If the user manually interacts with a search-expanded code block, closing find respects their choice.
      act(() => {
        dispatchOpenFindShortcut();
      });
      act(() => {
        latestFind!.setQuery("needle");
      });
      act(() => {
        latestFind!.step(1);
      });
      act(() => {
        flushRaf();
      });
      expect(codeExpanded).toBe(true);
      const toggleBtn = host.querySelector<HTMLButtonElement>("[data-code-fold-toggle]")!;
      act(() => {
        toggleBtn.click(); // user collapses
        toggleBtn.click(); // user manually re-expands
      });
      expect(codeExpanded).toBe(true);
      act(() => {
        latestFind!.close();
      });
      expect(codeExpanded).toBe(true);
    } finally {
      act(() => {
        root.unmount();
      });
      host.remove();
      globalThis.requestAnimationFrame = originalRaf;
      globalThis.cancelAnimationFrame = originalCancelRaf;
      vi.unstubAllGlobals();
    }
  });

  it("collapses manually expanded reasoning blocks and long user bubbles on the first click while search-revealed", () => {
    document.body.innerHTML = "";
    const uiState = new ChatVirtualUiState();
    uiState.setSearchReveal({
      turn: 1,
      groupKey: "g1",
      nodeKey: "a1",
      reasoningBlockIndex: 0,
      bubbleKey: "u1",
    });

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root: Root = createRoot(host);

    let manualReasoningExpanded = true;
    const toggleReasoning = vi.fn(() => {
      manualReasoningExpanded = !manualReasoningExpanded;
    });
    let bubbleState: ReturnType<typeof useUserBubbleCollapse> | null = null;
    uiState.setBubbleExpanded("u1", true);

    function Inner() {
      bubbleState = useUserBubbleCollapse(true, "long-msg", "u1");
      return createElement(ReasoningRow, {
        nodeKey: "a1",
        blockIndex: 0,
        text: "Reasoning body with hit",
        running: false,
        useDisclosure: () => ({
          expanded: manualReasoningExpanded,
          setExpanded: (next: boolean) => {
            manualReasoningExpanded = next;
          },
          toggle: toggleReasoning,
        }),
        usePresentation: ((selector: (policy: { settledReasoningPreview: boolean }) => unknown) =>
          selector({ settledReasoningPreview: true })) as never,
        t: testT,
      });
    }

    function Harness() {
      return createElement(
        ChatVirtualStateContext.Provider,
        { value: uiState },
        createElement(Inner),
      );
    }

    try {
      act(() => {
        root.render(createElement(Harness));
      });
      expect(host.querySelector('[data-variant="think"]')?.getAttribute("data-expanded")).toBe(
        "true",
      );

      // First click on a manually-expanded & search-revealed reasoning row collapses it immediately
      // without disturbing the outer Turn/Group reveal.
      const rowBtn = host.querySelector<HTMLElement>("[data-disclosure-row]")!;
      act(() => {
        rowBtn.click();
      });
      expect(toggleReasoning).toHaveBeenCalledTimes(1);
      expect(manualReasoningExpanded).toBe(false);
      expect(uiState.isReasoningSearchRevealed("a1", 0)).toBe(false);
      expect(uiState.isTurnSearchRevealed(1)).toBe(true);
      expect(uiState.isGroupSearchRevealed("g1")).toBe(true);

      // First toggle on a manually-expanded & search-revealed user bubble collapses it immediately.
      expect(bubbleState!.expanded).toBe(true);
      act(() => {
        bubbleState!.toggle();
      });
      expect(bubbleState!.expanded).toBe(false);
      expect(uiState.isBubbleExpanded("u1")).toBe(false);
      expect(uiState.isBubbleSearchRevealed("u1")).toBe(false);
    } finally {
      act(() => {
        root.unmount();
      });
      host.remove();
    }
  });

  it("publishes measured --chat-find-island-top on the conversation region for double-row mobile headers and clears it on close", () => {
    document.body.innerHTML = "";
    const region = document.createElement("div");
    region.setAttribute("data-cx-region", "conversation");
    const content = document.createElement("div");
    content.setAttribute("data-conversation-content", "");
    region.appendChild(content);
    document.body.appendChild(region);

    region.getBoundingClientRect = () =>
      ({ top: 0, bottom: 844, height: 844, left: 0, right: 390, width: 390 }) as DOMRect;

    const host = document.createElement("div");
    content.appendChild(host);
    const root: Root = createRoot(host);

    const makeFind = (open: boolean): ChatFindState => ({
      open,
      query: "pool",
      activeIndex: 0,
      totalMatches: 2,
      searching: false,
      jumping: false,
      error: false,
      inputRef: { current: null },
      setQuery: () => {},
      setComposing: () => {},
      step: () => {},
      close: () => {},
    });

    const originalGetRect = HTMLElement.prototype.getBoundingClientRect;
    let mockBarBottom = 148; // 88px double-row mobile header + 6px gap + 54px touch-height bar
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.hasAttribute("data-chat-find-bar")) {
        return {
          top: mockBarBottom - 54,
          bottom: mockBarBottom,
          height: 54,
          left: 8,
          right: 382,
          width: 374,
        } as DOMRect;
      }
      return originalGetRect.call(this);
    };

    try {
      act(() => {
        root.render(
          createElement(ChatFindBar, {
            find: makeFind(true),
            topOffset: 88,
            portalTarget: content,
            t: testT,
          }),
        );
      });
      expect(region.style.getPropertyValue("--chat-find-island-top")).toBe("160px");

      // Closing clears the dynamic island offset override.
      act(() => {
        root.render(
          createElement(ChatFindBar, {
            find: makeFind(false),
            topOffset: 88,
            portalTarget: content,
            t: testT,
          }),
        );
      });
      expect(region.style.getPropertyValue("--chat-find-island-top")).toBe("");
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalGetRect;
      act(() => {
        root.unmount();
      });
      region.remove();
    }
  });

  it("scrolls column-reverse process scrollers within [-floor, 0] instead of clamping to 0", () => {
    const scroller = document.createElement("div");
    scroller.setAttribute("data-process-scroll-reversed", "");
    scroller.style.overflowY = "auto";
    const target = document.createElement("div");
    scroller.appendChild(target);
    document.body.appendChild(scroller);

    // Content height = 1000, viewport height = 400 -> floor = 600, valid scrollTop range = [-600, 0].
    Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(scroller, "scrollHeight", { value: 1000, configurable: true });
    scroller.scrollTop = 0;
    scroller.getBoundingClientRect = () =>
      ({ top: 0, bottom: 400, left: 0, right: 400, width: 400, height: 400 }) as DOMRect;
    // Older match sits 250px above viewport top.
    target.getBoundingClientRect = () =>
      ({ top: -250, bottom: -230, left: 0, right: 400, width: 400, height: 20 }) as DOMRect;

    const scrollTo = vi.fn();
    scroller.scrollTo = scrollTo;

    scrollRangeIntoViewWithMargin(target, 76);

    // desiredOffset = max(76, 400 * 0.35) = 140 -> delta = -250 - 140 = -390.
    // Must stay at negative scrollTop (-390), NEVER clamped to 0.
    expect(scrollTo).toHaveBeenCalledTimes(1);
    const call = scrollTo.mock.calls[0]?.[0] as ScrollToOptions;
    expect(call.top).toBe(-390);
    expect(call.top).toBeLessThan(0);

    // Match far beyond top edge clamps to -floor (-600), not below it or to 0.
    scrollTo.mockClear();
    target.getBoundingClientRect = () =>
      ({ top: -900, bottom: -880, left: 0, right: 400, width: 400, height: 20 }) as DOMRect;
    scrollRangeIntoViewWithMargin(target, 76);
    expect((scrollTo.mock.calls[0]?.[0] as ScrollToOptions).top).toBe(-600);

    scroller.remove();
  });
});
