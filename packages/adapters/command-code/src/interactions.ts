import { randomUUID } from "node:crypto";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import type { AcpInteractionContext, AcpPermissionInterception } from "@codexhost/adapter-acp";
import type { HostQuestionInteraction } from "@codexhost/harness-adapter";
import { hostInteractionIdSchema } from "@codexhost/shared-contracts";
import { record } from "./native.js";

/**
 * Command Code carries `ask_user_question` over `session/request_permission`:
 * every option is `allow_once` with an `option_<index>` ID and the tool call
 * has kind `other` with `{ question, options }` raw input. Interpret that
 * shape as a Host choice Question; ordinary tool approvals keep the standard
 * approval flow.
 */
export function interceptCommandCodePermission(
  request: RequestPermissionRequest,
  context: AcpInteractionContext,
): AcpPermissionInterception | undefined {
  if (!request.options.length) return undefined;
  const raw = record(request.toolCall.rawInput);
  const looksLikeQuestion =
    request.options.every(
      (option) => option.kind === "allow_once" && /^option_\d+$/u.test(option.optionId),
    ) &&
    (request.toolCall.kind === "other" || typeof raw?.question === "string");
  if (!looksLikeQuestion) return undefined;
  const question =
    (typeof raw?.question === "string" && raw.question.trim()) ||
    request.toolCall.title?.trim() ||
    "Question";
  const header = request.toolCall.title?.trim();
  const title =
    header && header !== question && !header.endsWith(question) ? header.slice(0, 256) : undefined;
  const interaction: HostQuestionInteraction = {
    type: "question",
    interactionId: hostInteractionIdSchema.parse(randomUUID()),
    turnId: context.turnId,
    ...(context.itemId ? { itemId: context.itemId } : {}),
    ...(title ? { title } : {}),
    questions: [
      {
        id: "answer",
        type: "choice",
        prompt: question.slice(0, 4_096),
        options: request.options.map((option, index) => ({
          value: option.optionId,
          label: (option.name?.trim() || `Option ${index + 1}`).slice(0, 256),
        })),
        multiple: false,
        allowOther: false,
        optional: false,
      },
    ],
  };
  const cancelled = { outcome: { outcome: "cancelled" as const } };
  return {
    interaction,
    parseResponse: (response) => {
      if (response.type !== "question" || response.cancelled) return cancelled;
      const selected = response.answers.answer?.[0];
      if (!selected || !request.options.some((option) => option.optionId === selected)) {
        return cancelled;
      }
      return { outcome: { outcome: "selected", optionId: selected } };
    },
  };
}
