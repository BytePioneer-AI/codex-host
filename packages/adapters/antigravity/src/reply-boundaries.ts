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

  constructor(
    private readonly dbPath: string,
    private readonly afterStepIndex: number,
    private readonly cwd: string,
  ) {}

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
