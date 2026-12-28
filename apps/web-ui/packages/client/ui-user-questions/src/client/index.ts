/**
 * Web question plugin, browser half: QuestionComposer registered as a
 * selector-routed entry of the conversation-declared composer chain, plus the
 * `question` dictionaries. The selector narrows the owner's currency to the
 * question carrier (matched prop), and the whole behavior surface rides the
 * carrier (domain encoding in contract/slots.ts PendingQuestion); copy rides
 * the standard locale seat. Export discipline: packages/client/AGENTS.md.
 *
 * One entry, three presentations: requests with a `plan-review` or `approval`
 * intent render their dedicated decision cards, and every other request takes
 * the generic question flow. All use the same carrier and composer seat.
 */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { InboxWireState } from "@deepseek-ai/dsh-agent/types";
import type {} from "@deepseek-ai/dsh-api-remotes/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type { ComposerChainProps } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type { TypertClientEventListener } from "@deepseek-ai/dsh-typert-protocol";
import type {
  PendingUserQuestion,
  UserQuestionProjectionView,
} from "@deepseek-ai/dsh-user-questions/types";
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type { UserQuestionPanels } from "@deepseek-ai/dsh-client-ui-tool/client";
import type { ToolCallId } from "@deepseek-ai/dsh-llm";
import {
  createWaterfallRequest,
  PendingQuestion,
  type QuestionRpcChannel,
} from "./contract/slots.ts";
import { QuestionCards, questionPrecedence } from "./cards.ts";
import { createQuestionDraftStore } from "./draft-store.ts";
import { InlineQuestionSlot } from "./InlineQuestionCard.tsx";
import { QuestionComposer } from "./QuestionComposer.tsx";
import { questionReplyDefinition } from "./question-reply.ts";
import { QuestionReplyView } from "./QuestionReplyView.tsx";
import { type QuestionKey, loaders as localeLoaders } from "./locales.ts";

export type {
  ApprovalReview,
  InlineQuestionSlotProps,
  PendingQuestion,
  PlanReview,
  QuestionAnswer,
  QuestionComposerProps,
  QuestionWait,
} from "./contract/slots.ts";
export type { QuestionKey } from "./locales.ts";

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    /** The question composer's copy. */
    question: QuestionKey;
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = "question";

type QuestionListener = TypertClientEventListener<"user-questions/request">;
type ClientQuestionRequest = Parameters<QuestionListener>[0];
type ClientQuestionNext = Parameters<QuestionListener>[1];
type ClientQuestionAnswer = Awaited<ReturnType<QuestionListener>>;

/** Required services: Agent scopes, Remote Events, Session UI, Slot registry, conversation nodes, and copy. */
export const inject = [
  "sessions",
  "remote",
  "remote.userQuestions",
  "uiSession",
  "slots",
  "locale",
  "uiConversation",
];

/** Present one forwarded request through its card until the waterfall settles. */
async function answerQuestion(
  ctx: ClientContext,
  owner: ClientContext,
  request: ClientQuestionRequest,
  next: ClientQuestionNext,
  cards: QuestionCards,
): Promise<ClientQuestionAnswer> {
  const sessionId = ctx.sessions.scopeOf(owner);
  if (sessionId === undefined) return next();
  const callId = request.wait?.callId;
  const card = cards.ensure(sessionId, request.questions, callId);
  const claimLifetime = new AbortController();
  const claimSignal =
    request.signal === undefined
      ? claimLifetime.signal
      : AbortSignal.any([claimLifetime.signal, request.signal]);
  let claim: ReturnType<typeof ctx.remote.userQuestions.attachWait> | undefined;
  let claimEnded: Promise<never> | undefined;
  let delegateRequest: (() => void) | undefined;
  const releaseClaim =
    request.wait?.timed === true && callId !== undefined
      ? ctx.effect(() => {
          claim = ctx.remote.userQuestions.attachWait(sessionId, callId, claimSignal);
          return async () => {
            delegateRequest?.();
            claimLifetime.abort();
            claim?.dispose();
            if (claimEnded !== undefined) await Promise.allSettled([claimEnded]);
          };
        }, "ui-user-questions: foreground claim")
      : undefined;
  const completed = Promise.withResolvers<void>();
  const finishRequest = card.trackRequest(completed.promise);
  try {
    const iterator = claim?.[Symbol.asyncIterator]();
    const opening = iterator === undefined ? undefined : await iterator.next();
    if (opening?.done === true) return await next();
    const waterfall = createWaterfallRequest(
      opening === undefined ? undefined : Date.now() + opening.value.remainingMs,
      claimSignal,
      (channel) => {
        card.pending.detachWaterfall(channel);
      },
    );
    // Cancellation may win between the first claim frame and this continuation.
    // The request has already settled, so its channel must never reach the card.
    if (claimSignal.aborted) return await waterfall.result;
    delegateRequest = () => {
      waterfall.channel.delegate();
    };
    card.pending.attachWaterfall(waterfall.channel);
    if (iterator !== undefined) {
      claimEnded = (async () => {
        await iterator.next();
        throw new Error("the foreground question wait ended");
      })();
    }
    try {
      return await (claimEnded === undefined
        ? waterfall.result
        : Promise.race([waterfall.result, claimEnded]));
    } catch (error) {
      if (waterfall.isDelegation(error)) {
        await releaseClaim?.();
        return await next();
      }
      throw error;
    }
  } finally {
    if (releaseClaim === undefined) claimLifetime.abort();
    else if (claimEnded === undefined) await releaseClaim();
    else {
      // The Host closes the claim after accepting the waterfall outcome.
      // A local return precedes transmission and cannot release that claim.
      void Promise.allSettled([claimEnded]).then(() => {
        void releaseClaim();
      });
    }
    // A blocking request without a call id is not in the projection; its card ends with its waterfall.
    if (callId === undefined) card.remove();
    completed.resolve();
    finishRequest();
  }
}

/**
 * Mirror answerable calls onto cards. A submitted reply in the durable Inbox
 * removes the editable card until the reply is admitted or discarded.
 */
function publishContinuedQuestions(ctx: ClientContext, cards: QuestionCards): () => void {
  const sessions = ctx.sessions;
  const stopProjections = new Map<SessionId, () => void>();

  const unwrap = <T>(
    result: { ok: true; value: T } | { ok: false; error: { message: string } },
  ): T => {
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  };
  const rpcFor = (sessionId: SessionId, callId: ToolCallId): QuestionRpcChannel => ({
    answer: async (answer) =>
      unwrap(await ctx.remote.userQuestions.answer(sessionId, callId, answer)),
  });

  const reconcile = (): void => {
    const snapshot = sessions.list.getSnapshot();
    const bound = new Map(
      Object.values(snapshot.byId).flatMap((summary) => {
        const binding = sessions.binding(summary.id);
        return binding === undefined ? [] : [[summary.id, binding] as const];
      }),
    );
    for (const [sessionId, stop] of stopProjections) {
      if (bound.has(sessionId)) continue;
      stop();
      stopProjections.delete(sessionId);
    }
    for (const [sessionId, binding] of bound) {
      if (stopProjections.has(sessionId)) continue;
      const stopQuestions = binding.session.projections
        .faceOf("userQuestions")
        .subscribe(reconcile);
      const stopInbox = binding.session.projections.faceOf("inbox").subscribe(reconcile);
      stopProjections.set(sessionId, () => {
        stopQuestions();
        stopInbox();
      });
    }
    const rows = new Map<string, { sessionId: SessionId; row: PendingUserQuestion }>();
    for (const [sessionId, binding] of bound) {
      const projected = binding.session.projections.faceOf("userQuestions").getSnapshot() as
        UserQuestionProjectionView | undefined;
      const inbox = binding.session.projections.faceOf("inbox").getSnapshot() as
        InboxWireState | undefined;
      const queued = new Set<string>();
      for (const message of [...(inbox?.["next-step"] ?? []), ...(inbox?.["next-turn"] ?? [])]) {
        if (typeof message !== "object" || message === null || Array.isArray(message)) continue;
        const source = message.source;
        if (typeof source !== "object" || source === null || Array.isArray(source)) continue;
        if (source.kind === "user-question-reply" && typeof source.callId === "string")
          queued.add(source.callId);
      }
      for (const row of projected?.active ?? []) {
        if (row.state === "continued" && queued.has(row.callId)) continue;
        rows.set(PendingQuestion.keyOf(sessionId, row.callId), { sessionId, row });
      }
    }
    for (const { sessionId, row } of rows.values()) {
      if (row.state === "continued") {
        const card = cards.ensure(sessionId, row.questions, row.callId);
        card.pending.attachRpc(rpcFor(sessionId, row.callId));
        card.pending.setState("continued");
        continue;
      }
      cards.byCallId(sessionId, row.callId)?.pending.setState("open");
    }
    for (const card of cards.values()) {
      // A review card's call already settled, so the projection no longer lists it as answerable.
      if (
        card.pending.callId === undefined ||
        card.pending.review !== undefined ||
        rows.has(card.pending.key) ||
        card.hasRequest() ||
        card.pending.hasWaterfall()
      )
        continue;
      card.remove();
    }
  };

  reconcile();
  const stopList = sessions.list.subscribe(reconcile);
  return () => {
    stopList();
    for (const stop of stopProjections.values()) stop();
    stopProjections.clear();
  };
}

/**
 * Client plugin body: register the `question` dictionaries, the question
 * composer into the composer chain, and the late-reply conversation node.
 * Zero business face — data and verbs live on the matched carrier; t rides
 * the standard locale seat.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.registerLazy(NS, localeLoaders), "ui-user-questions: dictionaries");
  const questionDraftStore = createQuestionDraftStore();
  const registerPendingInteraction =
    ctx.uiSession.registerPendingInteraction<PendingQuestion>(questionPrecedence);
  const cards = new QuestionCards(registerPendingInteraction, questionPrecedence);
  ctx.effect(
    () => () => {
      cards.dispose();
    },
    "ui-user-questions: cards",
  );
  const disposePanels = ctx.reflect.provide("userQuestionPanels", {
    reveal: (sessionId, callId) => cards.reveal(sessionId, callId),
    review: (sessionId, callId, record) => cards.review(sessionId, callId, record),
  } satisfies UserQuestionPanels);
  ctx.effect(() => disposePanels, "ui-user-questions: answer panels");
  ctx.effect(() => publishContinuedQuestions(ctx, cards), "ui-user-questions: continued questions");
  ctx.slots.inject("conversation.composer", () =>
    ctx.slots.register(
      {
        name: "conversation.composer",
        select: ({ pendingInteraction }: ComposerChainProps): PendingQuestion | null =>
          pendingInteraction instanceof PendingQuestion && !pendingInteraction.inline
            ? pendingInteraction
            : null,
        locale: NS,
        store: questionDraftStore,
        inject: (sessionId) => ({
          hooks: { questionList: cards.listFor(sessionId) },
          keyedHooks: { questionCard: (key: string) => cards.source(key) },
          activateQuestion: (key: string) => {
            cards.activate(key);
          },
        }),
        children: { "conversation.plan-review.actions": { kind: "list", scope: "session" } },
      },
      QuestionComposer,
    ),
  );
  ctx.slots.inject("tool.call.ask-question", () =>
    ctx.slots.register(
      {
        name: "tool.call.ask-question",
        locale: NS,
        store: questionDraftStore,
        inject: (sessionId) => ({
          keyedHooks: {
            inlineQuestion: (callId: string) => cards.inlineSource(sessionId, callId),
            questionCard: (key: string) => cards.source(key),
          },
        }),
      },
      InlineQuestionSlot,
    ),
  );
  ctx.uiConversation.events.register(questionReplyDefinition);
  ctx.slots.inject("conversation.chat.node", () =>
    ctx.slots.register(
      {
        name: "conversation.chat.node",
        key: "question-reply",
        locale: NS,
      },
      QuestionReplyView,
    ),
  );
  ctx.remote.$on("user-questions/request", function (request, next) {
    return answerQuestion(ctx, this, request, next, cards);
  });
}
