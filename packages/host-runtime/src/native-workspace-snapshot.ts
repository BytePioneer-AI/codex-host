import path from "node:path";
import { homedir } from "node:os";
import { readDesktopGlobalState } from "@codexhost/desktop-control";
import type { StoredSectionPlacementV1, StoredThreadSummaryV1 } from "@codexhost/mapping-store";
import {
  clientWorkspaceSnapshotSchema,
  desktopProjectDefinitions,
  type ClientWorkspaceSnapshot,
} from "@codexhost/shared-contracts";

import { externalPinIds } from "./external-thread-pins.js";

/** Read Desktop's persisted projects, never infer them from execution cwd or write its file. */
export async function readNativeWorkspaceSnapshot(
  environment: NodeJS.ProcessEnv,
  nativeProjects?: ClientWorkspaceSnapshot["projects"],
): Promise<ClientWorkspaceSnapshot> {
  return workspaceSnapshot(await readDesktopWorkspaceState(environment), nativeProjects);
}

async function readDesktopWorkspaceState(environment: NodeJS.ProcessEnv) {
  const codexHome = environment.CODEX_HOME ?? path.join(homedir(), ".codex");
  const parsed = await readDesktopGlobalState(codexHome);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Invalid native workspace metadata");
  const state = parsed as Record<string, unknown>;
  const order = state["project-order"] ?? [];
  const local = state["local-projects"] ?? {};
  const assigned = state["thread-project-assignments"] ?? {};
  if (
    !Array.isArray(order) ||
    !order.every((id) => typeof id === "string") ||
    !local ||
    typeof local !== "object" ||
    Array.isArray(local) ||
    !assigned ||
    typeof assigned !== "object" ||
    Array.isArray(assigned)
  )
    throw new Error("Invalid native project metadata");
  const scope = `local:${path.resolve(codexHome)}`;
  const migration = state["app-server-project-id-by-legacy-project-id-by-host"];
  const aliases =
    migration && typeof migration === "object"
      ? (migration as Record<string, Record<string, unknown>>)[scope]
      : undefined;
  return { state, assigned, scope, aliases, local, order };
}

function workspaceSnapshot(
  {
    state,
    assigned,
    scope,
    aliases,
    local,
    order,
  }: Awaited<ReturnType<typeof readDesktopWorkspaceState>>,
  nativeProjects?: ClientWorkspaceSnapshot["projects"],
): ClientWorkspaceSnapshot {
  const nativeById = new Map(nativeProjects?.map((project) => [project.id, project]));
  const projectId = (id: unknown): string | undefined => {
    if (typeof id !== "string" || id === "") return undefined;
    if (!nativeProjects || nativeById.has(id)) return id;
    const mapped = aliases?.[id];
    return typeof mapped === "string" && nativeById.has(mapped) ? mapped : undefined;
  };
  const sectionProjects = Object.fromEntries(
    Object.entries(desktopSectionProjects(state)).map(([sectionId, projects]) => [
      sectionId,
      projects.flatMap((id) => projectId(id) ?? []),
    ]),
  );
  const pinnedProjects = desktopPinnedProjects(state, projectId);
  // Use Desktop labels only for the same project and root when project/list still shows
  // the folder name. A distinct native name may be a newer rename.
  const labels = new Map<string, string | undefined>();
  const registered = new Map<string, string>();
  if (nativeProjects) {
    for (const row of Object.values(local)) {
      const parsed = clientWorkspaceSnapshotSchema.shape.projects.element.safeParse(row);
      if (!parsed.success) continue;
      const { id, name, rootPaths } = parsed.data;
      const resolved = projectId(id);
      const native = resolved && nativeById.get(resolved);
      const root = rootPaths[0];
      if (!native || !root || native.rootPaths[0] !== root || !name.trim()) continue;
      registered.set(id, native.id);
      if (native.name !== path.basename(root)) continue;
      // Multiple legacy IDs can map to one native project. Don't guess between aliases.
      labels.set(native.id, labels.has(native.id) ? undefined : name);
    }
  }
  // project/list also includes projects created outside Desktop. Never narrow that catalog:
  // it is still needed for thread ownership, exact-root lookup and duplicate prevention.
  const sidebar = desktopOwnerAtom(state, "unified-sidebar-project-order-v1");
  let desktopSidebarProjectIds: string[] | undefined;
  if (
    registered.size > 0 &&
    registered.size === Object.keys(local).length &&
    Array.isArray(state["project-order"]) &&
    pinnedProjects &&
    Array.isArray(sidebar) &&
    sidebar.every((key) => typeof key === "string")
  ) {
    // An order can contain stale aliases and non-Codex items. Only registered legacy
    // IDs, or direct native IDs explicitly present in Desktop, can establish membership.
    const ids = new Set<string>();
    const include = (id: string) => {
      const resolved = registered.get(id) ?? (nativeById.has(id) ? id : undefined);
      if (resolved) ids.add(resolved);
    };
    for (const key of sidebar) {
      if (key.startsWith(PROJECT_ITEM_PREFIX)) include(key.slice(PROJECT_ITEM_PREFIX.length));
    }
    for (const id of order) include(id);
    for (const id of pinnedProjects) ids.add(id);
    for (const section of Object.values(sectionProjects)) for (const id of section) ids.add(id);
    // Partial orders are common during migration. Do not lose registered but unranked rows.
    if (ids.size) desktopSidebarProjectIds = [...new Set([...ids, ...registered.values()])];
  }
  return clientWorkspaceSnapshotSchema.parse({
    projects:
      nativeProjects?.map((project) => {
        const name = labels.get(project.id);
        return name ? { ...project, name } : project;
      }) ?? desktopProjectDefinitions(state, scope),
    ...(nativeProjects ? { nativeProjects: true } : {}),
    ...(desktopSidebarProjectIds ? { desktopSidebarProjectIds } : {}),
    assignments: Object.fromEntries(
      Object.entries(assigned).flatMap(([id, value]) => {
        if (!value || typeof value !== "object") return [];
        const entry = value as Record<string, unknown>;
        const project = projectId(entry.projectId);
        return entry.projectKind === "local" && project ? [[id, project]] : [];
      }),
    ),
    projectless: state["projectless-thread-ids"] ?? [],
    pinned: [],
    ...(Object.keys(sectionProjects).length > 0 ? { sectionProjects } : {}),
    ...(pinnedProjects !== undefined ? { pinnedProjects } : {}),
  });
}

const PROJECT_ITEM_PREFIX = "codex:project:";

function desktopOwnerAtom(state: Record<string, unknown>, key: string): unknown {
  const owner = state["electron-renderer-content-owner"];
  const atoms = typeof owner === "string" ? state[`electron-owner-atoms:${owner}`] : undefined;
  return atoms && typeof atoms === "object" && !Array.isArray(atoms)
    ? (atoms as Record<string, unknown>)[key]
    : undefined;
}

/** The sidebar orders pins, but only pinned-project-ids grants membership. */
function desktopPinnedProjects(
  state: Record<string, unknown>,
  projectId: (id: unknown) => string | undefined,
): string[] | undefined {
  const pins = state["pinned-project-ids"];
  if (!Array.isArray(pins)) return undefined;
  const remaining = new Set<string>();
  for (const raw of pins) {
    const id = projectId(raw);
    if (id) remaining.add(id);
  }
  const order = desktopOwnerAtom(state, "unified-sidebar-pinned-order-v1");
  if (!Array.isArray(order)) return [...remaining];
  const ordered: string[] = [];
  for (const key of order) {
    if (typeof key !== "string" || !key.startsWith(PROJECT_ITEM_PREFIX)) continue;
    const id = projectId(key.slice(PROJECT_ITEM_PREFIX.length));
    if (id && remaining.delete(id)) ordered.push(id);
  }
  return [...ordered, ...remaining];
}

/**
 * Projects in each Desktop custom section, keyed by the section's official ID.
 *
 * The official app-server stores section definitions and Thread members only. Desktop keeps
 * project members in the signed-in owner's renderer atom `sidebar-custom-sections-v3`, one
 * entry per account, and links each logical section to its official section through
 * `hostSectionIds.local`. That atom is private and versioned, so a missing or reshaped atom
 * yields no project sections instead of failing the project snapshot. A known section with
 * no local project members has an explicit empty list.
 */
function desktopSectionProjects(state: Record<string, unknown>): Record<string, string[]> {
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const accounts = desktopOwnerAtom(state, "sidebar-custom-sections-v3");
  const sections: Record<string, string[]> = Object.create(null);
  if (!record(accounts)) return sections;
  for (const account of Object.values(accounts)) {
    if (!record(account) || !Array.isArray(account.sections)) continue;
    for (const section of account.sections) {
      if (!record(section) || !record(section.hostSectionIds) || !Array.isArray(section.itemKeys))
        continue;
      const id = section.hostSectionIds.local;
      // Prefer the first nonempty project list when accounts repeat an official section.
      if (typeof id !== "string" || id === "" || sections[id]?.length) continue;
      const projects = section.itemKeys.flatMap((key) =>
        typeof key === "string" &&
        key.startsWith(PROJECT_ITEM_PREFIX) &&
        key.length > PROJECT_ITEM_PREFIX.length
          ? [key.slice(PROJECT_ITEM_PREFIX.length)]
          : [],
      );
      if (
        projects.length > 0 ||
        section.itemKeys.every(
          (key) => typeof key === "string" && key !== "" && key !== PROJECT_ITEM_PREFIX,
        )
      )
        sections[id] = projects;
    }
  }
  return sections;
}

/** Combine requested native GUI facts with this owner's canonical no-project records. */
export async function readExternalWorkspaceSnapshot(
  environment: NodeJS.ProcessEnv,
  threads: readonly StoredThreadSummaryV1[],
  placements: readonly StoredSectionPlacementV1[],
  nativeThreadIds: readonly string[] = [],
  nativeProjects?: ClientWorkspaceSnapshot["projects"],
  extraProjectlessThreadIds: readonly string[] = [],
  allowEmptyNativeFallback = false,
): Promise<ClientWorkspaceSnapshot> {
  const desktop = await readDesktopWorkspaceState(environment);
  const legacy =
    allowEmptyNativeFallback && nativeProjects?.length === 0
      ? workspaceSnapshot(desktop)
      : undefined;
  const fallback = legacy && legacy.projects.length > 0 ? legacy : undefined;
  const snapshot = fallback ?? workspaceSnapshot(desktop, nativeProjects);
  const owned = new Set([
    ...threads.map((thread) => String(thread.hostThreadId)),
    ...nativeThreadIds,
  ]);
  const assignments = Object.fromEntries(
    Object.entries(snapshot.assignments).filter(([id]) => snapshot.nativeProjects || owned.has(id)),
  );
  const projectless = new Set(
    snapshot.projectless.filter((id) => owned.has(id) && !assignments[id]),
  );
  const projectIds = new Set(snapshot.projects.map((project) => project.id));
  const legacyByNativeId = new Map<string, string | undefined>();
  const { aliases } = desktop;
  if (fallback && aliases && typeof aliases === "object" && !Array.isArray(aliases)) {
    for (const { id } of fallback.projects) {
      const nativeId = aliases[id];
      if (typeof nativeId === "string" && nativeId)
        legacyByNativeId.set(nativeId, legacyByNativeId.has(nativeId) ? undefined : id);
    }
  }
  for (const thread of threads) {
    let projectId = thread.projectId;
    if (projectId && (snapshot.nativeProjects || fallback) && !projectIds.has(projectId))
      projectId = legacyByNativeId.get(projectId);
    if (projectId) {
      assignments[thread.hostThreadId] = projectId;
      projectless.delete(thread.hostThreadId);
    } else if (thread.projectlessWorkspace && !assignments[thread.hostThreadId]) {
      projectless.add(thread.hostThreadId);
    }
  }
  for (const threadId of extraProjectlessThreadIds) {
    if (!assignments[threadId]) {
      projectless.add(threadId);
    }
  }
  return {
    ...snapshot,
    ...(fallback ? { nativeProjectsEmpty: true } : {}),
    assignments,
    projectless: [...projectless],
    pinned: externalPinIds(threads, placements),
  };
}
