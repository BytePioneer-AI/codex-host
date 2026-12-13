import { randomUUID } from "node:crypto";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { AcpInteractions } from "@codexhost/adapter-acp";
import type { HarnessOutput, InteractionRespondCommand } from "@codexhost/harness-adapter";
import { hostInteractionIdSchema, type HostTurnId } from "@codexhost/shared-contracts";

export class DevinInteractions {
  readonly #interactions: AcpInteractions;

  constructor(readonly emit: (output: HarnessOutput) => void) {
    this.#interactions = new AcpInteractions({ emit });
  }

  async permission(
    turnId: HostTurnId,
    request: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    const description = request.toolCall.content
      ?.flatMap((content) =>
        content.type === "content" && content.content.type === "text" ? [content.content.text] : [],
      )
      .join("\n");
    const response = await this.#interactions.requestInteraction({
      type: "approval",
      interactionId: hostInteractionIdSchema.parse(randomUUID()),
      turnId,
      title: request.toolCall.title ?? "Devin tool approval",
      ...(description ? { description: description.slice(0, 4_000) } : {}),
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
  /** Devin blocking extension methods are not mapped yet; fail them explicitly. */
  async extension(): Promise<Record<string, unknown>> {
    throw new Error("This Devin extension is not supported by codexhost");
  }
  respond(command: InteractionRespondCommand) {
    return this.#interactions.respond(command);
  }

  cancel() {
    this.#interactions.cancelAll();
  }
}
