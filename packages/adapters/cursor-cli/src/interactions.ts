import { randomUUID } from "node:crypto";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { AcpInteractions } from "@codexhost/adapter-acp";
import type { HarnessOutput } from "@codexhost/harness-adapter";
import { hostInteractionIdSchema, type HostTurnId } from "@codexhost/shared-contracts";

export class CursorInteractions extends AcpInteractions {
  constructor(
    emit: (output: HarnessOutput) => void,
    /** Unattended full access cancels native approvals and fails the Turn. */
    readonly refuseUnattendedApproval?: () => Promise<void>,
  ) {
    super({ emit });
  }

  async permission(
    turnId: HostTurnId,
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    if (this.refuseUnattendedApproval) {
      await this.refuseUnattendedApproval();
      return { outcome: { outcome: "cancelled" } };
    }
    const response = await this.requestInteraction({
      type: "approval",
      interactionId: hostInteractionIdSchema.parse(randomUUID()),
      turnId,
      title: request.toolCall.title ?? "Cursor tool approval",
      subject: { type: "nativeAction" },
      actions: request.options.map((option) => ({
        id: option.optionId,
        label: option.name,
        effect:
          option.kind === "allow_once"
            ? "allowOnce"
            : option.kind === "allow_always"
              ? "allowAlways"
              : "deny",
      })),
    });
    return response?.type === "approval"
      ? { outcome: { outcome: "selected", optionId: response.actionId } }
      : { outcome: { outcome: "cancelled" } };
  }
  async extension(
    turnId: HostTurnId,
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const interactionId = hostInteractionIdSchema.parse(randomUUID());
    if (method === "cursor/create_plan" && typeof params.plan === "string") {
      if (this.refuseUnattendedApproval) {
        await this.refuseUnattendedApproval();
        return { outcome: { outcome: "cancelled" } };
      }
      const response = await this.requestInteraction({
        type: "approval",
        interactionId,
        turnId,
        title: typeof params.name === "string" ? params.name : "Cursor plan",
        description: params.plan,
        subject: { type: "nativeAction" },
        actions: [
          { id: "accept", label: "Accept plan", effect: "allowOnce" },
          { id: "reject", label: "Reject plan", effect: "deny" },
        ],
      });
      return {
        outcome: {
          outcome:
            response?.type === "approval"
              ? response.actionId === "accept"
                ? "accepted"
                : "rejected"
              : "cancelled",
        },
      };
    }
    if (method === "cursor/ask_question" && Array.isArray(params.questions)) {
      const questions = params.questions.map((question: unknown) => {
        if (!question || typeof question !== "object") throw new Error("Invalid Cursor question");
        const q = question as Record<string, unknown>;
        if (typeof q.id !== "string" || typeof q.prompt !== "string" || !Array.isArray(q.options))
          throw new Error("Invalid Cursor question");
        const options = q.options.map((option: unknown) => {
          if (
            !option ||
            typeof option !== "object" ||
            !("id" in option) ||
            !("label" in option) ||
            typeof option.id !== "string" ||
            typeof option.label !== "string"
          )
            throw new Error("Invalid Cursor question option");
          return { value: option.id, label: option.label };
        });
        return {
          id: q.id,
          type: "choice" as const,
          prompt: q.prompt,
          options,
          multiple: q.allowMultiple === true,
          allowOther: false,
          optional: false,
        };
      });
      const response = await this.requestInteraction({
        type: "question",
        interactionId,
        turnId,
        questions,
        ...(typeof params.title === "string" ? { title: params.title } : {}),
      });
      return {
        outcome:
          response?.type === "question" && !response.cancelled
            ? {
                outcome: "answered",
                answers: Object.entries(response.answers).map(
                  ([questionId, selectedOptionIds]) => ({ questionId, selectedOptionIds }),
                ),
              }
            : { outcome: "cancelled" },
      };
    }
    // Unsupported blocking extensions get an explicit rejection; never imply execution.
    return {
      outcome: {
        outcome: "rejected",
        reason: "This Cursor extension is not supported by codexhost",
      },
    };
  }
}
