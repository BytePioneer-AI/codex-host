// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";

import { REASONING_TRANSCRIPT_COMMAND } from "@codexhost/shared-contracts";

import {
  REASONING_LIVE_OUTPUT_SELECTOR,
  installReasoningTranscriptLiveOutput,
} from "../src/renderer-reasoning-live-output.js";
import type { RendererMessageTarget } from "../src/renderer-manual-compaction.js";
import {
  TRANSCRIPT_ITEM_IDS_ATTRIBUTE,
  installReasoningTranscriptSoftWrap,
  setReasoningTranscriptSoftWrap,
} from "../src/renderer-transcript-dom.js";

type Listener = (event: { data?: unknown; source?: unknown }) => void;

class FakeMessageWindow implements RendererMessageTarget {
  readonly #listeners = new Set<Listener>();

  addEventListener(_type: "message", listener: Listener): void {
    this.#listeners.add(listener);
  }

  removeEventListener(_type: "message", listener: Listener): void {
    this.#listeners.delete(listener);
  }

  get listenerCount(): number {
    return this.#listeners.size;
  }

  notify(
    method: string,
    params: Record<string, unknown>,
    options: { hostId?: string; source?: unknown } = {},
  ): void {
    const source = "source" in options ? options.source : this;
    const data: Record<string, unknown> = {
      type: "mcp-notification",
      method,
      params,
      ...(options.hostId !== undefined ? { hostId: options.hostId } : {}),
    };
    for (const listener of [...this.#listeners]) listener({ data, source });
  }
}

interface ExecCardFixtureOptions {
  command?: string;
  nativeOutput?: string;
  loadingPlaceholder?: boolean;
  fiber?: {
    hostId?: string;
    conversationId?: string;
    callId: string;
    commandExecutionItemId?: string;
    cmd?: string[];
    executionStatus?: string;
    nestedInActivityGroup?: boolean;
  };
  parent?: Element;
  simplifiedDom?: boolean;
}

/**
 * Mirrors the exact Codex Desktop 26.1123 `[data-testid="exec-shell-body"]` DOM
 * (`407859.*.js` component `v`) with visible `"Shell"` and `"$ <cmd>"` headers
 * plus the `.whitespace-pre > .w-max > <code>` output pane.
 */
function mountDesktop26ExecCard(
  ownerDocument: Document,
  options: ExecCardFixtureOptions = {},
): { body: HTMLDivElement; code: HTMLElement | null; wMax: HTMLDivElement | null } {
  const command = options.command ?? REASONING_TRANSCRIPT_COMMAND;
  const body = ownerDocument.createElement("div");
  body.setAttribute("data-testid", "exec-shell-body");

  let code: HTMLElement | null = null;
  let wMax: HTMLDivElement | null = null;

  if (options.simplifiedDom) {
    const cmdLine = ownerDocument.createElement("div");
    cmdLine.setAttribute("aria-label", `$ ${command}`);
    cmdLine.textContent = `$ ${command}`;
    body.append(cmdLine);
    if (options.nativeOutput) {
      const out = ownerDocument.createElement("div");
      out.textContent = options.nativeOutput;
      body.append(out);
    }
  } else {
    const card = ownerDocument.createElement("div");
    card.className = "group flex flex-col overflow-hidden rounded-lg border border-strong";
    const inner = ownerDocument.createElement("div");
    inner.className = "flex flex-col overflow-clip rounded-none border-none";

    const shellHeader = ownerDocument.createElement("div");
    shellHeader.className = "flex items-center justify-between gap-2 px-2 py-1";
    const shellLabel = ownerDocument.createElement("span");
    shellLabel.textContent = "Shell";
    shellHeader.append(shellLabel);

    const contentWrap = ownerDocument.createElement("div");
    contentWrap.className = "relative overflow-hidden";
    const rel = ownerDocument.createElement("div");
    rel.className = "relative";

    const cmdWrap = ownerDocument.createElement("div");
    cmdWrap.className = "px-2 pt-2";
    const cmdGroup = ownerDocument.createElement("div");
    cmdGroup.className = "group/command relative pe-6";
    const cmdBtn = ownerDocument.createElement("div");
    cmdBtn.setAttribute("aria-label", `$ ${command}`);
    cmdBtn.setAttribute("role", "button");
    const promptSpan = ownerDocument.createElement("span");
    promptSpan.textContent = "$";
    const cmdSpan = ownerDocument.createElement("code");
    cmdSpan.className = "contents";
    cmdSpan.textContent = command;
    cmdBtn.append(promptSpan, cmdSpan);
    const copyCmd = ownerDocument.createElement("button");
    copyCmd.textContent = "Copy command";
    cmdGroup.append(cmdBtn, copyCmd);
    cmdWrap.append(cmdGroup);

    const outGroup = ownerDocument.createElement("div");
    outGroup.className = "group/output relative min-h-[1.25rem] pe-0";
    const scroller = ownerDocument.createElement("div");
    scroller.className =
      "vertical-scroll-fade-mask max-h-36 flex flex-col-reverse overflow-x-auto overflow-y-auto whitespace-pre font-code font-medium text-size-chat-sm";
    wMax = ownerDocument.createElement("div");
    wMax.className = "w-max min-w-full p-2";

    if (options.loadingPlaceholder) {
      const status = ownerDocument.createElement("span");
      status.setAttribute("role", "status");
      status.textContent = "Loading output\u2026";
      wMax.append(status);
    } else {
      code = ownerDocument.createElement("code");
      if (options.nativeOutput) {
        const span = ownerDocument.createElement("span");
        span.textContent = options.nativeOutput;
        code.append(span);
      }
      wMax.append(code);
    }

    const copyOut = ownerDocument.createElement("button");
    copyOut.textContent = "Copy output";
    scroller.append(wMax);
    outGroup.append(scroller, copyOut);

    rel.append(cmdWrap, outGroup);
    contentWrap.append(rel);
    inner.append(shellHeader, contentWrap);

    const footer = ownerDocument.createElement("div");
    footer.className = "px-2.5 pt-0.5 pb-1 text-size-chat";
    card.append(inner, footer);
    body.append(card);
  }

  if (options.fiber) {
    const execProps = {
      conversationId: options.fiber.conversationId ?? "thread-1",
      hostId: options.fiber.hostId ?? "local",
      nestedInActivityGroup: options.fiber.nestedInActivityGroup ?? true,
      isTurnInProgress: true,
      item: {
        type: "exec",
        callId: options.fiber.callId,
        ...(options.fiber.commandExecutionItemId
          ? { commandExecutionItemId: options.fiber.commandExecutionItemId }
          : {}),
        cmd: options.fiber.cmd ?? [command],
        executionStatus: options.fiber.executionStatus ?? "inProgress",
        output: null,
        outputKey: undefined,
      },
    };
    const hostFiber = {
      memoizedProps: { "data-testid": "exec-shell-body" },
      return: {
        memoizedProps: {},
        return: {
          memoizedProps: execProps,
          return: null,
        },
      },
    };
    Object.defineProperty(body, "__reactFiber$test", {
      value: hostFiber,
      configurable: true,
    });
  }

  (options.parent ?? ownerDocument.body).append(body);
  return { body, code, wMax };
}

function mountTargetGroup(ownerDocument: Document, itemIds: readonly string[]): HTMLDivElement {
  const group = ownerDocument.createElement("div");
  group.setAttribute(
    TRANSCRIPT_ITEM_IDS_ATTRIBUTE,
    itemIds.map((id) => encodeURIComponent(id)).join(" "),
  );
  ownerDocument.body.append(group);
  return group;
}

const wait = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  document.body.innerHTML = "";
  document.head.innerHTML = "";
  window.localStorage.clear();
});

describe("Reasoning transcript live output (Desktop 26.1123)", () => {
  it("mirrors live thinking deltas into a Desktop 26.1123 liveDisclosure card without target-ids ancestor", async () => {
    const messages = new FakeMessageWindow();
    // Exact Desktop 26.1123 liveDisclosure path: NO data-local-conversation-item-target-ids ancestor,
    // visible "Shell" and "$ thinking" headers, empty <code> inside .whitespace-pre > .w-max,
    // and ExecItem fiber with outputKey: undefined & nestedInActivityGroup: true.
    const { wMax } = mountDesktop26ExecCard(document, {
      fiber: {
        hostId: "local",
        conversationId: "thread-pi",
        callId: "pi-msg-1-reasoning",
        nestedInActivityGroup: true,
      },
    });
    const disposeSoftWrap = installReasoningTranscriptSoftWrap(document);
    setReasoningTranscriptSoftWrap(window, true);
    const dispose = installReasoningTranscriptLiveOutput(messages, document, { flushDelayMs: 5 });

    messages.notify(
      "item/started",
      {
        threadId: "thread-pi",
        turnId: "turn-1",
        item: {
          id: "pi-msg-1-reasoning",
          type: "commandExecution",
          command: REASONING_TRANSCRIPT_COMMAND,
          status: "inProgress",
          aggregatedOutput: null,
        },
      },
      { hostId: "local" },
    );
    messages.notify(
      "item/commandExecution/outputDelta",
      { threadId: "thread-pi", turnId: "turn-1", itemId: "pi-msg-1-reasoning", delta: "Step 1: " },
      { hostId: "local" },
    );
    messages.notify(
      "item/commandExecution/outputDelta",
      {
        threadId: "thread-pi",
        turnId: "turn-1",
        itemId: "pi-msg-1-reasoning",
        delta: "parse schema",
      },
      { hostId: "local" },
    );
    await wait();

    const mirror = wMax?.querySelector<HTMLPreElement>(REASONING_LIVE_OUTPUT_SELECTOR);
    expect(mirror).not.toBeNull();
    expect(mirror?.textContent).toBe("Step 1: parse schema");
    expect(mirror?.style.whiteSpace).toBe("inherit");

    dispose();
    disposeSoftWrap();
  });

  it("flushes accumulated deltas when a collapsed thinking card expands later without needing another delta", async () => {
    const messages = new FakeMessageWindow();
    const dispose = installReasoningTranscriptLiveOutput(messages, document, { flushDelayMs: 5 });

    messages.notify(
      "item/started",
      {
        threadId: "thread-pi",
        turnId: "turn-1",
        item: {
          id: "pi-late-reasoning",
          type: "commandExecution",
          command: REASONING_TRANSCRIPT_COMMAND,
          status: "inProgress",
          aggregatedOutput: null,
        },
      },
      { hostId: "local" },
    );
    messages.notify(
      "item/commandExecution/outputDelta",
      {
        threadId: "thread-pi",
        turnId: "turn-1",
        itemId: "pi-late-reasoning",
        delta: "thinking before expand",
      },
      { hostId: "local" },
    );
    await wait();
    expect(document.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)).toBeNull();

    // User expands the thinking card later (no new deltas arrive).
    const { wMax } = mountDesktop26ExecCard(document, {
      fiber: {
        hostId: "local",
        conversationId: "thread-pi",
        callId: "pi-late-reasoning",
      },
    });
    await wait();

    expect(wMax?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)?.textContent).toBe(
      "thinking before expand",
    );
    dispose();
  });

  it("recovers live deltas after a mid-turn reload when item/started was missed", async () => {
    const messages = new FakeMessageWindow();
    const dispose = installReasoningTranscriptLiveOutput(messages, document, { flushDelayMs: 5 });

    // No item/started arrived in this window; both an ordinary command and the thinking item stream.
    messages.notify(
      "item/commandExecution/outputDelta",
      { threadId: "thread-pi", turnId: "turn-1", itemId: "cmd-ordinary", delta: "ls output" },
      { hostId: "local" },
    );
    messages.notify(
      "item/commandExecution/outputDelta",
      {
        threadId: "thread-pi",
        turnId: "turn-1",
        itemId: "pi-reloaded-reasoning",
        delta: "resumed stream",
      },
      { hostId: "local" },
    );

    const { wMax: thinkingPane } = mountDesktop26ExecCard(document, {
      fiber: {
        hostId: "local",
        conversationId: "thread-pi",
        callId: "pi-reloaded-reasoning",
      },
    });
    const { wMax: ordinaryPane } = mountDesktop26ExecCard(document, {
      command: "ls",
      fiber: {
        hostId: "local",
        conversationId: "thread-pi",
        callId: "cmd-ordinary",
        cmd: ["ls"],
      },
    });
    await wait();

    expect(thinkingPane?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)?.textContent).toBe(
      "resumed stream",
    );
    expect(ordinaryPane?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)).toBeNull();
    dispose();
  });

  it("matches multiple thinking cards and ignores ordinary commands in the same activity group", async () => {
    const messages = new FakeMessageWindow();
    const group = mountTargetGroup(document, ["cmd-1", "reason-1", "reason-2"]);
    const { wMax: lsPane } = mountDesktop26ExecCard(document, {
      parent: group,
      command: "ls -la",
      fiber: { hostId: "local", conversationId: "t1", callId: "cmd-1", cmd: ["ls -la"] },
    });
    const { wMax: firstThinking } = mountDesktop26ExecCard(document, {
      parent: group,
      fiber: { hostId: "local", conversationId: "t1", callId: "reason-1" },
    });
    const { wMax: secondThinking } = mountDesktop26ExecCard(document, {
      parent: group,
      fiber: { hostId: "local", conversationId: "t1", callId: "reason-2" },
    });
    const dispose = installReasoningTranscriptLiveOutput(messages, document, { flushDelayMs: 5 });

    messages.notify(
      "item/started",
      {
        threadId: "t1",
        turnId: "turn-1",
        item: { id: "cmd-1", type: "commandExecution", command: "ls -la", status: "inProgress" },
      },
      { hostId: "local" },
    );
    messages.notify(
      "item/started",
      {
        threadId: "t1",
        turnId: "turn-1",
        item: {
          id: "reason-1",
          type: "commandExecution",
          command: REASONING_TRANSCRIPT_COMMAND,
          status: "inProgress",
        },
      },
      { hostId: "local" },
    );
    messages.notify(
      "item/started",
      {
        threadId: "t1",
        turnId: "turn-1",
        item: {
          id: "reason-2",
          type: "commandExecution",
          command: REASONING_TRANSCRIPT_COMMAND,
          status: "inProgress",
        },
      },
      { hostId: "local" },
    );

    messages.notify(
      "item/commandExecution/outputDelta",
      { threadId: "t1", turnId: "turn-1", itemId: "cmd-1", delta: "README.md\n" },
      { hostId: "local" },
    );
    messages.notify(
      "item/commandExecution/outputDelta",
      { threadId: "t1", turnId: "turn-1", itemId: "reason-1", delta: "first thought" },
      { hostId: "local" },
    );
    messages.notify(
      "item/commandExecution/outputDelta",
      { threadId: "t1", turnId: "turn-1", itemId: "reason-2", delta: "second thought" },
      { hostId: "local" },
    );
    await wait();

    expect(lsPane?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)).toBeNull();
    expect(firstThinking?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)?.textContent).toBe(
      "first thought",
    );
    expect(secondThinking?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)?.textContent).toBe(
      "second thought",
    );
    dispose();
  });

  it("yields immediately when Desktop renders native output without waiting for another notification", async () => {
    const messages = new FakeMessageWindow();
    const { code, wMax } = mountDesktop26ExecCard(document, {
      fiber: { hostId: "local", conversationId: "t1", callId: "reason-handoff" },
    });
    const dispose = installReasoningTranscriptLiveOutput(messages, document, { flushDelayMs: 5 });

    messages.notify(
      "item/started",
      {
        threadId: "t1",
        turnId: "turn-1",
        item: {
          id: "reason-handoff",
          type: "commandExecution",
          command: REASONING_TRANSCRIPT_COMMAND,
          status: "inProgress",
        },
      },
      { hostId: "local" },
    );
    messages.notify(
      "item/commandExecution/outputDelta",
      { threadId: "t1", turnId: "turn-1", itemId: "reason-handoff", delta: "mirrored text" },
      { hostId: "local" },
    );
    await wait();
    expect(wMax?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)?.textContent).toBe("mirrored text");

    // Native output arrives in React's <code> without any subsequent mcp-notification.
    const nativeSpan = document.createElement("span");
    nativeSpan.textContent = "native desktop output";
    code?.append(nativeSpan);
    await wait();

    expect(wMax?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)).toBeNull();
    dispose();
  });

  it("does not inject when native output or Desktop loading placeholder is already present", async () => {
    const messages = new FakeMessageWindow();
    const { wMax: nativePane } = mountDesktop26ExecCard(document, {
      nativeOutput: "already rendered natively",
      fiber: { hostId: "local", conversationId: "t1", callId: "reason-native" },
    });
    const { wMax: loadingPane } = mountDesktop26ExecCard(document, {
      loadingPlaceholder: true,
      fiber: { hostId: "local", conversationId: "t1", callId: "reason-loading" },
    });
    const dispose = installReasoningTranscriptLiveOutput(messages, document, { flushDelayMs: 5 });

    for (const id of ["reason-native", "reason-loading"]) {
      messages.notify(
        "item/started",
        {
          threadId: "t1",
          turnId: "turn-1",
          item: {
            id,
            type: "commandExecution",
            command: REASONING_TRANSCRIPT_COMMAND,
            status: "inProgress",
          },
        },
        { hostId: "local" },
      );
      messages.notify(
        "item/commandExecution/outputDelta",
        { threadId: "t1", turnId: "turn-1", itemId: id, delta: "should yield" },
        { hostId: "local" },
      );
    }
    await wait();

    expect(nativePane?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)).toBeNull();
    expect(loadingPane?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)).toBeNull();
    dispose();
  });

  it("cleans up mirrors immediately on item/completed, turn/completed, and settled executionStatus", async () => {
    const messages = new FakeMessageWindow();
    const { wMax: pane1 } = mountDesktop26ExecCard(document, {
      fiber: { hostId: "local", conversationId: "t1", callId: "reason-1" },
    });
    const { wMax: pane2 } = mountDesktop26ExecCard(document, {
      fiber: { hostId: "local", conversationId: "t1", callId: "reason-2" },
    });
    const { wMax: settledPane } = mountDesktop26ExecCard(document, {
      fiber: {
        hostId: "local",
        conversationId: "t1",
        callId: "reason-settled",
        executionStatus: "completed",
      },
    });
    const dispose = installReasoningTranscriptLiveOutput(messages, document, { flushDelayMs: 5 });

    for (const id of ["reason-1", "reason-2", "reason-settled"]) {
      messages.notify(
        "item/started",
        {
          threadId: "t1",
          turnId: "turn-1",
          item: {
            id,
            type: "commandExecution",
            command: REASONING_TRANSCRIPT_COMMAND,
            status: "inProgress",
          },
        },
        { hostId: "local" },
      );
      messages.notify(
        "item/commandExecution/outputDelta",
        { threadId: "t1", turnId: "turn-1", itemId: id, delta: `text-${id}` },
        { hostId: "local" },
      );
    }
    await wait();

    expect(pane1?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)?.textContent).toBe("text-reason-1");
    expect(pane2?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)?.textContent).toBe("text-reason-2");
    expect(settledPane?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)).toBeNull();

    // item/completed tears down reason-1 synchronously.
    messages.notify(
      "item/completed",
      { threadId: "t1", turnId: "turn-1", item: { id: "reason-1", type: "commandExecution" } },
      { hostId: "local" },
    );
    expect(pane1?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)).toBeNull();
    expect(pane2?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)?.textContent).toBe("text-reason-2");

    // turn/completed tears down any remaining in-progress entries in that turn.
    messages.notify(
      "turn/completed",
      { threadId: "t1", turn: { id: "turn-1", status: "interrupted" } },
      { hostId: "local" },
    );
    expect(pane2?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)).toBeNull();

    dispose();
  });

  it("isolates threads and hosts and never bleeds across conversations or foreign window sources", async () => {
    const messages = new FakeMessageWindow();
    const { wMax: threadAPane } = mountDesktop26ExecCard(document, {
      fiber: { hostId: "local", conversationId: "thread-A", callId: "shared-id" },
    });
    const { wMax: threadBPane } = mountDesktop26ExecCard(document, {
      fiber: { hostId: "local", conversationId: "thread-B", callId: "shared-id" },
    });
    const { wMax: remotePane } = mountDesktop26ExecCard(document, {
      fiber: { hostId: "ssh-1", conversationId: "thread-A", callId: "shared-id" },
    });
    const dispose = installReasoningTranscriptLiveOutput(messages, document, { flushDelayMs: 5 });

    // Foreign source is ignored.
    messages.notify(
      "item/started",
      {
        threadId: "thread-A",
        turnId: "turn-1",
        item: {
          id: "shared-id",
          type: "commandExecution",
          command: REASONING_TRANSCRIPT_COMMAND,
          status: "inProgress",
        },
      },
      { hostId: "local", source: new FakeMessageWindow() },
    );
    messages.notify(
      "item/commandExecution/outputDelta",
      { threadId: "thread-A", turnId: "turn-1", itemId: "shared-id", delta: "foreign" },
      { hostId: "local", source: new FakeMessageWindow() },
    );
    await wait();
    expect(threadAPane?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)).toBeNull();

    // Real notification for local/thread-A only populates local/thread-A.
    messages.notify(
      "item/started",
      {
        threadId: "thread-A",
        turnId: "turn-1",
        item: {
          id: "shared-id",
          type: "commandExecution",
          command: REASONING_TRANSCRIPT_COMMAND,
          status: "inProgress",
        },
      },
      { hostId: "local" },
    );
    messages.notify(
      "item/commandExecution/outputDelta",
      { threadId: "thread-A", turnId: "turn-1", itemId: "shared-id", delta: "only-local-A" },
      { hostId: "local" },
    );
    await wait();

    expect(threadAPane?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)?.textContent).toBe(
      "only-local-A",
    );
    expect(threadBPane?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)).toBeNull();
    expect(remotePane?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)).toBeNull();
    dispose();
  });

  it("supports safe target-ids fallback without fiber while blocking ordinary command leakage and ambiguity", async () => {
    const messages = new FakeMessageWindow();
    const mixedGroup = mountTargetGroup(document, ["cmd-ls", "reason-only"]);
    mountDesktop26ExecCard(document, {
      parent: mixedGroup,
      command: "ls",
      simplifiedDom: true,
    });
    const { body: thinkingBody } = mountDesktop26ExecCard(document, {
      parent: mixedGroup,
      command: REASONING_TRANSCRIPT_COMMAND,
      simplifiedDom: true,
    });

    const ambiguousGroup = mountTargetGroup(document, ["reason-ambig"]);
    mountDesktop26ExecCard(document, { parent: ambiguousGroup, simplifiedDom: true });
    mountDesktop26ExecCard(document, { parent: ambiguousGroup, simplifiedDom: true });

    const dispose = installReasoningTranscriptLiveOutput(messages, document, { flushDelayMs: 5 });

    // Ordinary command in the mixed group (even without item/started) must NEVER inject into thinking card.
    messages.notify("item/commandExecution/outputDelta", {
      threadId: "t1",
      itemId: "cmd-ls",
      delta: "secret ls output",
    });
    await wait();
    expect(thinkingBody.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)).toBeNull();

    // Confirmed thinking item in the mixed group DOES inject into the unique thinking card.
    messages.notify("item/started", {
      threadId: "t1",
      item: {
        id: "reason-only",
        type: "commandExecution",
        command: REASONING_TRANSCRIPT_COMMAND,
        status: "inProgress",
      },
    });
    messages.notify("item/commandExecution/outputDelta", {
      threadId: "t1",
      itemId: "reason-only",
      delta: "confirmed fallback thought",
    });

    // Ambiguous group (2 thinking cards, no fiber) must conservatively skip.
    messages.notify("item/started", {
      threadId: "t1",
      item: {
        id: "reason-ambig",
        type: "commandExecution",
        command: REASONING_TRANSCRIPT_COMMAND,
        status: "inProgress",
      },
    });
    messages.notify("item/commandExecution/outputDelta", {
      threadId: "t1",
      itemId: "reason-ambig",
      delta: "should not guess",
    });
    await wait();

    const fallbackMirror = thinkingBody.querySelector<HTMLPreElement>(
      REASONING_LIVE_OUTPUT_SELECTOR,
    );
    expect(fallbackMirror?.textContent).toBe("confirmed fallback thought");
    expect(fallbackMirror?.classList.contains("whitespace-pre")).toBe(true);
    expect(ambiguousGroup.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)).toBeNull();
    dispose();
  });

  it("enforces tail truncation, isolates active thinking from noisy commands, and cleans up on dispose", async () => {
    const messages = new FakeMessageWindow();
    const { wMax } = mountDesktop26ExecCard(document, {
      fiber: { hostId: "local", conversationId: "t1", callId: "active-reason" },
    });
    const dispose = installReasoningTranscriptLiveOutput(messages, document, {
      flushDelayMs: 5,
      liveTextLimit: 6,
      maxTrackedItems: 4,
      maxUnconfirmedItems: 4,
    });

    messages.notify(
      "item/started",
      {
        threadId: "t1",
        item: {
          id: "active-reason",
          type: "commandExecution",
          command: REASONING_TRANSCRIPT_COMMAND,
          status: "inProgress",
        },
      },
      { hostId: "local" },
    );
    messages.notify(
      "item/commandExecution/outputDelta",
      { threadId: "t1", itemId: "active-reason", delta: "0123456789" },
      { hostId: "local" },
    );

    // Flood with 50 ordinary commands (both started and unconfirmed); active thinking must survive.
    for (let index = 0; index < 25; index += 1) {
      messages.notify(
        "item/started",
        {
          threadId: "t2",
          item: {
            id: `noise-started-${index}`,
            type: "commandExecution",
            command: "echo hi",
            status: "inProgress",
          },
        },
        { hostId: "local" },
      );
      messages.notify(
        "item/commandExecution/outputDelta",
        { threadId: "t2", itemId: `noise-started-${index}`, delta: "hi" },
        { hostId: "local" },
      );
      messages.notify(
        "item/commandExecution/outputDelta",
        { threadId: "t2", itemId: `noise-unconfirmed-${index}`, delta: "noise" },
        { hostId: "local" },
      );
    }
    await wait();

    expect(wMax?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)?.textContent).toBe("456789");
    expect(messages.listenerCount).toBe(1);

    dispose();
    expect(wMax?.querySelector(REASONING_LIVE_OUTPUT_SELECTOR)).toBeNull();
    expect(messages.listenerCount).toBe(0);
    expect(() => dispose()).not.toThrow();
  });
});
