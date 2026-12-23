import { useLayoutEffect, useRef, type RefObject } from "react";
import type { UiConversation } from "@deepseek-ai/dsh-client-ui-conversation/client";

interface ReadingPosition {
  turnId: string;
  offset: number;
}

const positions = new WeakMap<UiConversation, Map<string, ReadingPosition>>();
const MAX_POSITIONS = 64;

function turnRows(flow: HTMLElement, turn: number) {
  return flow.querySelectorAll<HTMLElement>(`:scope > [data-chat-turn="${turn}"]:not([hidden])`);
}

export function useReadOnlyScroll(
  scope: UiConversation,
  key: string | undefined,
  turnIds: RefObject<readonly string[] | undefined>,
  ready: boolean,
) {
  const frame = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!key || !ready) return;
    const flow = frame.current?.querySelector<HTMLElement>("[data-chat-flow]");
    const scroll = flow?.parentElement;
    if (!flow || !scroll) return;

    // Display turn numbers can change when the loaded history window shifts.
    const saved = positions.get(scope)?.get(key);
    if (saved) {
      const index = turnIds.current?.indexOf(saved.turnId) ?? -1;
      const rows = index >= 0 ? turnRows(flow, index + 1) : [];
      const first = rows[0];
      const last = rows[rows.length - 1];
      if (first && last) {
        const top = first.getBoundingClientRect().top;
        // Reopening can fold a long process. Fall back to the turn start if the old
        // reading point would land beyond its now shorter content.
        const readingPoint = top - saved.offset;
        const target = readingPoint < last.getBoundingClientRect().bottom ? readingPoint : top;
        scroll.scrollTop += target - scroll.getBoundingClientRect().top;
      }
    }

    return () => {
      if (!scroll.clientHeight) return;
      positions.get(scope)?.delete(key);
      if (scroll.scrollTop <= 0) return;

      // Measure only when leaving, never on scroll or on streamed updates.
      const top = scroll.getBoundingClientRect().top;
      for (const row of flow.querySelectorAll<HTMLElement>(":scope > [data-chat-turn]")) {
        const bounds = row.getBoundingClientRect();
        if (bounds.bottom <= top || !bounds.height) continue;
        const turn = Number(row.dataset.chatTurn);
        const turnId = turnIds.current?.[turn - 1];
        if (!turnId) continue;
        const first = turnRows(flow, turn)[0] ?? row;
        const cache = positions.get(scope) ?? new Map<string, ReadingPosition>();
        cache.set(key, { turnId, offset: first.getBoundingClientRect().top - top });
        if (cache.size > MAX_POSITIONS) cache.delete(cache.keys().next().value!);
        positions.set(scope, cache);
        break;
      }
    };
  }, [scope, key, ready, turnIds]);

  return frame;
}
