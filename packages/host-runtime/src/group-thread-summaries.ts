import {
  isRemoteGroupMember,
  type GroupRoom,
  type GroupsListParams,
  type GroupsListResult,
  type HarnessId,
  type HostThreadId,
} from "@codexhost/shared-contracts";

export interface ThreadSummaryReader {
  readThreadSummaries?(
    threads: ReadonlyMap<HostThreadId, HarnessId | undefined>,
  ): Promise<GroupsListResult["threads"]>;
  diagnose(error: unknown): void;
}

/** Add current and former local member Threads to a groups/list result when the client asks. */
export async function withThreadSummaries(
  rooms: GroupRoom[],
  { includeThreads }: GroupsListParams,
  reader: ThreadSummaryReader,
): Promise<GroupsListResult> {
  if (!includeThreads || !reader.readThreadSummaries) return { rooms };
  const threads = new Map<HostThreadId, HarnessId | undefined>();
  for (const room of rooms) {
    if (room.remote !== undefined) continue;
    for (const member of room.members) {
      if (isRemoteGroupMember(member)) continue;
      threads.set(member.threadId, member.harnessId);
      // A rebind can change Harness. Never attribute an old Thread to its replacement.
      for (const id of member.formerThreadIds ?? []) {
        if (!threads.has(id)) threads.set(id, undefined);
      }
    }
  }
  // Optional metadata must never prevent clients from receiving the membership snapshot.
  try {
    const summaries = await reader.readThreadSummaries(threads);
    if (summaries) return { rooms, threads: summaries };
  } catch (error) {
    reader.diagnose(error);
  }
  return { rooms };
}
