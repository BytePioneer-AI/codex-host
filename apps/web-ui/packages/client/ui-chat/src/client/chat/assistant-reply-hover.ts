import { useEffect, type RefObject } from "react";

const HOVERED_ATTR = "data-actions-hovered";
const REPLY_FLOW_KINDS = new Set(["assistant-step", "turn-max-tokens", "turn-tail"]);
const GAP_BRIDGE_FLOW_KINDS = new Set(["turn-max-tokens", "turn-tail"]);

function isSafeTurnId(turn: string | null): turn is string {
  return turn !== null && /^[0-9]+$/u.test(turn);
}

function asElement(value: EventTarget | null): Element | null {
  if (value === null || typeof value !== "object") return null;
  const node = value as { readonly nodeType?: unknown; readonly parentElement?: unknown };
  if (node.nodeType === 1) return value as Element;
  if (
    node.nodeType === 3 &&
    node.parentElement !== null &&
    typeof node.parentElement === "object"
  ) {
    return node.parentElement as Element;
  }
  return null;
}

function turnOfAssistantFlowItem(flowItem: Element, container: Element): string | null {
  if (!container.contains(flowItem)) return null;
  const processGroup = flowItem.closest("[data-step-process]");
  if (processGroup !== null && container.contains(processGroup)) return null;
  const kind = flowItem.getAttribute("data-chat-flow-kind");
  if (kind === null || !REPLY_FLOW_KINDS.has(kind)) return null;
  if (kind === "assistant-step" && flowItem.getAttribute("data-chat-group-part") === "reasoning") {
    return null;
  }
  const turn = flowItem.getAttribute("data-chat-turn");
  return isSafeTurnId(turn) ? turn : null;
}

function turnOfRowElement(row: Element, container: Element): string | null {
  if (row.hasAttribute("data-chat-flow-kind")) {
    return turnOfAssistantFlowItem(row, container);
  }
  const child = row.firstElementChild;
  if (child !== null && child.hasAttribute("data-chat-flow-kind")) {
    return turnOfAssistantFlowItem(child, container);
  }
  return null;
}

/**
 * Resolve which Turn's assistant reply (body, max-tokens notice, turn-tail,
 * or intervening virtual-row padding) owns `target`, or `null` for user rows,
 * process disclosures, other turns' gaps, and empty chrome.
 */
export function resolveHoveredAssistantTurn(
  target: EventTarget | null,
  container: Element,
  activeTurn: string | null = null,
): string | null {
  const element = asElement(target);
  if (element === null || !container.contains(element)) return null;

  const flowItem = element.closest("[data-chat-flow-kind]");
  if (flowItem !== null && container.contains(flowItem)) {
    return turnOfAssistantFlowItem(flowItem, container);
  }

  // In virtualized ChatView, `row.gapBefore` is applied as `paddingTop` on the
  // `.virtualRow` wrapper (`[data-index]`). Keep the active turn revealed while
  // crossing the top padding of `turn-tail`, `turn-max-tokens`, or consecutive
  // same-turn `assistant-step` rows.
  if (element.parentElement === container && element.hasAttribute("data-index")) {
    const child = element.firstElementChild;
    if (child !== null && child.hasAttribute("data-chat-flow-kind")) {
      const childTurn = turnOfAssistantFlowItem(child, container);
      if (childTurn === null) return null;
      const childKind = child.getAttribute("data-chat-flow-kind");
      if (childKind !== null && GAP_BRIDGE_FLOW_KINDS.has(childKind)) {
        return childTurn;
      }
      if (
        childKind === "assistant-step" &&
        childTurn === activeTurn &&
        element.previousElementSibling !== null &&
        turnOfRowElement(element.previousElementSibling, container) === childTurn
      ) {
        return childTurn;
      }
    }
  }

  return null;
}

/**
 * Synchronize `data-actions-hovered` onto the hovered assistant reply's
 * `[data-turn-tail="<turn>"]` element without triggering React re-renders.
 */
export function attachAssistantReplyHoverReveal(container: Element): () => void {
  let activeTurn: string | null = null;
  let activeTail: Element | null = null;
  let scrollTarget: Element | null = null;

  const findTail = (turn: string): Element | null =>
    container.querySelector(`[data-turn-tail="${turn}"]`);

  const detachScrollSync = (): void => {
    if (scrollTarget === null) return;
    scrollTarget.removeEventListener("scroll", syncActiveTail);
    scrollTarget = null;
  };

  const syncActiveTail = (): void => {
    if (activeTurn === null) {
      detachScrollSync();
      return;
    }
    if (activeTail !== null && activeTail.isConnected && container.contains(activeTail)) {
      detachScrollSync();
      return;
    }
    const found = findTail(activeTurn);
    if (found !== null) {
      found.setAttribute(HOVERED_ATTR, "");
      activeTail = found;
      detachScrollSync();
    }
  };

  const attachScrollSync = (): void => {
    if (scrollTarget !== null) return;
    const candidate = container.parentElement;
    if (candidate === null) return;
    scrollTarget = candidate;
    scrollTarget.addEventListener("scroll", syncActiveTail, { passive: true });
  };

  const setActiveTurn = (nextTurn: string | null): void => {
    if (nextTurn === activeTurn) {
      if (
        activeTurn !== null &&
        (activeTail === null || !activeTail.isConnected || !container.contains(activeTail))
      ) {
        syncActiveTail();
      }
      return;
    }

    if (activeTail !== null) {
      activeTail.removeAttribute(HOVERED_ATTR);
      activeTail = null;
    } else if (activeTurn !== null) {
      findTail(activeTurn)?.removeAttribute(HOVERED_ATTR);
    }
    detachScrollSync();
    activeTurn = nextTurn;

    if (nextTurn === null) return;
    const tail = findTail(nextTurn);
    if (tail !== null) {
      tail.setAttribute(HOVERED_ATTR, "");
      activeTail = tail;
    } else {
      attachScrollSync();
    }
  };

  const onPointerOver = (event: Event): void => {
    const pointerType = (event as PointerEvent).pointerType;
    if (pointerType === "touch") return;
    setActiveTurn(resolveHoveredAssistantTurn(event.target, container, activeTurn));
  };

  const onPointerLeave = (): void => {
    setActiveTurn(null);
  };

  container.addEventListener("pointerover", onPointerOver);
  container.addEventListener("pointerleave", onPointerLeave);

  return () => {
    container.removeEventListener("pointerover", onPointerOver);
    container.removeEventListener("pointerleave", onPointerLeave);
    setActiveTurn(null);
  };
}

/** Reveal a Turn's hover-gated footer actions while the pointer is over its assistant reply. */
export function useAssistantReplyHoverReveal(
  containerRef: RefObject<HTMLDivElement | null>,
  resetKey?: string,
): void {
  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    return attachAssistantReplyHoverReveal(container);
  }, [containerRef, resetKey]);
}
