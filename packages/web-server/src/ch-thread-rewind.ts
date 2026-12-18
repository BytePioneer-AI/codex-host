/** Web in-place message rewind orchestration (interrupt active Turn if needed, then rewind Host history). */
import type { ChHostClient } from "./ch-host-client.ts";
import { inspectThreadHistory } from "./ch-thread-fork.ts";
import type { ChThreadHistory } from "./ch-thread-history.ts";
import { isFinishedTurnStatus, type ChThread, type ChTurn } from "./ch-thread-view.ts";
import { RpcError } from "./transport.ts";

export interface RewindReceipt {
  status: "rewound" | "rejected" | "unconfirmed";
  text?: string | undefined;
  rpcId?: string | undefined;
  interrupted?: boolean | undefined;
  turnsRemoved?: number | undefined;
  message?: string | undefined;
}

const DEFAULT_INTERRUPT_TIMEOUT_MS = 15_000;
const DEFAULT_INTERRUPT_POLL_MS = 150;
const MAX_TURN_CHECK_PAGES = 20;
const TURN_CHECK_PAGE_LIMIT = 50;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForThreadIdle(
  host: ChHostClient,
  threadId: string,
  timeoutMs: number,
  pollMs: number,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const { thread } = await host.request<{ thread: ChThread }>("thread/read", {
      threadId,
      includeTurns: false,
    });
    if (thread.status.type !== "active") return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await sleep(Math.min(Math.max(1, pollMs), remaining));
  }
}

async function hostHasTurn(
  host: ChHostClient,
  threadId: string,
  targetTurnId: string,
): Promise<boolean> {
  try {
    let cursor: string | null = null;
    const seenCursors = new Set<string>();
    for (let pageIndex = 0; pageIndex < MAX_TURN_CHECK_PAGES; pageIndex += 1) {
      const page: { data: ChTurn[]; nextCursor: string | null } = await host.request<{
        data: ChTurn[];
        nextCursor: string | null;
      }>("thread/turns/list", {
        threadId,
        limit: TURN_CHECK_PAGE_LIMIT,
        sortDirection: "desc",
        itemsView: "full",
        ...(cursor ? { cursor } : {}),
      });
      if (page.data.some((turn) => turn.id === targetTurnId)) return true;
      if (!page.nextCursor || seenCursors.has(page.nextCursor)) return false;
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    return false;
  } catch {
    const { thread } = await host.request<{ thread: ChThread }>("thread/read", {
      threadId,
      includeTurns: true,
    });
    return Array.isArray(thread.turns) && thread.turns.some((turn) => turn.id === targetTurnId);
  }
}

/** Prevent overlapping edits and rewinds on one Thread; Host keeps authoritative boundary checks. */
export class ChThreadRewind {
  private readonly busy: Set<string>;

  constructor(busy: Set<string> = new Set<string>()) {
    this.busy = busy;
  }

  async rewind(input: {
    host: ChHostClient;
    threadId: string;
    seq: number;
    displayed: ChThreadHistory | undefined;
    read: () => Promise<ChThreadHistory>;
    reconcile: () => Promise<void>;
    interruptTimeoutMs?: number | undefined;
    interruptPollMs?: number | undefined;
  }): Promise<RewindReceipt> {
    const { host, threadId, displayed } = input;
    if (this.busy.has(threadId))
      throw new RpcError("session/busy", "A sent message edit or rewind is in progress.");
    this.busy.add(threadId);
    let dispatched = false;
    let interrupted = false;
    try {
      if (!displayed) throw new Error("Conversation history expired. Reopen the conversation.");
      const owner = await inspectThreadHistory(host, threadId);
      const capabilities = {
        fork: owner.history?.fork === true,
        rollbackLastTurn: owner.history?.rollbackLastTurn === true,
      };
      if (!capabilities.fork && !capabilities.rollbackLastTurn)
        throw new Error("This Harness does not support rewinding conversation history.");
      const view = await input.read();
      if (
        view !== displayed ||
        view.thread.parentThreadId ||
        view.thread.canAcceptDirectInput === false ||
        view.thread.archived
      )
        throw new Error(
          "Conversation history changed or this Thread is read-only. Reopen the conversation.",
        );
      const target = view.rewindTargetBySeq(input.seq, capabilities);
      if (!target)
        throw new Error("This message can no longer be rewound. Refresh conversation history.");
      const queue = await host.request<{ data: unknown[]; nextCursor: string | null }>(
        "thread/queue/list",
        { threadId },
      );
      if (queue.data.length || queue.nextCursor)
        throw new Error("Clear pending queued messages before rewinding history.");
      // Re-resolve after asynchronous checks so a retired or advanced view fails closed.
      const confirmed = view.rewindTargetBySeq(input.seq, capabilities);
      if (!confirmed || confirmed.turnId !== target.turnId)
        throw new Error("The rewind boundary changed. Reopen the conversation.");

      const threadActive =
        view.thread.status.type === "active" ||
        view.thread.turns.some((turn) => !isFinishedTurnStatus(turn.status));
      if (threadActive) {
        let activeTurnId =
          view.ownerSnapshot?.activeTurnId ??
          view.thread.turns.findLast((turn) => !isFinishedTurnStatus(turn.status))?.id;
        if (!activeTurnId) {
          const { thread } = await host.request<{ thread: ChThread }>("thread/read", {
            threadId,
            includeTurns: true,
          });
          activeTurnId = thread.turns.findLast((turn) => !isFinishedTurnStatus(turn.status))?.id;
        }
        if (!activeTurnId) {
          throw new Error("Could not identify the active Turn to interrupt.");
        }
        dispatched = true;
        await host.request("turn/interrupt", { threadId, turnId: activeTurnId });
        interrupted = true;
        const settled = await waitForThreadIdle(
          host,
          threadId,
          input.interruptTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS,
          input.interruptPollMs ?? DEFAULT_INTERRUPT_POLL_MS,
        );
        if (!settled) {
          return {
            status: "unconfirmed",
            interrupted: true,
            message:
              "The active Turn did not finish stopping in time. Check current history before retrying.",
          };
        }
        const stillExists = await hostHasTurn(host, threadId, confirmed.turnId);
        if (!stillExists) {
          if (confirmed.turnId === activeTurnId) {
            return {
              status: "rewound",
              text: confirmed.text,
              ...(confirmed.rpcId ? { rpcId: confirmed.rpcId } : {}),
              interrupted: true,
              turnsRemoved: 1,
            };
          }
          return {
            status: "unconfirmed",
            interrupted: true,
            message:
              "The target Turn disappeared while stopping the active Turn. Check current history.",
          };
        }
      }

      dispatched = true;
      const response = await host.request<{ thread?: { id?: string } }>("codexhost/thread/rewind", {
        threadId,
        beforeTurnId: confirmed.turnId,
      });
      if (response.thread?.id !== threadId)
        throw new Error("Host did not confirm the rewound Thread.");
      return {
        status: "rewound",
        text: confirmed.text,
        ...(confirmed.rpcId ? { rpcId: confirmed.rpcId } : {}),
        interrupted,
        turnsRemoved: confirmed.turnsToDrop,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        status: dispatched ? "unconfirmed" : "rejected",
        ...(interrupted ? { interrupted: true } : {}),
        message: dispatched
          ? `Host did not confirm the rewind. ${reason} Check current history.`
          : reason,
      };
    } finally {
      this.busy.delete(threadId);
      if (dispatched) await input.reconcile().catch(() => undefined);
    }
  }
}
