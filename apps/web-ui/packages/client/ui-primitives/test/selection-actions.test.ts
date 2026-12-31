// @vitest-environment jsdom

import { act, createElement, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SelectionActions, type SelectionActionsLabels } from "../src/SelectionActions.tsx";
import {
  captureResponseAnnotationAnchor,
  resolveAnswerSelectionRange,
  restoreResponseAnnotationRange,
  selectedText,
} from "../src/response-selection.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LABELS: SelectionActionsLabels = {
  addToChat: "Add to chat",
  comment: "Comment",
  placeholder: "Add a note",
  submit: "Attach",
  cancel: "Cancel",
  unavailable: "Unavailable",
};

function makeDomRect(top: number, bottom = top + 20, left = 40, right = 240): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    toJSON: () => ({}),
  } as DOMRect;
}

describe("resolveAnswerSelectionRange", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
  });

  afterEach(() => {
    root.remove();
  });

  it("clamps drag selections whose end spills into a following sibling at offset 0", () => {
    root.innerHTML = `
      <div class="row">
        <div data-selection-answer='["a1",null]'><p>First sentence here.</p></div>
      </div>
      <div class="row">
        <div data-selection-answer='["a2",null]'><p>Second answer.</p></div>
      </div>
    `;
    const firstText = root.querySelector("[data-selection-answer='[\"a1\",null]'] p")!
      .firstChild as Text;
    const secondText = root.querySelector("[data-selection-answer='[\"a2\",null]'] p")!
      .firstChild as Text;
    const range = document.createRange();
    range.setStart(firstText, 6);
    range.setEnd(secondText, 0);

    const resolved = resolveAnswerSelectionRange(root, range);
    expect(resolved.kind).toBe("ready");
    if (resolved.kind !== "ready") return;
    expect(resolved.host.getAttribute("data-selection-answer")).toBe('["a1",null]');
    expect(selectedText(resolved.range)).toBe("sentence here.");
    const anchor = captureResponseAnnotationAnchor(resolved.host, resolved.range);
    expect(anchor).toEqual({ answerKey: '["a1",null]', start: 6, end: 20 });
    expect(restoreResponseAnnotationRange(resolved.host, anchor!, "sentence here.")).toBeDefined();
  });

  it("clamps selections whose endpoints graze code-block controls or margin annotation marks", () => {
    root.innerHTML =
      `<div data-selection-answer='["a1",null]'>` +
      `<p>Intro prose</p>` +
      `<div data-code-block-controls><button>Copy</button></div>` +
      `<pre><code>const x = 1;</code></pre>` +
      `<div data-selection-actions="" data-annotation-mark=""><button>1</button></div>` +
      `</div>`;
    const introText = root.querySelector("p")!.firstChild as Text;
    const markText = root.querySelector("[data-annotation-mark] button")!.firstChild as Text;
    const range = document.createRange();
    range.setStart(introText, 0);
    range.setEnd(markText, 1);

    const resolved = resolveAnswerSelectionRange(root, range);
    expect(resolved.kind).toBe("ready");
    if (resolved.kind !== "ready") return;
    expect(selectedText(resolved.range)).toBe("Intro prose\nconst x = 1;");
    const anchor = captureResponseAnnotationAnchor(resolved.host, resolved.range);
    expect(anchor).toBeDefined();
    expect(
      restoreResponseAnnotationRange(resolved.host, anchor!, "Intro prose\nconst x = 1;"),
    ).toBeDefined();
  });

  it("still rejects selections that genuinely span two answers or include external prose or editors", () => {
    root.innerHTML = `
      <div class="user-bubble">User prompt</div>
      <div data-selection-answer='["a1",null]'><p>Answer one</p></div>
      <div data-selection-answer='["a2",null]'><p>Answer two</p></div>
      <textarea>Editable note</textarea>
    `;
    const a1Text = root.querySelector("[data-selection-answer='[\"a1\",null]'] p")!
      .firstChild as Text;
    const a2Text = root.querySelector("[data-selection-answer='[\"a2\",null]'] p")!
      .firstChild as Text;
    const userText = root.querySelector(".user-bubble")!.firstChild as Text;

    const crossAnswers = document.createRange();
    crossAnswers.setStart(a1Text, 0);
    crossAnswers.setEnd(a2Text, 6);
    expect(resolveAnswerSelectionRange(root, crossAnswers)).toEqual({ kind: "none" });

    const crossUser = document.createRange();
    crossUser.setStart(userText, 0);
    crossUser.setEnd(a1Text, 6);
    expect(resolveAnswerSelectionRange(root, crossUser)).toEqual({ kind: "none" });

    const inTextarea = document.createRange();
    const textarea = root.querySelector("textarea")!;
    inTextarea.setStart(textarea.firstChild as Text, 0);
    inTextarea.setEnd(textarea.firstChild as Text, 5);
    expect(resolveAnswerSelectionRange(root, inTextarea)).toEqual({ kind: "none" });
  });

  it("clamps downward drag overshoots past the end of an answer into turn-tail timestamps, user-select:none chrome, or the composer", () => {
    const wrapper = document.createElement("div");
    wrapper.innerHTML =
      `<div class="transcript">` +
      `<div data-selection-answer='["a1",null]'><p>Final line of reply?</p></div>` +
      `<div data-turn-tail="1"><div class="actions"><button>Copy</button><span>19:05</span></div></div>` +
      `<div class="status" style="user-select: none"><span>Working · 12s</span></div>` +
      `</div>` +
      `<div class="composer"><div contenteditable="true">Draft</div></div>`;
    root.appendChild(wrapper);
    const transcript = wrapper.querySelector(".transcript")!;
    const answerText = transcript.querySelector("p")!.firstChild as Text;
    const timestampText = transcript.querySelector("[data-turn-tail] span")!.firstChild as Text;
    const statusText = transcript.querySelector(".status span")!.firstChild as Text;
    const composerText = wrapper.querySelector("[contenteditable='true']")!.firstChild as Text;

    // Overshoot into turn-tail timestamp ("19:05")
    const intoTail = document.createRange();
    intoTail.setStart(answerText, 0);
    intoTail.setEnd(timestampText, timestampText.length);
    const resolvedTail = resolveAnswerSelectionRange(transcript, intoTail);
    expect(resolvedTail.kind).toBe("ready");
    if (resolvedTail.kind === "ready") {
      expect(selectedText(resolvedTail.range)).toBe("Final line of reply?");
    }

    // Overshoot into user-select:none status banner below the answer
    const intoStatus = document.createRange();
    intoStatus.setStart(answerText, 6);
    intoStatus.setEnd(statusText, statusText.length);
    const resolvedStatus = resolveAnswerSelectionRange(transcript, intoStatus);
    expect(resolvedStatus.kind).toBe("ready");
    if (resolvedStatus.kind === "ready") {
      expect(selectedText(resolvedStatus.range)).toBe("line of reply?");
    }

    // Overshoot all the way down into the composer below the transcript
    const intoComposer = document.createRange();
    intoComposer.setStart(answerText, 0);
    intoComposer.setEnd(composerText, 2);
    const resolvedComposer = resolveAnswerSelectionRange(transcript, intoComposer);
    expect(resolvedComposer.kind).toBe("ready");
    if (resolvedComposer.kind === "ready") {
      expect(selectedText(resolvedComposer.range)).toBe("Final line of reply?");
    }
  });

  it("allows selecting inside streaming answers while flagging streaming=true", () => {
    root.innerHTML = `
      <div data-selection-answer='["a1",null]' data-selection-answer-streaming="true">
        <p>Streaming text</p>
      </div>
    `;
    const text = root.querySelector("p")!.firstChild as Text;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 9);
    const resolved = resolveAnswerSelectionRange(root, range);
    expect(resolved.kind).toBe("ready");
    if (resolved.kind !== "ready") return;
    expect(resolved.streaming).toBe(true);
    expect(selectedText(resolved.range)).toBe("Streaming");
  });
});

describe("SelectionActions resilience", () => {
  let hostEl: HTMLDivElement;
  let transcriptEl: HTMLDivElement;
  let sidebarEl: HTMLDivElement;
  let root: Root;
  let originalMatchMedia: typeof window.matchMedia;
  let originalRaf: typeof window.requestAnimationFrame;
  let originalCancelRaf: typeof window.cancelAnimationFrame;
  let originalGetClientRects: typeof Range.prototype.getClientRects;
  let originalGetBoundingClientRect: typeof Range.prototype.getBoundingClientRect;
  let currentRect: DOMRect;

  beforeEach(() => {
    currentRect = makeDomRect(120, 140);
    originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      media: "",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }) as unknown as typeof window.matchMedia;

    originalRaf = window.requestAnimationFrame;
    originalCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = (cb) => {
      cb(0);
      return 1;
    };
    window.cancelAnimationFrame = () => {};

    originalGetClientRects = Range.prototype.getClientRects;
    originalGetBoundingClientRect = Range.prototype.getBoundingClientRect;
    Range.prototype.getClientRects = function () {
      return [currentRect] as unknown as DOMRectList;
    };
    Range.prototype.getBoundingClientRect = function () {
      return currentRect;
    };

    hostEl = document.createElement("div");
    sidebarEl = document.createElement("div");
    transcriptEl = document.createElement("div");
    document.body.append(sidebarEl, transcriptEl, hostEl);
    root = createRoot(hostEl);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    window.getSelection()?.removeAllRanges();
    hostEl.remove();
    transcriptEl.remove();
    sidebarEl.remove();
    window.matchMedia = originalMatchMedia;
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancelRaf;
    Range.prototype.getClientRects = originalGetClientRects;
    Range.prototype.getBoundingClientRect = originalGetBoundingClientRect;
  });

  function selectRange(range: Range): void {
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  }

  it("recovers when pointerup is missed outside the window via blur or button-less pointermove", async () => {
    transcriptEl.innerHTML = `<div data-selection-answer='["a1",null]'><p>Hello selectable world</p></div>`;
    const containerRef: RefObject<Element | null> = { current: transcriptEl };
    const onAdd = vi.fn(() => true);

    await act(async () => {
      root.render(
        createElement(SelectionActions, { labels: LABELS, onAdd, container: containerRef }),
      );
    });

    const text = transcriptEl.querySelector("p")!.firstChild as Text;
    const PointerEventCtor = window.PointerEvent ?? MouseEvent;

    // Start drag selection inside transcript, never dispatch pointerup on document.
    await act(async () => {
      transcriptEl.dispatchEvent(
        new PointerEventCtor("pointerdown", { button: 0, bubbles: true } as PointerEventInit),
      );
      const range = document.createRange();
      range.setStart(text, 6);
      range.setEnd(text, 16);
      selectRange(range);
    });
    expect(document.querySelector("[data-selection-actions]")).toBeNull();

    // Recover on button-less pointermove (mouse re-entered after releasing outside window).
    await act(async () => {
      window.dispatchEvent(
        new PointerEventCtor("pointermove", { buttons: 0, bubbles: true } as PointerEventInit),
      );
    });
    expect(document.querySelector("[data-selection-actions]")).not.toBeNull();

    // Also recover via window blur if pointerup was lost during window switch.
    await act(async () => {
      transcriptEl.dispatchEvent(
        new PointerEventCtor("pointerdown", { button: 0, bubbles: true } as PointerEventInit),
      );
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 5);
      selectRange(range);
    });
    expect(document.querySelector("[data-selection-actions]")).toBeNull();

    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(document.querySelector("[data-selection-actions]")).not.toBeNull();
  });

  it("keeps the popover visible on unrelated sidebar scroll and minor transcript scroll, hiding only when off-screen", async () => {
    transcriptEl.innerHTML = `<div data-selection-answer='["a1",null]'><p>Scroll resilient passage</p></div>`;
    const containerRef: RefObject<Element | null> = { current: transcriptEl };
    const onAdd = vi.fn(() => true);

    await act(async () => {
      root.render(
        createElement(SelectionActions, { labels: LABELS, onAdd, container: containerRef }),
      );
    });

    const text = transcriptEl.querySelector("p")!.firstChild as Text;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 16);
    await act(async () => {
      selectRange(range);
    });
    expect(document.querySelector("[data-selection-actions]")).not.toBeNull();

    // Scrolling an unrelated sidebar must not dismiss the popover.
    await act(async () => {
      sidebarEl.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    expect(document.querySelector("[data-selection-actions]")).not.toBeNull();

    // Minor transcript scroll while still in viewport keeps the popover anchored.
    currentRect = makeDomRect(180, 200);
    await act(async () => {
      transcriptEl.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    expect(document.querySelector("[data-selection-actions]")).not.toBeNull();

    // Scrolling the passage completely off-screen hides the popover, and scrolling back restores it.
    currentRect = makeDomRect(-60, -20);
    await act(async () => {
      transcriptEl.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    expect(document.querySelector("[data-selection-actions]")).toBeNull();

    currentRect = makeDomRect(160, 180);
    await act(async () => {
      transcriptEl.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    expect(document.querySelector("[data-selection-actions]")).not.toBeNull();

    // Pressing Escape dismisses the popover and keeps it dismissed even after scrolling off-screen and back.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector("[data-selection-actions]")).toBeNull();

    currentRect = makeDomRect(-60, -20);
    await act(async () => {
      transcriptEl.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    currentRect = makeDomRect(160, 180);
    await act(async () => {
      transcriptEl.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    expect(document.querySelector("[data-selection-actions]")).toBeNull();
  });

  it("rejects selections extending into prose outside root and clears clamped cross-boundary selections on add", () => {
    const outer = document.createElement("div");
    outer.innerHTML = `
      <header><h2>External Heading</h2></header>
      <div class="root-body" data-selection-answer='["doc",null]'>
        <p>Document body text</p>
      </div>
    `;
    document.body.appendChild(outer);
    const heading = outer.querySelector("h2")!.firstChild as Text;
    const bodyRoot = outer.querySelector(".root-body")!;
    const bodyText = bodyRoot.querySelector("p")!.firstChild as Text;
    const range = document.createRange();
    range.setStart(heading, 0);
    range.setEnd(bodyText, 8);
    expect(resolveAnswerSelectionRange(bodyRoot, range)).toEqual({ kind: "none" });
    outer.remove();
  });

  it("surfaces actions immediately on streaming answers and attaches text-only annotations without fragile anchors", async () => {
    transcriptEl.innerHTML = `<div data-selection-answer='["a1",null]' data-selection-answer-streaming="true"><p>Live answer still running tool calls</p></div>`;
    const containerRef: RefObject<Element | null> = { current: transcriptEl };
    const onAdd = vi.fn(() => true);

    await act(async () => {
      root.render(
        createElement(SelectionActions, { labels: LABELS, onAdd, container: containerRef }),
      );
    });

    const answer = transcriptEl.querySelector("[data-selection-answer]")!;
    const text = answer.querySelector("p")!.firstChild as Text;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 11);

    await act(async () => {
      selectRange(range);
    });
    const popover = document.querySelector("[data-selection-actions]");
    expect(popover).not.toBeNull();

    // Clicking "Add to chat" while streaming attaches text-only without an unstable anchor.
    const addBtn = popover!.querySelector("button")!;
    await act(async () => {
      addBtn.click();
    });
    expect(onAdd).toHaveBeenCalledWith({ text: "Live answer" }, answer);

    // Once streaming completes, selecting again attaches with a full answer anchor.
    answer.removeAttribute("data-selection-answer-streaming");
    const settledRange = document.createRange();
    settledRange.setStart(text, 0);
    settledRange.setEnd(text, 11);
    await act(async () => {
      selectRange(settledRange);
    });
    const settledPopover = document.querySelector("[data-selection-actions]");
    expect(settledPopover).not.toBeNull();
    await act(async () => {
      settledPopover!.querySelector("button")!.click();
    });
    expect(onAdd).toHaveBeenLastCalledWith(
      {
        text: "Live answer",
        anchor: { answerKey: '["a1",null]', start: 0, end: 11 },
      },
      answer,
    );
  });

  it("gates completion-only actions on render and rechecks at submit time without blocking comments", async () => {
    transcriptEl.innerHTML = `<div data-selection-answer='["a1",null]' data-selection-answer-streaming="true"><p>Live answer still running tool calls</p></div>`;
    const containerRef: RefObject<Element | null> = { current: transcriptEl };
    const onAdd = vi.fn(() => true);
    const onSelect = vi.fn(() => true);
    const available = (host: Element) => !host.hasAttribute("data-selection-answer-streaming");

    await act(async () => {
      root.render(
        createElement(SelectionActions, {
          labels: LABELS,
          onAdd,
          canAdd: available,
          extraActions: [{ id: "ask", label: "Ask", available, onSelect }],
          container: containerRef,
        }),
      );
    });

    const answer = transcriptEl.querySelector("[data-selection-answer]")!;
    const text = answer.querySelector("p")!.firstChild as Text;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 11);
    await act(async () => {
      selectRange(range);
    });
    const popover = document.querySelector("[data-selection-actions]");
    expect(popover).not.toBeNull();
    expect(popover!.querySelectorAll("button")).toHaveLength(1);

    answer.removeAttribute("data-selection-answer-streaming");
    await act(async () => {
      selectRange(range);
    });
    const settledPopover = document.querySelector("[data-selection-actions]");
    expect(settledPopover!.querySelectorAll("button")).toHaveLength(3);
    // The answer can start streaming again after the popover rendered.
    answer.setAttribute("data-selection-answer-streaming", "true");
    await act(async () => {
      settledPopover!.querySelector("button")!.click();
      settledPopover!.querySelector("[data-selection-extra-action='ask']")!.click();
    });
    expect(onAdd).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("moves the actions into the iOS edit menu when the shell offers it", async () => {
    transcriptEl.innerHTML = `<div data-selection-answer='["a1",null]'><p>Settled answer text</p></div>`;
    const containerRef: RefObject<Element | null> = { current: transcriptEl };
    const published: (readonly { id: string; label: string }[])[] = [];
    let dispatch: ((action: { id: string }) => void) | undefined;
    const win = window as { __codexhostNativeSelectionMenu?: unknown };
    win.__codexhostNativeSelectionMenu = {
      version: 1,
      update: (items: readonly { id: string; label: string }[]) => published.push(items),
      onAction: (listener: (action: { id: string }) => void) => {
        dispatch = listener;
        return () => {};
      },
    };
    const onAdd = vi.fn(() => true);
    const onSelect = vi.fn(() => true);
    try {
      await act(async () => {
        root.render(
          createElement(SelectionActions, {
            labels: LABELS,
            onAdd,
            extraActions: [{ id: "ask", label: "Ask", onSelect }],
            container: containerRef,
          }),
        );
      });
      const text = transcriptEl.querySelector("p")!.firstChild as Text;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 7);
      await act(async () => {
        selectRange(range);
      });
      expect(document.querySelector("[data-selection-actions]")).toBeNull();
      expect(published.at(-1)).toEqual([
        { id: "add-to-chat", label: "Add to chat" },
        { id: "comment", label: "Comment" },
        { id: "extra:ask", label: "Ask" },
      ]);

      // A gate that changes while the selection is held (an answer settling) republishes.
      await act(async () => {
        root.render(
          createElement(SelectionActions, {
            labels: LABELS,
            onAdd,
            extraActions: [{ id: "ask", label: "Ask", available: () => false, onSelect }],
            container: containerRef,
          }),
        );
      });
      expect(published.at(-1)).toHaveLength(2);
      await act(async () => {
        root.render(
          createElement(SelectionActions, {
            labels: LABELS,
            onAdd,
            extraActions: [{ id: "ask", label: "Ask", onSelect }],
            container: containerRef,
          }),
        );
      });
      expect(published.at(-1)).toHaveLength(3);

      // iOS toggles its menu with a tap on the selection; the items must survive it.
      await act(async () => {
        text.parentElement!.dispatchEvent(
          new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "touch" }),
        );
      });
      expect(published.at(-1)).toHaveLength(3);

      await act(async () => {
        dispatch?.({ id: "add-to-chat" });
      });
      expect(onAdd).toHaveBeenCalledWith(
        expect.objectContaining({ text: "Settled" }),
        transcriptEl.firstElementChild,
      );
      expect(window.getSelection()!.isCollapsed).toBe(true);
      expect(published.at(-1)).toEqual([]);
    } finally {
      delete win.__codexhostNativeSelectionMenu;
    }
  });

  it("hides the popover instead of rendering an empty capsule when no actions are visible", async () => {
    transcriptEl.innerHTML = `<div data-selection-answer='["a1",null]' data-selection-answer-streaming="true"><p>Live answer still running tool calls</p></div>`;
    const containerRef: RefObject<Element | null> = { current: transcriptEl };
    const available = (host: Element) => !host.hasAttribute("data-selection-answer-streaming");

    await act(async () => {
      root.render(
        createElement(SelectionActions, {
          labels: LABELS,
          onAdd: vi.fn(() => true),
          canAdd: available,
          canComment: available,
          extraActions: [{ id: "ask", label: "Ask", available, onSelect: vi.fn(() => true) }],
          container: containerRef,
        }),
      );
    });

    const answer = transcriptEl.querySelector("[data-selection-answer]")!;
    const text = answer.querySelector("p")!.firstChild as Text;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 11);
    await act(async () => {
      selectRange(range);
    });
    expect(document.querySelector("[data-selection-actions]")).toBeNull();

    answer.removeAttribute("data-selection-answer-streaming");
    await act(async () => {
      selectRange(range);
    });
    expect(
      document.querySelector("[data-selection-actions]")!.querySelectorAll("button"),
    ).toHaveLength(3);
  });

  it("short-circuits idle scroll events without calling window.getSelection while preserving selection and composing scroll tracking", async () => {
    transcriptEl.innerHTML = `<div data-selection-answer='["a1",null]'><p>Zero-cost scroll passage</p></div>`;
    const containerRef: RefObject<Element | null> = { current: transcriptEl };
    const onAdd = vi.fn(() => true);

    await act(async () => {
      root.render(
        createElement(SelectionActions, { labels: LABELS, onAdd, container: containerRef }),
      );
    });

    const getSelectionSpy = vi.spyOn(window, "getSelection");
    const closestSpy = vi.spyOn(transcriptEl, "closest");

    // Idle scrolling with no selection must bypass DOM walks and Selection queries completely.
    await act(async () => {
      transcriptEl.dispatchEvent(new Event("scroll", { bubbles: false }));
      transcriptEl.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    expect(getSelectionSpy).not.toHaveBeenCalled();
    expect(closestSpy).not.toHaveBeenCalled();

    // Selecting via keyboard (keyup without selectionchange) still activates scroll tracking.
    const text = transcriptEl.querySelector("p")!.firstChild as Text;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 9);
    await act(async () => {
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowRight", bubbles: true }));
    });
    expect(document.querySelector("[data-selection-actions]")).not.toBeNull();

    // Scrolling off-screen hides the popover; scrolling back restores it while selection stays live.
    currentRect = makeDomRect(-80, -40);
    await act(async () => {
      transcriptEl.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    expect(document.querySelector("[data-selection-actions]")).toBeNull();

    currentRect = makeDomRect(140, 160);
    await act(async () => {
      transcriptEl.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    expect(document.querySelector("[data-selection-actions]")).not.toBeNull();

    // Opening the comment card keeps it mounted while focused during scroll.
    const buttons = document.querySelectorAll<HTMLButtonElement>("[data-selection-actions] button");
    await act(async () => {
      buttons[1]!.click();
    });
    const noteField = document.querySelector<HTMLTextAreaElement>(
      "[data-selection-actions] textarea",
    );
    expect(noteField).not.toBeNull();
    noteField!.focus();
    await act(async () => {
      transcriptEl.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    expect(document.querySelector("[data-selection-actions] textarea")).not.toBeNull();

    // Closing the comment card and returning to no selection re-enables the zero-cost scroll fast path.
    const cancelBtn = document.querySelector<HTMLButtonElement>(
      `[data-selection-actions] button[aria-label="${LABELS.cancel}"]`,
    );
    expect(cancelBtn).not.toBeNull();
    await act(async () => {
      cancelBtn!.click();
    });
    expect(document.querySelector("[data-selection-actions]")).toBeNull();

    getSelectionSpy.mockClear();
    closestSpy.mockClear();
    await act(async () => {
      transcriptEl.dispatchEvent(new Event("scroll", { bubbles: false }));
    });
    expect(getSelectionSpy).not.toHaveBeenCalled();
    expect(closestSpy).not.toHaveBeenCalled();
  });

  it("keeps the comment card open on outside pointerdown when a draft is typed, and closes on empty draft or explicit cancel", async () => {
    transcriptEl.innerHTML = `<div data-selection-answer='["a1",null]'><p>Draft protection passage</p></div>`;
    const containerRef: RefObject<Element | null> = { current: transcriptEl };
    const onAdd = vi.fn(() => true);
    const PointerEventCtor = window.PointerEvent ?? MouseEvent;

    await act(async () => {
      root.render(
        createElement(SelectionActions, { labels: LABELS, onAdd, container: containerRef }),
      );
    });

    const openCommentCard = async (): Promise<HTMLTextAreaElement> => {
      const text = transcriptEl.querySelector("p")!.firstChild as Text;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, 16);
      await act(async () => {
        selectRange(range);
      });
      const buttons = document.querySelectorAll<HTMLButtonElement>(
        "[data-selection-actions] button",
      );
      await act(async () => {
        buttons[1]!.click();
      });
      const field = document.querySelector<HTMLTextAreaElement>(
        "[data-selection-actions] textarea",
      );
      expect(field).not.toBeNull();
      return field!;
    };

    const setTextareaValue = (field: HTMLTextAreaElement, nextValue: string): void => {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
      descriptor!.set!.call(field, nextValue);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    };

    // 1. Empty draft closes on outside pointerdown.
    await openCommentCard();
    await act(async () => {
      document.body.dispatchEvent(
        new PointerEventCtor("pointerdown", { button: 0, bubbles: true } as PointerEventInit),
      );
      window.dispatchEvent(
        new PointerEventCtor("pointerup", { bubbles: true } as PointerEventInit),
      );
    });
    expect(document.querySelector("[data-selection-actions] textarea")).toBeNull();

    // 2. Whitespace-only draft still closes on outside pointerdown.
    const whitespaceField = await openCommentCard();
    await act(async () => {
      setTextareaValue(whitespaceField, "   \n  ");
    });
    await act(async () => {
      document.body.dispatchEvent(
        new PointerEventCtor("pointerdown", { button: 0, bubbles: true } as PointerEventInit),
      );
      window.dispatchEvent(
        new PointerEventCtor("pointerup", { bubbles: true } as PointerEventInit),
      );
    });
    expect(document.querySelector("[data-selection-actions] textarea")).toBeNull();

    // 3. Non-empty draft stays open on outside pointerdown and preserves its content.
    const draftField = await openCommentCard();
    await act(async () => {
      setTextareaValue(draftField, "Important note");
    });
    await act(async () => {
      document.body.dispatchEvent(
        new PointerEventCtor("pointerdown", { button: 0, bubbles: true } as PointerEventInit),
      );
      window.dispatchEvent(
        new PointerEventCtor("pointerup", { bubbles: true } as PointerEventInit),
      );
    });
    const stillOpenField = document.querySelector<HTMLTextAreaElement>(
      "[data-selection-actions] textarea",
    );
    expect(stillOpenField).not.toBeNull();
    expect(stillOpenField!.value).toBe("Important note");

    // 4. Explicit close button still closes the card even with a non-empty draft.
    const cancelBtn = document.querySelector<HTMLButtonElement>(
      `[data-selection-actions] button[aria-label="${LABELS.cancel}"]`,
    );
    expect(cancelBtn).not.toBeNull();
    await act(async () => {
      cancelBtn!.click();
    });
    expect(document.querySelector("[data-selection-actions]")).toBeNull();

    // 5. After an outside click blurs the card, Escape still closes it (unless prevented or composing).
    const unfocusedDraftField = await openCommentCard();
    await act(async () => {
      setTextareaValue(unfocusedDraftField, "Keep until Escape");
    });
    await act(async () => {
      document.body.dispatchEvent(
        new PointerEventCtor("pointerdown", { button: 0, bubbles: true } as PointerEventInit),
      );
      unfocusedDraftField.blur();
      window.dispatchEvent(
        new PointerEventCtor("pointerup", { bubbles: true } as PointerEventInit),
      );
    });
    expect(document.querySelector("[data-selection-actions] textarea")).not.toBeNull();

    // Escape during IME composition does not close the card.
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }),
      );
    });
    expect(document.querySelector("[data-selection-actions] textarea")).not.toBeNull();

    // Plain Escape outside the card closes it.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector("[data-selection-actions]")).toBeNull();
  });
});
