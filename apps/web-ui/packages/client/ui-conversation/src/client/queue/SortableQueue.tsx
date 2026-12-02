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
import { IconQueueOutlineRegular } from "@deepseek-ai/dsh-client-ui-primitives";
import type { MessageId } from "@deepseek-ai/dsh-llm/brand";
import css from "./QueueDock.module.css";

const verticalOnly: Modifier[] = [({ transform }) => ({ ...transform, x: 0 })];

export function SortableQueue({
  ids,
  onMove,
  children,
}: {
  ids: MessageId[];
  onMove: (itemId: MessageId, order: MessageId[]) => void;
  children: ReactNode;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const startOrder = useRef(ids);
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={verticalOnly}
      onDragStart={() => {
        startOrder.current = ids;
      }}
      onDragEnd={({ active, over }) => {
        if (!over || active.id === over.id) return;
        const start = startOrder.current;
        if (start.length !== ids.length || start.some((id, i) => id !== ids[i])) return;
        const from = ids.findIndex((id) => id === active.id);
        const to = ids.findIndex((id) => id === over.id);
        if (from !== -1 && to !== -1) onMove(ids[from]!, arrayMove(ids, from, to));
      }}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        {children}
      </SortableContext>
    </DndContext>
  );
}

export function SortableQueueRow({
  id,
  label,
  disabled,
  children,
}: {
  id: MessageId;
  label: string;
  disabled: boolean;
  children: ReactNode;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled });
  return (
    <li
      ref={setNodeRef}
      className={css.row}
      data-dragging={isDragging || undefined}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        className={css.handle}
        {...attributes}
        {...listeners}
        disabled={disabled}
        aria-label={label}
        title={label}
      >
        <span className={css.grip} aria-hidden />
        <IconQueueOutlineRegular />
      </button>
      {children}
    </li>
  );
}
