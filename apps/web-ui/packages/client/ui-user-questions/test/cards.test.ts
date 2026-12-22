import { brandString } from "@deepseek-ai/dsh-brand";
import type { ToolCallId } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import type { AskUserQuestionItem } from "@deepseek-ai/dsh-user-questions/types";
import { expect, it } from "vitest";
import { QuestionCards } from "../src/client/cards.ts";
import type { PendingQuestion } from "../src/client/contract/slots.ts";
import { createQuestionDraftStore } from "../src/client/draft-store.ts";

/** Composer seat precedence: plan review > generic question > approval. */
function precedence(pending: PendingQuestion): number {
  return pending.kind === "approval" ? 0 : pending.kind === "plan-review" ? 2 : 1;
}

/**
 * Stand-in for the ui-session pending-interaction registry: it keeps every
 * published entry and selects one card per Session the way ui-session does —
 * the highest precedence wins, and the last published card wins a tie.
 */
function createRegistry() {
  const entries = new Map<
    string,
    { interaction: PendingQuestion; delegate: () => Promise<void> }
  >();
  const selected = new Map<string, PendingQuestion>();
  const recompute = (): void => {
    const next = new Map<string, PendingQuestion>();
    for (const { interaction } of entries.values()) {
      const value = precedence(interaction);
      const previous = next.get(interaction.sessionId);
      if (previous === undefined || value >= precedence(previous)) {
        next.set(interaction.sessionId, interaction);
      }
    }
    selected.clear();
    for (const [sessionId, interaction] of next) selected.set(sessionId, interaction);
  };
  const publish = (interaction: PendingQuestion, delegate: () => Promise<void>): (() => void) => {
    entries.set(interaction.key, { interaction, delegate });
    recompute();
    return () => {
      if (entries.delete(interaction.key)) recompute();
    };
  };
  return { publish, selected };
}

const session = SessionId("web-remote:fixture");

function callId(name: string): ToolCallId {
  return brandString<ToolCallId>(name);
}

function questionItem(id: string): AskUserQuestionItem {
  return { id, question: `问题 ${id}`, options: [{ label: "A" }, { label: "B" }] };
}

function planReviewItem(): AskUserQuestionItem {
  return {
    id: "pr",
    question: "审阅计划",
    detail: "# 计划正文",
    intent: { kind: "plan-review", approve: "批准" },
    options: [{ label: "批准" }, { label: "拒绝" }],
  };
}

it("switches between live cards of the same tier", () => {
  const registry = createRegistry();
  const cards = new QuestionCards(registry.publish, precedence);
  const first = cards.ensure(session, [questionItem("q1")], callId("c1"));
  const second = cards.ensure(session, [questionItem("q2")], callId("c2"));

  expect(
    cards
      .listFor(session)
      .getSnapshot()
      .map((item) => item.key),
  ).toEqual([first.pending.key, second.pending.key]);
  expect(registry.selected.get(session)).toBe(second.pending);
  expect(cards.activate(first.pending.key)).toBe(true);
  expect(registry.selected.get(session)).toBe(first.pending);
});

it("switches from a plan review to a lower-precedence question and back", () => {
  const registry = createRegistry();
  const cards = new QuestionCards(registry.publish, precedence);
  const review = cards.ensure(session, [planReviewItem()], callId("pr1"));
  const question = cards.ensure(session, [questionItem("q1")], callId("q1"));

  // The plan review owns the seat, yet the question is still switchable.
  expect(registry.selected.get(session)).toBe(review.pending);
  expect(
    cards
      .listFor(session)
      .getSnapshot()
      .map((item) => item.key),
  ).toEqual([review.pending.key, question.pending.key]);
  expect(cards.activate(question.pending.key)).toBe(true);
  expect(registry.selected.get(session)).toBe(question.pending);
  // The withdrawn plan review stays switchable, so it can be switched back to.
  expect(
    cards
      .listFor(session)
      .getSnapshot()
      .map((item) => item.key),
  ).toEqual([review.pending.key, question.pending.key]);
  expect(cards.source(review.pending.key)).toBe(review.pending);
  expect(cards.activate(review.pending.key)).toBe(true);
  expect(registry.selected.get(session)).toBe(review.pending);
});

it("keeps read-only review cards out of the switcher and refuses to activate them", () => {
  const registry = createRegistry();
  const cards = new QuestionCards(registry.publish, precedence);
  cards.review(session, "settled", {
    questions: [questionItem("q1")],
    answers: [{ id: "q1", selected: ["A"] }],
  });
  const review = cards.byCallId(session, "settled");
  expect(review).toBeDefined();
  expect(review?.pending.review).toBeDefined();

  expect(cards.listFor(session).getSnapshot()).toEqual([]);
  expect(cards.activate(review?.pending.key ?? "")).toBe(false);
  expect(registry.selected.get(session)).toBe(review?.pending);
});

it("refuses to switch over a read-only card that outranks the target", () => {
  const registry = createRegistry();
  const cards = new QuestionCards(registry.publish, precedence);
  cards.review(session, "pr-settled", {
    questions: [planReviewItem()],
    answers: [{ id: "pr", selected: ["批准"] }],
  });
  const question = cards.ensure(session, [questionItem("q1")], callId("q1"));
  const review = cards.byCallId(session, "pr-settled");

  expect(registry.selected.get(session)).toBe(review?.pending);
  // A read-only card cannot be withdrawn from the seat, so the switch must fail.
  expect(cards.activate(question.pending.key)).toBe(false);
  expect(registry.selected.get(session)).toBe(review?.pending);
});

it("keeps each request's draft when switching cards", () => {
  const registry = createRegistry();
  const cards = new QuestionCards(registry.publish, precedence);
  const store = createQuestionDraftStore().create(session);
  const review = cards.ensure(session, [planReviewItem()], callId("pr1"));
  const question = cards.ensure(session, [questionItem("q1")], callId("q1"));
  store.actions.replace(review.pending.key, {
    index: 0,
    drafts: [{ selected: ["批准"], custom: "", skipped: false }],
  });
  store.actions.replace(question.pending.key, {
    index: 0,
    drafts: [{ selected: [], custom: "答案", skipped: false }],
  });

  expect(cards.activate(question.pending.key)).toBe(true);
  expect(store.getSnapshot().progressByRequest).toEqual({
    [review.pending.key]: {
      index: 0,
      drafts: [{ selected: ["批准"], custom: "", skipped: false }],
    },
    [question.pending.key]: {
      index: 0,
      drafts: [{ selected: [], custom: "答案", skipped: false }],
    },
  });
});
