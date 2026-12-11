import { useRef, type ReactNode } from "react";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type Modifier,
  type UniqueIdentifier,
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
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { MessageId } from "@deepseek-ai/dsh-llm/brand";
import css from "./QueueDock.module.css";

const verticalOnly: Modifier[] = [({ transform }) => ({ ...transform, x: 0 })];

export interface SortableQueueProps {
  ids: MessageId[];
  t: PropsLocale<"conversation">["t"];
  onMove: (itemId: MessageId, order: MessageId[]) => void;
  children: ReactNode;
}

export interface SortableQueueRowProps {
  id: MessageId;
  label: string;
  disabled: boolean;
  children: ReactNode;
}

export function DndSortableQueue({ ids, t, onMove, children }: SortableQueueProps): ReactNode {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const startOrder = useRef(ids);
  const sameOrder = () =>
    startOrder.current.length === ids.length && startOrder.current.every((id, i) => id === ids[i]);
  const announcePosition = (
    key: "queue.pickup" | "queue.move" | "queue.drop",
    id: UniqueIdentifier,
  ) => {
    const index = ids.findIndex((item) => item === id);
    return index < 0 ? undefined : t(key, { position: index + 1, count: ids.length });
  };
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={verticalOnly}
      accessibility={{
        screenReaderInstructions: { draggable: t("queue.reorderInstructions") },
        announcements: {
          onDragStart: ({ active }) => announcePosition("queue.pickup", active.id),
          onDragOver: ({ over }) =>
            over && sameOrder() ? announcePosition("queue.move", over.id) : undefined,
          onDragEnd: ({ over }) =>
            over && sameOrder()
              ? announcePosition("queue.drop", over.id)
              : t("queue.reorderCanceled"),
          onDragCancel: () => t("queue.reorderCanceled"),
        },
      }}
      onDragStart={() => {
        startOrder.current = ids;
      }}
      onDragEnd={({ active, over }) => {
        if (!over || active.id === over.id || !sameOrder()) return;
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

export function DndSortableQueueRow({
  id,
  label,
  disabled,
  children,
}: SortableQueueRowProps): ReactNode {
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
