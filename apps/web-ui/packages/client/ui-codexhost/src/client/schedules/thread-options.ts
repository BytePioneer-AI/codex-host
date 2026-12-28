/** Pure selectable-thread list builder for the Scheduled Tasks editor drawer. */
import type { GroupRoom } from "@codexhost/shared-contracts";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import type { SelectFieldOption } from "../SelectField.tsx";
import { collectHiddenGroupThreadIds } from "../groups/subsessions.ts";

export interface BuildScheduleThreadOptionsInput {
  readonly sessionsById: SessionListState["byId"];
  readonly archivedSessionIds: readonly string[];
  readonly rooms: readonly GroupRoom[];
  readonly selectedThreadId: string;
  readonly selectedThreadTitleSnapshot?: string | undefined;
  readonly untitledLabel: string;
}

function hasThreadTreeParent(summary: SessionSummary): boolean {
  const parent = summary.projectionValues?.threadTreeParent;
  return typeof parent === "string" && parent.trim().length > 0;
}

function isHiddenFromSidebar(summary: SessionSummary): boolean {
  return summary.projectionValues?.sessionListMetadata?.showInSidebar === false;
}

/**
 * Derive direct-chat thread options matching the sidebar's top-level visibility:
 * excludes blank, subagent, archived, `showInSidebar: false`, hidden group-member,
 * and delegated child (`threadTreeParent != null`) sessions, while preserving
 * `selectedThreadId` so existing schedules bound to a filtered or unloaded thread
 * still display cleanly when edited.
 */
export function buildScheduleThreadOptions({
  sessionsById,
  archivedSessionIds,
  rooms,
  selectedThreadId,
  selectedThreadTitleSnapshot,
  untitledLabel,
}: BuildScheduleThreadOptionsInput): readonly SelectFieldOption<string>[] {
  const archivedIds = archivedSessionIds.length > 0 ? new Set<string>(archivedSessionIds) : null;
  const hiddenGroupIds = rooms.length > 0 ? collectHiddenGroupThreadIds(rooms) : null;

  const list: SessionSummary[] = [];
  for (const item of Object.values(sessionsById)) {
    if (item === undefined) continue;
    const isSelected = selectedThreadId !== "" && String(item.id) === selectedThreadId;
    if (!isSelected) {
      if (item.blank || item.origin === "subagent") continue;
      if (archivedIds !== null && archivedIds.has(String(item.id))) continue;
      if (isHiddenFromSidebar(item)) continue;
      if (hiddenGroupIds !== null && hiddenGroupIds.has(item.id)) continue;
      if (hasThreadTreeParent(item)) continue;
    }
    list.push(item);
  }

  list.sort((a, b) => b.updatedAt - a.updatedAt);

  const options: SelectFieldOption<string>[] = [];
  let hasSelected = false;
  for (const item of list) {
    const id = String(item.id);
    if (id === selectedThreadId) hasSelected = true;
    const title = item.displayTitle?.trim() || item.title?.trim() || untitledLabel;
    const folder = item.cwd ? workspaceTitleOf(item.cwd) || item.cwd : undefined;
    const remoteName = item.projectionValues?.remoteHost?.displayName;
    const description = [remoteName, folder].filter(Boolean).join(" · ") || undefined;
    options.push({
      value: id,
      label: title,
      ...(description ? { description } : {}),
    });
  }

  if (selectedThreadId !== "" && !hasSelected) {
    options.unshift({
      value: selectedThreadId,
      label: selectedThreadTitleSnapshot || selectedThreadId,
    });
  }

  return options;
}
