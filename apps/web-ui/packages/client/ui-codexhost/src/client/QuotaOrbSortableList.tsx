import { useEffect, type CSSProperties, type ReactNode } from "react";
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DndContextProps,
  type Modifier,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { OpsAccountQuota } from "./ops-strip-model.ts";

const verticalOnly: Modifier[] = [({ transform }) => ({ ...transform, x: 0 })];

export interface QuotaOrbItemDrag {
  readonly ref: (node: HTMLElement | null) => void;
  readonly style: CSSProperties;
  readonly dragging: boolean;
  readonly handle: React.ComponentPropsWithRef<"button">;
}

interface QuotaOrbSortableListProps extends Pick<PropsLocale<"codexhostImport">, "t"> {
  readonly accounts: readonly OpsAccountQuota[];
  readonly sortableKeys: readonly string[];
  readonly onReorder: (activeKey: string, overKey: string) => void;
  readonly children: ReactNode;
}

interface QuotaOrbSortableItemProps {
  readonly id: string;
  readonly disabled?: boolean;
  readonly children: (drag: QuotaOrbItemDrag) => ReactNode;
}

function sortTransition(
  transition: string | undefined,
  reducedMotion: boolean,
): string | undefined {
  if (!transition) return undefined;
  if (reducedMotion) return "none";
  if (transition.includes(" 0ms ")) return transition;
  return "transform var(--dsw-duration-normal) var(--dsw-ease-snappy)";
}

export function QuotaOrbSortableItem({
  id,
  disabled = false,
  children,
}: QuotaOrbSortableItemProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled });

  // Let Escape cancel an active keyboard drag without dismissing the enclosing popover.
  useEffect(() => {
    if (!isDragging) return;
    const keepPopoverOpen = (event: KeyboardEvent) => {
      if (event.key === "Escape") event.preventDefault();
    };
    document.addEventListener("keydown", keepPopoverOpen, true);
    return () => document.removeEventListener("keydown", keepPopoverOpen, true);
  }, [isDragging]);

  const reducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

  return children({
    ref: setNodeRef,
    style: {
      transform: CSS.Translate.toString(transform),
      transition: sortTransition(transition, reducedMotion),
      zIndex: isDragging ? 2 : undefined,
    },
    dragging: isDragging,
    handle: { ...attributes, ...listeners, ref: setActivatorNodeRef },
  });
}

export function QuotaOrbSortableList({
  t,
  accounts,
  sortableKeys,
  onReorder,
  children,
}: QuotaOrbSortableListProps) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: { start: ["Space"], end: ["Space", "Enter", "Tab"], cancel: ["Escape"] },
    }),
  );

  const announcePosition = (
    activeId: string | number,
    targetId: string | number,
  ): string | undefined => {
    const account = accounts.find((item) => item.accountKey === activeId);
    const index = sortableKeys.indexOf(String(targetId));
    if (!account || index < 0) return undefined;
    return t("opsStrip.orbReorderPosition", {
      name: account.harnessName,
      position: String(index + 1),
      count: String(sortableKeys.length),
    });
  };

  const contextProps: DndContextProps = {
    sensors,
    collisionDetection: closestCenter,
    modifiers: verticalOnly,
    accessibility: {
      screenReaderInstructions: { draggable: t("opsStrip.orbReorderHint") },
      announcements: {
        onDragStart: ({ active }) => announcePosition(active.id, active.id),
        onDragOver: ({ active, over }) => (over ? announcePosition(active.id, over.id) : undefined),
        onDragEnd: ({ active, over }) => announcePosition(active.id, over?.id ?? active.id),
        onDragCancel: ({ active }) => announcePosition(active.id, active.id),
      },
    },
    onDragEnd: ({ active, over }) => {
      if (over && active.id !== over.id) {
        onReorder(String(active.id), String(over.id));
      }
    },
  };

  return (
    <DndContext {...contextProps}>
      <SortableContext items={[...sortableKeys]} strategy={verticalListSortingStrategy}>
        {children}
      </SortableContext>
    </DndContext>
  );
}
