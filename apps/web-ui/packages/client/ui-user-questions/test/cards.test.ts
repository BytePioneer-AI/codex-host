import { brandString } from "@deepseek-ai/dsh-brand";
import type { ToolCallId } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import type { AskUserQuestionItem } from "@deepseek-ai/dsh-user-questions/types";
import { expect, it } from "vitest";
import { QuestionCards } from "../src/client/cards.ts";
import type { PendingQuestion, QuestionAnswer } from "../src/client/contract/slots.ts";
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
  const publishedKeys = (): readonly string[] => [...entries.keys()];
  return { publish, selected, publishedKeys };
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

function approvalItem(): AskUserQuestionItem {
  return {
    id: "ap",
    question: "允许执行",
    intent: { kind: "approval", actions: [{ label: "允许", effect: "allowOnce" }] },
    options: [{ label: "允许" }],
  };
}

function attachAnswerProbe(pending: PendingQuestion): QuestionAnswer[] {
  const answers: QuestionAnswer[] = [];
  pending.attachWaterfall({
    deadline: undefined,
    resolve: (answer) => {
      answers.push(answer);
    },
    reject: () => {},
    delegate: () => {},
  });
  return answers;
}

it("restores a parked card after the current card is closed", async () => {
  const registry = createRegistry();
  const cards = new QuestionCards(registry.publish, precedence);
  const plan = cards.ensure(session, [planReviewItem()], callId("pr1"));
  const question = cards.ensure(session, [questionItem("q1")], callId("q1"));
  expect(cards.activate(question.pending.key)).toBe(true);
  expect(registry.publishedKeys()).not.toContain(plan.pending.key);

  await question.pending.dismiss();

  expect(registry.selected.get(session)).toBe(plan.pending);
  expect(registry.publishedKeys()).toContain(plan.pending.key);
  expect(
    cards
      .listFor(session)
      .getSnapshot()
      .map((item) => item.key),
  ).toEqual([plan.pending.key]);
});

it("restores a parked card after the current card is removed", () => {
  const registry = createRegistry();
  const cards = new QuestionCards(registry.publish, precedence);
  const plan = cards.ensure(session, [planReviewItem()], callId("pr1"));
  const question = cards.ensure(session, [questionItem("q1")], callId("q1"));
  expect(cards.activate(question.pending.key)).toBe(true);

  question.remove();

  expect(registry.selected.get(session)).toBe(plan.pending);
  expect(registry.publishedKeys()).toContain(plan.pending.key);
  expect(
    cards
      .listFor(session)
      .getSnapshot()
      .map((item) => item.key),
  ).toEqual([plan.pending.key]);
});

it("keeps the active card when a non-selected published card exits", () => {
  const registry = createRegistry();
  const cards = new QuestionCards(registry.publish, precedence);
  const plan = cards.ensure(session, [planReviewItem()], callId("pr1"));
  const question = cards.ensure(session, [questionItem("q1")], callId("q1"));
  const approval = cards.ensure(session, [approvalItem()], callId("ap1"));
  expect(cards.activate(question.pending.key)).toBe(true);
  expect(registry.selected.get(session)).toBe(question.pending);
  expect(registry.publishedKeys()).toEqual(
    expect.arrayContaining([question.pending.key, approval.pending.key]),
  );
  expect(registry.publishedKeys()).not.toContain(plan.pending.key);

  // The approval is published but not selected; its exit must not restore the parked plan.
  approval.remove();

  expect(registry.selected.get(session)).toBe(question.pending);
  expect(registry.publishedKeys()).not.toContain(plan.pending.key);
  expect(
    cards
      .listFor(session)
      .getSnapshot()
      .map((item) => item.key),
  ).toEqual([plan.pending.key, question.pending.key]);
});

it("keeps the active card when a non-selected published card is hidden", async () => {
  const registry = createRegistry();
  const cards = new QuestionCards(registry.publish, precedence);
  const plan = cards.ensure(session, [planReviewItem()], callId("pr1"));
  const question = cards.ensure(session, [questionItem("q1")], callId("q1"));
  const approval = cards.ensure(session, [approvalItem()], callId("ap1"));
  expect(cards.activate(question.pending.key)).toBe(true);

  await approval.pending.dismiss();

  expect(registry.selected.get(session)).toBe(question.pending);
  expect(registry.publishedKeys()).not.toContain(plan.pending.key);
});

it("does not restore a card the user hid", async () => {
  const registry = createRegistry();
  const cards = new QuestionCards(registry.publish, precedence);
  const plan = cards.ensure(session, [planReviewItem()], callId("pr1"));
  const question = cards.ensure(session, [questionItem("q1")], callId("q1"));
  expect(registry.selected.get(session)).toBe(plan.pending);

  await plan.pending.dismiss();
  expect(registry.selected.get(session)).toBe(question.pending);

  await question.pending.dismiss();
  expect(registry.selected.get(session)).toBeUndefined();
  expect(registry.publishedKeys()).toEqual([]);
  expect(cards.listFor(session).getSnapshot()).toEqual([]);
});

it("does not restore parked cards during dispose", () => {
  const registry = createRegistry();
  const cards = new QuestionCards(registry.publish, precedence);
  const plan = cards.ensure(session, [planReviewItem()], callId("pr1"));
  const question = cards.ensure(session, [questionItem("q1")], callId("q1"));
  expect(cards.activate(question.pending.key)).toBe(true);

  cards.dispose();

  expect(registry.selected.get(session)).toBeUndefined();
  expect(registry.publishedKeys()).toEqual([]);
  expect(cards.values()).toEqual([]);
  expect(cards.activate(plan.pending.key)).toBe(false);
});

it("restores multiple parked cards in precedence order", () => {
  const registry = createRegistry();
  const cards = new QuestionCards(registry.publish, precedence);
  const plan = cards.ensure(session, [planReviewItem()], callId("pr1"));
  const question = cards.ensure(session, [questionItem("q1")], callId("q1"));
  const approval = cards.ensure(session, [approvalItem()], callId("ap1"));
  expect(cards.activate(approval.pending.key)).toBe(true);
  expect(registry.publishedKeys()).not.toContain(plan.pending.key);
  expect(registry.publishedKeys()).not.toContain(question.pending.key);

  approval.remove();

  expect(registry.selected.get(session)).toBe(plan.pending);
  expect(registry.publishedKeys()).toEqual(
    expect.arrayContaining([plan.pending.key, question.pending.key]),
  );
});

it("restores equal-precedence parked cards deterministically", () => {
  const registry = createRegistry();
  const cards = new QuestionCards(registry.publish, precedence);
  const first = cards.ensure(session, [questionItem("q1")], callId("q1"));
  const second = cards.ensure(session, [questionItem("q2")], callId("q2"));
  const approval = cards.ensure(session, [approvalItem()], callId("ap1"));
  expect(cards.activate(approval.pending.key)).toBe(true);

  approval.remove();

  // The most recently parked card wins the equal-precedence tie.
  expect(registry.selected.get(session)).toBe(second.pending);
  expect(registry.publishedKeys()).toEqual(
    expect.arrayContaining([first.pending.key, second.pending.key]),
  );
});

it("lets a restored card switch and answer again", async () => {
  const registry = createRegistry();
  const cards = new QuestionCards(registry.publish, precedence);
  const plan = cards.ensure(session, [planReviewItem()], callId("pr1"));
  const question = cards.ensure(session, [questionItem("q1")], callId("q1"));
  const other = cards.ensure(session, [questionItem("q2")], callId("q2"));
  expect(cards.activate(question.pending.key)).toBe(true);
  await question.pending.dismiss();
  expect(registry.selected.get(session)).toBe(plan.pending);

  // The restored plan review can still switch away and back.
  expect(cards.activate(other.pending.key)).toBe(true);
  expect(registry.selected.get(session)).toBe(other.pending);
  expect(cards.activate(plan.pending.key)).toBe(true);
  expect(registry.selected.get(session)).toBe(plan.pending);

  const answers = attachAnswerProbe(plan.pending);
  await plan.pending.answer({ answers: [{ id: "pr", selected: ["批准"] }] });
  expect(answers).toHaveLength(1);
  expect(plan.pending.getSnapshot().submitting).toBe(true);
});

it("leaves published cards untouched when activate is blocked by a read-only card", () => {
  const registry = createRegistry();
  const cards = new QuestionCards(registry.publish, precedence);
  const plan = cards.ensure(session, [planReviewItem()], callId("pr1"));
  const approval = cards.ensure(session, [approvalItem()], callId("ap1"));
  cards.review(session, "settled-q", {
    questions: [questionItem("q1")],
    answers: [{ id: "q1", selected: ["A"] }],
  });
  const review = cards.byCallId(session, "settled-q");
  expect(review).toBeDefined();
  const reviewKey = review?.pending.key ?? "";
  expect(registry.selected.get(session)).toBe(plan.pending);
  const publishedBefore = [...registry.publishedKeys()];
  expect(publishedBefore).toEqual(
    expect.arrayContaining([plan.pending.key, approval.pending.key, reviewKey]),
  );

  expect(cards.activate(approval.pending.key)).toBe(false);

  // The failed activation must not have parked the higher-precedence live card.
  expect(registry.publishedKeys()).toEqual(publishedBefore);
  expect(registry.selected.get(session)).toBe(plan.pending);

  // Removing the blocker restores normal activation and parking.
  review?.remove();
  expect(registry.selected.get(session)).toBe(plan.pending);
  expect(cards.activate(approval.pending.key)).toBe(true);
  expect(registry.selected.get(session)).toBe(approval.pending);
  expect(registry.publishedKeys()).not.toContain(plan.pending.key);
});
