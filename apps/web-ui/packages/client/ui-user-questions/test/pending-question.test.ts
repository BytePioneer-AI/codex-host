import { brandString } from "@deepseek-ai/dsh-brand";
import type { ToolCallId } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import type { AskUserQuestionItem } from "@deepseek-ai/dsh-user-questions/types";
import { expect, it } from "vitest";
import { QuestionCards } from "../src/client/cards.ts";
import {
  PendingQuestion,
  type QuestionAnswer,
  type QuestionRpcChannel,
} from "../src/client/contract/slots.ts";

const session = SessionId("web-remote:fixture");

function callId(name: string): ToolCallId {
  return brandString<ToolCallId>(name);
}

function questionItem(id: string): AskUserQuestionItem {
  return { id, question: `问题 ${id}`, options: [{ label: "A" }, { label: "B" }] };
}

function answerOf(id: string): QuestionAnswer {
  return { answers: [{ id, selected: ["A"] }] };
}

/** Composer seat precedence: plan review > generic question > approval. */
function precedence(pending: PendingQuestion): number {
  return pending.kind === "approval" ? 0 : pending.kind === "plan-review" ? 2 : 1;
}

function continuedQuestion(name: string, answer: QuestionRpcChannel["answer"]): PendingQuestion {
  const pending = new PendingQuestion(session, [questionItem("q1")], callId(name));
  pending.attachRpc({ answer });
  pending.setState("continued");
  return pending;
}

it("marks an rpc answer in flight on the request and blocks duplicates", async () => {
  const deferred = Promise.withResolvers<boolean>();
  let calls = 0;
  const pending = continuedQuestion("c1", () => {
    calls += 1;
    return deferred.promise;
  });
  expect(pending.getSnapshot().submitting).toBe(false);

  const first = pending.answer(answerOf("q1"));
  expect(pending.getSnapshot().submitting).toBe(true);
  expect(calls).toBe(1);

  await expect(pending.answer(answerOf("q1"))).rejects.toThrow(/already being answered/);
  expect(calls).toBe(1);

  deferred.resolve(true);
  await first;
  expect(pending.getSnapshot().submitting).toBe(false);
});

it("clears the in-flight state and allows a retry after an rpc failure", async () => {
  let calls = 0;
  const pending = continuedQuestion("c1", () => {
    calls += 1;
    return calls === 1 ? Promise.reject(new Error("network")) : Promise.resolve(true);
  });

  await expect(pending.answer(answerOf("q1"))).rejects.toThrow("network");
  expect(pending.getSnapshot().submitting).toBe(false);

  await pending.answer(answerOf("q1"));
  expect(calls).toBe(2);
  expect(pending.getSnapshot().submitting).toBe(false);
});

it("clears the in-flight state when the host rejects the rpc answer", async () => {
  const pending = continuedQuestion("c1", () => Promise.resolve(false));

  await expect(pending.answer(answerOf("q1"))).rejects.toThrow("no longer answerable");
  expect(pending.getSnapshot().submitting).toBe(false);
});

it("keeps a waterfall answer in flight until the card flips to continued", async () => {
  const pending = new PendingQuestion(session, [questionItem("q1")], callId("c1"));
  const resolved: QuestionAnswer[] = [];
  pending.attachWaterfall({
    deadline: undefined,
    resolve: (answer) => {
      resolved.push(answer);
    },
    reject: () => {},
    delegate: () => {},
  });

  await pending.answer(answerOf("q1"));
  expect(resolved).toHaveLength(1);
  expect(pending.getSnapshot().submitting).toBe(true);

  await expect(pending.answer(answerOf("q1"))).rejects.toThrow(/already being answered/);
  expect(resolved).toHaveLength(1);

  pending.setState("continued");
  expect(pending.getSnapshot().submitting).toBe(false);
});

it("clears a waterfall submission when the card closes", async () => {
  const pending = new PendingQuestion(session, [questionItem("q1")], callId("c1"));
  pending.attachWaterfall({
    deadline: undefined,
    resolve: () => {},
    reject: () => {},
    delegate: () => {},
  });

  await pending.answer(answerOf("q1"));
  expect(pending.getSnapshot().submitting).toBe(true);

  pending.close();
  expect(pending.getSnapshot().submitting).toBe(false);
});

it("keeps in-flight state per request across card switches", async () => {
  const published = new Map<string, PendingQuestion>();
  const cards = new QuestionCards((interaction) => {
    published.set(interaction.key, interaction);
    return () => {
      published.delete(interaction.key);
    };
  }, precedence);
  const first = cards.ensure(session, [questionItem("q1")], callId("a"));
  const second = cards.ensure(session, [questionItem("q2")], callId("b"));
  const deferredFirst = Promise.withResolvers<boolean>();
  first.pending.attachRpc({ answer: () => deferredFirst.promise });
  first.pending.setState("continued");
  const deferredSecond = Promise.withResolvers<boolean>();
  second.pending.attachRpc({ answer: () => deferredSecond.promise });
  second.pending.setState("continued");

  const firstAnswer = first.pending.answer(answerOf("q1"));
  expect(first.pending.getSnapshot().submitting).toBe(true);
  expect(second.pending.getSnapshot().submitting).toBe(false);

  // Switch A -> B -> A while A's answer is still in flight; A stays submitting.
  expect(cards.activate(second.pending.key)).toBe(true);
  expect(cards.activate(first.pending.key)).toBe(true);
  expect(first.pending.getSnapshot().submitting).toBe(true);
  expect(second.pending.getSnapshot().submitting).toBe(false);

  // Switch away to B again, then let A settle while its panel would be unmounted.
  expect(cards.activate(second.pending.key)).toBe(true);
  deferredFirst.resolve(true);
  await firstAnswer;
  expect(first.pending.getSnapshot().submitting).toBe(false);
  expect(second.pending.getSnapshot().submitting).toBe(false);

  // B and A keep independent in-flight states.
  const secondAnswer = second.pending.answer(answerOf("q2"));
  expect(second.pending.getSnapshot().submitting).toBe(true);
  expect(first.pending.getSnapshot().submitting).toBe(false);
  deferredSecond.resolve(true);
  await secondAnswer;
  expect(second.pending.getSnapshot().submitting).toBe(false);
  expect(published.has(second.pending.key)).toBe(true);
});
