import { useEffect } from "react";
import { DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { DragDropVerticalIcon } from "@hugeicons/core-free-icons";
import {
  IconCheckOutlineMedium,
  settingsControlStyles,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import clsx from "clsx";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { SidebarNavigationEntry } from "./contract/slots.ts";
import css from "./NavigationVisibilityRow.module.css";

function Entry({
  id,
  label,
  handleLabel,
  visible,
  onToggle,
}: {
  id: string;
  label: string;
  handleLabel: string;
  visible: boolean;
  onToggle: () => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });

  // Let dnd-kit cancel the drag before the settings dialog consumes Escape.
  useEffect(() => {
    if (!isDragging) return;
    const keepSettingsOpen = (event: KeyboardEvent) => {
      if (event.key === "Escape") event.preventDefault();
    };
    document.addEventListener("keydown", keepSettingsOpen, true);
    return () => document.removeEventListener("keydown", keepSettingsOpen, true);
  }, [isDragging]);

  return (
    <div
      ref={setNodeRef}
      className={clsx(css.pill, visible ? settingsControlStyles.control : css.pillUnselected)}
      data-dragging={isDragging || undefined}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        className={css.handle}
        aria-label={handleLabel}
        {...attributes}
        {...listeners}
      >
        <UiIcon icon={DragDropVerticalIcon} size={14} />
      </button>
      <button
        type="button"
        className={css.toggle}
        aria-pressed={visible}
        onClick={onToggle}
        title={label}
      >
        <span className={css.pillLabel}>{label}</span>
        {visible && <IconCheckOutlineMedium size={13} />}
      </button>
    </div>
  );
}

export default function NavigationEntryGrid({
  entries,
  hidden,
  setEntryVisible,
  setEntryOrder,
  t,
}: PropsLocale<"sidebar"> & {
  entries: readonly SidebarNavigationEntry[];
  hidden: ReadonlySet<string>;
  setEntryVisible: (id: string, visible: boolean) => void;
  setEntryOrder: (ids: readonly string[]) => void;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const ids = entries.map(({ id }) => id);
  return (
    <DndContext
      sensors={sensors}
      onDragEnd={({ active, over }) => {
        if (!over || active.id === over.id) return;
        const from = ids.findIndex((id) => id === active.id);
        const to = ids.findIndex((id) => id === over.id);
        if (from >= 0 && to >= 0) setEntryOrder(arrayMove(ids, from, to));
      }}
    >
      <SortableContext items={ids}>
        <div className={css.pills} role="group" aria-label={t("panels.settings.title")}>
          {entries.map(({ id, label }) => (
            <Entry
              key={id}
              id={id}
              label={label}
              handleLabel={t("panels.settings.reorder", { label })}
              visible={!hidden.has(id)}
              onToggle={() => setEntryVisible(id, hidden.has(id))}
            />
          ))}
        </div>
      </SortableContext>
    </DndContext>
  );
}
