import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import {
  attachAssistantReplyHoverReveal,
  resolveHoveredAssistantTurn,
} from "../src/client/chat/assistant-reply-hover.ts";

function dispatchPointer(
  target: Element,
  type: "pointerover" | "pointerleave",
  pointerType = "mouse",
): void {
  const win = target.ownerDocument.defaultView!;
  const event = new win.Event(type, { bubbles: type === "pointerover" });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  target.dispatchEvent(event);
}

function createVirtualizedDom() {
  const dom = new JSDOM(`<!doctype html>
    <div class="scroll">
      <div class="column" data-chat-flow="">
        <div data-index="0" class="virtualRow">
          <div class="flowItem" data-chat-flow-kind="user" data-chat-turn="1" data-actions-reveal="hover">
            <div class="userBubble">Question 1</div>
          </div>
        </div>
        <div data-index="1" class="virtualRow">
          <div class="flowItem" data-chat-flow-kind="turn-process" data-chat-turn="1">
            <button type="button">Completed in 2s</button>
          </div>
        </div>
        <div data-index="2" class="virtualRow">
          <div data-step-process="" data-chat-turn="1">
            <div class="flowItem" data-chat-flow-kind="assistant-step" data-chat-group-part="reasoning" data-chat-turn="1">
              <p class="reasoning">Thinking...</p>
            </div>
          </div>
        </div>
        <div data-index="3" class="virtualRow" style="padding-top: 12px">
          <div class="flowItem" data-chat-flow-kind="assistant-step" data-chat-group-part="response" data-chat-turn="1">
            <div data-selection-answer='["a1","response"]'><p class="reply1">Answer 1</p></div>
          </div>
        </div>
        <div data-index="4" class="virtualRow" style="padding-top: 12px">
          <div class="flowItem" data-chat-flow-kind="turn-max-tokens" data-chat-turn="1">
            <p class="maxTokens">Truncated</p>
          </div>
        </div>
        <div data-index="5" class="virtualRow" style="padding-top: 12px">
          <div class="flowItem" data-chat-flow-kind="turn-tail" data-chat-turn="1">
            <div data-turn-tail="1" data-actions-reveal="hover">
              <section data-turn-changes="1">1 file edited</section>
              <div class="actions"><button type="button" class="copy1">Copy</button></div>
            </div>
          </div>
        </div>
        <div data-index="6" class="virtualRow" style="padding-top: 6px">
          <div class="flowItem" data-chat-flow-kind="user" data-chat-turn="2">
            <div class="userBubble2">Question 2</div>
          </div>
        </div>
        <div data-index="7" class="virtualRow" style="padding-top: 12px">
          <div class="flowItem" data-chat-flow-kind="assistant-step" data-chat-group-part="response" data-chat-turn="2">
            <div data-selection-answer='["a2","response"]'><p class="reply2">Answer 2</p></div>
          </div>
        </div>
        <div data-index="8" class="virtualRow" style="padding-top: 12px">
          <div class="flowItem" data-chat-flow-kind="turn-tail" data-chat-turn="2">
            <div data-turn-tail="2" data-actions-reveal="always">
              <div class="actions"><button type="button" class="copy2">Copy</button></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `);
  const doc = dom.window.document;
  return {
    dom,
    scroll: doc.querySelector(".scroll")!,
    column: doc.querySelector(".column")!,
    user1: doc.querySelector(".userBubble")!,
    process1: doc.querySelector('[data-chat-flow-kind="turn-process"] button')!,
    reasoning1: doc.querySelector(".reasoning")!,
    reply1Row: doc.querySelector('[data-index="3"]')!,
    reply1: doc.querySelector(".reply1")!,
    maxTokensRow: doc.querySelector('[data-index="4"]')!,
    maxTokens1: doc.querySelector(".maxTokens")!,
    tail1Row: doc.querySelector('[data-index="5"]')!,
    tail1: doc.querySelector('[data-turn-tail="1"]')!,
    changes1: doc.querySelector('[data-turn-changes="1"]')!,
    copy1: doc.querySelector(".copy1")!,
    user2Row: doc.querySelector('[data-index="6"]')!,
    user2: doc.querySelector(".userBubble2")!,
    reply2: doc.querySelector(".reply2")!,
    tail2: doc.querySelector('[data-turn-tail="2"]')!,
  };
}

describe("assistant reply hover reveal", () => {
  it("reveals the matching turn-tail while hovering assistant reply, gap padding, max-tokens, and tail", () => {
    const els = createVirtualizedDom();
    const detach = attachAssistantReplyHoverReveal(els.column);

    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(false);

    // Hovering assistant reply body reveals turn 1's footer actions.
    dispatchPointer(els.reply1, "pointerover");
    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(true);
    expect(els.tail2.hasAttribute("data-actions-hovered")).toBe(false);

    // Crossing virtualRow paddingTop into turn-max-tokens and turn-tail never drops the reveal state.
    dispatchPointer(els.maxTokensRow, "pointerover");
    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(true);

    dispatchPointer(els.maxTokens1, "pointerover");
    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(true);

    dispatchPointer(els.tail1Row, "pointerover");
    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(true);

    dispatchPointer(els.changes1, "pointerover");
    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(true);

    dispatchPointer(els.copy1, "pointerover");
    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(true);

    // Leaving to the next turn's user padding or leaving the column hides turn 1's actions.
    dispatchPointer(els.user2Row, "pointerover");
    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(false);

    dispatchPointer(els.reply1, "pointerover");
    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(true);
    dispatchPointer(els.column, "pointerleave");
    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(false);

    detach();
  });

  it("does not trigger on same-turn user rows, process controls, reasoning groups, or other turns", () => {
    const els = createVirtualizedDom();
    const detach = attachAssistantReplyHoverReveal(els.column);

    dispatchPointer(els.user1, "pointerover");
    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(false);

    dispatchPointer(els.process1, "pointerover");
    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(false);

    dispatchPointer(els.reasoning1, "pointerover");
    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(false);

    // Hovering the padding strip above reply1 (between process/user and reply) does not trigger early.
    dispatchPointer(els.reply1Row, "pointerover");
    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(false);

    // Hovering turn 2's reply never marks turn 1's tail.
    dispatchPointer(els.reply2, "pointerover");
    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(false);
    expect(els.tail2.hasAttribute("data-actions-hovered")).toBe(true);

    // Touch pointers do not stick hover state.
    dispatchPointer(els.user2, "pointerover");
    expect(els.tail2.hasAttribute("data-actions-hovered")).toBe(false);
    dispatchPointer(els.reply1, "pointerover", "touch");
    expect(els.tail1.hasAttribute("data-actions-hovered")).toBe(false);

    detach();
  });

  it("works in non-virtualized ReadOnlyChatView direct-flow layout", () => {
    const dom = new JSDOM(`<!doctype html>
      <div class="column" data-chat-flow="">
        <div class="flowItem" data-chat-flow-kind="user" data-chat-turn="1"><p class="u1">Hi</p></div>
        <div class="flowItem" data-chat-flow-kind="assistant-step" data-chat-group-part="response" data-chat-turn="1">
          <p class="a1">Hello</p>
        </div>
        <div class="flowItem" data-chat-flow-kind="turn-tail" data-chat-turn="1">
          <div data-turn-tail="1" data-actions-reveal="hover">
            <div class="actions"><button type="button" class="copy1">Copy</button></div>
          </div>
        </div>
      </div>
    `);
    const doc = dom.window.document;
    const column = doc.querySelector(".column")!;
    const u1 = doc.querySelector(".u1")!;
    const a1 = doc.querySelector(".a1")!;
    const tailFlow = doc.querySelector('[data-chat-flow-kind="turn-tail"]')!;
    const tail1 = doc.querySelector('[data-turn-tail="1"]')!;
    const detach = attachAssistantReplyHoverReveal(column);

    dispatchPointer(a1, "pointerover");
    expect(tail1.hasAttribute("data-actions-hovered")).toBe(true);

    // Moving onto the turn-tail flowItem's top padding keeps actions visible.
    dispatchPointer(tailFlow, "pointerover");
    expect(tail1.hasAttribute("data-actions-hovered")).toBe(true);

    // Moving to user message or blank column clears it.
    dispatchPointer(u1, "pointerover");
    expect(tail1.hasAttribute("data-actions-hovered")).toBe(false);

    dispatchPointer(a1, "pointerover");
    expect(tail1.hasAttribute("data-actions-hovered")).toBe(true);
    dispatchPointer(column, "pointerover");
    expect(tail1.hasAttribute("data-actions-hovered")).toBe(false);

    detach();
  });

  it("syncs hover state when a virtualized turn-tail mounts after scrolling a long reply", () => {
    const dom = new JSDOM(`<!doctype html>
      <div class="scroll">
        <div class="column" data-chat-flow="">
          <div data-index="0" class="virtualRow">
            <div class="flowItem" data-chat-flow-kind="assistant-step" data-chat-group-part="response" data-chat-turn="1">
              <p class="reply1">Very long answer</p>
            </div>
          </div>
        </div>
      </div>
    `);
    const doc = dom.window.document;
    const scroll = doc.querySelector(".scroll")!;
    const column = doc.querySelector(".column")!;
    const reply1 = doc.querySelector(".reply1")!;
    const detach = attachAssistantReplyHoverReveal(column);

    dispatchPointer(reply1, "pointerover");

    // Virtualizer later mounts turn-tail as the user scrolls down.
    const tailRow = doc.createElement("div");
    tailRow.setAttribute("data-index", "1");
    tailRow.innerHTML = `<div class="flowItem" data-chat-flow-kind="turn-tail" data-chat-turn="1"><div data-turn-tail="1" data-actions-reveal="hover"></div></div>`;
    column.append(tailRow);
    const tail1 = column.querySelector('[data-turn-tail="1"]')!;
    expect(tail1.hasAttribute("data-actions-hovered")).toBe(false);

    scroll.dispatchEvent(new dom.window.Event("scroll"));
    expect(tail1.hasAttribute("data-actions-hovered")).toBe(true);

    // Detaching cleans up the attribute cleanly.
    detach();
    expect(tail1.hasAttribute("data-actions-hovered")).toBe(false);
  });

  it("bridges padding between consecutive same-turn assistant-step rows only when already active", () => {
    const dom = new JSDOM(`<!doctype html>
      <div class="column" data-chat-flow="">
        <div data-index="0" class="virtualRow">
          <div class="flowItem" data-chat-flow-kind="assistant-step" data-chat-turn="3"><p>Part 1</p></div>
        </div>
        <div data-index="1" class="virtualRow" style="padding-top: 12px">
          <div class="flowItem" data-chat-flow-kind="assistant-step" data-chat-turn="3"><p>Part 2</p></div>
        </div>
      </div>
    `);
    const doc = dom.window.document;
    const column = doc.querySelector(".column")!;
    const row1 = doc.querySelector('[data-index="1"]')!;
    expect(resolveHoveredAssistantTurn(row1, column, null)).toBeNull();
    expect(resolveHoveredAssistantTurn(row1, column, "3")).toBe("3");
  });
});
