/** Ephemeral Host commands use command cards, never synthetic conversation Turns. */
import type { ClientThreadSnapshot } from "@codexhost/shared-contracts";
import type { ChTurn } from "./ch-thread-view.ts";
import type { SessionLog } from "./session-log.ts";

export class ChCommandPresentation {
  private current:
    { id: string; done: boolean; compaction: boolean; sawCompactionItem: boolean } | undefined;
  private compacting: boolean | undefined;

  constructor(private readonly log: SessionLog) {}

  update(
    snapshot: Pick<ClientThreadSnapshot, "command"> | undefined,
    turns: readonly ChTurn[],
  ): void {
    const command = snapshot?.command;
    const commandRunning = command?.turn.status === "inProgress";
    const compactingTurns = command ? [...turns, command.turn] : turns;
    const compacting =
      (command?.name === "compact" && commandRunning) ||
      compactingTurns.some(
        (turn) =>
          (turn.status === "inProgress" || turn.status === "running") &&
          turn.items.some(
            (item) =>
              item.type === "contextCompaction" &&
              (item.status === "inProgress" || item.status === "running"),
          ),
      );
    if (compacting !== this.compacting) {
      this.log.setProjection("compacting", compacting);
      this.compacting = compacting;
    }
    // Legacy reads have no command snapshot and cannot prove a command disappeared.
    if (
      snapshot &&
      this.current &&
      !this.current.done &&
      this.current.id !== command?.turn.id &&
      (command || this.current.compaction)
    ) {
      this.log.append("command/done", {
        commandId: this.current.id,
        kind: "error",
        ...(this.current.compaction && (!command || this.current.sawCompactionItem)
          ? { compactionResult: "unconfirmed" }
          : { text: "The Host no longer reports the outcome of this command." }),
      });
      this.current.done = true;
    }
    if (!command) return;
    const { turn, name } = command;
    if (this.current?.id !== turn.id) {
      // Retained results must not become new journal events after later conversation.
      // Commands already displayed in this view must still receive their settlement.
      if (!commandRunning && command.subsequentTurnId !== undefined) return;
      this.log.append("command/run", {
        commandId: turn.id,
        name,
        source: {
          kind: "user",
          ...(command.clientUserMessageId ? { rpcId: command.clientUserMessageId } : {}),
        },
      });
      this.current = {
        id: turn.id,
        done: false,
        compaction: name === "compact" || name === "compress",
        sawCompactionItem: false,
      };
    }
    if (this.current.done) return;
    if (commandRunning) {
      this.current.sawCompactionItem ||=
        this.current.compaction && turn.items.some((item) => item.type === "contextCompaction");
      return;
    }
    const success = turn.status === "completed";
    const result = turn.items.find((item) => item.type === "contextCompaction")?.compactionResult;
    const compactionResult =
      result === "committed" || result === "noop" || result === "failed" || result === "unconfirmed"
        ? result
        : undefined;
    const text =
      success || compactionResult
        ? turn.items
            .filter((item) => item.type === "agentMessage" && typeof item.text === "string")
            .map((item) => item.text)
            .join("\n") || (compactionResult ? turn.error?.message : undefined)
        : (turn.error?.message ??
          (turn.status === "interrupted" ? "Command cancelled." : "Command failed."));
    this.log.append("command/done", {
      commandId: turn.id,
      kind: success ? "success" : "error",
      ...(compactionResult ? { compactionResult } : {}),
      ...(text === undefined ? {} : { text }),
    });
    this.current.done = true;
  }
}
