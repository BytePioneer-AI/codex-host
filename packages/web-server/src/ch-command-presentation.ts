/** Ephemeral Host commands use command cards, never synthetic conversation Turns. */
import type { ClientThreadSnapshot } from "@codexhost/shared-contracts";
import type { ChTurn } from "./ch-thread-view.ts";
import type { SessionLog } from "./session-log.ts";

export class ChCommandPresentation {
  private current: { id: string; done: boolean; hermesCompression: boolean } | undefined;
  private compacting: boolean | undefined;

  constructor(
    private readonly log: SessionLog,
    private readonly harnessId: string,
  ) {}

  update(
    command: ClientThreadSnapshot["command"],
    turns: readonly ChTurn[],
    hasSnapshot = false,
  ): void {
    const hermesCompression =
      this.harnessId === "hermes" &&
      command?.name === "compress" &&
      command.presentation === "hermesCompression";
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
    if (!command) {
      if (hasSnapshot && this.current?.hermesCompression && !this.current.done) {
        this.finishMissing();
      }
      return;
    }
    const { turn, name } = command;
    if (this.current?.id !== turn.id) {
      this.finishMissing();
      // Retained results must not become new journal events after later conversation.
      // Commands already displayed in this view must still receive their settlement.
      if (!commandRunning && command.subsequentTurnId !== undefined) return;
      this.log.append("command/run", {
        commandId: turn.id,
        name,
        source: {
          kind: "user",
          ...(hermesCompression && command.clientUserMessageId !== undefined
            ? { rpcId: command.clientUserMessageId }
            : {}),
        },
        ...(hermesCompression ? { hermesCompression: true } : {}),
      });
      this.current = { id: turn.id, done: false, hermesCompression };
    }
    if (commandRunning || this.current.done) return;
    const success = turn.status === "completed";
    const message = () =>
      turn.items
        .filter((item) => item.type === "agentMessage" && typeof item.text === "string")
        .map((item) => item.text)
        .join("\n") || undefined;
    const text = hermesCompression
      ? message()?.trim() || turn.error?.message?.trim() || undefined
      : success
        ? message()
        : (turn.error?.message ??
          (turn.status === "interrupted" ? "Command cancelled." : "Command failed."));
    const nativeStatus = turn.items.find(
      (item) => item.type === "contextCompaction",
    )?.hermesCompression;
    const status =
      nativeStatus === "committed" || nativeStatus === "noop" || nativeStatus === "failed"
        ? nativeStatus
        : "unconfirmed";
    const durationMs = turn.durationMs;
    this.log.append("command/done", {
      commandId: turn.id,
      kind: success ? "success" : "error",
      ...(hermesCompression
        ? {
            hermesCompression: {
              status,
              ...(typeof durationMs === "number" &&
              Number.isSafeInteger(durationMs) &&
              durationMs >= 0
                ? { durationMs }
                : {}),
            },
          }
        : {}),
      ...(text === undefined ? {} : { text }),
    });
    this.current.done = true;
  }

  private finishMissing(): void {
    if (!this.current || this.current.done) return;
    this.log.append("command/done", {
      commandId: this.current.id,
      kind: "error",
      ...(this.current.hermesCompression
        ? { hermesCompression: { status: "unconfirmed" } }
        : { text: "The Host no longer reports the outcome of this command." }),
    });
    this.current.done = true;
  }
}
