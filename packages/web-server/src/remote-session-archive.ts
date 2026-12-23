/** Remote Peer tree archive orchestration and local archive-projection reconciliation. */

import type { ThreadArchiveOutcome } from "./ch-thread-tree.ts";
import type { PeerThreadSource } from "./peer-thread-source.ts";
import { RpcError, isMethodUnavailableError } from "./transport.ts";

export interface RemotePeerArchiveEntry {
  archived?: boolean | undefined;
  readonly row: { readonly status: { readonly type: string } };
  readonly view?: { readonly thread: { readonly status: { readonly type: string } } } | undefined;
}

export interface RemotePeerArchiveContext {
  readonly peerArchivedIds: Map<string, Set<string>>;
  readonly entries: ReadonlyMap<string, RemotePeerArchiveEntry>;
  readonly remoteSessionId: (hostId: string, threadId: string) => string;
  readonly invoke: (request: {
    kind: "archive";
    hostId: string;
    threadId: string;
    epoch: string;
    archived: boolean;
  }) => Promise<unknown>;
  readonly isArchiveDeletedReply: (reply: unknown) => boolean;
  readonly forgetDeletedPeerThread: (
    hostId: string,
    threadId: string,
    source: PeerThreadSource,
  ) => void;
  readonly syncArchives: () => void;
  readonly dropPeerPinnedThreads: (hostId: string, threadIds: readonly string[]) => boolean;
  readonly syncPins: () => void;
}

export async function archiveRemotePeerSession(
  context: RemotePeerArchiveContext,
  source: PeerThreadSource,
  hostId: string,
  threadId: string,
  epoch: string,
  archived: boolean,
): Promise<{ deletedRoot: boolean }> {
  const peerArchived = context.peerArchivedIds.get(hostId) ?? new Set<string>();
  const updated: string[] = [];
  const deleted: string[] = [];
  let rootArchiveSeqBefore = 0;
  const rootDeletedSince = (): boolean => {
    if (!archived) return false;
    const deletedSeq = source.lastDeletedSeq(threadId);
    return deletedSeq !== undefined && deletedSeq > rootArchiveSeqBefore;
  };
  const rootArchiveSuperseded = (): boolean => {
    if (!archived) return false;
    if (rootDeletedSince()) return true;
    const known = source.archiveState(threadId);
    if (known !== undefined && known.seq > rootArchiveSeqBefore && !known.archived) return true;
    const restored = source.lastRestoredSeq(threadId);
    return restored !== undefined && restored > rootArchiveSeqBefore;
  };
  const confirmRootOutcome = (outcome: ThreadArchiveOutcome): boolean => {
    if (outcome === "deleted") return true;
    if (outcome !== "archived") return false;
    return !rootArchiveSuperseded();
  };
  const setMemberArchived = async (memberId: string) => {
    const memberEntry = context.entries.get(context.remoteSessionId(hostId, memberId));
    const memberActive =
      memberEntry?.row.status.type === "active" ||
      memberEntry?.view?.thread.status.type === "active";
    if (archived && memberId !== threadId && memberActive)
      throw new RpcError("workspace/session-active", "Session is still running.", {
        activity: [],
      });
    if (memberId === threadId)
      rootArchiveSeqBefore = Math.max(
        source.archiveState(threadId)?.seq ?? 0,
        source.lastRestoredSeq(threadId) ?? 0,
        source.lastDeletedSeq(threadId) ?? 0,
      );
    const reply = await context.invoke({
      kind: "archive",
      hostId,
      threadId: memberId,
      epoch,
      archived,
    });
    if (archived && context.isArchiveDeletedReply(reply)) {
      deleted.push(memberId);
      return "deleted";
    }
    updated.push(memberId);
    return "archived";
  };
  try {
    await source.tree.archive(
      threadId,
      archived,
      peerArchived,
      setMemberArchived,
      undefined,
      confirmRootOutcome,
    );
  } catch (error) {
    if (updated.length === 0 && deleted.length === 0 && isMethodUnavailableError(error)) {
      await setMemberArchived(threadId);
    } else {
      throw error;
    }
  } finally {
    // A realtime restore or deletion of the root supersedes this write while descendants
    // run; keep the confirmed descendants, but do not write the stale root projection back.
    const supersededRoot = archived && updated.includes(threadId) && rootArchiveSuperseded();
    const deletedRoot = archived && updated.includes(threadId) && rootDeletedSince();
    const target = context.peerArchivedIds.get(hostId) ?? peerArchived;
    for (const memberId of updated) {
      if (supersededRoot && memberId === threadId) continue;
      if (archived) target.add(memberId);
      else target.delete(memberId);
      source.setArchived(memberId, archived);
      const memberEntry = context.entries.get(context.remoteSessionId(hostId, memberId));
      if (memberEntry) memberEntry.archived = archived;
    }
    if (supersededRoot) {
      target.delete(threadId);
      // A deleted root has no archive state left to restore.
      if (!deletedRoot) {
        source.setArchived(threadId, false);
        const rootEntry = context.entries.get(context.remoteSessionId(hostId, threadId));
        if (rootEntry) rootEntry.archived = false;
      }
    }
    context.peerArchivedIds.set(hostId, target);
    for (const memberId of deleted) {
      context.forgetDeletedPeerThread(hostId, memberId, source);
    }
    if (updated.length > 0 || deleted.length > 0) {
      context.syncArchives();
      if (
        archived &&
        updated.length > 0 &&
        context.dropPeerPinnedThreads(
          hostId,
          supersededRoot ? updated.filter((memberId) => memberId !== threadId) : updated,
        )
      ) {
        context.syncPins();
      }
    }
  }
  return { deletedRoot: deleted.includes(threadId) };
}
