import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  type GroupRoom,
  type RoomTask,
  type RoomTasksResult,
  type RoomFeedbackSelection,
  type RoomFeedbackParams,
  type RoomFeedbackResult,
  roomFeedbackParamsSchema,
} from "@codexhost/shared-contracts";
import type { DelegationControlApi } from "./delegation-types.js";
import { verifyFeedbackDiff } from "./room-feedback-git.js";

type Preview = Extract<RoomFeedbackResult, { status: "preview" }>;
interface Pending {
  selection: RoomFeedbackSelection;
  preview: Preview;
  revision: number;
  expires: number;
  outcome?: Promise<RoomFeedbackResult>;
}
interface Options {
  /** Every local room; must throw rather than omit a room it cannot read. */
  rooms(): Promise<GroupRoom[]>;
  board(roomId: string): Promise<RoomTasksResult>;
  /** Runs `send` only while the task keeps this owner Thread at this board revision. */
  deliver<T>(
    roomId: string,
    taskId: string,
    ownerThreadId: string,
    revision: number,
    send: () => Promise<T>,
  ): Promise<T | null>;
  api: Pick<DelegationControlApi, "read" | "send">;
}
const key = (text: string) => (process.platform === "win32" ? text.toLowerCase() : text);
function sameFolder(a: string, b: string): boolean {
  return path.isAbsolute(a) && path.isAbsolute(b) && key(path.resolve(a)) === key(path.resolve(b));
}
function claims(task: RoomTask, file: string): boolean {
  return task.paths.some((raw) => {
    const claim = key(raw.replace(/\/$/u, ""));
    return key(file) === claim || key(file).startsWith(claim + "/");
  });
}
type Match =
  { preview: Preview; revision: number } | { status: "ambiguous" | "unavailable" | "stale" };

/** Short-lived local confirmations. A missing receipt never becomes a new send. */
export class RoomFeedbackService {
  readonly #pending = new Map<string, Pending>();
  constructor(private readonly options: Options) {}
  async execute(raw: RoomFeedbackParams): Promise<RoomFeedbackResult> {
    const command = roomFeedbackParamsSchema.parse(raw);
    for (const [id, item] of this.#pending)
      if (item.expires <= Date.now()) this.#pending.delete(id);
    if (command.action === "send") {
      const item = this.#pending.get(command.previewId);
      if (!item) return { status: "stale" };
      item.outcome ??= this.#confirm(item);
      return item.outcome;
    }
    const previewId = randomUUID();
    // An unreadable room or board may hold a competing claim, so no recipient is provable.
    const match = await this.#resolve(command.selection, previewId).catch((): Match => ({
      status: "unavailable",
    }));
    if ("status" in match) return match;
    if (this.#pending.size >= 64) this.#pending.delete(this.#pending.keys().next().value!);
    this.#pending.set(previewId, {
      ...match,
      selection: command.selection,
      expires: Date.now() + 300_000,
    });
    return match.preview;
  }
  async #resolve(selection: RoomFeedbackSelection, previewId: string): Promise<Match> {
    const { branch, path: file, lineStart, lineEnd, scope, side, note } = selection;
    const matches: { preview: Preview; revision: number; root: string }[] = [];
    for (const room of await this.options.rooms()) {
      if (
        room.remote ||
        !room.members.some((m) => sameFolder(m.cwd ?? room.defaultCwd, selection.repoRoot))
      )
        continue;
      const board = await this.options.board(room.roomId);
      // A board that cannot be confirmed may hold a competing claim: refuse instead of skipping it.
      if (board.readOnly || board.roomId !== room.roomId) return { status: "unavailable" };
      for (const task of board.tasks) {
        if (task.status === "stopped" || !claims(task, file)) continue;
        const member = room.members.find((m) => m.memberId === task.ownerId);
        if (
          !member ||
          member.status !== "active" ||
          member.remote ||
          member.hostId ||
          member.threadId !== task.ownerThreadId
        )
          continue;
        const root = member.cwd ?? room.defaultCwd;
        if (!sameFolder(root, selection.repoRoot)) continue;
        if (matches.length) return { status: "ambiguous" };
        matches.push({
          root,
          revision: board.revision,
          preview: {
            status: "preview",
            previewId,
            roomId: room.roomId,
            roomTitle: room.title,
            taskId: task.id,
            deliverable: task.deliverable,
            owner: member.displayName,
            threadId: task.ownerThreadId,
            branch,
            path: file,
            lineStart,
            lineEnd,
            message: "",
          },
        });
      }
    }
    const current = matches[0];
    if (!current) return { status: "unavailable" };
    const { preview, root, revision } = current;
    const thread = await this.options.api.read({ threadId: preview.threadId, view: "result" });
    if (
      thread.threadId !== preview.threadId ||
      (thread.hostId && thread.hostId !== "local") ||
      !thread.cwd ||
      !sameFolder(root, thread.cwd)
    )
      return { status: "stale" };
    if (
      thread.status === "running" ||
      thread.status === "creating" ||
      thread.pendingQuestions?.length
    )
      return { status: "unavailable" };
    const snippet = await verifyFeedbackDiff(root, selection);
    if (snippet === null) return { status: "stale" };
    preview.message = [
      "Feedback on: " + preview.deliverable,
      branch + " · " + file + ":" + lineStart + "–" + lineEnd + " (" + scope + ", " + side + ")",
      note,
      "",
      "Selected lines:",
      snippet,
    ].join("\n");
    if (preview.message.length > 16_384) return { status: "unavailable" };
    return { preview, revision };
  }
  async #confirm(item: Pending): Promise<RoomFeedbackResult> {
    const current = await this.#resolve(item.selection, item.preview.previewId).catch(() => null);
    if (
      !current ||
      "status" in current ||
      Date.now() >= item.expires ||
      current.revision !== item.revision ||
      JSON.stringify(current.preview) !== JSON.stringify(item.preview)
    )
      return { status: "stale" };
    const { roomId, taskId, threadId, message } = current.preview;
    let delivered = false;
    try {
      // Bind the send to the live assignment: a reassignment after the checks above cannot
      // interleave with delivery to the previous owner.
      const sent = await this.options.deliver(roomId, taskId, threadId, item.revision, () => {
        delivered = true;
        return this.options.api.send({ threadId, message });
      });
      if (sent === null) return { status: "stale" };
      if (sent.threadId === threadId && (!sent.hostId || sent.hostId === "local") && sent.turnId)
        return { status: "sent", threadId, turnId: sent.turnId };
    } catch {
      // A transport failure cannot prove that the owner did not receive the message.
      if (!delivered) return { status: "stale" };
    }
    return { status: "unknown" };
  }
}
