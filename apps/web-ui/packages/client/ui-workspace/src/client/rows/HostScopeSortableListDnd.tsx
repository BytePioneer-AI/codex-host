import { useRef, type ReactNode } from "react";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type Modifier,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { DragDropVerticalIcon } from "@hugeicons/core-free-icons";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import css from "./HostScopeFilter.module.css";

const verticalOnly: Modifier[] = [({ transform }) => ({ ...transform, x: 0 })];

export interface HostScopeSortableListProps {
  ids: string[];
  onReorder: (nextIds: string[]) => void;
  onDraggingChange?: (dragging: boolean) => void;
  children: ReactNode;
}

export interface HostScopeSortableRowProps {
  id: string;
  handleLabel: string;
  expandedContent?: ReactNode;
  children: ReactNode;
}

export function DndHostScopeSortableList({
  ids,
  onReorder,
  onDraggingChange,
  children,
}: HostScopeSortableListProps): ReactNode {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const startOrder = useRef(ids);
  const sameOrder = (): boolean =>
    startOrder.current.length === ids.length && startOrder.current.every((id, i) => id === ids[i]);

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={verticalOnly}
      onDragStart={() => {
        startOrder.current = ids;
        onDraggingChange?.(true);
      }}
      onDragEnd={({ active, over }) => {
        onDraggingChange?.(false);
        if (!over || active.id === over.id || !sameOrder()) return;
        const from = ids.findIndex((id) => id === active.id);
        const to = ids.findIndex((id) => id === over.id);
        if (from !== -1 && to !== -1) onReorder(arrayMove(ids, from, to));
      }}
      onDragCancel={() => {
        onDraggingChange?.(false);
      }}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        {children}
      </SortableContext>
    </DndContext>
  );
}

export function DndHostScopeSortableRow({
  id,
  handleLabel,
  expandedContent,
  children,
}: HostScopeSortableRowProps): ReactNode {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });

  return (
    <div
      ref={setNodeRef}
      className={css.sortableHostRow}
      data-dragging={isDragging || undefined}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      <div className={css.sortableHostHeader} data-slide-item="">
        <button
          type="button"
          ref={setActivatorNodeRef}
          className={css.dragHandle}
          aria-label={handleLabel}
          title={handleLabel}
          {...attributes}
          {...listeners}
        >
          <UiIcon icon={DragDropVerticalIcon} size={12} />
        </button>
        {children}
      </div>
      {expandedContent}
    </div>
  );
}
