/** Local Thread Role snapshot synchronization and catalog projection helpers for `ChSessions`. */
import { threadRoleSnapshotSchema, type ThreadRoleSnapshot } from "@codexhost/shared-contracts";
import type { ChThread } from "./ch-thread-view.ts";

interface RoleProjectionView {
  readonly thread: ChThread;
  readonly log: { setProjection(key: string, value: unknown): void };
}

interface RoleViewLookup {
  view(id: string): RoleProjectionView | undefined;
}

const roleRevisionsByMap = new WeakMap<Map<string, ThreadRoleSnapshot>, Map<string, number>>();

function revisionsFor(roleSnapshots: Map<string, ThreadRoleSnapshot>): Map<string, number> {
  let map = roleRevisionsByMap.get(roleSnapshots);
  if (!map) {
    map = new Map();
    roleRevisionsByMap.set(roleSnapshots, map);
  }
  return map;
}

export function revision(id: string, roleSnapshots: Map<string, ThreadRoleSnapshot>): number {
  return revisionsFor(roleSnapshots).get(id) ?? 0;
}

function bumpRevision(id: string, roleSnapshots: Map<string, ThreadRoleSnapshot>): void {
  const map = revisionsFor(roleSnapshots);
  map.set(id, (map.get(id) ?? 0) + 1);
}

export function of(
  row: ChThread,
  roleSnapshots: ReadonlyMap<string, ThreadRoleSnapshot>,
): ThreadRoleSnapshot | null {
  const parsed = threadRoleSnapshotSchema.safeParse(row.roleSnapshot);
  return parsed.success ? parsed.data : (roleSnapshots.get(row.id) ?? null);
}

export function syncInspected(
  resolved: string,
  inspection: { readonly roleSnapshot?: ThreadRoleSnapshot | null | undefined },
  roleSnapshots: Map<string, ThreadRoleSnapshot>,
  rows: Map<string, ChThread>,
  threads: RoleViewLookup,
  expectedRevision?: number,
): void {
  if (expectedRevision !== undefined && revision(resolved, roleSnapshots) !== expectedRevision) {
    const view = threads.view(resolved);
    if (view) {
      const confirmed = roleSnapshots.get(resolved) ?? null;
      if (confirmed) view.thread.roleSnapshot = confirmed;
      else delete view.thread.roleSnapshot;
      view.log.setProjection("roleSnapshot", confirmed);
    }
    return;
  }
  if (inspection.roleSnapshot) {
    roleSnapshots.set(resolved, inspection.roleSnapshot);
    const existing = rows.get(resolved);
    if (existing) {
      rows.set(resolved, { ...existing, roleSnapshot: inspection.roleSnapshot });
    }
    const view = threads.view(resolved);
    if (view) {
      view.thread.roleSnapshot = inspection.roleSnapshot;
      view.log.setProjection("roleSnapshot", inspection.roleSnapshot);
    }
    return;
  }
  if (inspection.roleSnapshot === undefined) return;
  let cleared = roleSnapshots.delete(resolved);
  const existing = rows.get(resolved);
  if (existing && existing.roleSnapshot !== undefined) {
    const { roleSnapshot: _previous, ...rest } = existing;
    rows.set(resolved, rest);
    cleared = true;
  }
  const view = threads.view(resolved);
  if (view) {
    if (view.thread.roleSnapshot !== undefined) {
      delete view.thread.roleSnapshot;
      cleared = true;
    }
    if (cleared) view.log.setProjection("roleSnapshot", null);
  }
}

export function apply(
  id: string,
  snapshot: ThreadRoleSnapshot | null,
  roleSnapshots: Map<string, ThreadRoleSnapshot>,
  rows: ReadonlyMap<string, ChThread>,
  threads: RoleViewLookup,
): {
  readonly id: string;
  readonly updated?: ChThread;
  readonly target?: ChThread;
  readonly dropped: boolean;
} {
  bumpRevision(id, roleSnapshots);
  if (snapshot) roleSnapshots.set(id, snapshot);
  else roleSnapshots.delete(id);
  const existing = rows.get(id);
  let updated: ChThread | undefined;
  if (existing) {
    const { roleSnapshot: _previous, ...rest } = existing;
    updated = snapshot ? { ...rest, roleSnapshot: snapshot } : rest;
  }
  const liveView = threads.view(id);
  if (liveView) {
    if (snapshot) liveView.thread.roleSnapshot = snapshot;
    else delete liveView.thread.roleSnapshot;
    liveView.log.setProjection("roleSnapshot", snapshot);
  }
  const target = updated ?? liveView?.thread;
  return {
    id,
    ...(updated !== undefined ? { updated } : {}),
    ...(target !== undefined ? { target } : {}),
    dropped: !liveView && updated !== undefined,
  };
}

export async function emitSummary(
  target: ChThread | undefined,
  summary: (target: ChThread) => Promise<unknown>,
  events: { emit(event: "api-session/added", payload: unknown): void },
  onError: () => void,
): Promise<void> {
  if (!target) return;
  try {
    events.emit("api-session/added", await summary(target));
  } catch {
    onError();
  }
}

export function syncViewRole(
  id: string,
  view: RoleProjectionView & {
    readonly ownerSnapshot?:
      | { readonly thread: { readonly roleSnapshot?: ThreadRoleSnapshot | null | undefined } }
      | undefined;
    readonly lastReadClearedRole?: boolean | undefined;
  },
  roleSnapshots: Map<string, ThreadRoleSnapshot>,
  rows: Map<string, ChThread>,
  threads: RoleViewLookup,
  expectedRevision?: number,
): void {
  if (expectedRevision !== undefined && revision(id, roleSnapshots) !== expectedRevision) {
    const confirmed = roleSnapshots.get(id) ?? null;
    if (confirmed) view.thread.roleSnapshot = confirmed;
    else delete view.thread.roleSnapshot;
    view.log.setProjection("roleSnapshot", confirmed);
    return;
  }
  if (view.ownerSnapshot !== undefined) {
    syncInspected(id, view.ownerSnapshot.thread, roleSnapshots, rows, threads);
  } else if (view.lastReadClearedRole === true) {
    syncInspected(id, { roleSnapshot: null }, roleSnapshots, rows, threads);
  }
  view.log.setProjection("roleSnapshot", of(view.thread, roleSnapshots));
}

export function syncAssignedThreadRole(
  target: ChThread,
  source: ChThread,
  log: { setProjection(key: string, value: unknown): void },
): void {
  Object.assign(target, source);
  if ((source as { roleSnapshot?: unknown }).roleSnapshot === null) {
    delete target.roleSnapshot;
    log.setProjection("roleSnapshot", null);
  }
}

export function mergeCatalogRoles(
  rows: ReadonlyMap<string, ChThread>,
  roleSnapshots: Map<string, ThreadRoleSnapshot>,
  startRevisions: ReadonlyMap<string, number>,
): void {
  for (const [id, currentRev] of revisionsFor(roleSnapshots)) {
    if ((startRevisions.get(id) ?? 0) === currentRev) continue;
    const row = rows.get(id);
    if (!row) continue;
    const confirmed = roleSnapshots.get(id);
    if (confirmed) row.roleSnapshot = confirmed;
    else delete row.roleSnapshot;
  }
}

export function sync(
  getState: () => readonly [
    Map<string, ChThread>,
    RoleViewLookup,
    { emit(event: "api-session/added", payload: unknown): void }?,
  ],
) {
  const roleSnapshots = new Map<string, ThreadRoleSnapshot>();
  return {
    of: (row: ChThread) => of(row, roleSnapshots),
    delete: (id: string) => {
      roleSnapshots.delete(id);
      revisionsFor(roleSnapshots).delete(id);
    },
    rev: (id: string) => revision(id, roleSnapshots),
    snap: () => new Map(revisionsFor(roleSnapshots)),
    merge: (rows: ReadonlyMap<string, ChThread>, startRevs: ReadonlyMap<string, number>) => {
      mergeCatalogRoles(rows, roleSnapshots, startRevs);
    },
    inspect: (
      resolved: string,
      inspection: { readonly roleSnapshot?: ThreadRoleSnapshot | null | undefined },
      expectedRevision?: number,
    ) => {
      const [rows, threads] = getState();
      syncInspected(resolved, inspection, roleSnapshots, rows, threads, expectedRevision);
    },
    view: (
      id: string,
      view: RoleProjectionView & {
        readonly ownerSnapshot?:
          | { readonly thread: { readonly roleSnapshot?: ThreadRoleSnapshot | null | undefined } }
          | undefined;
        readonly lastReadClearedRole?: boolean | undefined;
      },
      expectedRevision?: number,
    ) => {
      const [rows, threads] = getState();
      syncViewRole(id, view, roleSnapshots, rows, threads, expectedRevision);
    },
    apply: (id: string, snapshot: ThreadRoleSnapshot | null) => {
      const [rows, threads] = getState();
      return apply(id, snapshot, roleSnapshots, rows, threads);
    },
    emit: (
      target: ChThread | undefined,
      summary: (target: ChThread) => Promise<unknown>,
      refresh: () => Promise<unknown>,
    ) => {
      const [, , events] = getState();
      return events
        ? emitSummary(target, summary, events, () => void refresh().catch(() => undefined))
        : Promise.resolve();
    },
  };
}

export function publishDropped(
  sessionId: string,
  threads: { reserveDroppedProjectionSeq(id: string): number | undefined },
  projections: Record<string, unknown>,
  controls: ReadonlySet<{ push(frame: Record<string, unknown>): void }>,
): number | undefined {
  const seq = threads.reserveDroppedProjectionSeq(sessionId);
  if (seq === undefined) return undefined;
  for (const [key, value] of Object.entries(projections)) {
    for (const sink of controls) sink.push({ type: "projection", sessionId, key, value, seq });
  }
  return seq;
}
