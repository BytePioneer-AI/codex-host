import { useEffect, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import {
  closestCenter,
  DndContext,
  type DndContextProps,
  KeyboardSensor,
  MouseSensor,
  pointerWithin,
  TouchSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { GroupMember, GroupRoom } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { visibleRoomMembers } from "./derive.ts";
import type { MemberOrder } from "./group-members.ts";

interface MemberDrag {
  readonly ref: (node: HTMLElement | null) => void;
  readonly style: CSSProperties;
  readonly handle: React.ComponentPropsWithRef<"button">;
}

interface ListProps {
  readonly room: GroupRoom;
  readonly order: MemberOrder;
  readonly t: TranslateNS<"codexhostGroups">;
  readonly className: string;
  readonly activeOnly?: boolean;
  readonly vertical?: boolean;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly children: (member: GroupMember, drag: MemberDrag) => ReactNode;
}

export function memberSortTransition(transition: string | undefined, reducedMotion: boolean) {
  if (!transition) return undefined;
  if (reducedMotion) return "none";
  // dnd-kit uses a zero-duration frame to position items before animating them.
  if (transition.includes(" 0ms ")) return transition;
  return "transform var(--dsw-duration-normal) var(--dsw-ease-snappy)";
}

function SortableMember({
  member,
  children,
}: {
  member: GroupMember;
  children: ListProps["children"];
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: member.memberId });

  // Keep Escape available to the sensor before the management dialog handles it.
  useEffect(() => {
    if (!isDragging) return;
    const keepOpen = (event: KeyboardEvent) => {
      if (event.key === "Escape") event.preventDefault();
    };
    document.addEventListener("keydown", keepOpen, true);
    return () => document.removeEventListener("keydown", keepOpen, true);
  }, [isDragging]);

  return children(member, {
    ref: setNodeRef,
    style: {
      transform: CSS.Translate.toString(transform),
      transition: memberSortTransition(
        transition,
        !!transition && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true,
      ),
      zIndex: isDragging ? 1 : undefined,
    },
    handle: { ...attributes, ...listeners, ref: setActivatorNodeRef },
  });
}

export function SortableMemberList({
  room,
  order,
  t,
  activeOnly,
  vertical,
  leading,
  trailing,
  children,
  ...props
}: ListProps) {
  const saved = useSyncExternalStore(order.subscribe, order.getSnapshot);
  const roster = visibleRoomMembers(room, saved);
  const members = activeOnly ? roster.filter((member) => member.status === "active") : roster;
  const ids = members.map((member) => member.memberId);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      keyboardCodes: { start: ["Space"], end: ["Space", "Enter", "Tab"], cancel: ["Escape"] },
    }),
  );
  const position = (id: string | number, target: string | number) => {
    const member = members.find((item) => item.memberId === id);
    const index = ids.indexOf(String(target));
    if (!member || index < 0) return;
    return t("member.reorderPosition", {
      name: member.displayName,
      position: String(index + 1),
      count: String(ids.length),
    });
  };
  const context: DndContextProps = {
    sensors,
    collisionDetection: (args) =>
      args.pointerCoordinates ? pointerWithin(args) : closestCenter(args),
    accessibility: {
      screenReaderInstructions: { draggable: t("member.reorderHint") },
      announcements: {
        onDragStart: ({ active }) => position(active.id, active.id),
        onDragOver: ({ active, over }) => (over ? position(active.id, over.id) : undefined),
        onDragEnd: ({ active, over }) => position(active.id, over?.id ?? active.id),
        onDragCancel: ({ active }) => position(active.id, active.id),
      },
    },
    onDragEnd: ({ active, over }) => {
      if (!over) return;
      order.move(
        ids,
        String(active.id),
        String(over.id),
        activeOnly ? roster.map((member) => member.memberId) : undefined,
      );
    },
  };
  return (
    <DndContext key={room.roomId} {...context}>
      <SortableContext
        items={ids}
        strategy={vertical ? verticalListSortingStrategy : horizontalListSortingStrategy}
      >
        <div {...props} role="list">
          {leading}
          {members.map((member) => (
            <SortableMember key={member.memberId} member={member}>
              {children}
            </SortableMember>
          ))}
          {trailing}
        </div>
      </SortableContext>
    </DndContext>
  );
}
