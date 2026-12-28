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
const DEFAULT_BUSY_RETRY_TIMEOUT_MS = 11_000;
const BUSY_RETRY_DELAYS_MS = [250, 250, 500, 500, 1_000] as const;
const MAX_TURN_CHECK_PAGES = 20;
const TURN_CHECK_PAGE_LIMIT = 50;

function isHostSessionBusyError(error: unknown): boolean {
  if (error instanceof RpcError) {
    const hostCode = (error.details as { hostCode?: unknown }).hostCode;
    if (hostCode === -32072) return true;
  }
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === -32072
  );
}

function ensureSentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return /[.!?。！？]$/u.test(trimmed) ? trimmed : `${trimmed}.`;
}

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
    const budget = deadline - Date.now();
    if (budget <= 0) return false;
    let thread: ChThread;
    try {
      ({ thread } = await host.request<{ thread: ChThread }>(
        "thread/read",
        {
          threadId,
          includeTurns: false,
        },
        Math.max(1, budget),
      ));
    } catch (error) {
      if (Date.now() >= deadline) return false;
      throw error;
    }
    if (Date.now() > deadline) return false;
    if (thread.status.type !== "active") return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await sleep(Math.min(Math.max(1, pollMs), remaining));
  }
}

type HostRewindSuffixResult =
  { status: "found"; turnIds: string[] } | { status: "not_found" } | { status: "unknown" };

async function readHostRewindSuffix(
  host: ChHostClient,
  threadId: string,
  targetTurnId: string,
): Promise<HostRewindSuffixResult> {
  const reversed: string[] = [];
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
      for (const turn of page.data) {
        reversed.push(turn.id);
        if (turn.id === targetTurnId) return { status: "found", turnIds: reversed.reverse() };
      }
      if (!page.nextCursor) return { status: "not_found" };
      if (seenCursors.has(page.nextCursor)) return { status: "unknown" };
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    return { status: "unknown" };
  } catch {
    const { thread } = await host.request<{ thread: ChThread }>("thread/read", {
      threadId,
      includeTurns: true,
    });
    if (!Array.isArray(thread.turns)) return { status: "unknown" };
    const idx = thread.turns.findIndex((turn) => turn.id === targetTurnId);
    return idx < 0
      ? { status: "not_found" }
      : { status: "found", turnIds: thread.turns.slice(idx).map((turn) => turn.id) };
  }
}

function sameTurnIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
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
    reconcile: (confirmedRewind: boolean, historyMayHaveChanged?: boolean) => Promise<void>;
    interruptTimeoutMs?: number | undefined;
    interruptPollMs?: number | undefined;
    busyRetryTimeoutMs?: number | undefined;
    busyRetryPollMs?: number | undefined;
  }): Promise<RewindReceipt> {
    const { host, threadId, displayed } = input;
    if (this.busy.has(threadId))
      throw new RpcError("session/busy", "A sent message edit or rewind is in progress.");
    this.busy.add(threadId);
    let dispatched = false;
    let needsReconcile = false;
    let confirmedRewind = false;
    let interrupted = false;
    try {
      if (!displayed) throw new Error("Conversation history expired. Reopen the conversation.");
      const lastTurnId = displayed.thread.turns.at(-1)?.id;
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
      if (
        !confirmed ||
        confirmed.turnId !== target.turnId ||
        (owner.owner === "codex" && view.thread.turns.at(-1)?.id !== lastTurnId)
      )
        throw new Error("The rewind boundary changed. Reopen the conversation.");

      const targetTurnIndex = view.thread.turns.findIndex((turn) => turn.id === confirmed.turnId);
      let expectedSuffix =
        targetTurnIndex < 0
          ? null
          : view.thread.turns.slice(targetTurnIndex).map((turn) => turn.id);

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
        needsReconcile = true;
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
        const currentSuffix = await readHostRewindSuffix(host, threadId, confirmed.turnId);
        if (currentSuffix.status === "not_found") {
          if (confirmed.turnId === activeTurnId) {
            confirmedRewind = true;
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
        if (
          currentSuffix.status === "found" &&
          expectedSuffix &&
          !sameTurnIds(currentSuffix.turnIds, expectedSuffix)
        ) {
          const droppedUncommittedActiveTurn =
            expectedSuffix.length > 1 &&
            expectedSuffix.at(-1) === activeTurnId &&
            sameTurnIds(currentSuffix.turnIds, expectedSuffix.slice(0, -1));
          if (droppedUncommittedActiveTurn) {
            expectedSuffix = currentSuffix.turnIds;
          } else {
            return {
              status: "rejected",
              interrupted: true,
              message:
                "Conversation history changed while stopping the active reply. History was not changed; review current history and try again.",
            };
          }
        }
      }

      needsReconcile = true;
      const busyDeadline =
        Date.now() + Math.max(0, input.busyRetryTimeoutMs ?? DEFAULT_BUSY_RETRY_TIMEOUT_MS);
      const busyRejected = (): RewindReceipt => ({
        status: "rejected",
        ...(interrupted ? { interrupted: true } : {}),
        message: interrupted
          ? "Stopped the active reply, but the session is still finishing a background operation. History was not changed; wait a moment and try again."
          : "The session is still finishing a background operation. History was not changed; wait a moment and try again.",
      });
      let response: { thread?: { id?: string } } | undefined;
      for (let attempt = 0; ; attempt += 1) {
        if (attempt > 0) {
          dispatched = false;
          if (Date.now() >= busyDeadline) return busyRejected();
          if ((await input.read()) !== displayed) {
            return {
              status: "rejected",
              ...(interrupted ? { interrupted: true } : {}),
              message:
                "Conversation history changed while waiting for the session to become idle. History was not changed; review current history and try again.",
            };
          }
          const { thread: latestThread } = await host.request<{ thread: ChThread }>("thread/read", {
            threadId,
            includeTurns: false,
          });
          if (latestThread.status.type === "active") {
            return {
              status: "rejected",
              ...(interrupted ? { interrupted: true } : {}),
              message:
                "A new reply started while waiting to rewind. History was not changed; review current history and try again.",
            };
          }
          const latestQueue = await host.request<{ data: unknown[]; nextCursor: string | null }>(
            "thread/queue/list",
            { threadId },
          );
          if (latestQueue.data.length || latestQueue.nextCursor) {
            return {
              status: "rejected",
              ...(interrupted ? { interrupted: true } : {}),
              message:
                "Pending queued messages were added while waiting to rewind. History was not changed; clear the queue and try again.",
            };
          }
          if (!expectedSuffix) return busyRejected();
          const latestSuffix = await readHostRewindSuffix(host, threadId, confirmed.turnId);
          if (
            latestSuffix.status !== "found" ||
            !sameTurnIds(latestSuffix.turnIds, expectedSuffix)
          ) {
            return {
              status: "rejected",
              ...(interrupted ? { interrupted: true } : {}),
              message:
                "Conversation history changed while waiting for the session to become idle. History was not changed; review current history and try again.",
            };
          }
          if (Date.now() >= busyDeadline) return busyRejected();
        }
        try {
          dispatched = true;
          response = await host.request<{ thread?: { id?: string } }>("codexhost/thread/rewind", {
            threadId,
            beforeTurnId: confirmed.turnId,
            ...(owner.owner === "codex" && expectedSuffix
              ? { expectedLastTurnId: expectedSuffix.at(-1) }
              : {}),
          });
          break;
        } catch (error) {
          if (!isHostSessionBusyError(error)) throw error;
          dispatched = false;
          if (!expectedSuffix) return busyRejected();
          const delay =
            input.busyRetryPollMs ??
            BUSY_RETRY_DELAYS_MS[Math.min(attempt, BUSY_RETRY_DELAYS_MS.length - 1)] ??
            1_000;
          const remaining = busyDeadline - Date.now();
          if (remaining <= delay) return busyRejected();
          await sleep(Math.max(1, delay));
        }
      }
      if (response.thread?.id !== threadId)
        throw new Error("Host did not confirm the rewound Thread.");
      confirmedRewind = true;
      return {
        status: "rewound",
        text: confirmed.text,
        ...(confirmed.rpcId ? { rpcId: confirmed.rpcId } : {}),
        interrupted,
        turnsRemoved: confirmed.turnsToDrop,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const detail = ensureSentence(reason);
      return {
        status: dispatched ? "unconfirmed" : "rejected",
        ...(interrupted ? { interrupted: true } : {}),
        message: dispatched
          ? detail
            ? `Host did not confirm the rewind. ${detail} Check current history.`
            : "Host did not confirm the rewind. Check current history."
          : reason,
      };
    } finally {
      this.busy.delete(threadId);
      if (needsReconcile)
        await input
          .reconcile(confirmedRewind, confirmedRewind || dispatched || interrupted)
          .catch(() => undefined);
    }
  }
}
