/** Pure sender-filtering helpers for Group Chat messages, live entries, and filter menu options. */
import type { GroupMember, GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import { visibleRoomMembers } from "./derive.ts";

export const USER_SENDER_FILTER_ID = "__user__";
export const EMPTY_SENDER_FILTER: ReadonlySet<string> = new Set();
export const EMPTY_SENDER_FILTER_OPTIONS: readonly GroupSenderFilterOption[] = [];
export const noopToggleSenderFilter = (_senderId: string): void => {};
export const noopClearSenderFilter = (): void => {};

export interface GroupSenderFilterOption {
  readonly id: string;
  readonly kind: "user" | "member";
  readonly label: string;
  readonly member?: GroupMember | undefined;
  readonly removed: boolean;
  readonly muted: boolean;
}

export interface BuildGroupSenderFilterOptionsInput {
  readonly room: GroupRoom;
  readonly messages: readonly GroupMessage[];
  readonly youLabel: string;
  readonly fallbackAgentLabel?: string | undefined;
  readonly selectedIds?: ReadonlySet<string> | undefined;
}

/**
 * Build sender filter options in stable display order:
 * "You" first, then active/muted room members, then any removed members who have spoken in loaded messages.
 */
export function buildGroupSenderFilterOptions({
  room,
  messages,
  youLabel,
  fallbackAgentLabel = "Agent",
  selectedIds,
}: BuildGroupSenderFilterOptionsInput): GroupSenderFilterOption[] {
  const options: GroupSenderFilterOption[] = [
    {
      id: USER_SENDER_FILTER_ID,
      kind: "user",
      label: youLabel,
      removed: false,
      muted: false,
    },
  ];

  const visibleMembers = visibleRoomMembers(room);
  const visibleIds = new Set<string>();
  for (const member of visibleMembers) {
    visibleIds.add(member.memberId);
    options.push({
      id: member.memberId,
      kind: "member",
      label: member.displayName,
      member,
      removed: false,
      muted: member.status === "muted",
    });
  }

  const spokenRemovedNames = new Map<string, string>();
  for (const msg of messages) {
    if (msg.senderType !== "agent" || msg.senderMemberId === undefined) continue;
    if (visibleIds.has(msg.senderMemberId)) continue;
    const trimmedName = msg.senderName?.trim();
    spokenRemovedNames.set(
      msg.senderMemberId,
      trimmedName && trimmedName.length > 0 ? trimmedName : fallbackAgentLabel,
    );
  }

  const addedRemovedIds = new Set<string>();
  for (const member of room.members) {
    if (member.status !== "removed") continue;
    if (!spokenRemovedNames.has(member.memberId) && !selectedIds?.has(member.memberId)) continue;
    addedRemovedIds.add(member.memberId);
    options.push({
      id: member.memberId,
      kind: "member",
      label: member.displayName,
      member,
      removed: true,
      muted: false,
    });
  }

  for (const [memberId, label] of spokenRemovedNames) {
    if (addedRemovedIds.has(memberId)) continue;
    options.push({
      id: memberId,
      kind: "member",
      label,
      removed: true,
      muted: false,
    });
  }

  return options;
}

/** Whether a GroupMessage matches the active sender filter (empty set = show all including system). */
export function matchesSenderFilter(msg: GroupMessage, selectedIds: ReadonlySet<string>): boolean {
  if (selectedIds.size === 0) return true;
  if (msg.senderType === "user") return selectedIds.has(USER_SENDER_FILTER_ID);
  if (msg.senderType === "agent") {
    return msg.senderMemberId !== undefined && selectedIds.has(msg.senderMemberId);
  }
  return false;
}

/** Filter loaded GroupMessages by selected sender IDs (returns original reference when empty). */
export function filterGroupMessages(
  messages: readonly GroupMessage[],
  selectedIds: ReadonlySet<string>,
): readonly GroupMessage[] {
  if (selectedIds.size === 0) return messages;
  return messages.filter((msg) => matchesSenderFilter(msg, selectedIds));
}

/** Filter live observer entries by selected member IDs (returns original reference when empty). */
export function filterGroupLiveEntries<
  T extends { readonly member: Pick<GroupMember, "memberId"> },
>(entries: readonly T[], selectedIds: ReadonlySet<string>): readonly T[] {
  if (selectedIds.size === 0) return entries;
  return entries.filter((entry) => selectedIds.has(entry.member.memberId));
}

/** Toggle one sender ID inside the active selection set (supports single and multi-select). */
export function toggleSenderFilter(
  selectedIds: ReadonlySet<string>,
  senderId: string,
): ReadonlySet<string> {
  const next = new Set(selectedIds);
  if (next.has(senderId)) {
    next.delete(senderId);
  } else {
    next.add(senderId);
  }
  return next;
}

/** Reset the active sender filter back to all messages. */
export function clearSenderFilter(): ReadonlySet<string> {
  return EMPTY_SENDER_FILTER;
}

/** Deterministic key representing the current sender filter selection for scroll/hydration state. */
export function serializeSenderFilterKey(selectedIds: ReadonlySet<string>): string {
  if (selectedIds.size === 0) return "";
  return Array.from(selectedIds).sort().join(",");
}

/** Format selected sender display labels in option order for compact banners and tooltips. */
export function formatSelectedSenderLabels(
  options: readonly GroupSenderFilterOption[],
  selectedIds: ReadonlySet<string>,
  separator: string,
  fallbackMembers?: readonly GroupMember[],
): string {
  if (selectedIds.size === 0) return "";
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const option of options) {
    if (!selectedIds.has(option.id)) continue;
    seen.add(option.id);
    labels.push(option.label);
  }
  if (fallbackMembers !== undefined && seen.size < selectedIds.size) {
    for (const member of fallbackMembers) {
      if (!selectedIds.has(member.memberId) || seen.has(member.memberId)) continue;
      seen.add(member.memberId);
      labels.push(member.displayName);
    }
  }
  return labels.join(separator);
}
