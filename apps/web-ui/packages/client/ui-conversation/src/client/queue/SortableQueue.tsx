/**
 * Lightweight queue wrapper that keeps `@dnd-kit/*` out of the main bundle and
 * dynamically imports `SortableQueueDnd` only once at least two reorderable
 * items are queued (`ids.length >= 2`).
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { IconQueueOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { SortableQueueProps, SortableQueueRowProps } from "./SortableQueueDnd.tsx";
import css from "./QueueDock.module.css";

type SortableDndModule = typeof import("./SortableQueueDnd.tsx");

let cachedDndModule: SortableDndModule | null = null;
let pendingDndLoad: Promise<SortableDndModule> | null = null;

function loadSortableDnd(): Promise<SortableDndModule> {
  if (cachedDndModule !== null) return Promise.resolve(cachedDndModule);
  if (pendingDndLoad === null) {
    pendingDndLoad = import("./SortableQueueDnd.tsx").then(
      (mod) => {
        cachedDndModule = mod;
        return mod;
      },
      (error) => {
        pendingDndLoad = null;
        throw error;
      },
    );
  }
  return pendingDndLoad;
}

const SortableRowContext = createContext<SortableDndModule["DndSortableQueueRow"] | null>(null);

export function SortableQueue({ ids, t, onMove, children }: SortableQueueProps): ReactNode {
  const canDrag = ids.length >= 2;
  const [dndMod, setDndMod] = useState<SortableDndModule | null>(() =>
    canDrag ? cachedDndModule : null,
  );

  useEffect(() => {
    if (!canDrag) return;
    if (cachedDndModule !== null) {
      setDndMod(cachedDndModule);
      return;
    }
    let alive = true;
    void loadSortableDnd().then(
      (mod) => {
        if (alive) setDndMod(mod);
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [canDrag]);

  if (!canDrag || dndMod === null) {
    return <SortableRowContext.Provider value={null}>{children}</SortableRowContext.Provider>;
  }

  const { DndSortableQueue, DndSortableQueueRow } = dndMod;
  return (
    <SortableRowContext.Provider value={DndSortableQueueRow}>
      <DndSortableQueue ids={ids} t={t} onMove={onMove}>
        {children}
      </DndSortableQueue>
    </SortableRowContext.Provider>
  );
}

export function SortableQueueRow({
  id,
  label,
  disabled,
  children,
}: SortableQueueRowProps): ReactNode {
  const DndRow = useContext(SortableRowContext);
  if (DndRow !== null) {
    return (
      <DndRow id={id} label={label} disabled={disabled}>
        {children}
      </DndRow>
    );
  }
  return (
    <li className={css.row}>
      <span className={css.lead} aria-hidden>
        <IconQueueOutlineRegular />
      </span>
      {children}
    </li>
  );
}
