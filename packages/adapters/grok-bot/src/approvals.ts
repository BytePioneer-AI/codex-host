// SPDX-License-Identifier: LGPL-3.0-only

import {
  validateHostApprovalResponse,
  validateHostQuestionResponse,
  type HarnessError,
  type HostApprovalAction,
  type HostApprovalInteraction,
  type HostApprovalResponse,
  type HostQuestion,
  type HostQuestionInteraction,
  type HostQuestionResponse,
} from "@codexhost/harness-adapter";
import type { HostInteractionId, HostTurnId } from "@codexhost/shared-contracts";

import type { GrokConnectClient } from "./connect-client.js";
import type { GrokPendingApproval, GrokPendingQuestion } from "./transcript-decoder.js";

export const GROK_AUTO_REVIEW_RESOLUTION = {
  UNSPECIFIED: 0,
  APPROVED: 1,
  DENIED: 2,
  ALWAYS: 3,
} as const;

export const GROK_LOCAL_TOOL_RESOLUTION = {
  UNSPECIFIED: 0,
  ALLOW_ONCE: 1,
  DENY: 2,
  ALWAYS: 3,
  NEVER: 4,
} as const;

export const GROK_CONNECTOR_GRANT_RESOLUTION = {
  UNSPECIFIED: 0,
  ALLOWED: 1,
  SKIPPED: 2,
  ALWAYS_THIS_BOT: 3,
  ALWAYS_ALL_TEAM_BOTS: 4,
} as const;

export const GROK_VIRTUAL_CARD_RESOLUTION = {
  APPROVE: 1,
  DENY: 2,
} as const;

const LOCAL_TOOL_NOTICE =
  "Note: This Grok Bot cloud plugin does not provide local host shell or file execution. Approving here only responds to the cloud card.";

function buildApprovalActions(approval: GrokPendingApproval): HostApprovalAction[] {
  const actions: HostApprovalAction[] = [];
  for (const opt of approval.decisionOptions) {
    if (opt === "allow_once") {
      actions.push({ id: "allow_once", label: "Allow once", effect: "allowOnce" });
    } else if (opt === "allow_always") {
      actions.push({ id: "allow_always", label: "Always allow", effect: "allowAlways" });
    } else if (opt === "deny") {
      actions.push({ id: "deny", label: "Deny", effect: "deny" });
    } else if (opt === "deny_always") {
      actions.push({ id: "deny_always", label: "Never allow", effect: "deny" });
    }
  }
  if (actions.length === 0) {
    actions.push(
      { id: "allow_once", label: "Allow once", effect: "allowOnce" },
      { id: "deny", label: "Deny", effect: "deny" },
    );
  }
  return actions;
}

export function toHostApprovalInteraction(
  approval: GrokPendingApproval,
  turnId: HostTurnId,
  interactionId: HostInteractionId,
): HostApprovalInteraction {
  const parts: string[] = [];
  if (approval.detail) parts.push(approval.detail);
  if (approval.reason) parts.push(`Reason: ${approval.reason}`);
  if (approval.host && !approval.detail?.includes(approval.host)) {
    parts.push(`Target: ${approval.host}`);
  }
  if (approval.kind === "local-tool") {
    parts.push(LOCAL_TOOL_NOTICE);
  }

  return {
    type: "approval",
    interactionId,
    turnId,
    title: approval.title,
    ...(parts.length > 0 ? { description: parts.join("\n") } : {}),
    subject: { type: "nativeAction" },
    actions: buildApprovalActions(approval),
  };
}

export function toHostQuestionInteraction(
  question: GrokPendingQuestion,
  turnId: HostTurnId,
  interactionId: HostInteractionId,
): HostQuestionInteraction {
  const questions: HostQuestion[] = [];

  if (question.kind === "widget" || question.kind === "messaging-card-choice") {
    questions.push({
      id: "choice",
      type: "choice",
      prompt: question.title,
      options: (question.options ?? []).map((opt) => ({
        value: opt.value,
        label: opt.label,
      })),
      multiple: false,
      allowOther: question.kind === "widget" && Boolean(question.placeholder),
      optional: false,
    });
  } else {
    for (const field of question.fields ?? []) {
      if (field.options && field.options.length > 0) {
        questions.push({
          id: field.id,
          type: "choice",
          prompt: field.label,
          options: field.options.map((opt) => ({ value: opt.value, label: opt.label })),
          multiple: false,
          allowOther: false,
          optional: !field.required,
        });
      } else {
        questions.push({
          id: field.id,
          type: "text",
          prompt: field.label,
          multiline: field.multiline,
          secret: field.secret,
          optional: !field.required,
          ...(field.placeholder ? { placeholder: field.placeholder } : {}),
        });
      }
    }
  }

  return {
    type: "question",
    interactionId,
    turnId,
    title: question.title,
    questions,
    sharedCard: true,
  };
}

export async function dispatchApprovalResponse(
  client: GrokConnectClient,
  approval: GrokPendingApproval,
  interaction: HostApprovalInteraction,
  response: HostApprovalResponse,
  signal?: AbortSignal,
): Promise<HarnessError | null> {
  const validationError = validateHostApprovalResponse(interaction, response);
  if (validationError) return validationError;

  const decision = response.actionId;
  const denied = decision === "deny" || decision === "deny_always";

  switch (approval.kind) {
    case "auto-review":
      await client.resolveAutoReview(
        {
          agentId: approval.agentId,
          requestId: approval.requestId,
          resolution: denied
            ? GROK_AUTO_REVIEW_RESOLUTION.DENIED
            : decision === "allow_always"
              ? GROK_AUTO_REVIEW_RESOLUTION.ALWAYS
              : GROK_AUTO_REVIEW_RESOLUTION.APPROVED,
          sessionId: approval.sessionId,
          approvedCommand: approval.approvedCommand,
        },
        signal,
      );
      return null;

    case "local-tool":
      await client.resolveLocalTool(
        {
          agentId: approval.agentId,
          entryId: approval.entryId,
          requestId: approval.requestId,
          resolution:
            decision === "deny_always"
              ? GROK_LOCAL_TOOL_RESOLUTION.NEVER
              : denied
                ? GROK_LOCAL_TOOL_RESOLUTION.DENY
                : decision === "allow_always"
                  ? GROK_LOCAL_TOOL_RESOLUTION.ALWAYS
                  : GROK_LOCAL_TOOL_RESOLUTION.ALLOW_ONCE,
          sessionId: approval.sessionId,
        },
        signal,
      );
      return null;

    case "connector-grant":
      await client.resolveConnectorGrant(
        {
          agentId: approval.agentId,
          entryId: approval.entryId,
          requestId: approval.requestId,
          resolution: denied
            ? GROK_CONNECTOR_GRANT_RESOLUTION.SKIPPED
            : decision === "allow_always"
              ? GROK_CONNECTOR_GRANT_RESOLUTION.ALWAYS_THIS_BOT
              : GROK_CONNECTOR_GRANT_RESOLUTION.ALLOWED,
          sessionId: approval.sessionId,
        },
        signal,
      );
      return null;

    case "virtual-card":
      await client.resolveVirtualCard(
        {
          agentId: approval.agentId,
          entryId: approval.entryId,
          requestId: approval.requestId,
          resolution: denied
            ? GROK_VIRTUAL_CARD_RESOLUTION.DENY
            : GROK_VIRTUAL_CARD_RESOLUTION.APPROVE,
        },
        signal,
      );
      return null;

    case "messaging-card":
      await client.answerMessagingCard(
        {
          cardId: approval.requestId,
          version: approval.cardVersion ?? 1,
          answer: denied ? "DENY" : decision === "allow_always" ? "ALWAYS" : "APPROVE",
        },
        signal,
      );
      return null;
  }
}

export async function dispatchQuestionResponse(
  client: GrokConnectClient,
  question: GrokPendingQuestion,
  interaction: HostQuestionInteraction,
  response: HostQuestionResponse,
  signal?: AbortSignal,
): Promise<HarnessError | null> {
  const validationError = validateHostQuestionResponse(interaction, response);
  if (validationError) return validationError;

  if (response.cancelled) {
    if (question.kind === "widget") {
      await client.dismissWidget(
        {
          agentId: question.agentId,
          entryId: question.entryId,
          sessionId: question.sessionId,
        },
        signal,
      );
    } else if (
      question.kind === "messaging-card-choice" ||
      question.kind === "messaging-card-form"
    ) {
      await client.answerMessagingCard(
        {
          cardId: question.entryId,
          version: question.cardVersion ?? 1,
          answer: "DENY",
        },
        signal,
      );
    }
    return null;
  }

  if (question.kind === "widget") {
    const selected = response.answers["choice"]?.[0] ?? "";
    await client.respondWidget(
      {
        agentId: question.agentId,
        entryId: question.entryId,
        value: selected,
        sessionId: question.sessionId,
      },
      signal,
    );
    return null;
  }

  if (question.kind === "messaging-card-choice") {
    const selected = response.answers["choice"]?.[0] ?? "";
    await client.answerMessagingCard(
      {
        cardId: question.entryId,
        version: question.cardVersion ?? 1,
        answer: "CHOOSE",
        optionId: selected,
      },
      signal,
    );
    return null;
  }

  const values: Record<string, string> = {};
  for (const [key, list] of Object.entries(response.answers)) {
    if (list.length > 0) values[key] = list.join(", ");
  }

  if (question.kind === "secret-request") {
    const firstField = question.fields?.[0]?.id;
    const secretVal = (firstField ? values[firstField] : Object.values(values)[0]) ?? "";
    await client.submitSecret(
      {
        agentId: question.agentId,
        entryId: question.entryId,
        value: secretVal,
        sessionId: question.sessionId,
      },
      signal,
    );
    return null;
  }

  if (question.kind === "messaging-card-form") {
    await client.answerMessagingCard(
      {
        cardId: question.entryId,
        version: question.cardVersion ?? 1,
        answer: "SUBMIT",
        values,
      },
      signal,
    );
    return null;
  }

  await client.submitUserForm(
    {
      agentId: question.agentId,
      entryId: question.entryId,
      values,
      sessionId: question.sessionId,
    },
    signal,
  );
  return null;
}
