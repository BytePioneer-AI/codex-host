import {
  UPDATE_RECOVERY_DISMISS_METHOD,
  UPDATE_RECOVERY_GET_METHOD,
  updateEmptyParamsSchema,
  updateRecoveryDismissResultSchema,
  updateRecoveryStateSchema,
  type UpdateRecoveryDismissResult,
  type UpdateRecoveryRecord,
  type UpdateRecoveryState,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { EXTERNAL_RESUME_TEXT, isAutoResumeMessage, isNativeResumeMessage } from "./ch-resume.ts";
import type { ChThread, ChTurn } from "./ch-thread-types.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";

const ACTIVE_RECOVERY_REFRESH_TTL_MS = 2_000;

function isMethodUnavailableError(error: unknown): boolean {
  if (error instanceof RpcError) {
    if (error.code === "host/method-unavailable") return true;
    const hostCode = (error.details as { hostCode?: unknown } | undefined)?.hostCode;
    if (hostCode === -32601) return true;
  }
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === -32601 || error.code === "host/method-unavailable")
  );
}

function requestPayload(args: unknown): Record<string, unknown> {
  if (args === undefined || args === null) return {};
  if (typeof args === "object" && !Array.isArray(args)) {
    const candidate = args as Record<string, unknown>;
    if (
      "params" in candidate &&
      typeof candidate.params === "object" &&
      candidate.params !== null
    ) {
      return candidate.params as Record<string, unknown>;
    }
    return candidate;
  }
  return {};
}

function turnContainsResumePrompt(turn: ChTurn): boolean {
  return turn.items.some((item) => {
    if (isNativeResumeMessage(item) || isAutoResumeMessage(item)) return true;
    if (item.type !== "userMessage") return false;
    if (Array.isArray(item.content)) {
      return item.content.some(
        (part) =>
          part?.type === "text" &&
          typeof part.text === "string" &&
          part.text === EXTERNAL_RESUME_TEXT,
      );
    }
    return typeof item.text === "string" && item.text === EXTERNAL_RESUME_TEXT;
  });
}

function turnCreatedAtMs(turn: ChTurn): number | null {
  const record = turn as unknown as Record<string, unknown>;
  for (const key of ["startedAtMs", "createdAtMs"] as const) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  }
  for (const key of ["startedAt", "createdAt"] as const) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value > 1e12 ? value : value * 1000;
    }
    if (typeof value === "string") {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return null;
}

export interface ResumableTurnViewLike {
  readonly thread: Pick<
    ChThread,
    "id" | "parentThreadId" | "canAcceptDirectInput" | "archived" | "status" | "turns"
  >;
  readonly ownerSnapshot?: { readonly activeTurnId?: string | null | undefined } | null | undefined;
}

/**
 * Computes `codexhostResumableTurnId` for a loaded Thread view, lighting up the
 * manual resume action for both native interrupted turns and un-dismissed
 * manual/failed update-recovery threads with no subsequent turn.
 */
export function resolveResumableTurnId(
  view: ResumableTurnViewLike,
  recovery: UpdateRecoveryRecord | null,
  manuallyResumedThreadIds?: ReadonlySet<string>,
): string | null {
  if (
    view.thread.parentThreadId ||
    view.thread.canAcceptDirectInput === false ||
    view.thread.archived ||
    view.ownerSnapshot?.activeTurnId ||
    view.thread.status.type !== "idle"
  ) {
    return null;
  }
  const entry = recovery?.threads.find((candidate) => candidate.threadId === view.thread.id);
  if (entry?.status === "pending" || entry?.status === "resuming") return null;
  const lastTurn = view.thread.turns.at(-1);
  if (lastTurn?.status === "interrupted") return lastTurn.id;
  if (!recovery || recovery.dismissed) return null;
  if (manuallyResumedThreadIds?.has(view.thread.id)) return null;
  if (!entry || (entry.status !== "manual" && entry.status !== "failed")) return null;
  if (lastTurn) {
    if (entry.turnId !== null) {
      const interruptedIndex = view.thread.turns.findIndex((turn) => turn.id === entry.turnId);
      if (interruptedIndex >= 0 && interruptedIndex < view.thread.turns.length - 1) {
        return null;
      }
    }
    if (turnContainsResumePrompt(lastTurn)) return null;
    const createdAtMs = turnCreatedAtMs(lastTurn);
    if (
      createdAtMs !== null &&
      createdAtMs > recovery.createdAtMs &&
      lastTurn.id !== entry.turnId
    ) {
      return null;
    }
  }
  return lastTurn?.id ?? entry.turnId ?? "update-recovery";
}

/** Caches Host update-recovery state for Web view projections and registers pass-through RPCs. */
export class ChUpdateRecoveryCache {
  readonly #host: Pick<ChHostClient, "request">;
  readonly #manuallyResumed = new Set<string>();
  #loaded = false;
  #fetchedAt = 0;
  #recovery: UpdateRecoveryRecord | null = null;
  #inFlight: Promise<UpdateRecoveryState> | null = null;

  constructor(host: Pick<ChHostClient, "request">) {
    this.#host = host;
  }

  reset(): void {
    this.#loaded = false;
    this.#fetchedAt = 0;
    this.#recovery = null;
    this.#inFlight = null;
    this.#manuallyResumed.clear();
  }

  markManuallyResumed(threadId: string): void {
    this.#manuallyResumed.add(threadId);
  }

  manuallyResumedThreadIds(): ReadonlySet<string> {
    return this.#manuallyResumed;
  }

  async get(force = false): Promise<UpdateRecoveryState> {
    if (!force && this.#loaded && !this.#needsRefresh()) {
      return { recovery: this.#recovery };
    }
    if (this.#inFlight) return this.#inFlight;
    this.#inFlight = this.#fetch().finally(() => {
      this.#inFlight = null;
    });
    return this.#inFlight;
  }

  async peek(): Promise<UpdateRecoveryRecord | null> {
    const state = await this.get(false);
    return state.recovery;
  }

  async isAutoResuming(threadId: string, force = false): Promise<boolean> {
    const state = await this.get(force);
    const entry = state.recovery?.threads.find((candidate) => candidate.threadId === threadId);
    return entry?.status === "pending" || entry?.status === "resuming";
  }

  async dismiss(): Promise<UpdateRecoveryDismissResult> {
    let parsed: UpdateRecoveryDismissResult;
    try {
      const raw = await this.#host.request(UPDATE_RECOVERY_DISMISS_METHOD, {});
      parsed = updateRecoveryDismissResultSchema.parse(raw);
    } catch (error) {
      if (isMethodUnavailableError(error)) {
        this.#loaded = true;
        this.#recovery = null;
        return { dismissed: false };
      }
      throw error;
    }
    if (this.#recovery) {
      this.#recovery = { ...this.#recovery, dismissed: true };
    }
    this.#loaded = true;
    this.#fetchedAt = Date.now();
    return parsed;
  }

  async projectResumableTurn(
    view: ResumableTurnViewLike & {
      readonly log: { setProjection(key: string, value: unknown): void };
    },
  ): Promise<void> {
    view.log.setProjection(
      "codexhostResumableTurnId",
      resolveResumableTurnId(view, await this.peek(), this.#manuallyResumed),
    );
  }

  register(
    rpc: RpcRegistry,
    views?: () => Iterable<
      readonly [
        string,
        ResumableTurnViewLike & {
          readonly log: { setProjection(key: string, value: unknown): void };
        },
      ]
    >,
  ): void {
    rpc.register(UPDATE_RECOVERY_GET_METHOD, async (args) => {
      const parsed = updateEmptyParamsSchema.safeParse(requestPayload(args));
      if (!parsed.success) {
        throw new RpcError("update/recovery-invalid", "Update recovery params must be empty.");
      }
      return this.get(true);
    });
    rpc.register(UPDATE_RECOVERY_DISMISS_METHOD, async (args) => {
      const parsed = updateEmptyParamsSchema.safeParse(requestPayload(args));
      if (!parsed.success) {
        throw new RpcError("update/recovery-invalid", "Update recovery params must be empty.");
      }
      const result = await this.dismiss();
      if (result.dismissed && views) {
        for (const [, view] of views()) {
          view.log.setProjection(
            "codexhostResumableTurnId",
            resolveResumableTurnId(view, this.#recovery, this.#manuallyResumed),
          );
        }
      }
      return result;
    });
  }

  #needsRefresh(): boolean {
    if (!this.#recovery) return false;
    const hasPending = this.#recovery.threads.some(
      (thread) => thread.status === "pending" || thread.status === "resuming",
    );
    return hasPending && Date.now() - this.#fetchedAt >= ACTIVE_RECOVERY_REFRESH_TTL_MS;
  }

  async #fetch(): Promise<UpdateRecoveryState> {
    try {
      const raw = await this.#host.request(UPDATE_RECOVERY_GET_METHOD, {});
      const parsed = updateRecoveryStateSchema.parse(raw);
      this.#recovery = parsed.recovery;
      this.#loaded = true;
      this.#fetchedAt = Date.now();
      return parsed;
    } catch (error) {
      if (isMethodUnavailableError(error)) {
        this.#recovery = null;
        this.#loaded = true;
        this.#fetchedAt = Date.now();
        return { recovery: null };
      }
      return { recovery: this.#recovery };
    }
  }
}
