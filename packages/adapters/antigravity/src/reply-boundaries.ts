import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { projectReplayedEventsToTurns } from "./acp-projection.js";
import { readNativeDbFingerprintSync } from "./native-db-fingerprint.js";
import { decodeNativeHistory } from "./native-replay.js";
import type { AntigravityPromptWindow } from "./prompt-windows.js";

interface ReplyMessage {
  text: string;
  final: boolean;
}

export interface ReplyBoundaryCursorState<TItem extends { readonly text: string }> {
  readonly cancelled?: boolean | undefined;
  readonly replyItems: readonly TItem[];
  readonly openReplies: ReadonlyMap<TItem, { readonly raw: string }>;
  replyCursor: number;
  nativeReplyCursor: number;
}

const DEFAULT_REPLY_BOUNDARY_SYNC_DELAYS_MS = [350, 750, 1_500, 2_500] as const;

/**
 * ACP text deltas have no reply identity. Use committed native responses, never an idle timer.
 * Each read opens and closes a short-lived `DatabaseSync` only when the on-disk fingerprint
 * changes, so SQLite's process-wide WAL `-shm` mapping cannot stay pinned to an unlinked inode
 * when the native writer recycles its idle connection.
 */
export class AntigravityReplyBoundaries {
  #cacheKey: string | undefined;
  #messages: ReplyMessage[] = [];
  #warned = false;
  #syncTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly dbPath: string,
    private readonly afterStepIndex: number,
    private readonly cwd: string,
    private readonly syncDelaysMs: readonly number[] = DEFAULT_REPLY_BOUNDARY_SYNC_DELAYS_MS,
  ) {}

  /**
   * Schedule bounded, fingerprint-cached re-checks after `agent.text` pauses so an already
   * committed, text-only native reply (`final: true`) is promoted promptly even when a background
   * command keeps `session/prompt` open with no subsequent ACP events. Replies are never promoted
   * by timeout alone; SQLite confirmation remains authoritative.
   */
  scheduleSync(
    state: Pick<ReplyBoundaryCursorState<never>, "cancelled"> & {
      readonly openReplies: { readonly size: number };
    },
    isActive: () => boolean,
    onSync: () => void,
    attempt = 0,
  ): void {
    this.clearSync();
    const canSync = () => !state.cancelled && state.openReplies.size > 0 && isActive();
    if (!canSync()) return;
    const delayMs = this.syncDelaysMs[attempt];
    if (delayMs === undefined) return;
    const timer = setTimeout(() => {
      if (this.#syncTimer === timer) this.#syncTimer = undefined;
      if (!canSync()) return;
      onSync();
      if (canSync()) this.scheduleSync(state, isActive, onSync, attempt + 1);
    }, delayMs);
    timer.unref?.();
    this.#syncTimer = timer;
  }

  clearSync(): void {
    if (!this.#syncTimer) return;
    clearTimeout(this.#syncTimer);
    this.#syncTimer = undefined;
  }

  sync<TItem extends { readonly text: string }>(
    promptWindows: readonly AntigravityPromptWindow[],
    state: ReplyBoundaryCursorState<TItem>,
    complete: (item: TItem, final: boolean) => void,
  ): void {
    const messages = this.read(promptWindows);
    while (state.nativeReplyCursor < messages.length) {
      const native = messages[state.nativeReplyCursor];
      const live = state.replyItems[state.replyCursor];
      if (!native || !live) return;
      if (!native.text.trim()) {
        // A whitespace-only planner response still pairs with its live Item. Once a tool boundary
        // completed that Item it can never match text, so stepping past it keeps later replies
        // from merging into one Item. An Item still streaming waits for its own text.
        if (live.text.trim() || state.openReplies.has(live)) return;
        state.replyCursor++;
        state.nativeReplyCursor++;
        continue;
      }
      const raw = state.openReplies.get(live)?.raw ?? live.text;
      if (raw !== native.text && raw.trim() !== native.text.trim()) {
        // Already appended text cannot be shortened by item.completed. Preserve it until
        // the native boundary matches; late-commit correction needs an explicit protocol operation.
        return;
      }
      complete(live, native.final);
      state.replyCursor++;
      state.nativeReplyCursor++;
    }
  }

  read(promptWindows: readonly AntigravityPromptWindow[]): readonly ReplyMessage[] {
    try {
      if (!existsSync(this.dbPath)) return this.#messages;
      const fingerprint = readNativeDbFingerprintSync(this.dbPath);
      const lastWindow = promptWindows.at(-1);
      const cacheKey =
        fingerprint === null
          ? null
          : `${fingerprint}|${promptWindows.length}:${lastWindow?.submittedAtMs ?? ""}:${lastWindow?.returnedAtMs ?? ""}`;
      if (cacheKey !== null && cacheKey === this.#cacheKey) return this.#messages;
      const handle = new DatabaseSync(this.dbPath, { readOnly: true });
      let events: ReturnType<typeof decodeNativeHistory>["events"];
      try {
        handle.exec("BEGIN");
        try {
          ({ events } = decodeNativeHistory(handle, {
            afterStepIndex: this.afterStepIndex,
            promptWindows,
          }));
        } finally {
          handle.exec("ROLLBACK");
        }
      } finally {
        handle.close();
      }
      const messages = projectReplayedEventsToTurns({
        nativeSessionId: "reply-boundaries",
        cwd: this.cwd,
        events,
        rawReplyText: true,
      }).flatMap((turn) =>
        turn.items.flatMap(({ item }) =>
          item.type === "agentMessage"
            ? [{ text: item.text, final: item.phase === "final_answer" }]
            : [],
        ),
      );
      // Only consume the prefix ending in a committed, text-only planner response.
      const last = messages.findLastIndex((message) => message.final);
      this.#messages = messages.slice(0, last + 1);
      if (cacheKey !== null) this.#cacheKey = cacheKey;
    } catch {
      if (!this.#warned) {
        this.#warned = true;
        process.emitWarning("Antigravity native reply boundaries could not be read.", {
          code: "CODEXHOST_AGY_REPLY_BOUNDARIES_UNAVAILABLE",
        });
      }
    }
    return this.#messages;
  }
}
