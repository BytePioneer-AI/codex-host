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

export function of(
  row: ChThread,
  roleSnapshots: ReadonlyMap<string, ThreadRoleSnapshot>,
): ThreadRoleSnapshot | null {
  const parsed = threadRoleSnapshotSchema.safeParse(row.roleSnapshot);
  return parsed.success ? parsed.data : (roleSnapshots.get(row.id) ?? null);
}

export function syncInspected(
  resolved: string,
  inspection: { readonly roleSnapshot?: ThreadRoleSnapshot | undefined },
  roleSnapshots: Map<string, ThreadRoleSnapshot>,
  threads: RoleViewLookup,
): void {
  if (inspection.roleSnapshot) {
    roleSnapshots.set(resolved, inspection.roleSnapshot);
    const view = threads.view(resolved);
    if (view && !threadRoleSnapshotSchema.safeParse(view.thread.roleSnapshot).success) {
      view.log.setProjection("roleSnapshot", inspection.roleSnapshot);
    }
    return;
  }
  roleSnapshots.delete(resolved);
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

export function publishDropped(
  sessionId: string,
  seq: number | undefined,
  projections: Record<string, unknown>,
  controls: ReadonlySet<{ push(frame: Record<string, unknown>): void }>,
): number | undefined {
  if (seq === undefined) return undefined;
  for (const [key, value] of Object.entries(projections)) {
    for (const sink of controls) sink.push({ type: "projection", sessionId, key, value, seq });
  }
  return seq;
}
