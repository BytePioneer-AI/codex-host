// SPDX-License-Identifier: LGPL-3.0-only

import { setTimeout as delay } from "node:timers/promises";

import type { GrokConnectClient } from "./connect-client.js";
import { GrokConnectError, isGrokAuthError } from "./errors.js";
import {
  asRecord,
  asString,
  compareGrokEntries,
  grokSeq,
  maxSeqString,
  parseTranscriptPage,
  type ParsedGrokTranscriptEntry,
} from "./transcript-decoder.js";

export type GrokWatchEvent =
  | { readonly type: "entry"; readonly entry: ParsedGrokTranscriptEntry }
  | {
      readonly type: "agentState";
      readonly isRunning: boolean;
      readonly isComposing: boolean;
      readonly activityCode?: string | undefined;
    }
  | {
      readonly type: "turnFailed";
      readonly code: string;
      readonly summary: string;
      readonly messageId?: string | undefined;
    }
  | { readonly type: "cleared"; readonly generation: number }
  | { readonly type: "gapRecovered"; readonly entries: readonly ParsedGrokTranscriptEntry[] };

export interface GrokWatchSubscriber {
  readonly agentId: string;
  readonly sessionId: string;
  readonly onEvent: (event: GrokWatchEvent) => void;
  readonly onHealthChange?: ((healthy: boolean, error?: unknown) => void) | undefined;
}

export interface GrokWatchManagerOptions {
  readonly createClient: () => Promise<GrokConnectClient>;
  readonly refreshAuth?: ((rejectedAccessToken?: string) => Promise<boolean>) | undefined;
  readonly reconnectBaseMs?: number | undefined;
  readonly lifetimeLeadMs?: number | undefined;
}

interface CursorState {
  readonly agentId: string;
  readonly sessionId: string;
  generation: number;
  afterUpdatedSeq: string;
  seeded: boolean;
  backfillFloor?: string | undefined;
  lastBackfilledFloor?: string | undefined;
  readonly subscribers: Set<GrokWatchSubscriber>;
}

const CURSOR_HINT_KEYS = [
  "oldestAvailableUpdatedSeq",
  "oldest_available_updated_seq",
  "minUpdatedSeq",
  "min_updated_seq",
  "currentUpdatedSeq",
  "current_updated_seq",
  "oldestAvailableSeq",
  "oldest_available_seq",
  "updatedSeq",
  "updated_seq",
] as const;

function scopeKey(agentId: string, sessionId: string): string {
  return JSON.stringify([agentId, sessionId]);
}

function cursorRecoveryHint(frame: Record<string, unknown>): string {
  let max = 0n;
  for (const key of CURSOR_HINT_KEYS) {
    const value = grokSeq(frame[key]);
    if (value > max) max = value;
  }
  return max.toString();
}

function nextPageCursor(
  page: Record<string, unknown>,
  entries: readonly ParsedGrokTranscriptEntry[],
  beforeSeq?: string,
): string | undefined {
  if (page["hasMore"] === false || page["has_more"] === false) return undefined;
  const explicit = grokSeq(page["nextBeforeSeq"] ?? page["next_before_seq"]);
  let oldest = 0n;
  for (const entry of entries) {
    const seq = grokSeq(entry.seq);
    if (seq > 0n && (oldest === 0n || seq < oldest)) oldest = seq;
  }
  const next = explicit > 0n ? explicit : oldest;
  return next > 1n && (!beforeSeq || next < grokSeq(beforeSeq)) ? next.toString() : undefined;
}

/**
 * Account-level shared `WatchGrokBotTranscripts` multiplexer.
 * Maintains at most one live server-streaming connection per active account and fans frames out
 * to all subscribed `GrokBotSession` instances by `(agentId, sessionId)`.
 */
export class GrokWatchManager {
  readonly #options: GrokWatchManagerOptions;
  readonly #cursors = new Map<string, CursorState>();
  readonly #reconnectBaseMs: number;
  readonly #lifetimeLeadMs: number;

  #stopped = false;
  #healthy = false;
  #currentAbort: AbortController | null = null;
  #loopPromise: Promise<void> | null = null;
  #restartRequested = false;

  constructor(options: GrokWatchManagerOptions) {
    this.#options = options;
    this.#reconnectBaseMs = options.reconnectBaseMs ?? 1_200;
    this.#lifetimeLeadMs = options.lifetimeLeadMs ?? 3_000;
  }

  get isHealthy(): boolean {
    return this.#healthy;
  }

  get activeSubscriptionCount(): number {
    let count = 0;
    for (const cursor of this.#cursors.values()) count += cursor.subscribers.size;
    return count;
  }

  subscribe(subscriber: GrokWatchSubscriber): () => void {
    this.#stopped = false;
    const key = scopeKey(subscriber.agentId, subscriber.sessionId);
    let cursor = this.#cursors.get(key);
    const isNewTarget = !cursor;
    if (!cursor) {
      cursor = {
        agentId: subscriber.agentId,
        sessionId: subscriber.sessionId,
        generation: 0,
        afterUpdatedSeq: "0",
        seeded: false,
        subscribers: new Set(),
      };
      this.#cursors.set(key, cursor);
    }
    cursor.subscribers.add(subscriber);
    subscriber.onHealthChange?.(this.#healthy);

    if (!this.#loopPromise || isNewTarget) {
      this.#triggerReconnect();
    }

    let unsubscribed = false;
    return () => {
      if (unsubscribed) return;
      unsubscribed = true;
      const existing = this.#cursors.get(key);
      if (!existing) return;
      existing.subscribers.delete(subscriber);
      if (existing.subscribers.size === 0) this.#cursors.delete(key);
      if (this.#cursors.size === 0) {
        this.#stopStreamOnly();
      } else if (existing.subscribers.size === 0 && this.#loopPromise) {
        this.#triggerReconnect();
      }
    };
  }

  resetForAccountChange(): void {
    for (const cursor of this.#cursors.values()) {
      cursor.generation = 0;
      cursor.afterUpdatedSeq = "0";
      cursor.seeded = false;
      cursor.backfillFloor = undefined;
      cursor.lastBackfilledFloor = undefined;
    }
    if (this.#cursors.size > 0 && !this.#stopped) this.#triggerReconnect();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#cursors.clear();
    const pending = this.#loopPromise;
    this.#stopStreamOnly();
    await pending?.catch(() => undefined);
  }

  #stopStreamOnly(): void {
    this.#setHealth(false);
    this.#restartRequested = false;
    this.#currentAbort?.abort();
    this.#currentAbort = null;
  }

  #triggerReconnect(): void {
    if (this.#stopped || this.#cursors.size === 0) return;
    this.#restartRequested = true;
    this.#currentAbort?.abort();
    if (!this.#loopPromise) {
      this.#loopPromise = this.#runLoop().finally(() => {
        this.#loopPromise = null;
      });
    }
  }

  #setHealth(healthy: boolean, error?: unknown): void {
    if (this.#healthy === healthy && error === undefined) return;
    this.#healthy = healthy;
    for (const cursor of this.#cursors.values()) {
      for (const subscriber of [...cursor.subscribers]) {
        try {
          subscriber.onHealthChange?.(healthy, error);
        } catch {
          // Subscriber owns its errors
        }
      }
    }
  }

  #emitToScope(agentId: string, sessionId: string, event: GrokWatchEvent): void {
    const cursor = this.#cursors.get(scopeKey(agentId, sessionId));
    if (!cursor) return;
    for (const subscriber of [...cursor.subscribers]) {
      try {
        subscriber.onEvent(event);
      } catch {
        // Subscriber owns its errors
      }
    }
  }

  async #backfillGap(
    client: GrokConnectClient,
    cursor: CursorState,
    floorSeq: string,
    signal: AbortSignal,
  ): Promise<void> {
    const floor = grokSeq(floorSeq);
    const collected: ParsedGrokTranscriptEntry[] = [];
    let beforeSeq: string | undefined;
    let watermark = cursor.afterUpdatedSeq;
    for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
      signal.throwIfAborted();
      const rawPage =
        asRecord(
          await client.listTranscriptEntries(
            { agentId: cursor.agentId, sessionId: cursor.sessionId, limit: 40, beforeSeq },
            signal,
          ),
        ) ?? {};
      const gen = Number(rawPage["generation"]);
      if (Number.isSafeInteger(gen) && gen >= 0) cursor.generation = gen;
      const topWatermark = asString(
        rawPage["currentUpdatedSeq"] ??
          rawPage["current_updated_seq"] ??
          rawPage["updatedSeq"] ??
          rawPage["updated_seq"],
      );
      if (topWatermark) watermark = maxSeqString(watermark, topWatermark);
      const batch = parseTranscriptPage(rawPage, cursor.agentId, cursor.sessionId);
      for (const entry of batch) {
        watermark = maxSeqString(watermark, entry.updatedSeq);
        if (grokSeq(entry.updatedSeq) > floor || floor === 0n) collected.push(entry);
      }
      if (batch.some((entry) => grokSeq(entry.seq) > 0n && grokSeq(entry.seq) <= floor)) break;
      beforeSeq = nextPageCursor(rawPage, batch, beforeSeq);
      if (!beforeSeq) break;
    }

    cursor.afterUpdatedSeq = maxSeqString(cursor.afterUpdatedSeq, watermark);
    cursor.backfillFloor = undefined;
    cursor.seeded = true;
    if (collected.length > 0) {
      collected.sort(compareGrokEntries);
      this.#emitToScope(cursor.agentId, cursor.sessionId, {
        type: "gapRecovered",
        entries: collected,
      });
    }
  }

  async #seedPendingCursors(client: GrokConnectClient, signal: AbortSignal): Promise<void> {
    for (const cursor of [...this.#cursors.values()]) {
      if (cursor.backfillFloor !== undefined) {
        await this.#backfillGap(client, cursor, cursor.backfillFloor, signal);
        continue;
      }
      if (cursor.seeded) continue;
      try {
        const rawPage =
          asRecord(
            await client.listTranscriptEntries(
              { agentId: cursor.agentId, sessionId: cursor.sessionId, limit: 20 },
              signal,
            ),
          ) ?? {};
        const gen = Number(rawPage["generation"]);
        if (Number.isSafeInteger(gen) && gen >= 0) cursor.generation = gen;
        for (const entry of parseTranscriptPage(rawPage, cursor.agentId, cursor.sessionId)) {
          cursor.afterUpdatedSeq = maxSeqString(cursor.afterUpdatedSeq, entry.updatedSeq);
        }
        const topWatermark = asString(
          rawPage["currentUpdatedSeq"] ??
            rawPage["current_updated_seq"] ??
            rawPage["updatedSeq"] ??
            rawPage["updated_seq"],
        );
        if (topWatermark)
          cursor.afterUpdatedSeq = maxSeqString(cursor.afterUpdatedSeq, topWatermark);
        cursor.seeded = true;
      } catch (error) {
        signal.throwIfAborted();
        if (isGrokAuthError(error)) throw error;
        cursor.seeded = true;
      }
    }
  }

  async #runLoop(): Promise<void> {
    let consecutiveFailures = 0;
    while (!this.#stopped && this.#cursors.size > 0) {
      this.#restartRequested = false;
      const ac = new AbortController();
      this.#currentAbort = ac;
      let lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
      const startedAt = Date.now();
      let client: GrokConnectClient | undefined;
      let streamError: unknown;

      try {
        client = await this.#options.createClient();
        ac.signal.throwIfAborted();
        await this.#seedPendingCursors(client, ac.signal);
        ac.signal.throwIfAborted();
        if (this.#cursors.size === 0) break;

        const cursors = [...this.#cursors.values()].map((c) => ({
          agent_id: c.agentId,
          generation: c.generation,
          after_updated_seq: c.afterUpdatedSeq,
          session_id: c.sessionId,
        }));

        this.#setHealth(true);
        for await (const frame of client.watchTranscripts({ cursors }, ac.signal)) {
          if (ac.signal.aborted) break;
          const lifetimeMs = Number(
            frame["absolute_lifetime_ms"] ?? frame["absoluteLifetimeMs"] ?? 0,
          );
          if (lifetimeMs > 0 && !lifetimeTimer) {
            lifetimeTimer = setTimeout(
              () => {
                this.#triggerReconnect();
              },
              Math.max(50, lifetimeMs - this.#lifetimeLeadMs),
            );
            lifetimeTimer.unref();
          }
          await this.#handleFrame(frame);
        }
      } catch (error) {
        streamError = error;
      } finally {
        clearTimeout(lifetimeTimer);
        if (this.#currentAbort === ac) this.#currentAbort = null;
      }

      if (this.#stopped || this.#cursors.size === 0) {
        this.#setHealth(false);
        break;
      }
      if (this.#restartRequested) {
        consecutiveFailures = 0;
        continue;
      }

      this.#setHealth(false, streamError);

      if (isGrokAuthError(streamError) && this.#options.refreshAuth) {
        const refreshed = await this.#options.refreshAuth(client?.accessToken).catch(() => false);
        if (refreshed) {
          consecutiveFailures = 0;
          continue;
        }
      }

      if (Date.now() - startedAt > 30_000) consecutiveFailures = 0;
      const baseMs = Math.min(
        20_000,
        Math.round(this.#reconnectBaseMs * Math.pow(1.7, consecutiveFailures)),
      );
      consecutiveFailures += 1;
      const retryAfterMs =
        streamError instanceof GrokConnectError ? streamError.retryAfterMs : undefined;
      const waitMs = retryAfterMs ? Math.min(60_000, Math.max(baseMs, retryAfterMs)) : baseMs;
      await delay(waitMs, undefined, { signal: ac.signal }).catch(() => undefined);
    }
  }

  async #handleFrame(frame: Record<string, unknown>): Promise<void> {
    const rows =
      asRecord(frame["rows"] ?? frame["Rows"]) ?? (Array.isArray(frame["entries"]) ? frame : null);
    if (rows) {
      const agentId = asString(rows["agentId"] ?? rows["agent_id"]);
      const sessionId = asString(rows["sessionId"] ?? rows["session_id"]);
      if (!agentId) return;
      const cursor = this.#cursors.get(scopeKey(agentId, sessionId));
      if (!cursor) return;
      const generation = Number(rows["generation"] ?? cursor.generation);
      if (Number.isSafeInteger(generation) && generation >= 0) {
        if (generation < cursor.generation) return;
        if (generation > cursor.generation) {
          cursor.generation = generation;
          cursor.afterUpdatedSeq = "0";
          this.#emitToScope(agentId, sessionId, { type: "cleared", generation });
        }
      }
      for (const entry of parseTranscriptPage(rows, agentId, sessionId)) {
        cursor.afterUpdatedSeq = maxSeqString(cursor.afterUpdatedSeq, entry.updatedSeq);
        this.#emitToScope(agentId, sessionId, { type: "entry", entry });
      }
      return;
    }

    const agentState = asRecord(frame["agent_state"] ?? frame["agentState"]);
    if (agentState) {
      const agentId = asString(agentState["agentId"] ?? agentState["agent_id"]);
      const sessionId = asString(agentState["sessionId"] ?? agentState["session_id"]);
      if (!agentId) return;
      const activity = asRecord(agentState["activity"]);
      this.#emitToScope(agentId, sessionId, {
        type: "agentState",
        isRunning: Boolean(agentState["isRunning"] ?? agentState["is_running"]),
        isComposing: Boolean(
          agentState["isComposingMessage"] ?? agentState["is_composing_message"],
        ),
        activityCode: activity ? asString(activity["code"]) || undefined : undefined,
      });
      return;
    }

    const turnFailed = asRecord(frame["turn_failed"] ?? frame["turnFailed"]);
    if (turnFailed) {
      const agentId = asString(turnFailed["agentId"] ?? turnFailed["agent_id"]);
      const sessionId = asString(turnFailed["sessionId"] ?? turnFailed["session_id"]);
      if (!agentId) return;
      this.#emitToScope(agentId, sessionId, {
        type: "turnFailed",
        code: asString(turnFailed["code"] ?? "TURN_FAILED"),
        summary: asString(turnFailed["summary"] ?? "Grok Bot turn failed"),
        messageId:
          asString(
            turnFailed["messageId"] ??
              turnFailed["message_id"] ??
              turnFailed["clientNonce"] ??
              turnFailed["client_nonce"],
          ) || undefined,
      });
      return;
    }

    const cleared = asRecord(frame["cleared"]);
    if (cleared) {
      const agentId = asString(cleared["agentId"] ?? cleared["agent_id"]);
      const sessionId = asString(cleared["sessionId"] ?? cleared["session_id"]);
      const nextGen = Number(
        cleared["newGeneration"] ?? cleared["new_generation"] ?? cleared["generation"] ?? 0,
      );
      const cursor = this.#cursors.get(scopeKey(agentId, sessionId));
      if (cursor && Number.isSafeInteger(nextGen) && nextGen > cursor.generation) {
        cursor.generation = nextGen;
        cursor.afterUpdatedSeq = "0";
        this.#emitToScope(agentId, sessionId, { type: "cleared", generation: nextGen });
      }
      return;
    }

    const tooOld = asRecord(frame["cursor_too_old"] ?? frame["cursorTooOld"]);
    if (tooOld) {
      const agentId = asString(tooOld["agentId"] ?? tooOld["agent_id"]);
      const sessionId = asString(tooOld["sessionId"] ?? tooOld["session_id"]);
      const cursor = this.#cursors.get(scopeKey(agentId, sessionId));
      if (cursor) {
        const floor = cursor.afterUpdatedSeq;
        const repeated = cursor.lastBackfilledFloor === floor;
        cursor.lastBackfilledFloor = floor;
        cursor.backfillFloor = floor;
        cursor.afterUpdatedSeq = maxSeqString(floor, cursorRecoveryHint(tooOld));
        if (repeated) {
          throw new GrokConnectError(
            0,
            "Grok transcript cursor remained expired after gap backfill",
            "cursor_too_old",
          );
        }
        this.#triggerReconnect();
      }
      return;
    }

    const accessDenied = asRecord(frame["access_denied"] ?? frame["accessDenied"]);
    if (accessDenied && !asString(accessDenied["agentId"] ?? accessDenied["agent_id"])) {
      throw new GrokConnectError(
        401,
        asString(accessDenied["reason"] ?? accessDenied["message"]) || "Watch access denied",
        "unauthenticated",
      );
    }
  }
}
