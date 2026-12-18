import { useLayoutEffect, useMemo, useState, type RefObject } from "react";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import type { TurnNavigationItem } from "../contract/snapshot.ts";
import { TurnNavigator } from "./TurnNavigator.tsx";
import { mergeTurnRailItems } from "./turn-rail-items.ts";
import { ChatViewport } from "./use-chat-viewport.ts";

/** A Side Chat only navigates its own loaded window. Its history button owns paging. */
export function SideChatTurnNavigator({
  listRef,
  columnRef,
  turns,
  t,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  columnRef: RefObject<HTMLDivElement | null>;
  turns: readonly TurnNavigationItem[];
  t: ChatViewSlotProps["t"];
}) {
  const [viewport] = useState(() => new ChatViewport());
  const [activeTurn, setActiveTurn] = useState<number | null>(null);
  const items = useMemo(() => mergeTurnRailItems(turns, undefined), [turns]);
  useLayoutEffect(() => {
    if (!listRef.current || !columnRef.current) return;
    viewport.attach(listRef.current, columnRef.current);
    const update = () => setActiveTurn(viewport.readVisibleTurn());
    const disconnect = viewport.connect({
      scroll: update,
      resize: update,
      scrollEnd: update,
      interact: () => {},
      olderIntent: () => {},
    });
    return () => {
      disconnect();
      viewport.detach();
    };
  }, [viewport, listRef, columnRef]);
  useLayoutEffect(() => {
    viewport.updateTurns(turns);
    setActiveTurn(viewport.readVisibleTurn());
  }, [viewport, turns]);
  return (
    <TurnNavigator
      items={items}
      activeTurn={activeTurn}
      busyTurn={null}
      onNavigate={(item) => {
        const landing = viewport.scrollToTurn(item.turn);
        if (landing) setActiveTurn(landing.turn);
      }}
      t={t}
    />
  );
}
