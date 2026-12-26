/**
 * Lazy wrapper keeping `@dnd-kit/*` out of the initial bundle until the host
 * scope popover renders at least two reorderable hosts.
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { DragDropVerticalIcon } from "@hugeicons/core-free-icons";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  HostScopeSortableListProps,
  HostScopeSortableRowProps,
} from "./HostScopeSortableListDnd.tsx";
import css from "./HostScopeFilter.module.css";

type SortableDndModule = typeof import("./HostScopeSortableListDnd.tsx");

let cachedDndModule: SortableDndModule | null = null;
let pendingDndLoad: Promise<SortableDndModule> | null = null;

function loadSortableDnd(): Promise<SortableDndModule> {
  if (cachedDndModule !== null) return Promise.resolve(cachedDndModule);
  if (pendingDndLoad === null) {
    pendingDndLoad = import("./HostScopeSortableListDnd.tsx").then(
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

const SortableRowContext = createContext<SortableDndModule["DndHostScopeSortableRow"] | null>(null);

export function HostScopeSortableList({
  ids,
  onReorder,
  onDraggingChange,
  children,
}: HostScopeSortableListProps): ReactNode {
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

  const { DndHostScopeSortableList, DndHostScopeSortableRow } = dndMod;
  return (
    <SortableRowContext.Provider value={DndHostScopeSortableRow}>
      <DndHostScopeSortableList ids={ids} onReorder={onReorder} onDraggingChange={onDraggingChange}>
        {children}
      </DndHostScopeSortableList>
    </SortableRowContext.Provider>
  );
}

export function HostScopeSortableRow({
  id,
  handleLabel,
  expandedContent,
  children,
}: HostScopeSortableRowProps): ReactNode {
  const DndRow = useContext(SortableRowContext);
  if (DndRow !== null) {
    return (
      <DndRow id={id} handleLabel={handleLabel} expandedContent={expandedContent}>
        {children}
      </DndRow>
    );
  }
  return (
    <div className={css.sortableHostRow}>
      <div className={css.sortableHostHeader} data-slide-item="">
        <span className={css.dragHandlePlaceholder} aria-hidden="true">
          <UiIcon icon={DragDropVerticalIcon} size={12} />
        </span>
        {children}
      </div>
      {expandedContent}
    </div>
  );
}
