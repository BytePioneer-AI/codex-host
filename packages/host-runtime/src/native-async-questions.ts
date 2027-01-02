import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { JsonObject, JsonValue } from "@codexhost/protocol-core";
import type { ClientInteraction } from "@codexhost/shared-contracts";
import { ClientChannelRequestError } from "./client-channel-error.js";
import type { DelegationPendingQuestion } from "./delegation-types.js";
import type { NativeClientReply } from "./native-client-channel.js";

type Question = Extract<
  ClientInteraction["interaction"],
  { type: "question" }
>["questions"][number];
type Pending = { threadId: string; turnId?: string; request: JsonObject; question: Question };
type QuestionState = {
  source?: Pending;
  answeredIn?: Set<string | undefined>;
  dismissed?: Set<string>;
  /** Live observation sequence of the `observe()` call that last captured `source`. */
  liveObservedSeq?: number;
  /** `null` until the window that reopened it is seen; then the Turns that window showed. */
  reopenedWindowAnchor?: Set<string> | null;
};
type ThreadQuestions = {
  revision: number;
  questions: Map<string, QuestionState>;
  /** Monotonic live observation sequence; replaying history never advances it. */
  liveSeq: number;
  /** Monotonic history read sequence handed to `captureHistory` callers. */
  historyReadSeq: number;
  /** Highest history read sequence reconciled into the projection so far. */
  historyAppliedSeq: number;
  historySyncedAt?: number;
  historySyncedUpdatedAt?: unknown;
};

/** Newest Turn window from which native history recovers unanswered async questions. */
export const NATIVE_ASYNC_QUESTION_WINDOW = 5;
/** A single bounded history refresh keeps a concurrent read from dropping an answer. */
const ANSWER_HISTORY_RETRIES = 1;

export interface NativeAsyncHistoryOptions {
  /** Official Thread `updatedAt` observed with this history read. */
  updatedAt?: unknown;
  /** Turn IDs known to sit before the newest window; only these expire. */
  evictedTurnIds?: ReadonlySet<string>;
  /** The page is the cursorless newest Turn page, so a full window excludes every older Turn. */
  newestWindow?: boolean;
}

export interface NativeAsyncHistoryResult {
  /** Whether this read was still current and its window was reconciled. */
  applied: boolean;
  /** Why a read was dropped: the Thread generation changed, or a newer read already applied. */
  reason?: "invalidated" | "superseded";
  /** How many out-of-window unanswered questions left the pending projection. */
  removed: number;
}

const object = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const keyOf = (threadId: string, questionId: string) => JSON.stringify([threadId, questionId]);
const publicId = (prefix: string, pending: Pending) =>
  `${prefix}async:${keyOf(pending.threadId, pending.question.id)}`;

export type NativeAsyncQuestionSteerHook = (delivery: {
  readonly threadId: string;
  readonly turnId: string;
  readonly text: string;
}) => ((confirmed: boolean) => void) | void;

export interface NativeAsyncQuestionRespondOptions {
  readonly onBeforeSteer?: NativeAsyncQuestionSteerHook | undefined;
}

/** Async questions are native messages, not server requests waiting for a tool result.
 * Keep only a volatile interaction projection; native history remains authoritative. */
export class NativeAsyncQuestions {
  readonly #threads = new Map<string, ThreadQuestions>();
  readonly #unconfirmed = new Set<string>();
  readonly #steerHook = new AsyncLocalStorage<NativeAsyncQuestionSteerHook>();

  runWithSteerHook<T>(hook: NativeAsyncQuestionSteerHook, fn: () => T): T {
    return this.#steerHook.run(hook, fn);
  }

  #thread(threadId: string): ThreadQuestions {
    let thread = this.#threads.get(threadId);
    if (!thread)
      this.#threads.set(
        threadId,
        (thread = {
          revision: 0,
          questions: new Map(),
          liveSeq: 0,
          historyReadSeq: 0,
          historyAppliedSeq: 0,
        }),
      );
    return thread;
  }

  #question(threadId: string, id: string): QuestionState {
    const { questions } = this.#thread(threadId);
    let state = questions.get(id);
    if (!state) questions.set(id, (state = {}));
    return state;
  }

  #settle(state: QuestionState, turnId?: string): boolean {
    const changed = !state.answeredIn;
    const answers = (state.answeredIn ??= new Set());
    if (turnId !== undefined) answers.delete(undefined);
    if (turnId !== undefined || !answers.size) answers.add(turnId);
    // Answering again ends the reopened grace: the window may expire it from now on.
    delete state.reopenedWindowAnchor;
    return changed;
  }

  #observeItem(threadId: string, item: JsonObject, turnId?: string, live = false): boolean {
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
    // One live observation stamp per message: history replay never mints one, so an
    // equal window replayed by another read cannot look like a newly arrived question.
    let liveSeq: number | undefined;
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
      if (state.answeredIn && state.source?.turnId !== undefined) return;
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
      if (!state.source && !state.answeredIn) changed = true;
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
      if (live) state.liveObservedSeq = liveSeq ??= ++this.#thread(threadId).liveSeq;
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
      if (thread) {
        thread.revision++;
        delete thread.historySyncedAt;
        delete thread.historySyncedUpdatedAt;
      }
    }
    if ((method === "item/started" || method === "item/completed") && object(params.item)) {
      return this.#observeItem(
        threadId,
        params.item,
        typeof params.turnId === "string" ? params.turnId : undefined,
        true,
      );
    }
    return false;
  }

  revertLastTurn(threadId: string, turnId: string): boolean {
    const thread = this.#threads.get(threadId);
    if (!thread) return false;
    thread.revision++;
    delete thread.historySyncedAt;
    delete thread.historySyncedUpdatedAt;
    let changed = false;
    for (const [id, state] of thread.questions) {
      if (state.source?.turnId === turnId) {
        thread.questions.delete(id);
        changed = true;
      } else if (state.answeredIn?.delete(turnId) && !state.answeredIn.size) {
        delete state.answeredIn;
        if (state.source?.turnId === undefined) thread.questions.delete(id);
        // Reopened without a window snapshot yet: the next one anchors its grace period.
        else state.reopenedWindowAnchor = null;
        changed = true;
      } else if (
        state.reopenedWindowAnchor instanceof Set &&
        state.reopenedWindowAnchor.delete(turnId) &&
        !state.reopenedWindowAnchor.size
      )
        // Never let the anchor outlive the Turns it recorded.
        state.reopenedWindowAnchor = null;
    }
    return changed;
  }

  /** Drop answers whose source Turn left the Five-Turn recovery window. A question captured
   * live while a history read was in flight is never expired by that read. */
  #dropOutOfWindow(
    threadId: string,
    thread: ThreadQuestions,
    expired: (turnId: string) => boolean,
    liveSeqBefore: number,
    windowTurnIds: ReadonlySet<string>,
  ): number {
    let removed = 0;
    for (const [id, state] of thread.questions) {
      const turnId = state.source?.turnId;
      if (turnId === undefined || state.answeredIn || !expired(turnId)) continue;
      // A revert reopened this question outside the window. It survives until every Turn the
      // reopening window showed has itself been pushed out, so the grace has a real deadline.
      if (state.reopenedWindowAnchor === null) {
        if (windowTurnIds.size > 0) state.reopenedWindowAnchor = new Set(windowTurnIds);
        continue;
      } else if (state.reopenedWindowAnchor !== undefined) {
        let stillShown = false;
        for (const anchorTurnId of state.reopenedWindowAnchor)
          if (!expired(anchorTurnId)) {
            stillShown = true;
            break;
          }
        if (stillShown) continue;
      }
      // An answer already being delivered keeps its projection until the native receipt returns.
      if (this.#unconfirmed.has(keyOf(threadId, id))) continue;
      const liveObserved = state.liveObservedSeq;
      if (liveObserved !== undefined && liveObserved > liveSeqBefore) continue;
      delete state.source;
      delete state.reopenedWindowAnchor;
      if (!state.dismissed?.size) thread.questions.delete(id);
      removed += 1;
    }
    return removed;
  }

  /** Capture before reading history. Never replay a page across a revert, close or reset. */
  captureHistory(
    threadId: string,
  ): (turns: JsonValue[], options?: NativeAsyncHistoryOptions) => NativeAsyncHistoryResult {
    const thread = this.#thread(threadId);
    const { revision } = thread;
    const readSeq = (thread.historyReadSeq += 1);
    const liveSeq = thread.liveSeq;
    return (turns, options) => {
      if (this.#threads.get(threadId) !== thread || thread.revision !== revision)
        return { applied: false, reason: "invalidated", removed: 0 };
      // A later read that already returned wins; a late older read must not resurrect its page.
      if (readSeq < thread.historyAppliedSeq)
        return { applied: false, reason: "superseded", removed: 0 };
      thread.historyAppliedSeq = readSeq;
      const windowTurnIds = new Set<string>();
      for (const turn of turns) {
        const turnId = object(turn) && typeof turn.id === "string" ? turn.id : undefined;
        if (turnId !== undefined) windowTurnIds.add(turnId);
        if (object(turn) && Array.isArray(turn.items))
          for (const item of turn.items)
            if (object(item)) this.#observeItem(threadId, item, turnId);
      }
      const evicted = options?.evictedTurnIds;
      // A reopened question whose own Turn is back inside this window needs no grace at all.
      for (const state of thread.questions.values())
        if (
          state.reopenedWindowAnchor !== undefined &&
          state.source?.turnId !== undefined &&
          windowTurnIds.has(state.source.turnId)
        )
          delete state.reopenedWindowAnchor;
      let removed = 0;
      // A Turn the window still lists wins over a duplicate eviction claim.
      if (evicted !== undefined)
        removed = this.#dropOutOfWindow(
          threadId,
          thread,
          (turnId) => evicted.has(turnId) && !windowTurnIds.has(turnId),
          liveSeq,
          windowTurnIds,
        );
      // Only a page carrying a full set of Turn IDs proves older Turns exist.
      else if (options?.newestWindow === true && windowTurnIds.size >= NATIVE_ASYNC_QUESTION_WINDOW)
        removed = this.#dropOutOfWindow(
          threadId,
          thread,
          (turnId) => !windowTurnIds.has(turnId),
          liveSeq,
          windowTurnIds,
        );
      thread.historySyncedAt = Date.now();
      thread.historySyncedUpdatedAt = options?.updatedAt;
      return { applied: true, removed };
    };
  }

  /**
   * Whether Turn history for `threadId` has been reconciled in the current official generation
   * within `maxAgeMs` and without an intervening `updatedAt` advance.
   */
  hasFreshHistorySync(threadId: string, maxAgeMs: number, updatedAt?: unknown): boolean {
    const thread = this.#threads.get(threadId);
    if (!thread || thread.historySyncedAt === undefined) return false;
    if (Date.now() - thread.historySyncedAt >= maxAgeMs) return false;
    if (
      updatedAt !== undefined &&
      thread.historySyncedUpdatedAt !== undefined &&
      updatedAt !== thread.historySyncedUpdatedAt
    ) {
      return false;
    }
    return true;
  }

  pending(threadId: string, prefix: string): (Pending & { requestId: string })[] {
    const pending: (Pending & { requestId: string })[] = [];
    const thread = this.#threads.get(threadId);
    if (!thread) return pending;
    for (const [id, { source, answeredIn }] of thread.questions) {
      if (source && !answeredIn && !this.#unconfirmed.has(keyOf(threadId, id)))
        pending.push({ ...source, requestId: publicId(prefix, source) });
    }
    return pending;
  }

  pendingThreadIds(prefix: string): string[] {
    const ids: string[] = [];
    for (const threadId of this.#threads.keys()) {
      if (this.interactions(threadId, prefix).length > 0) ids.push(threadId);
    }
    return ids;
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
          params: {
            questionItemId: pending.question.id,
            ...(pending.turnId !== undefined ? { turnId: pending.turnId } : {}),
          },
        },
      }));
  }

  find(requestId: string, prefix: string): (Pending & { claimed: boolean }) | undefined {
    for (const [threadId, thread] of this.#threads) {
      for (const [id, { source, answeredIn }] of thread.questions) {
        if (source && !answeredIn && publicId(prefix, source) === requestId)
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
    options?: NativeAsyncQuestionRespondOptions,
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

    // Desktop or another client may have answered since the card was rendered. Read before
    // claiming; concurrent responders then compete in one synchronous claim below.
    let active: JsonObject | undefined;
    let claimed = false;
    for (let attempt = 0; attempt <= ANSWER_HISTORY_RETRIES; attempt += 1) {
      const applyHistory = this.captureHistory(threadId);
      const page = await request("thread/turns/list", {
        threadId,
        limit: NATIVE_ASYNC_QUESTION_WINDOW,
        sortDirection: "desc",
        itemsView: "full",
      });
      if ("error" in page) throw new ClientChannelRequestError(page.error.code, page.error.message);
      if (!object(page.result) || !Array.isArray(page.result.data))
        throw new Error("Codex returned an invalid Turn page");
      const applied = applyHistory(page.result.data, { newestWindow: true });
      if (applied.reason === "invalidated")
        throw new ClientChannelRequestError(
          -32078,
          "Thread history changed; refresh before answering",
        );
      // The question must still be pending: it may have been answered, skipped, claimed, or
      // reclaimed by a newer full window. Only a settled question returns false.
      const current = this.#threads.get(pending.threadId)?.questions.get(pending.question.id);
      if (
        !current?.source ||
        current.answeredIn ||
        current.dismissed?.has(requestId) ||
        this.#unconfirmed.has(key)
      )
        return false;
      if (!applied.applied) continue;
      // Claim in the same synchronous step that reconciled history: no await before delivery.
      this.#unconfirmed.add(key);
      const inProgress = page.result.data.find(
        (turn) => object(turn) && turn.status === "inProgress" && typeof turn.id === "string",
      );
      active = object(inProgress) ? inProgress : undefined;
      claimed = true;
      break;
    }
    // A concurrent read kept reconciling newer history first. Report a retryable refusal
    // instead of dropping the answer as if the question were settled.
    if (!claimed)
      throw new ClientChannelRequestError(
        -32078,
        "Codex history changed while answering; refresh the Thread and retry",
      );
    const text = `<send_user_message_question_reply>\n${JSON.stringify([
      {
        questionItemId: pending.question.id,
        question: pending.question.prompt,
        answer: answer.answers[0],
      },
    ])}\n</send_user_message_question_reply>\n`;
    const steerHook = options?.onBeforeSteer ?? this.#steerHook.getStore();
    const settleSteer =
      object(active) && typeof active.id === "string"
        ? steerHook?.({ threadId, turnId: active.id, text })
        : undefined;
    let steerConfirmed = false;
    let sent: NativeClientReply;
    try {
      sent = await request(object(active) ? "turn/steer" : "turn/start", {
        threadId,
        ...(object(active) ? { expectedTurnId: active.id } : {}),
        input: [{ type: "text", text, text_elements: [] }],
        clientUserMessageId: randomUUID(),
      });
      if ("error" in sent) {
        // Native validation and local pre-dispatch refusals (-32078) did not accept input;
        // a refreshed card can be answered again. Transport/generation errors retain the claim.
        if (
          sent.error.code === -32600 ||
          sent.error.code === -32602 ||
          sent.error.code === -32078
        ) {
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
      steerConfirmed = object(active);
    } finally {
      settleSteer?.(steerConfirmed);
    }
    const settledTurnId = object(active)
      ? String(active.id)
      : object(sent.result.turn) && typeof sent.result.turn.id === "string"
        ? sent.result.turn.id
        : undefined;
    this.#settle(this.#question(pending.threadId, pending.question.id), settledTurnId);
    this.#unconfirmed.delete(key);
    return true;
  }

  clear(): void {
    this.#threads.clear();
    this.#unconfirmed.clear();
  }
}
/** One native or async question as the Host tracks it, projected for Delegation readers. */
export interface DelegationQuestionSource {
  requestId: string;
  turnId?: string;
  request: JsonObject;
}

const delegationQuestion =
  (kind: "requestUserInput" | "requestUserInputAsync") =>
  (pending: DelegationQuestionSource): DelegationPendingQuestion[] =>
    pending.turnId === undefined
      ? []
      : [
          {
            interactionId: pending.requestId,
            kind,
            turnId: pending.turnId,
            request: pending.request,
          },
        ];

/** Projects both question queues into the Delegation pending list; unsettled async ones are skipped. */
export function delegationQuestions(
  native: readonly DelegationQuestionSource[],
  asynchronous: readonly DelegationQuestionSource[],
): DelegationPendingQuestion[] {
  return [
    ...native.flatMap(delegationQuestion("requestUserInput")),
    ...asynchronous.flatMap(delegationQuestion("requestUserInputAsync")),
  ];
}
