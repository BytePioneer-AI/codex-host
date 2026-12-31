/** Sidebar drag-to-nest RPC registration for ChSessions. */
import {
  THREAD_TREE_ATTACH_METHOD,
  THREAD_TREE_DETACH_METHOD,
  clientThreadTreeAttachResultSchema,
  clientThreadTreeDetachResultSchema,
  webThreadTreeAttachRequestSchema,
  webThreadTreeDetachRequestSchema,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { ChThread } from "./ch-thread-types.ts";
import { requestOf } from "./store.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";

export interface AttachThreadParentRpcDeps {
  readonly host: ChHostClient;
  readonly id: (raw: string) => string;
  readonly hasDraft: (id: string) => boolean;
  readonly ancestorsOf: (id: string) => readonly string[];
  readonly getRow: (id: string) => ChThread | undefined;
  readonly setRow: (id: string, row: ChThread) => void;
  readonly hasRow: (id: string) => boolean;
  readonly getHarness: (id: string) => string | undefined;
  readonly hasHarness: (id: string) => boolean;
  readonly setHarness: (id: string, harnessId: string) => void;
  readonly hasPublishedCatalog: () => boolean;
  readonly isInPublishedCatalog: (id: string) => boolean;
  readonly isClosed: () => boolean;
  readonly refreshProjects: () => Promise<unknown>;
  readonly archivedSessionIds: () => readonly string[];
  readonly readThread: (id: string) => Promise<{ thread: ChThread; harnessId: string } | undefined>;
  readonly syncWorkspace: () => Promise<unknown>;
  readonly computeDescendantCounts: (archived: ReadonlySet<string>) => ReadonlyMap<string, number>;
  readonly setCatalogProjections: (
    id: string,
    row: ChThread,
    descendantCounts: ReadonlyMap<string, number>,
  ) => boolean;
  readonly publishDroppedCatalog: (
    row: ChThread,
    descendantCounts: ReadonlyMap<string, number>,
  ) => void;
  readonly emitAdded: (
    row: ChThread,
    harnessId: string,
    descendantCounts: ReadonlyMap<string, number>,
  ) => Promise<void>;
}

export function registerAttachThreadParentRpc(
  rpc: RpcRegistry,
  deps: AttachThreadParentRpcDeps,
): void {
  rpc.register("codexhost/attachThreadParent", async (args) => {
    const parsed = webThreadTreeAttachRequestSchema.safeParse(requestOf(args));
    if (!parsed.success)
      throw new RpcError("session/attach-invalid", "Invalid attach Thread request.");
    const id = deps.id(parsed.data.sessionId);
    const parentId = deps.id(parsed.data.parentSessionId);
    if (id === parentId)
      throw new RpcError("session/attach-invalid", "Session cannot be attached under itself.");
    if (deps.hasDraft(id) || deps.hasDraft(parentId)) {
      return { attached: false, parentThreadId: parentId, previousParentThreadId: null };
    }
    const oldAncestors = deps.ancestorsOf(id);
    const parentAncestors = deps.ancestorsOf(parentId);
    const priorSnapshots = new Map<
      string,
      { row: ChThread | undefined; harness: string | undefined }
    >();
    for (const targetId of new Set([id, parentId, ...oldAncestors, ...parentAncestors])) {
      priorSnapshots.set(targetId, {
        row: deps.getRow(targetId),
        harness: deps.getHarness(targetId),
      });
    }
    let raw: unknown;
    try {
      raw = await deps.host.request(THREAD_TREE_ATTACH_METHOD, {
        threadId: id,
        parentThreadId: parentId,
      });
    } catch (error) {
      if (error instanceof RpcError) {
        const hostCode = (error.details as { hostCode?: unknown } | undefined)?.hostCode;
        if (hostCode === -32601)
          throw new RpcError(
            "session/attach-unsupported",
            "Host does not support attaching Threads.",
          );
        if (/descendants|itself/i.test(error.message))
          throw new RpcError("session/attach-cycle", error.message);
        if (/remote peer/i.test(error.message))
          throw new RpcError("session/attach-peer-forbidden", error.message);
      }
      throw error;
    }
    const result = clientThreadTreeAttachResultSchema.parse(raw);
    for (const targetId of new Set([
      id,
      parentId,
      ...oldAncestors,
      ...(result.previousParentThreadId ? [result.previousParentThreadId] : []),
    ])) {
      const existing = priorSnapshots.get(targetId);
      priorSnapshots.set(targetId, {
        row: deps.getRow(targetId) ?? existing?.row,
        harness: deps.getHarness(targetId) ?? existing?.harness,
      });
    }
    const hadCatalog = deps.hasPublishedCatalog();
    let refreshed = false;
    await deps
      .refreshProjects()
      .then(() => {
        refreshed = true;
      })
      .catch(() => undefined);
    if (result.attached && refreshed && !deps.isClosed()) {
      const archived = new Set(deps.archivedSessionIds());
      const newAncestors = deps.ancestorsOf(id);
      const affectedIds = new Set<string>([
        id,
        parentId,
        ...oldAncestors,
        ...newAncestors,
        ...(result.previousParentThreadId ? [result.previousParentThreadId] : []),
      ]);
      const publishFallbackRow = async (
        targetId: string,
        fallbackRow: ChThread | undefined,
        fallbackHarness: string | undefined,
      ) => {
        if (archived.has(targetId) || (hadCatalog && deps.isInPublishedCatalog(targetId))) return;
        let row = deps.getRow(targetId) ?? fallbackRow;
        let harnessId = deps.getHarness(targetId) ?? fallbackHarness;
        if (!row || !harnessId) {
          const loaded = await deps.readThread(targetId).catch(() => undefined);
          if (loaded && loaded.thread.archived !== true) {
            row = loaded.thread;
            harnessId = loaded.harnessId;
          }
        }
        if (!row || !harnessId || deps.isClosed()) return;
        const restored = !deps.hasRow(targetId);
        if (restored) deps.setRow(targetId, row);
        if (!deps.hasHarness(targetId)) deps.setHarness(targetId, harnessId);
        if (restored) await deps.syncWorkspace().catch(() => undefined);
        const currentArchived = new Set(deps.archivedSessionIds());
        if (deps.isClosed() || currentArchived.has(targetId)) return;
        const descendantCounts = deps.computeDescendantCounts(currentArchived);
        if (!deps.setCatalogProjections(targetId, row, descendantCounts)) {
          deps.publishDroppedCatalog(row, descendantCounts);
        }
        await deps.emitAdded(row, harnessId, descendantCounts);
      };
      for (const targetId of affectedIds) {
        const prior = priorSnapshots.get(targetId);
        await publishFallbackRow(targetId, prior?.row, prior?.harness);
      }
    }
    return result;
  });
}

export function registerDetachThreadParentRpc(
  rpc: RpcRegistry,
  deps: AttachThreadParentRpcDeps,
): void {
  rpc.register("codexhost/detachThreadParent", async (args) => {
    const parsed = webThreadTreeDetachRequestSchema.safeParse(requestOf(args));
    if (!parsed.success)
      throw new RpcError("session/detach-invalid", "Invalid detach Thread request.");
    const id = deps.id(parsed.data.sessionId);
    if (deps.hasDraft(id)) return { detached: false, previousParentThreadId: null };
    let priorRow = deps.getRow(id);
    let priorHarness = deps.getHarness(id);
    let raw: unknown;
    try {
      raw = await deps.host.request(THREAD_TREE_DETACH_METHOD, { threadId: id });
    } catch (error) {
      if (error instanceof RpcError) {
        const hostCode = (error.details as { hostCode?: unknown } | undefined)?.hostCode;
        if (hostCode === -32601)
          throw new RpcError(
            "session/detach-unsupported",
            "Host does not support detaching delegated Threads.",
          );
        if (/remote peer/i.test(error.message))
          throw new RpcError("session/detach-peer-forbidden", error.message);
      }
      throw error;
    }
    const result = clientThreadTreeDetachResultSchema.parse(raw);
    priorRow = deps.getRow(id) ?? priorRow;
    priorHarness = deps.getHarness(id) ?? priorHarness;
    const hadCatalog = deps.hasPublishedCatalog();
    let refreshed = false;
    await deps
      .refreshProjects()
      .then(() => {
        refreshed = true;
      })
      .catch(() => undefined);
    if (
      result.detached &&
      refreshed &&
      !deps.isClosed() &&
      (!hadCatalog || !deps.isInPublishedCatalog(id))
    ) {
      const archived = new Set(deps.archivedSessionIds());
      if (!archived.has(id)) {
        let row = deps.getRow(id) ?? priorRow;
        let harnessId = deps.getHarness(id) ?? priorHarness;
        if (!row || !harnessId) {
          const loaded = await deps.readThread(id).catch(() => undefined);
          if (loaded && loaded.thread.archived !== true) {
            row = loaded.thread;
            harnessId = loaded.harnessId;
          }
        }
        if (row && harnessId && !deps.isClosed()) {
          const restored = !deps.hasRow(id);
          if (restored) deps.setRow(id, row);
          if (!deps.hasHarness(id)) deps.setHarness(id, harnessId);
          if (restored) await deps.syncWorkspace().catch(() => undefined);
          const currentArchived = new Set(deps.archivedSessionIds());
          if (!deps.isClosed() && !currentArchived.has(id)) {
            const descendantCounts = deps.computeDescendantCounts(currentArchived);
            if (!deps.setCatalogProjections(id, row, descendantCounts)) {
              deps.publishDroppedCatalog(row, descendantCounts);
            }
            await deps.emitAdded(row, harnessId, descendantCounts);
          }
        }
      }
    }
    return result;
  });
}
