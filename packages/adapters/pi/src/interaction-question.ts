import type { HostQuestionInteraction } from "@codexhost/harness-adapter";
import type { PiInteractionRequest } from "./pi-rpc-session.js";

/** Projects one native Pi interaction request into the Host question card it drives. */
export function piInteractionQuestion(
  request: PiInteractionRequest,
): HostQuestionInteraction["questions"][number] {
  if (request.method === "select")
    return {
      id: "answer",
      type: "choice" as const,
      prompt: request.title,
      options: request.options.map((option) => ({ value: option, label: option })),
      multiple: false,
      allowOther: false,
      optional: false,
    };
  if (request.method === "confirm")
    return {
      id: "answer",
      type: "choice" as const,
      prompt: request.message || request.title,
      options: [
        { value: "yes", label: "Yes" },
        { value: "no", label: "No" },
      ],
      multiple: false,
      allowOther: false,
      optional: false,
    };
  return {
    id: "answer",
    type: "text" as const,
    prompt: request.title,
    multiline: request.method === "editor",
    secret: false,
    optional: false,
    ...(request.method === "input" && request.placeholder
      ? { placeholder: request.placeholder }
      : {}),
    ...(request.method === "editor" && request.prefill ? { prefill: request.prefill } : {}),
  };
}
