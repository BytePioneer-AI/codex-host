import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { projectReplayedEventsToTurns } from "./acp-projection.js";
import { decodeNativeHistory } from "./native-replay.js";
import type { AntigravityPromptWindow } from "./prompt-windows.js";

interface ReplyMessage {
  text: string;
  final: boolean;
}

/** ACP text deltas have no reply identity. Use committed native responses, never an idle timer. */
export class AntigravityReplyBoundaries {
  #db: DatabaseSync | undefined;
  #version: number | undefined;
  #messages: ReplyMessage[] = [];
  #warned = false;

  constructor(
    private readonly dbPath: string,
    private readonly afterStepIndex: number,
    private readonly cwd: string,
  ) {}

  read(promptWindows: readonly AntigravityPromptWindow[]): readonly ReplyMessage[] {
    try {
      if (!this.#db) {
        if (!existsSync(this.dbPath)) return this.#messages;
        this.#db = new DatabaseSync(this.dbPath, { readOnly: true });
      }
      const version = Number(this.#db.prepare("PRAGMA data_version").get()?.data_version);
      if (version === this.#version) return this.#messages;
      this.#db.exec("BEGIN");
      let events: ReturnType<typeof decodeNativeHistory>["events"];
      try {
        ({ events } = decodeNativeHistory(this.#db, {
          afterStepIndex: this.afterStepIndex,
          promptWindows,
        }));
      } finally {
        this.#db.exec("ROLLBACK");
      }
      const messages = projectReplayedEventsToTurns({
        nativeSessionId: "reply-boundaries",
        cwd: this.cwd,
        events,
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
      this.#version = version;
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

  close(): void {
    this.#db?.close();
    this.#db = undefined;
  }
}
