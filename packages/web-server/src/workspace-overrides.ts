import { basename } from "node:path";
import {
  harnessIdSchema,
  projectHarnessSelectionSchema,
  type ProjectHarnessSelection,
} from "@codexhost/shared-contracts";

export interface WorkspaceHarnessPreference {
  selection: ProjectHarnessSelection;
  lastHarnessId?: string;
}

export function readHarnessPreference(raw: unknown): WorkspaceHarnessPreference {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { selection: { mode: "global" } };
  }
  const record = raw as Record<string, unknown>;
  const selection = projectHarnessSelectionSchema.safeParse(record.selection);
  if (!selection.success) return { selection: { mode: "global" } };
  const lastHarnessId = harnessIdSchema.safeParse(record.lastHarnessId);
  return lastHarnessId.success
    ? { selection: selection.data, lastHarnessId: String(lastHarnessId.data) }
    : { selection: selection.data };
}

export interface PinnedWorkspaceOverride {
  official: boolean;
  target: boolean;
  pinnedAt?: number;
}

export interface NativeTitleOverride {
  official: string;
  target: string;
}

export function readPinnedWorkspaceOverrides(
  raw: unknown,
): Record<string, PinnedWorkspaceOverride> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const valid: Record<string, PinnedWorkspaceOverride> = {};
  for (const [id, entry] of Object.entries(raw)) {
    if (
      entry &&
      typeof entry === "object" &&
      typeof (entry as PinnedWorkspaceOverride).official === "boolean" &&
      typeof (entry as PinnedWorkspaceOverride).target === "boolean"
    ) {
      const pinnedAt = (entry as PinnedWorkspaceOverride).pinnedAt;
      valid[id] =
        typeof pinnedAt === "number" && Number.isFinite(pinnedAt)
          ? {
              official: (entry as PinnedWorkspaceOverride).official,
              target: (entry as PinnedWorkspaceOverride).target,
              pinnedAt,
            }
          : {
              official: (entry as PinnedWorkspaceOverride).official,
              target: (entry as PinnedWorkspaceOverride).target,
            };
    }
  }
  return valid;
}

export function readCustomTitles(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const valid: Record<string, string> = {};
  for (const [id, title] of Object.entries(raw)) {
    if (typeof title === "string" && title.trim() !== "") valid[id] = title.trim();
  }
  return valid;
}

export function readNativeTitleOverrides(raw: unknown): Record<string, NativeTitleOverride> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const valid: Record<string, NativeTitleOverride> = {};
  for (const [id, entry] of Object.entries(raw)) {
    if (
      entry &&
      typeof entry === "object" &&
      typeof (entry as NativeTitleOverride).official === "string" &&
      typeof (entry as NativeTitleOverride).target === "string" &&
      (entry as NativeTitleOverride).target.trim() !== ""
    ) {
      valid[id] = {
        official: (entry as NativeTitleOverride).official,
        target: (entry as NativeTitleOverride).target.trim(),
      };
    }
  }
  return valid;
}

export function reconcileNativeTitleOverrides(
  saved: Record<string, NativeTitleOverride>,
  projects: readonly { id: string; name: string }[],
  workspaceIdOf: (projectId: string) => string,
): { valid: Record<string, NativeTitleOverride>; changed: boolean } {
  const valid: Record<string, NativeTitleOverride> = {};
  const projectByWorkspaceId = new Map(
    projects.map((project) => [workspaceIdOf(project.id), project]),
  );
  for (const [id, entry] of Object.entries(saved)) {
    const project = projectByWorkspaceId.get(id);
    if (!project || project.name === entry.target || project.name !== entry.official) continue;
    valid[id] = entry;
  }
  return {
    valid,
    changed: Object.keys(valid).length !== Object.keys(saved).length,
  };
}

export function nextCustomTitlesOnRename(
  existing: Record<string, string>,
  workspace: { workspaceId: string; path: string },
  trimmed: string,
  referenceProjectRoots: ReadonlySet<string>,
): Record<string, string> | undefined {
  const defaultTitle = basename(workspace.path) || workspace.path;
  const next = { ...existing };
  if (trimmed === defaultTitle && !referenceProjectRoots.has(workspace.path)) {
    delete next[workspace.workspaceId];
  } else {
    next[workspace.workspaceId] = trimmed;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/** Earlier defaults used the full path, a listing project's name, or a secondary root's basename. */
export function isLegacyDefaultTitle(
  title: string,
  path: string,
  listings: readonly { project: { name: string }; index: number }[],
): boolean {
  return (
    title === path ||
    listings.some(
      ({ project, index }) => title === project.name || (index !== 0 && title === basename(path)),
    )
  );
}

export function resolveSyncedWorkspaceTitle(
  workspace: { workspaceId: string; title: string; origin?: string },
  customTitles: Record<string, string>,
  incomingTitle: string | undefined,
  allowLegacyFallback = false,
): string {
  const customTitle = customTitles[workspace.workspaceId];
  if (customTitle !== undefined) return customTitle;
  if (incomingTitle && (workspace.origin !== "web" || allowLegacyFallback)) return incomingTitle;
  return workspace.title;
}

export function omitRecordKey<T>(
  record: Record<string, T> | undefined,
  key: string,
): Record<string, T> | undefined {
  if (!record) return undefined;
  const next = Object.fromEntries(Object.entries(record).filter(([id]) => id !== key));
  return Object.keys(next).length > 0 ? next : undefined;
}

export function pruneDeletedWorkspaceMetadata<
  TState extends {
    displayOrder?: string[];
    pinnedWorkspaceOverrides?: Record<string, unknown>;
    harnessPreferences?: Record<string, unknown>;
    customTitles?: Record<string, string>;
    nativeTitleOverrides?: Record<string, NativeTitleOverride>;
    projectSectionOverrides?: Record<string, unknown>;
    projectSectionOrder?: Record<string, string[]>;
    deletedPaths?: string[];
    items: { workspaceId: string }[];
  },
>(
  state: TState,
  workspaceId: string,
  workspacePath: string,
  normalized: {
    pinnedWorkspaceOverrides: Record<string, unknown>;
    harnessPreferences: Record<string, unknown>;
  },
): { state: TState; hadSectionOverride: boolean } {
  const {
    displayOrder: currentDisplayOrder,
    pinnedWorkspaceOverrides: _prevPins,
    harnessPreferences: _prevHarness,
    customTitles: prevCustomTitles,
    nativeTitleOverrides: prevNativeTitles,
    projectSectionOverrides: prevSectionOverrides,
    projectSectionOrder: prevSectionOrder,
    ...restState
  } = state;
  void _prevPins;
  void _prevHarness;
  const nextDisplayOrder = currentDisplayOrder?.filter((id) => id !== workspaceId);
  const nextPinned = omitRecordKey(normalized.pinnedWorkspaceOverrides, workspaceId);
  const nextHarness = omitRecordKey(normalized.harnessPreferences, workspaceId);
  const nextCustomTitles = omitRecordKey(readCustomTitles(prevCustomTitles), workspaceId);
  const nextNativeTitles = omitRecordKey(readNativeTitleOverrides(prevNativeTitles), workspaceId);
  const nextSectionOverrides = omitRecordKey(prevSectionOverrides, workspaceId);
  const nextSectionOrderEntries = Object.entries(prevSectionOrder ?? {}).flatMap(
    ([sectionId, ids]) => {
      const remaining = ids.filter((id) => id !== workspaceId);
      return remaining.length > 1 ? [[sectionId, remaining] as const] : [];
    },
  );
  const nextSectionOrder =
    nextSectionOrderEntries.length > 0 ? Object.fromEntries(nextSectionOrderEntries) : undefined;
  const hadSectionOverride =
    Object.keys(nextSectionOverrides ?? {}).length !==
      Object.keys(prevSectionOverrides ?? {}).length ||
    JSON.stringify(nextSectionOrder ?? {}) !== JSON.stringify(prevSectionOrder ?? {});
  const nextState = {
    ...restState,
    items: state.items.filter((item) => item.workspaceId !== workspaceId),
    deletedPaths: [...(state.deletedPaths ?? []), workspacePath],
    ...(nextDisplayOrder && nextDisplayOrder.length > 0 ? { displayOrder: nextDisplayOrder } : {}),
    ...(nextPinned ? { pinnedWorkspaceOverrides: nextPinned } : {}),
    ...(nextHarness ? { harnessPreferences: nextHarness } : {}),
    ...(nextCustomTitles ? { customTitles: nextCustomTitles } : {}),
    ...(nextNativeTitles ? { nativeTitleOverrides: nextNativeTitles } : {}),
    ...(nextSectionOverrides ? { projectSectionOverrides: nextSectionOverrides } : {}),
    ...(nextSectionOrder ? { projectSectionOrder: nextSectionOrder } : {}),
  } as TState;
  return { state: nextState, hadSectionOverride };
}
