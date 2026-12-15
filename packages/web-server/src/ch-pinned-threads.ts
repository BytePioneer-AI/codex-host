/** Serializes native pin snapshots and commands, not Thread execution. No persistent Web pin copy. */
import {
  clientThreadPinReorderSchema,
  clientThreadPinsSchema,
  type ClientThreadPinReorder,
} from "@codexhost/shared-contracts";
import { RpcError } from "./transport.ts";
import type { ChHostClient, ChPinChange } from "./ch-host-client.ts";
import type { Workspaces } from "./workspaces.ts";

/** Resolve every address against one owner before issuing any command. */
export function pinnedMove(
  request: Record<string, unknown>,
  resolve: (id: string) => string | undefined,
): ClientThreadPinReorder {
  const threadId = (id: unknown) => (typeof id === "string" ? resolve(id) : undefined);
  const parsed = clientThreadPinReorderSchema.safeParse({
    threadId: threadId(request.sessionId),
    targetThreadId: threadId(request.targetSessionId),
    position: request.position,
    expectedThreadIds: Array.isArray(request.expectedSessionIds)
      ? request.expectedSessionIds.map(threadId)
      : undefined,
  });
  if (!parsed.success)
    throw new RpcError("workspace/invalid-pin-move", "Choose pinned Threads on the same host.");
  return parsed.data;
}

export async function reorderPins(
  host: ChHostClient,
  move: ClientThreadPinReorder,
): Promise<string[]> {
  const result = clientThreadPinsSchema.safeParse(
    await host.request("codexhost/thread/pins/reorder", move),
  );
  if (result.success) {
    const ids = result.data.threadIds;
    const all = new Set(ids);
    const index = ids.indexOf(move.threadId);
    if (
      index >= 0 &&
      ids[index + (move.position === "before" ? 1 : -1)] === move.targetThreadId &&
      all.size === ids.length &&
      move.expectedThreadIds.every((id) => all.has(id))
    )
      return ids;
  }
  throw new RpcError("host/pins-unconfirmed", "Host did not confirm the requested pin order.");
}

export class ChPinnedThreads {
  private pending: Promise<unknown> = Promise.resolve();
  private refreshing: Promise<string[]> | undefined;
  private closed = false;

  constructor(
    private readonly host: ChHostClient,
    private readonly workspaces: Workspaces,
  ) {
    // Ignore legacy Web-only pins from the moment shared mode starts.
    workspaces.setReferencePins([]);
  }

  sync(change?: ChPinChange | ClientThreadPinReorder): Promise<string[]> {
    const next = this.pending.then(async () => {
      if (this.closed) {
        if (change) throw new RpcError("session/closed", "Web sessions are closing.");
        return [];
      }
      const ids =
        change && "targetThreadId" in change
          ? await reorderPins(this.host, change)
          : await this.host.pins(change);
      if (!this.closed) this.workspaces.setReferencePins(ids);
      return ids;
    });
    // Failure preserves the previous projection but cannot poison subsequent reads/commands.
    this.pending = next.catch(() => undefined);
    return next;
  }

  /** Share background reads so a slow Desktop cannot accumulate a polling queue. */
  refresh(): Promise<string[]> {
    this.refreshing ??= this.sync().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  close(): void {
    this.closed = true;
  }
}
