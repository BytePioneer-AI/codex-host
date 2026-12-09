// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installRendererBindingProbe } from "../src/renderer-binding-probe.js";
import {
  findNativeThreadScrollController,
  findScrollContainerForComposer,
  inspectRendererSubmitScrollContract,
  installRendererSubmitScrollRecovery,
  type NativeThreadScrollController,
} from "../src/renderer-submit-scroll-recovery.js";

function makeRect(top: number, height: number, width = 760): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    bottom: top + height,
    left: 0,
    right: width,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

function setRect(element: Element, top: number, height: number): void {
  Object.defineProperty(element, "getBoundingClientRect", {
    configurable: true,
    value: () => makeRect(top, height),
  });
}

function setScrollMetrics(
  element: HTMLElement,
  metrics: { scrollTop: number; scrollHeight: number; clientHeight: number },
): void {
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    writable: true,
    value: metrics.scrollTop,
  });
  Object.defineProperty(element, "scrollHeight", {
    configurable: true,
    writable: true,
    value: metrics.scrollHeight,
  });
  Object.defineProperty(element, "clientHeight", {
    configurable: true,
    writable: true,
    value: metrics.clientHeight,
  });
  Object.defineProperty(element, "offsetHeight", {
    configurable: true,
    writable: true,
    value: metrics.clientHeight,
  });
}

interface MockFiber {
  memoizedProps?: Record<string, unknown>;
  return: MockFiber | null;
  child: MockFiber | null;
  sibling: MockFiber | null;
  alternate?: MockFiber | null;
  stateNode?: unknown;
}

function buildFiberChain(propsList: Array<Record<string, unknown>>): {
  root: MockFiber;
  leaf: MockFiber;
} {
  const root: MockFiber = { return: null, child: null, sibling: null };
  let parent = root;
  for (const props of propsList) {
    const node: MockFiber = { memoizedProps: props, return: parent, child: null, sibling: null };
    parent.child = node;
    parent = node;
  }
  return { root, leaf: parent };
}

function attachScrollControllerFiber(
  scrollContainer: Element,
  controller: NativeThreadScrollController,
  options: { staleController?: NativeThreadScrollController } = {},
): void {
  const committed = buildFiberChain([{ value: controller }, {}, {}]);
  const rootState = { current: committed.root };
  committed.root.stateNode = rootState;

  if (options.staleController) {
    // Simulate a DOM node still pointing at the alternate tree whose ancestor
    // holds a stale controller for the same scrollContainer ref.
    const stale = buildFiberChain([{ value: options.staleController }, {}, {}]);
    stale.root.stateNode = rootState;
    committed.root.alternate = stale.root;
    stale.root.alternate = committed.root;
    let cNode = committed.root.child;
    let sNode = stale.root.child;
    while (cNode && sNode) {
      cNode.alternate = sNode;
      sNode.alternate = cNode;
      cNode = cNode.child;
      sNode = sNode.child;
    }
    Object.defineProperty(scrollContainer, "__reactFiber$test123", {
      configurable: true,
      value: stale.leaf,
    });
    return;
  }

  Object.defineProperty(scrollContainer, "__reactFiber$test123", {
    configurable: true,
    value: committed.leaf,
  });
}

function attachQueuedSteerFiber(button: Element, messageId = "queued-1"): void {
  const chain = buildFiberChain([{ messageId, onSendNowMessage: () => {} }, {}]);
  chain.root.stateNode = { current: chain.root };
  Object.defineProperty(button, "__reactFiber$steer", {
    configurable: true,
    value: chain.leaf,
  });
}

interface ThreadFixture {
  layoutRoot: HTMLDivElement;
  scrollContainer: HTMLDivElement;
  transcriptContent: HTMLDivElement;
  footer: HTMLDivElement;
  scrollToBottomButton: HTMLButtonElement;
  composer: HTMLDivElement;
  portal: HTMLDivElement;
  editor: HTMLDivElement;
  sendButton: HTMLButtonElement;
  appendTurn: (
    turnKey: string,
    rect: { top: number; height: number },
    options?: {
      includeBubble?: boolean;
      bubbleTopOffset?: number;
      bubbleHeight?: number;
      includeAttachment?: boolean;
      text?: string;
    },
  ) => { turn: HTMLDivElement; bubble: HTMLDivElement | null };
  appendBubbleToTurn: (
    turn: Element,
    rect: { top: number; height: number },
    text?: string,
  ) => HTMLDivElement;
  mountQueuedSteerButton: (options?: {
    disabled?: boolean;
    withFiber?: boolean;
  }) => HTMLButtonElement;
  setScrollToBottomVisible: (visible: boolean) => void;
  setFooterHeight: (height: number) => void;
}

function mountThreadFixture(
  options: {
    presentation?: "default" | "compact";
    conversationId?: string | null;
    scrollTop?: number;
    scrollHeight?: number;
    clientHeight?: number;
    footerHeight?: number;
    includeScrollToBottomButton?: boolean;
  } = {},
): ThreadFixture {
  const presentation = options.presentation ?? "default";
  const clientHeight = options.clientHeight ?? 800;
  const scrollHeight = options.scrollHeight ?? 2000;
  const scrollTop = options.scrollTop ?? scrollHeight - clientHeight;
  const footerHeight = options.footerHeight ?? 140;

  const layoutRoot = document.createElement("div");
  layoutRoot.className = "group/thread-scroll-layout";
  layoutRoot.setAttribute("data-request-input-activity-root", "true");

  const scrollContainer = document.createElement("div");
  scrollContainer.className = "thread-scroll-container";
  setScrollMetrics(scrollContainer, { scrollTop, scrollHeight, clientHeight });
  scrollContainer.style.setProperty("--thread-scroll-padding-bottom", `${footerHeight + 16}px`);
  setRect(scrollContainer, 0, clientHeight);

  const scrollColumn = document.createElement("div");
  const transcriptContent = document.createElement("div");
  transcriptContent.setAttribute("data-thread-user-message-navigation-content", "true");
  scrollColumn.append(transcriptContent);
  scrollContainer.append(scrollColumn);

  const footerOuter = document.createElement("div");
  const footer = document.createElement("div");
  footer.setAttribute("data-thread-scroll-footer", "true");
  setRect(
    footer,
    presentation === "compact" ? clientHeight : clientHeight - footerHeight,
    footerHeight,
  );

  const scrollToBottomWrap = document.createElement("div");
  scrollToBottomWrap.className = "relative h-0";
  const scrollToBottomButton = document.createElement("button");
  scrollToBottomButton.type = "button";
  scrollToBottomButton.className = "group/scroll-to-bottom pointer-events-none opacity-0";
  scrollToBottomButton.setAttribute("aria-hidden", "true");
  scrollToBottomButton.tabIndex = -1;
  if (options.includeScrollToBottomButton !== false) {
    scrollToBottomWrap.append(scrollToBottomButton);
  }

  const composer = document.createElement("div");
  composer.setAttribute("data-codex-composer-root", "true");
  const portal = document.createElement("div");
  portal.setAttribute("data-above-composer-portal", "true");
  if (options.conversationId !== null) {
    portal.setAttribute(
      "data-above-composer-conversation-id",
      options.conversationId ?? "thread-1",
    );
  }
  const editor = document.createElement("div");
  editor.setAttribute("contenteditable", "true");
  editor.setAttribute("role", "textbox");
  editor.textContent = "follow up";
  const sendButton = document.createElement("button");
  sendButton.type = "submit";
  sendButton.setAttribute("aria-label", "Send");
  composer.append(portal, editor, sendButton);

  footer.append(scrollToBottomWrap, composer);
  footerOuter.append(footer);

  if (presentation === "compact") {
    layoutRoot.append(scrollContainer, footerOuter);
  } else {
    scrollContainer.append(footerOuter);
    layoutRoot.append(scrollContainer);
  }
  document.body.append(layoutRoot);

  const appendTurn = (
    turnKey: string,
    rect: { top: number; height: number },
    turnOptions: {
      includeBubble?: boolean;
      bubbleTopOffset?: number;
      bubbleHeight?: number;
      includeAttachment?: boolean;
      text?: string;
    } = {},
  ) => {
    const turn = document.createElement("div");
    turn.setAttribute("data-turn-key", turnKey);
    setRect(turn, rect.top, rect.height);
    let bubble: HTMLDivElement | null = null;
    if (turnOptions.includeBubble !== false) {
      bubble = document.createElement("div");
      bubble.setAttribute("data-user-message-bubble", "true");
      bubble.textContent = turnOptions.text ?? turnKey;
      setRect(
        bubble,
        rect.top + (turnOptions.bubbleTopOffset ?? 0),
        turnOptions.bubbleHeight ?? Math.min(rect.height, 64),
      );
      turn.append(bubble);
    }
    if (turnOptions.includeAttachment) {
      const attachment = document.createElement("img");
      attachment.setAttribute("alt", "User attachment");
      setRect(attachment, rect.top + (turnOptions.bubbleTopOffset ?? 0), 80);
      turn.append(attachment);
    }
    transcriptContent.append(turn);
    return { turn, bubble };
  };

  const appendBubbleToTurn = (
    turn: Element,
    rect: { top: number; height: number },
    text = "steering message",
  ): HTMLDivElement => {
    const bubble = document.createElement("div");
    bubble.setAttribute("data-user-message-bubble", "true");
    bubble.textContent = text;
    setRect(bubble, rect.top, rect.height);
    turn.append(bubble);
    return bubble;
  };

  const mountQueuedSteerButton = (
    buttonOptions: { disabled?: boolean; withFiber?: boolean } = {},
  ): HTMLButtonElement => {
    const row = document.createElement("div");
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("data-markdown-copy", "exclude");
    button.setAttribute("aria-label", "Steer");
    button.textContent = "Steer";
    if (buttonOptions.disabled) button.disabled = true;
    if (buttonOptions.withFiber !== false) attachQueuedSteerFiber(button);
    row.append(button);
    footer.prepend(row);
    return button;
  };

  const setScrollToBottomVisible = (visible: boolean): void => {
    scrollToBottomButton.className = visible
      ? "group/scroll-to-bottom opacity-100"
      : "group/scroll-to-bottom pointer-events-none opacity-0";
    scrollToBottomButton.setAttribute("aria-hidden", visible ? "false" : "true");
    scrollToBottomButton.tabIndex = visible ? 0 : -1;
  };

  const setFooterHeight = (height: number): void => {
    scrollContainer.style.setProperty("--thread-scroll-padding-bottom", `${height + 16}px`);
    setRect(footer, presentation === "compact" ? clientHeight : clientHeight - height, height);
  };

  // Seed one initial historical turn above the composer.
  appendTurn("history-content:turn-1", { top: 200, height: 420 }, { text: "turn 1" });

  return {
    layoutRoot,
    scrollContainer,
    transcriptContent,
    footer,
    scrollToBottomButton,
    composer,
    portal,
    editor,
    sendButton,
    appendTurn,
    appendBubbleToTurn,
    mountQueuedSteerButton,
    setScrollToBottomVisible,
    setFooterHeight,
  };
}

/** Flush jsdom MutationObserver microtasks and one coalesced rAF tick. */
async function flushMutationFrame(): Promise<void> {
  await Promise.resolve();
  vi.advanceTimersByTime(16);
}

describe("renderer-submit-scroll-recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = "";
    window.history.replaceState(null, "", "/threads/thread-1");
  });

  afterEach(() => {
    window.__codexhostRendererBindingProbeV1?.dispose();
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("recovers via committed responseSpacer.scrollToBottom across pending-user-message -> history-content key migration (even when pending row was initially visible)", async () => {
    const fixture = mountThreadFixture({ scrollTop: 1190, scrollHeight: 2000, clientHeight: 800 });
    const spacerScrollToBottom = vi.fn();
    const staleSpacerScrollToBottom = vi.fn();
    const controllerScrollToBottom = vi.fn();

    // Verify dual-tree committed Fiber selection: stale alternate controller must be ignored.
    attachScrollControllerFiber(
      fixture.scrollContainer,
      {
        getScrollElement: () => fixture.scrollContainer,
        getLastScrollDistanceFromBottomPx: () => 10,
        getResponseSpacer: () => ({ getHeightPx: () => 0, scrollToBottom: spacerScrollToBottom }),
        scrollToBottom: controllerScrollToBottom,
      },
      {
        staleController: {
          getScrollElement: () => fixture.scrollContainer,
          getLastScrollDistanceFromBottomPx: () => 10,
          getResponseSpacer: () => ({
            getHeightPx: () => 0,
            scrollToBottom: staleSpacerScrollToBottom,
          }),
          scrollToBottom: vi.fn(),
        },
      },
    );

    expect(inspectRendererSubmitScrollContract(document)).toEqual({
      scrollContainerCount: 1,
      verifiedControllerCount: 1,
      footerCount: 1,
    });

    const recovery = installRendererSubmitScrollRecovery(window, { settleDelayMs: 120 });

    // Scenario A: fast swap (70ms) leaves history-content clipped behind composer (visibleBottom = 660).
    recovery.notifySubmission(fixture.composer, "enter");
    const pending1 = fixture.appendTurn("pending-user-message:client-1", { top: 690, height: 60 });
    await flushMutationFrame();

    vi.advanceTimersByTime(70);
    pending1.turn.remove();
    fixture.appendTurn("history-content:turn-2", { top: 690, height: 90 });
    await flushMutationFrame();

    vi.advanceTimersByTime(100);
    expect(spacerScrollToBottom).not.toHaveBeenCalled();

    vi.advanceTimersByTime(25);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(1);
    expect(spacerScrollToBottom).toHaveBeenCalledWith({ source: "jump" });
    expect(staleSpacerScrollToBottom).not.toHaveBeenCalled();
    expect(controllerScrollToBottom).not.toHaveBeenCalled();

    // Scenario B: provisional pending row is initially visible at 120ms, then replacement
    // history-content lands clipped below a taller footer at 180ms.
    recovery.notifySubmission(fixture.composer, "enter");
    const pending2 = fixture.appendTurn("pending-user-message:client-2", { top: 580, height: 60 });
    await flushMutationFrame();
    vi.advanceTimersByTime(130);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(1);

    fixture.setFooterHeight(220); // visibleBottom shrinks from 660 to 580
    pending2.turn.remove();
    fixture.appendTurn("history-content:turn-3", { top: 600, height: 90 });
    await flushMutationFrame();
    vi.advanceTimersByTime(125);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(2);

    // Scenario C: tall Composer collapse clamps scrollTop downward (1390 -> 1280) with
    // no user input before the replacement turn lands clipped below the shrunk footer.
    setScrollMetrics(fixture.scrollContainer, {
      scrollTop: 1390,
      scrollHeight: 2190,
      clientHeight: 800,
    });
    fixture.setFooterHeight(250);
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.setFooterHeight(140);
    setScrollMetrics(fixture.scrollContainer, {
      scrollTop: 1280,
      scrollHeight: 2080,
      clientHeight: 800,
    });
    fixture.appendTurn("history-content:turn-after-collapse", { top: 690, height: 80 });
    await flushMutationFrame();
    vi.advanceTimersByTime(125);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(3);

    recovery.dispose();
  });

  it("does not starve the settle timer when streaming tokens continuously mutate the newly submitted turn", async () => {
    const fixture = mountThreadFixture({ scrollTop: 1200, scrollHeight: 2000, clientHeight: 800 });
    const spacerScrollToBottom = vi.fn();
    attachScrollControllerFiber(fixture.scrollContainer, {
      getScrollElement: () => fixture.scrollContainer,
      getResponseSpacer: () => ({ getHeightPx: () => 0, scrollToBottom: spacerScrollToBottom }),
      scrollToBottom: vi.fn(),
    });

    const recovery = installRendererSubmitScrollRecovery(window, { settleDelayMs: 120 });
    recovery.notifySubmission(fixture.composer, "enter");

    const { turn } = fixture.appendTurn("history-content:turn-2", { top: 700, height: 120 });
    await flushMutationFrame();

    for (let step = 0; step < 3; step += 1) {
      vi.advanceTimersByTime(30);
      const chunk = document.createElement("p");
      chunk.textContent = `delta ${step}`;
      turn.append(chunk);
      await flushMutationFrame();
    }

    vi.advanceTimersByTime(40);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(1);

    recovery.dispose();
  });

  it("recovers for steering bubbles (including after previous bubble remount), attachment-only turns, and queued Steer clicks", async () => {
    const fixture = mountThreadFixture({ scrollTop: 1188, scrollHeight: 2000, clientHeight: 800 });
    const spacerScrollToBottom = vi.fn();
    attachScrollControllerFiber(fixture.scrollContainer, {
      getScrollElement: () => fixture.scrollContainer,
      getResponseSpacer: () => ({ getHeightPx: () => 0, scrollToBottom: spacerScrollToBottom }),
      scrollToBottom: vi.fn(),
    });

    const recovery = installRendererSubmitScrollRecovery(window, { settleDelayMs: 100 });
    const existingTurn = fixture.transcriptContent.querySelector(
      '[data-turn-key="history-content:turn-1"]',
    )!;

    // 1. Direct steering bubble inside tall existing turn.
    recovery.notifySubmission(fixture.composer, "enter");
    const steerBubble = fixture.appendBubbleToTurn(
      existingTurn,
      { top: 690, height: 56 },
      "steer 1",
    );
    await flushMutationFrame();
    vi.advanceTimersByTime(105);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(1);

    // 2. Queued Steer button click inside footer (bypasses Composer Send button),
    // with the prior bubble remounted (exercises the bubble-count fallback).
    const steerButton = fixture.mountQueuedSteerButton();
    steerButton.click();
    steerBubble.remove();
    fixture.appendBubbleToTurn(existingTurn, { top: 520, height: 56 }, "steer 1 remounted");
    fixture.appendBubbleToTurn(existingTurn, { top: 700, height: 56 }, "steer 2 from queue");
    await flushMutationFrame();
    vi.advanceTimersByTime(105);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(2);

    // 3. Image-only steering attachment appended directly inside the active Turn (no text bubble).
    recovery.notifySubmission(fixture.composer, "enter");
    const steerAttachment = document.createElement("img");
    steerAttachment.setAttribute("alt", "User attachment");
    setRect(steerAttachment, 700, 80);
    existingTurn.append(steerAttachment);
    await flushMutationFrame();
    vi.advanceTimersByTime(105);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(3);

    // 4. Attachment-only new Turn submission (no text bubble, only User attachment image).
    recovery.notifySubmission(fixture.composer, "click");
    fixture.appendTurn(
      "history-content:turn-attachment",
      { top: 700, height: 90 },
      { includeBubble: false, includeAttachment: true },
    );
    await flushMutationFrame();
    vi.advanceTimersByTime(105);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(4);

    recovery.dispose();
  });

  it("ignores assistant-only turns, multiline Enter newlines, disabled-send Enter, and already-revealed or tall prompts with header offset", async () => {
    const fixture = mountThreadFixture({ scrollTop: 1200, scrollHeight: 2000, clientHeight: 800 });
    const spacerScrollToBottom = vi.fn();
    attachScrollControllerFiber(fixture.scrollContainer, {
      getScrollElement: () => fixture.scrollContainer,
      getResponseSpacer: () => ({ getHeightPx: () => 0, scrollToBottom: spacerScrollToBottom }),
      scrollToBottom: vi.fn(),
    });

    const recovery = installRendererSubmitScrollRecovery(window, { settleDelayMs: 100 });

    // 1. Normal revealed bubble fully above visibleBottom (660).
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.appendTurn("history-content:turn-revealed", { top: 560, height: 60 });
    await flushMutationFrame();
    vi.advanceTimersByTime(120);
    expect(spacerScrollToBottom).not.toHaveBeenCalled();

    // 2. Tall prompt pinned by Desktop with a realistic 32px turn header/timestamp above the bubble.
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.appendTurn(
      "history-content:turn-tall-pinned",
      { top: 0, height: 940 },
      { bubbleTopOffset: 32, bubbleHeight: 900 },
    );
    await flushMutationFrame();
    vi.advanceTimersByTime(120);
    expect(spacerScrollToBottom).not.toHaveBeenCalled();

    // 3. Assistant-only autonomous turn (no user bubble, no user attachment, not pending-user-message).
    recovery.notifySubmission(fixture.composer, "enter");
    const { turn: assistantOnly } = fixture.appendTurn(
      "history-content:autonomous-assistant",
      { top: 700, height: 120 },
      { includeBubble: false },
    );
    const assistantMsg = document.createElement("div");
    assistantMsg.setAttribute("data-markdown-text-style", "assistant-message");
    assistantMsg.textContent = "Autonomous update";
    assistantOnly.append(assistantMsg);
    await flushMutationFrame();
    vi.advanceTimersByTime(120);
    expect(spacerScrollToBottom).not.toHaveBeenCalled();

    // 4. Plain Enter inserting a newline in multiline mode cancels the watch.
    fixture.editor.textContent = "line 1";
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.editor.textContent = "line 1\n";
    fixture.appendTurn("history-content:remote-user-turn", { top: 700, height: 60 });
    await flushMutationFrame();
    vi.advanceTimersByTime(120);
    expect(spacerScrollToBottom).not.toHaveBeenCalled();

    // 5. Enter when Send button is disabled (empty composer) does not arm.
    fixture.sendButton.disabled = true;
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.appendTurn("history-content:turn-while-disabled", { top: 700, height: 60 });
    await flushMutationFrame();
    vi.advanceTimersByTime(120);
    expect(spacerScrollToBottom).not.toHaveBeenCalled();
    fixture.sendButton.disabled = false;

    recovery.dispose();
  });

  it("does not arm when submitted far above the bottom, but accounts for response spacer height", async () => {
    const fixture = mountThreadFixture({ scrollTop: 700, scrollHeight: 2000, clientHeight: 800 });
    const spacerScrollToBottom = vi.fn();
    let spacerHeight = 0;
    attachScrollControllerFiber(fixture.scrollContainer, {
      getScrollElement: () => fixture.scrollContainer,
      getLastScrollDistanceFromBottomPx: () => 500,
      getResponseSpacer: () => ({
        getHeightPx: () => spacerHeight,
        scrollToBottom: spacerScrollToBottom,
      }),
      scrollToBottom: vi.fn(),
    });

    const recovery = installRendererSubmitScrollRecovery(window, { settleDelayMs: 100 });

    // 500px above bottom with 0px spacer -> exceeds 300px threshold -> must not arm.
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.appendTurn("history-content:turn-2", { top: 720, height: 60 });
    await flushMutationFrame();
    vi.advanceTimersByTime(200);
    expect(spacerScrollToBottom).not.toHaveBeenCalled();

    // 500px raw distance with 480px response spacer -> 20px effective distance -> must recover.
    spacerHeight = 480;
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.appendTurn("history-content:turn-3", { top: 720, height: 60 });
    await flushMutationFrame();
    vi.advanceTimersByTime(110);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(1);

    recovery.dispose();
  });

  it("cancels on manual scroll intent or upward scroll over sticky footer, while ignoring non-scroll composer interactions", async () => {
    const fixture = mountThreadFixture({ scrollTop: 1200, scrollHeight: 2000, clientHeight: 800 });
    const spacerScrollToBottom = vi.fn();
    attachScrollControllerFiber(fixture.scrollContainer, {
      getScrollElement: () => fixture.scrollContainer,
      getResponseSpacer: () => ({ getHeightPx: () => 0, scrollToBottom: spacerScrollToBottom }),
      scrollToBottom: vi.fn(),
    });

    const recovery = installRendererSubmitScrollRecovery(window, { settleDelayMs: 100 });

    // 1. Wheel over transcript cancels recovery.
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.appendTurn("history-content:turn-2", { top: 700, height: 60 });
    await flushMutationFrame();
    fixture.transcriptContent.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -40, bubbles: true }),
    );
    vi.advanceTimersByTime(200);
    expect(spacerScrollToBottom).not.toHaveBeenCalled();

    // 2. Scrollbar pointerdown directly on scrollContainer cancels recovery.
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.appendTurn("history-content:turn-3", { top: 700, height: 60 });
    await flushMutationFrame();
    fixture.scrollContainer.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    vi.advanceTimersByTime(200);
    expect(spacerScrollToBottom).not.toHaveBeenCalled();

    // 3. PageUp on transcript cancels recovery.
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.appendTurn("history-content:turn-4", { top: 700, height: 60 });
    await flushMutationFrame();
    fixture.scrollContainer.dispatchEvent(
      new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }),
    );
    vi.advanceTimersByTime(200);
    expect(spacerScrollToBottom).not.toHaveBeenCalled();

    // 4. Upward wheel over the sticky footer (empty editor cannot scroll up) cancels recovery.
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.appendTurn("history-content:turn-5", { top: 700, height: 60 });
    await flushMutationFrame();
    fixture.footer.dispatchEvent(new WheelEvent("wheel", { deltaY: -80, bubbles: true }));
    vi.advanceTimersByTime(120);
    expect(spacerScrollToBottom).not.toHaveBeenCalled();

    // 5. Upward wheel inside a scrolled composer editor (scrollTop > 0) does NOT cancel recovery.
    setScrollMetrics(fixture.editor, { scrollTop: 40, scrollHeight: 200, clientHeight: 100 });
    fixture.editor.style.overflowY = "auto";
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.appendTurn("history-content:turn-6", { top: 700, height: 60 });
    await flushMutationFrame();
    fixture.editor.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true }));
    fixture.editor.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    fixture.editor.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    vi.advanceTimersByTime(110);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(1);

    recovery.dispose();
  });

  it("defers while Desktop is actively scrolling downward and cancels if Desktop finishes revealing the turn", async () => {
    const fixture = mountThreadFixture({ scrollTop: 1100, scrollHeight: 2000, clientHeight: 800 });
    const spacerScrollToBottom = vi.fn();
    attachScrollControllerFiber(fixture.scrollContainer, {
      getScrollElement: () => fixture.scrollContainer,
      getResponseSpacer: () => ({ getHeightPx: () => 0, scrollToBottom: spacerScrollToBottom }),
      scrollToBottom: vi.fn(),
    });

    const recovery = installRendererSubmitScrollRecovery(window, { settleDelayMs: 100 });
    recovery.notifySubmission(fixture.composer, "enter");

    const { bubble } = fixture.appendTurn("history-content:turn-2", { top: 720, height: 60 });
    await flushMutationFrame();

    fixture.scrollContainer.scrollTop = 1180;
    vi.advanceTimersByTime(100);
    expect(spacerScrollToBottom).not.toHaveBeenCalled();

    fixture.scrollContainer.scrollTop = 1260;
    if (bubble) setRect(bubble, 580, 60);
    vi.advanceTimersByTime(100);
    expect(spacerScrollToBottom).not.toHaveBeenCalled();

    recovery.dispose();
  });

  it("uses controller.scrollToBottom when spacer is null, clicks visible ScrollToBottomButton as fallback, and fails closed without verified bindings", async () => {
    // 1. Compact layout with controller returning null responseSpacer.
    const compact = mountThreadFixture({
      presentation: "compact",
      scrollTop: 1200,
      scrollHeight: 2000,
      clientHeight: 800,
    });
    expect(findScrollContainerForComposer(compact.composer)).toBe(compact.scrollContainer);
    const controllerScrollToBottom = vi.fn();
    attachScrollControllerFiber(compact.scrollContainer, {
      getScrollElement: () => compact.scrollContainer,
      getResponseSpacer: () => null,
      scrollToBottom: controllerScrollToBottom,
    });
    expect(findNativeThreadScrollController(compact.scrollContainer)).not.toBeNull();

    const recovery1 = installRendererSubmitScrollRecovery(window, { settleDelayMs: 80 });
    recovery1.notifySubmission(compact.composer, "enter");
    compact.appendTurn("history-content:turn-2", { top: 820, height: 60 });
    await flushMutationFrame();
    vi.advanceTimersByTime(90);
    expect(controllerScrollToBottom).toHaveBeenCalledWith({ source: "jump" });
    recovery1.dispose();

    // 2. No React fiber controller, visible ScrollToBottomButton is clicked.
    document.body.innerHTML = "";
    const withButton = mountThreadFixture({
      scrollTop: 1200,
      scrollHeight: 2000,
      clientHeight: 800,
    });
    withButton.setScrollToBottomVisible(true);
    const onButtonClick = vi.fn();
    withButton.scrollToBottomButton.addEventListener("click", onButtonClick);
    const scrollToSpy = vi.fn();
    withButton.scrollContainer.scrollTo = scrollToSpy;

    const recovery2 = installRendererSubmitScrollRecovery(window, { settleDelayMs: 80 });
    recovery2.notifySubmission(withButton.composer, "enter");
    withButton.appendTurn("history-content:turn-2", { top: 700, height: 60 });
    await flushMutationFrame();
    vi.advanceTimersByTime(90);
    expect(onButtonClick).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).not.toHaveBeenCalled();
    recovery2.dispose();

    // 3. No fiber controller and hidden/absent ScrollToBottomButton -> fails closed (no raw scrollTo).
    document.body.innerHTML = "";
    const unverified = mountThreadFixture({
      scrollTop: 1200,
      scrollHeight: 2000,
      clientHeight: 800,
      includeScrollToBottomButton: false,
    });
    const rawScrollTo = vi.fn();
    unverified.scrollContainer.scrollTo = rawScrollTo;

    const recovery3 = installRendererSubmitScrollRecovery(window, { settleDelayMs: 80 });
    recovery3.notifySubmission(unverified.composer, "enter");
    unverified.appendTurn("history-content:turn-2", { top: 700, height: 60 });
    await flushMutationFrame();
    vi.advanceTimersByTime(200);
    expect(rawScrollTo).not.toHaveBeenCalled();
    expect(unverified.scrollContainer.scrollTop).toBe(1200);
    recovery3.dispose();
  });

  it("handles duplicate triggers, queued footer items, composer replacement, URL navigation, container removal, deadline expiry, and dispose", async () => {
    const fixture = mountThreadFixture({ scrollTop: 1200, scrollHeight: 2000, clientHeight: 800 });
    const spacerScrollToBottom = vi.fn();
    attachScrollControllerFiber(fixture.scrollContainer, {
      getScrollElement: () => fixture.scrollContainer,
      getResponseSpacer: () => ({ getHeightPx: () => 0, scrollToBottom: spacerScrollToBottom }),
      scrollToBottom: vi.fn(),
    });

    const recovery = installRendererSubmitScrollRecovery(window, {
      settleDelayMs: 100,
      maxWatchMs: 400,
    });

    // 1. Queued message inside footer must not trigger recovery.
    recovery.notifySubmission(fixture.composer, "enter");
    const queued = document.createElement("div");
    queued.setAttribute("data-user-message-bubble", "true");
    setRect(queued, 700, 40);
    fixture.footer.prepend(queued);
    await flushMutationFrame();
    vi.advanceTimersByTime(200);
    expect(spacerScrollToBottom).not.toHaveBeenCalled();
    queued.remove();

    // 2. Watch expires cleanly after maxWatchMs deadline when no turn arrives.
    vi.advanceTimersByTime(250);
    fixture.appendTurn("history-content:late-after-deadline", { top: 700, height: 60 });
    await flushMutationFrame();
    vi.advanceTimersByTime(150);
    expect(spacerScrollToBottom).not.toHaveBeenCalled();

    // 3. Duplicate click + submit within 10ms preserves the pre-submit snapshot.
    recovery.notifySubmission(fixture.composer, "click");
    vi.advanceTimersByTime(10);
    recovery.notifySubmission(fixture.composer, "submit");
    fixture.appendTurn("history-content:turn-2", { top: 700, height: 60 });
    await flushMutationFrame();
    vi.advanceTimersByTime(110);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(1);

    // 4. Replacing the composer with a different conversation inside the reused scroller cancels.
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.appendTurn("history-content:turn-3", { top: 700, height: 60 });
    await flushMutationFrame();
    const otherComposer = document.createElement("div");
    otherComposer.setAttribute("data-codex-composer-root", "true");
    const otherPortal = document.createElement("div");
    otherPortal.setAttribute("data-above-composer-portal", "true");
    otherPortal.setAttribute("data-above-composer-conversation-id", "thread-2");
    otherComposer.append(otherPortal);
    fixture.composer.replaceWith(otherComposer);
    vi.advanceTimersByTime(120);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(1);
    otherComposer.replaceWith(fixture.composer);

    // 5. URL navigation away from the conversation cancels.
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.appendTurn("history-content:turn-4", { top: 700, height: 60 });
    await flushMutationFrame();
    window.history.replaceState(null, "", "/threads/thread-other");
    vi.advanceTimersByTime(120);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(1);
    window.history.replaceState(null, "", "/threads/thread-1");

    // 6. Scroll container removal cancels without throwing.
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.appendTurn("history-content:turn-5", { top: 700, height: 60 });
    await flushMutationFrame();
    fixture.layoutRoot.remove();
    vi.advanceTimersByTime(120);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(1);

    // 7. dispose() cancels pending watches and removes listeners.
    document.body.append(fixture.layoutRoot);
    recovery.notifySubmission(fixture.composer, "enter");
    fixture.appendTurn("history-content:turn-6", { top: 700, height: 60 });
    await flushMutationFrame();
    recovery.dispose();
    vi.advanceTimersByTime(200);
    expect(spacerScrollToBottom).toHaveBeenCalledTimes(1);
  });

  it("integrates with installRendererBindingProbe on Enter submission in a mounted conversation composer", async () => {
    const previousResizeObserver = globalThis.ResizeObserver;
    class StubResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    if (typeof globalThis.ResizeObserver !== "function") {
      globalThis.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
    }
    try {
      const fixture = mountThreadFixture({
        scrollTop: 1190,
        scrollHeight: 2000,
        clientHeight: 800,
      });
      const spacerScrollToBottom = vi.fn();
      attachScrollControllerFiber(fixture.scrollContainer, {
        getScrollElement: () => fixture.scrollContainer,
        getLastScrollDistanceFromBottomPx: () => 10,
        getResponseSpacer: () => ({ getHeightPx: () => 0, scrollToBottom: spacerScrollToBottom }),
        scrollToBottom: vi.fn(),
      });

      const probe = installRendererBindingProbe({ enabledAgents: ["codex"] });
      const modelControl = {
        currentHostId: () => "local",
        forHost: () => modelControl,
        inspectThread: vi.fn(async () => ({ owner: "codex" as const, locked: true as const })),
        listPlugins: vi.fn(async () => ({ plugins: [] })),
        inspectAvailability: vi.fn(async () => ({})),
        listCodexAccounts: vi.fn(async () => ({
          version: 2 as const,
          currentAccountId: null,
          phase: "ready" as const,
          accounts: [],
        })),
      };
      probe.setAdapter(
        { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        undefined,
        () => true,
        modelControl as unknown as Parameters<typeof probe.setAdapter>[3],
      );
      await vi.advanceTimersByTimeAsync(0);

      fixture.editor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      fixture.appendTurn("history-content:turn-2", { top: 700, height: 60 });
      await flushMutationFrame();

      vi.advanceTimersByTime(150);
      expect(spacerScrollToBottom).toHaveBeenCalledTimes(1);
      expect(spacerScrollToBottom).toHaveBeenCalledWith({ source: "jump" });

      // Plain Shift+Enter is a newline and must not arm recovery.
      fixture.editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      fixture.appendTurn("history-content:turn-shift-enter", { top: 700, height: 60 });
      await flushMutationFrame();
      vi.advanceTimersByTime(150);
      expect(spacerScrollToBottom).toHaveBeenCalledTimes(1);

      // Alternate keyboard steering (Cmd+Shift+Enter / Ctrl+Shift+Enter) must arm and recover.
      fixture.editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          metaKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      fixture.appendTurn("history-content:turn-cmd-shift-enter", { top: 700, height: 60 });
      await flushMutationFrame();
      vi.advanceTimersByTime(150);
      expect(spacerScrollToBottom).toHaveBeenCalledTimes(2);

      fixture.editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      fixture.appendTurn("history-content:turn-ctrl-shift-enter", { top: 700, height: 60 });
      await flushMutationFrame();
      vi.advanceTimersByTime(150);
      expect(spacerScrollToBottom).toHaveBeenCalledTimes(3);

      probe.dispose();
    } finally {
      globalThis.ResizeObserver = previousResizeObserver;
    }
  });
});
