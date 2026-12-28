import {
  validateHostQuestionResponse,
  type HostQuestionInteraction,
  type HostQuestionResponse,
} from "@codexhost/harness-adapter";
import type { CodexQuestionRequestProjection, JsonObject } from "@codexhost/protocol-core";
import {
  threadQuestionSchema,
  threadQuestionSummarySchema,
  type ThreadQuestionSummary,
} from "@codexhost/shared-contracts";
import {
  DelegationControlError,
  type DelegationPendingQuestion,
  type ThreadAnswerInput,
  type ThreadAnswerResult,
} from "./delegation-types.js";

export function usesSharedQuestionCard(interaction: HostQuestionInteraction): boolean {
  return interaction.questions.some(
    (question) =>
      (question.type === "choice" && question.multiple) ||
      (interaction.sharedCard === true && question.type === "text" && !question.secret),
  );
}

export function sharedQuestion(interaction: HostQuestionInteraction) {
  return threadQuestionSchema.parse(interaction);
}

export function summarizeSharedQuestion(
  interaction: HostQuestionInteraction,
): ThreadQuestionSummary {
  const title = interaction.title?.trim();
  const firstQuestion = interaction.questions[0]?.prompt.trim();
  return threadQuestionSummarySchema.parse({
    interactionId: interaction.interactionId,
    turnId: interaction.turnId,
    ...(title ? { title } : {}),
    questionCount: interaction.questions.length,
    ...(firstQuestion ? { firstQuestion } : {}),
  });
}

/** Answers carry Host values, unlike the native Desktop path's option labels. */
export function validateSharedQuestionResponse(
  interaction: HostQuestionInteraction,
  response: HostQuestionResponse,
): void {
  const error = validateHostQuestionResponse(interaction, response);
  if (error) throw new Error(error.message);
  for (const values of Object.values(response.answers)) {
    if (new Set(values).size !== values.length) throw new Error("Duplicate Question answers");
  }
}

/**
 * The Desktop-owned question card, as the host stores it. Delegation reads and answers the
 * same card so a shared question has exactly one owner and one surface.
 */
export interface SharedQuestionCard {
  shared: boolean;
  responding: boolean;
  thread: { id: string; harnessId: string };
  interaction: HostQuestionInteraction;
  projection: CodexQuestionRequestProjection;
}

/** Shared cards awaiting an answer on this Thread; a card being submitted is already answered. */
export function sharedDelegationQuestions(
  cards: Iterable<SharedQuestionCard>,
  threadId: string,
): DelegationPendingQuestion[] {
  return [...cards]
    .filter((card) => card.shared && !card.responding && card.thread.id === threadId)
    .map((card) => ({
      interactionId: card.interaction.interactionId,
      kind: "requestUserInput",
      turnId: card.interaction.turnId,
      ...(card.interaction.expiresAt ? { expiresAt: card.interaction.expiresAt } : {}),
      request: card.projection.request.params as JsonObject,
    }));
}

export function findSharedDelegationQuestion(
  cards: Iterable<SharedQuestionCard>,
  input: Pick<ThreadAnswerInput, "threadId" | "interactionId">,
): SharedQuestionCard | undefined {
  return [...cards].find(
    (card) =>
      card.shared &&
      card.thread.id === input.threadId &&
      card.interaction.interactionId === input.interactionId,
  );
}

/** Parses a Delegation answer for a shared card into the Desktop submission and its receipt. */
export function sharedDelegationReply(
  card: SharedQuestionCard,
  input: ThreadAnswerInput,
): {
  response: {
    threadId: string;
    turnId: string;
    interactionId: string;
    answers: Record<string, string[]>;
    cancelled: boolean;
  };
  result: ThreadAnswerResult;
} {
  let parsed: HostQuestionResponse;
  try {
    parsed = card.projection.parseResponse(input.result);
  } catch (error) {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      error instanceof Error ? error.message : String(error),
    );
  }
  const { interactionId, turnId } = card.interaction;
  return {
    response: {
      threadId: input.threadId,
      turnId,
      interactionId,
      answers: parsed.answers,
      cancelled: parsed.cancelled === true,
    },
    result: {
      threadId: input.threadId,
      interactionId,
      turnId,
      harnessId: card.thread.harnessId,
      status: "running",
      next: {
        read: `codexhost thread read ${input.threadId}`,
        wait: `codexhost thread wait ${input.threadId} --timeout-ms 30000`,
      },
    },
  };
}
