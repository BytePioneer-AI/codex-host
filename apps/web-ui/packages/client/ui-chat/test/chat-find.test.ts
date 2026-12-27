// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  consumeChatMessageJump,
  dispatchChatMessageJump,
  extractSelectionPrefill,
  findVirtualIndexForMessage,
  foldFindQuery,
  isFindShortcutEvent,
  needsHistoryLoadForSeq,
  resolveVirtualTarget,
  stepFindIndex,
  type RemoteFindMessageHit,
} from "../src/client/chat/find/find-model.ts";
import {
  applyFindHighlights,
  clearFindHighlights,
  collectConversationMatches,
  expandCollapsedAncestors,
  findMessageElement,
  findRangesInElement,
  hasBlockingOverlayAboveConversation,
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
