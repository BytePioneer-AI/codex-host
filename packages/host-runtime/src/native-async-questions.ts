import { randomUUID } from "node:crypto";
import type { JsonObject, JsonValue } from "@codexhost/protocol-core";
import type { ClientInteraction } from "@codexhost/shared-contracts";
import { ClientChannelRequestError } from "./client-channel-error.js";
import type { NativeClientReply } from "./native-client-channel.js";

type Question = Extract<
  ClientInteraction["interaction"],
  { type: "question" }
>["questions"][number];
type Pending = { threadId: string; turnId?: string; request: JsonObject; question: Question };
type QuestionState = {
  source?: Pending;
  // An empty set marks a question explicitly reopened by a revert.
  answeredIn?: Set<string | undefined>;
  dismissed?: Set<string>;
};
type ThreadQuestions = {
  revision: number;
  historyRead: number;
  appliedHistoryRead: number;
  activeTurnId?: string;
  questions: Map<string, QuestionState>;
};
export const RECENT_NATIVE_TURN_LIMIT = 5;
type HistoryUpdate = "applied" | "pruned" | "superseded" | "invalidated";
const object = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const keyOf = (threadId: string, questionId: string) => JSON.stringify([threadId, questionId]);
const publicId = (prefix: string, pending: Pending) =>
  `${prefix}async:${keyOf(pending.threadId, pending.question.id)}`;

/** Async questions are native messages, not server requests waiting for a tool result.
 * Keep only a volatile interaction projection; native history remains authoritative. */
export class NativeAsyncQuestions {
  readonly #threads = new Map<string, ThreadQuestions>();
  readonly #unconfirmed = new Set<string>();

  #thread(threadId: string): ThreadQuestions {
    let thread = this.#threads.get(threadId);
    if (!thread) {
      thread = { revision: 0, historyRead: 0, appliedHistoryRead: 0, questions: new Map() };
      this.#threads.set(threadId, thread);
    }
    return thread;
  }

  #question(threadId: string, id: string): QuestionState {
    const { questions } = this.#thread(threadId);
    let state = questions.get(id);
    if (!state) questions.set(id, (state = {}));
    return state;
  }

  #settle(state: QuestionState, turnId?: string): boolean {
    const changed = !state.answeredIn?.size;
    const answers = (state.answeredIn ??= new Set());
    if (turnId !== undefined) answers.delete(undefined);
    if (turnId !== undefined || !answers.size) answers.add(turnId);
    return changed;
  }

  #observeItem(threadId: string, item: JsonObject, turnId?: string): boolean {
    let changed = false;
    if (item.type === "userMessage" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (!object(part) || part.type !== "text" || typeof part.text !== "string") continue;
        const match =
          /^\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/u.exec(
            part.text,
          );
        const body = match?.[1];
        if (body === undefined) continue;
        try {
          const replies: unknown = JSON.parse(body);
          if (!Array.isArray(replies)) continue;
          for (const reply of replies)
            if (
              object(reply) &&
              typeof reply.questionItemId === "string" &&
              typeof reply.answer === "string"
            )
              changed =
                this.#settle(this.#question(threadId, reply.questionItemId), turnId) || changed;
        } catch {
          // Ordinary or malformed user text cannot resolve a structured question.
        }
      }
    }
    if (
      item.type !== "agentMessage" ||
      item.delivery !== "async" ||
      typeof item.id !== "string" ||
      !Array.isArray(item.questions)
    )
      return changed;
    const itemId = item.id;
    item.questions.forEach((value, index) => {
      if (!object(value) || typeof value.title !== "string" || !value.title.trim()) return;
      if (
        value.options !== undefined &&
        (!Array.isArray(value.options) ||
          value.options.some((option) => typeof option !== "string" || !option.trim()))
      )
        return;
      const id = JSON.stringify(["request_user_input_async", itemId, index]);
      const state = this.#question(threadId, id);
      const sourceTurnId = turnId ?? state.source?.turnId;
      if (state.answeredIn?.size && state.source?.turnId !== undefined) return;
      const options = (value.options ?? []) as string[];
      const question: Question = options.length
        ? {
            id,
            prompt: value.title,
            type: "choice",
            multiple: false,
            allowOther: true,
            options: options.map((label) => ({ value: label, label })),
          }
        : { id, prompt: value.title, type: "text" };
      if (!state.source && !state.answeredIn?.size) changed = true;
      state.source = {
        threadId,
        ...(sourceTurnId !== undefined ? { turnId: sourceTurnId } : {}),
        request: {
          ...value,
          threadId,
          ...(sourceTurnId !== undefined ? { turnId: sourceTurnId } : {}),
          itemId,
          questionItemId: id,
        },
        question,
      };
    });
    return changed;
  }

  observe(method: string, params: JsonObject): boolean {
    if (typeof params.threadId !== "string") return false;
    const { threadId } = params;
    if (method === "thread/closed" || method === "thread/deleted") {
      const hadQuestions = !!this.#threads.get(threadId)?.questions.size;
      this.#threads.delete(threadId);
      return hadQuestions;
    }
    if (method === "thread/reverted") {
      // The native notification invalidates reads but does not identify the removed Turn.
      const thread = this.#threads.get(threadId);
      if (thread) thread.revision++;
    }
    if (object(params.turn) && typeof params.turn.id === "string") {
      if (method === "turn/started") this.#thread(threadId).activeTurnId = params.turn.id;
      if (method === "turn/completed") {
        const thread = this.#threads.get(threadId);
        if (thread?.activeTurnId === params.turn.id) delete thread.activeTurnId;
      }
    }
    if ((method === "item/started" || method === "item/completed") && object(params.item)) {
      return this.#observeItem(
        params.threadId,
        params.item,
        typeof params.turnId === "string" ? params.turnId : undefined,
      );
    }
    return false;
  }

  revertLastTurn(threadId: string, turnId: string): boolean {
    const thread = this.#threads.get(threadId);
    if (!thread) return false;
    thread.revision++;
    let changed = false;
    for (const [id, state] of thread.questions) {
      if (state.source?.turnId === turnId) {
        thread.questions.delete(id);
        changed = true;
      } else if (state.answeredIn?.delete(turnId) && !state.answeredIn.size) {
        if (state.source?.turnId === undefined) thread.questions.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  /** Capture before reading the newest Turns. Only a full window can prove a question aged out. */
  captureRecentHistory(
    threadId: string,
  ): (turns: JsonValue[], olderTurns?: ReadonlySet<string>) => HistoryUpdate {
    const thread = this.#thread(threadId);
    const { revision, activeTurnId } = thread;
    const read = ++thread.historyRead;
    const candidates: { id: string; source: Pending; turnId: string }[] = [];
    for (const [id, { source, answeredIn }] of thread.questions) {
      if (source?.turnId !== undefined && !answeredIn)
        candidates.push({ id, source, turnId: source.turnId });
    }
    return (turns, olderTurns) => {
      if (this.#threads.get(threadId) !== thread || thread.revision !== revision)
        return "invalidated";
      if (read <= thread.appliedHistoryRead) return "superseded";
      thread.appliedHistoryRead = read;
      const turnIds = new Set<string>();
      for (const turn of turns) {
        if (!object(turn) || !Array.isArray(turn.items)) continue;
        const turnId = typeof turn.id === "string" ? turn.id : undefined;
        if (turnId) turnIds.add(turnId);
        for (const item of turn.items) if (object(item)) this.#observeItem(threadId, item, turnId);
      }
      let pruned = false;
      if (turnIds.size === RECENT_NATIVE_TURN_LIMIT && turns.length === RECENT_NATIVE_TURN_LIMIT) {
        for (const { id, source, turnId } of candidates) {
          const state = thread.questions.get(id);
          // A live item can arrive during the read, or belong to an active Turn not yet in history.
          if (
            state?.source === source &&
            !state.answeredIn &&
            turnId !== activeTurnId &&
            turnId !== thread.activeTurnId &&
            !turnIds.has(turnId) &&
            (olderTurns === undefined || olderTurns.has(turnId)) &&
            !this.#unconfirmed.has(keyOf(threadId, id))
          ) {
            // If a revert brings this Turn back, its Web Skip still applies.
            if (state.dismissed?.size) delete state.source;
            else thread.questions.delete(id);
            pruned = true;
          }
        }
      }
      return pruned ? "pruned" : "applied";
    };
  }

  pending(threadId: string, prefix: string): (Pending & { requestId: string })[] {
    const pending: (Pending & { requestId: string })[] = [];
    const thread = this.#threads.get(threadId);
    if (!thread) return pending;
    for (const [id, { source, answeredIn }] of thread.questions) {
      if (source && !answeredIn?.size && !this.#unconfirmed.has(keyOf(threadId, id)))
        pending.push({ ...source, requestId: publicId(prefix, source) });
    }
    return pending;
  }

  interactions(threadId: string, prefix: string): ClientInteraction[] {
    const questions = this.#threads.get(threadId)?.questions;
    return this.pending(threadId, prefix)
      .filter((p) => !questions?.get(p.question.id)?.dismissed?.has(p.requestId))
      .map((pending) => ({
        requestId: pending.requestId,
        threadId,
        kind: "question",
        interaction: { type: "question", questions: [pending.question] },
        request: {
          method: "request_user_input_async",
          params: { questionItemId: pending.question.id },
        },
      }));
  }

  find(requestId: string, prefix: string): (Pending & { claimed: boolean }) | undefined {
    for (const [threadId, thread] of this.#threads) {
      for (const [id, { source, answeredIn }] of thread.questions) {
        if (source && !answeredIn?.size && publicId(prefix, source) === requestId)
          return { ...source, claimed: this.#unconfirmed.has(keyOf(threadId, id)) };
      }
    }
    return undefined;
  }

  async respond(
    requestId: string,
    threadId: string,
    result: JsonValue,
    prefix: string,
    request: (method: string, params: JsonObject) => Promise<NativeClientReply>,
  ): Promise<boolean> {
    const receiptKey = requestId.startsWith(`${prefix}async:`)
      ? requestId.slice(`${prefix}async:`.length)
      : undefined;
    if (receiptKey !== undefined && this.#unconfirmed.has(receiptKey))
      throw new Error("Native interaction delivery outcome is unknown; do not resend the response");
    const pending = this.find(requestId, prefix);
    if (!pending) return false;
    const key = keyOf(pending.threadId, pending.question.id);
    const state = this.#question(pending.threadId, pending.question.id);
    if (state.dismissed?.has(requestId)) return false;
    if (pending.threadId !== threadId)
      throw new Error("Interaction does not belong to this Thread");
    const answers = object(result) && object(result.answers) ? result.answers : undefined;
    const answer = answers?.[pending.question.id];
    if (
      !answers ||
      Object.keys(answers).length !== 1 ||
      !object(answer) ||
      !Array.isArray(answer.answers) ||
      answer.answers.length > 1 ||
      (answer.answers.length === 1 &&
        (typeof answer.answers[0] !== "string" || !answer.answers[0].trim()))
    )
      throw new Error("Provide one answer to the native async question");

    // The Web card encodes Skip as an empty answer list. Dismiss only this
    // volatile projection; no native answer or cancellation is submitted.
    if (answer.answers.length === 0) {
      (state.dismissed ??= new Set()).add(requestId);
      return true;
    }

    // Desktop may have answered since the card was rendered. Read before claiming;
    // concurrent Web responders then compete in one synchronous claim below.
    const applyHistory = this.captureRecentHistory(threadId);
    const page = await request("thread/turns/list", {
      threadId,
      limit: RECENT_NATIVE_TURN_LIMIT,
      sortDirection: "desc",
      itemsView: "full",
    });
    if ("error" in page) throw new ClientChannelRequestError(page.error.code, page.error.message);
    if (!object(page.result) || !Array.isArray(page.result.data))
      throw new Error("Codex returned an invalid Turn page");
    const history = applyHistory(page.result.data);
    if (history === "superseded") return false;
    if (history === "invalidated")
      throw new ClientChannelRequestError(
        -32078,
        "Thread history changed; refresh before answering",
      );
    if (
      !state.source ||
      this.#threads.get(threadId)?.questions.get(pending.question.id) !== state ||
      state.answeredIn?.size ||
      state.dismissed?.has(requestId) ||
      this.#unconfirmed.has(key)
    )
      return false;
    this.#unconfirmed.add(key);
    const active = page.result.data.find(
      (turn) => object(turn) && turn.status === "inProgress" && typeof turn.id === "string",
    );
    const text = `<send_user_message_question_reply>\n${JSON.stringify([
      {
        questionItemId: pending.question.id,
        question: pending.question.prompt,
        answer: answer.answers[0],
      },
    ])}\n</send_user_message_question_reply>\n`;
    const sent = await request(object(active) ? "turn/steer" : "turn/start", {
      threadId,
      ...(object(active) ? { expectedTurnId: active.id } : {}),
      input: [{ type: "text", text, text_elements: [] }],
      clientUserMessageId: randomUUID(),
    });
    if ("error" in sent) {
      // Native validation and local pre-dispatch refusals (-32078) did not accept input;
      // a refreshed card can be answered again. Transport/generation errors retain the claim.
      if (sent.error.code === -32600 || sent.error.code === -32602 || sent.error.code === -32078) {
        this.#unconfirmed.delete(key);
      }
      throw new ClientChannelRequestError(sent.error.code, sent.error.message);
    }
    if (
      !object(sent.result) ||
      (object(active)
        ? sent.result.turnId !== active.id
        : !object(sent.result.turn) || typeof sent.result.turn.id !== "string")
    )
      throw new Error("Codex did not confirm the question reply; delivery outcome is unknown");
    const settledTurnId = object(active)
      ? String(active.id)
      : object(sent.result.turn) && typeof sent.result.turn.id === "string"
        ? sent.result.turn.id
        : undefined;
    this.#settle(state, settledTurnId);
    this.#unconfirmed.delete(key);
    return true;
  }

  clear(): void {
    this.#threads.clear();
    this.#unconfirmed.clear();
  }
}
