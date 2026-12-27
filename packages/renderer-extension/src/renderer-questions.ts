// Adapted from karlorz/codex-host@07d8f010 (LGPL-3.0-only), without activity/timer RPCs.
import {
  THREAD_QUESTIONS_LIST_METHOD,
  THREAD_QUESTION_RESPOND_METHOD,
  threadQuestionsResultSchema,
  threadQuestionRespondResultSchema,
} from "@codexhost/shared-contracts";
import { createQuestionCard } from "./renderer-question-card.js";
import { isUnsupportedMethod, type RendererRequestOptions } from "./renderer-request-sender.js";

const ACTIVE_POLL_MS = 750;
const IDLE_POLL_MS = 10_000;
const ACTIVITY_WINDOW_MS = 15_000;

export interface QuestionContext {
  hostId: string;
  threadId: string;
  composer: Element;
  route: {
    sendRequest(method: string, params: unknown, options?: RendererRequestOptions): unknown;
  };
  active?: boolean;
  isThreadRunning?: () => boolean | Promise<boolean>;
}
function same(a: QuestionContext | null, b: QuestionContext | null): boolean {
  return (
    a?.hostId === b?.hostId &&
    a?.threadId === b?.threadId &&
    a?.composer === b?.composer &&
    a?.route === b?.route
  );
}

/** Only the unambiguous visible external Composer can own a card. */
export function installRendererQuestions(
  window: Window,
  readContext: () => QuestionContext | null,
) {
  let disposed = false;
  let inFlight = false;
  let pendingRefresh = false;
  let revision = 0;
  let runningProbeSeq = 0;
  let runningProbeInFlight = false;
  let threadRunning = false;
  let context: QuestionContext | null = null;
  let card: ReturnType<typeof createQuestionCard> | null = null;
  let cardKey: string | null = null;
  let lastActivityAt = Date.now();
  let timer: number | null = null;
  let scheduledDelayMs: number | null = null;
  const unsupported = new WeakSet<object>();
  const drafts = new Map<string, Record<string, string[]>>();
  const clear = (retain = true) => {
    if (retain && card && cardKey) {
      drafts.set(cardKey, card.readAnswers());
      const oldest = drafts.keys().next().value;
      if (drafts.size > 50 && oldest !== undefined) drafts.delete(oldest);
    }
    card?.dispose();
    card = null;
    cardKey = null;
  };
  const pollDelayMs = (): number =>
    card !== null ||
    context?.active === true ||
    threadRunning ||
    Date.now() - lastActivityAt < ACTIVITY_WINDOW_MS
      ? ACTIVE_POLL_MS
      : IDLE_POLL_MS;
  const clearPollTimer = (): void => {
    if (timer === null) return;
    window.clearTimeout(timer);
    timer = null;
    scheduledDelayMs = null;
  };
  const schedulePoll = (): void => {
    clearPollTimer();
    if (disposed || window.document?.visibilityState === "hidden") return;
    const delay = pollDelayMs();
    scheduledDelayMs = delay;
    timer = window.setTimeout(() => {
      timer = null;
      scheduledDelayMs = null;
      if (disposed) return;
      if (window.document?.visibilityState !== "hidden") {
        void refresh();
      }
      schedulePoll();
    }, delay);
  };
  const markActive = (): void => {
    lastActivityAt = Date.now();
  };
  const applyThreadRunning = (
    running: boolean,
    probeSeq: number,
    expectedRevision: number,
    owner: QuestionContext,
  ): void => {
    if (
      disposed ||
      probeSeq !== runningProbeSeq ||
      revision !== expectedRevision ||
      !same(owner, context)
    )
      return;
    if (threadRunning === running) return;
    threadRunning = running;
    if (scheduledDelayMs !== pollDelayMs()) schedulePoll();
  };
  const probeThreadRunning = (owner: QuestionContext, expectedRevision: number): void => {
    if (!owner.isThreadRunning) {
      runningProbeSeq++;
      runningProbeInFlight = false;
      applyThreadRunning(false, runningProbeSeq, expectedRevision, owner);
      return;
    }
    if (runningProbeInFlight) return;
    const probeSeq = ++runningProbeSeq;
    try {
      const result = owner.isThreadRunning();
      if (typeof result === "boolean") {
        applyThreadRunning(result, probeSeq, expectedRevision, owner);
      } else {
        runningProbeInFlight = true;
        void Promise.resolve(result).then(
          (running) => {
            if (probeSeq === runningProbeSeq) runningProbeInFlight = false;
            applyThreadRunning(running === true, probeSeq, expectedRevision, owner);
          },
          () => {
            if (probeSeq === runningProbeSeq) runningProbeInFlight = false;
            applyThreadRunning(false, probeSeq, expectedRevision, owner);
          },
        );
      }
    } catch {
      applyThreadRunning(false, probeSeq, expectedRevision, owner);
    }
  };
  const syncContext = (next: QuestionContext | null): boolean => {
    if (!same(context, next)) {
      clear();
      context = next;
      threadRunning = false;
      runningProbeSeq++;
      runningProbeInFlight = false;
      revision++;
      markActive();
      return true;
    }
    if (next) {
      const becameActive =
        Boolean(context?.active) !== Boolean(next.active) && next.active === true;
      context = next;
      if (becameActive) markActive();
    }
    return false;
  };
  const refresh = async () => {
    if (disposed) return;
    syncContext(readContext());
    const current = context;
    if (!current || inFlight || unsupported.has(current.route)) {
      if (!disposed && scheduledDelayMs !== pollDelayMs()) schedulePoll();
      return;
    }
    const startedRevision = revision;
    inFlight = true;
    probeThreadRunning(current, startedRevision);
    try {
      const raw = await current.route.sendRequest(
        THREAD_QUESTIONS_LIST_METHOD,
        { threadId: current.threadId },
        { priority: "background", timeoutMs: 5000 },
      );
      if (disposed || revision !== startedRevision) return;
      const question = threadQuestionsResultSchema.parse(raw).questions[0];
      // An empty poll with no card has nothing to project. Avoid remeasuring the Composer.
      if (!question && !card) return;
      if (!same(current, readContext())) return;
      if (!question) {
        if (cardKey) drafts.delete(cardKey);
        clear(false);
        return;
      }
      const key = JSON.stringify([
        current.hostId,
        current.threadId,
        question.turnId,
        question.interactionId,
      ]);
      if (cardKey === key && card?.root.isConnected) return;
      clear(cardKey === key);
      cardKey = key;
      card = createQuestionCard(
        current.composer.ownerDocument,
        question,
        async (answers, cancelled) => {
          if (disposed || !same(current, readContext()) || cardKey !== key)
            throw new Error("Question owner changed");
          const raw = await current.route.sendRequest(
            THREAD_QUESTION_RESPOND_METHOD,
            {
              threadId: current.threadId,
              turnId: question.turnId,
              interactionId: question.interactionId,
              answers,
              cancelled,
            },
            { priority: "interactive", timeoutMs: 10000 },
          );
          threadQuestionRespondResultSchema.parse(raw);
          drafts.delete(key);
          if (same(current, context)) {
            // An older in-flight list must not resurrect an already answered card.
            revision++;
            runningProbeSeq++;
            runningProbeInFlight = false;
            if (cardKey === key) clear(false);
            markActive();
            schedulePoll();
          }
        },
        drafts.get(key),
      );
      // Keep question editors outside native Composer discovery and submission handlers.
      current.composer.before(card.root);
    } catch (error) {
      if (isUnsupportedMethod(error, THREAD_QUESTIONS_LIST_METHOD)) unsupported.add(current.route);
      if (revision === startedRevision && same(current, context)) clear();
    } finally {
      inFlight = false;
      if (!disposed && pendingRefresh) {
        pendingRefresh = false;
        if (window.document?.visibilityState !== "hidden") {
          void refresh();
        } else if (scheduledDelayMs !== pollDelayMs()) {
          schedulePoll();
        }
      } else if (!disposed && scheduledDelayMs !== pollDelayMs()) {
        schedulePoll();
      }
    }
  };
  const onVisibilityOrFocus = (): void => {
    if (disposed) return;
    if (window.document?.visibilityState === "hidden") {
      clearPollTimer();
      return;
    }
    if (timer === null) schedulePoll();
    if (inFlight) {
      pendingRefresh = true;
      return;
    }
    void refresh();
  };
  const doc = window.document;
  if (typeof doc?.addEventListener === "function") {
    doc.addEventListener("visibilitychange", onVisibilityOrFocus);
  }
  if (typeof window.addEventListener === "function") {
    window.addEventListener("focus", onVisibilityOrFocus);
  }
  schedulePoll();
  if (window.document?.visibilityState !== "hidden") {
    void refresh();
  }
  return {
    refresh,
    notifyActivity() {
      if (disposed) return;
      markActive();
      schedulePoll();
      if (window.document?.visibilityState === "hidden") return;
      if (inFlight) {
        pendingRefresh = true;
        return;
      }
      void refresh();
    },
    refreshContext() {
      if (disposed) return;
      // Streaming DOM mutations must not turn the background poll into a request per token.
      const next = readContext();
      const changed = syncContext(next);
      const disconnected = card !== null && !card.root.isConnected;
      if (changed || disconnected) {
        if (disconnected) clear();
        if (!context || unsupported.has(context.route)) {
          if (scheduledDelayMs !== pollDelayMs()) schedulePoll();
          return;
        }
        if (window.document?.visibilityState === "hidden") {
          if (scheduledDelayMs !== pollDelayMs()) schedulePoll();
          return;
        }
        if (inFlight) {
          pendingRefresh = true;
          if (scheduledDelayMs !== pollDelayMs()) schedulePoll();
          return;
        }
        void refresh();
        return;
      }
      if (scheduledDelayMs !== pollDelayMs()) schedulePoll();
    },
    dispose() {
      disposed = true;
      pendingRefresh = false;
      threadRunning = false;
      runningProbeSeq++;
      runningProbeInFlight = false;
      clearPollTimer();
      if (typeof doc?.removeEventListener === "function") {
        doc.removeEventListener("visibilitychange", onVisibilityOrFocus);
      }
      if (typeof window.removeEventListener === "function") {
        window.removeEventListener("focus", onVisibilityOrFocus);
      }
      clear(false);
      drafts.clear();
    },
  };
}
