import { randomUUID } from "node:crypto";
import {
  CreateElicitationRequest,
  ElicitationPropertySchema,
  MultiSelectItems,
  type CreateElicitationResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import {
  validateHostInteractionResponse,
  type HarnessError,
  type HarnessOutput,
  type HarnessResult,
  type HostApprovalEffect,
  type HostInteraction,
  type HostInteractionResponse,
  type HostQuestion,
  type InteractionRespondAccepted,
  type InteractionRespondCommand,
} from "@codexhost/harness-adapter";
import {
  hostInteractionIdSchema,
  type HostItemId,
  type HostTurnId,
} from "@codexhost/shared-contracts";

export interface AcpInteractionContext {
  turnId: HostTurnId;
  itemId?: HostItemId;
}

export interface AcpPermissionInterception {
  interaction: HostInteraction;
  parseResponse: (response: HostInteractionResponse) => RequestPermissionResponse;
}

export interface AcpInteractionsOptions {
  emit: (output: HarnessOutput) => void;
  interceptPermission?: (
    request: RequestPermissionRequest,
    context: AcpInteractionContext,
  ) => AcpPermissionInterception | undefined;
}

type ClosedReason = Extract<
  Extract<HarnessOutput, { kind: "event" }>["event"],
  { type: "interaction.closed" }
>["reason"];
type ElicitationValue = string | string[] | number | boolean;
type FormField = {
  question: HostQuestion;
  parse: (answers: string[]) => ElicitationValue | undefined;
};

const permissionEffects = {
  allow_once: "allowOnce",
  allow_always: "allowAlways",
  reject_once: "deny",
  reject_always: "deny",
} satisfies Record<RequestPermissionRequest["options"][number]["kind"], HostApprovalEffect>;

function compilePattern(pattern: string): RegExp | undefined {
  try {
    return new RegExp(pattern, "u");
  } catch (error) {
    if (!(error instanceof SyntaxError)) return undefined;
    try {
      return new RegExp(pattern);
    } catch {
      return undefined;
    }
  }
}

function formField(
  id: string,
  property: ElicitationPropertySchema,
  optional: boolean,
): FormField | undefined {
  const prompt =
    typeof property.title === "string"
      ? property.title
      : typeof property.description === "string"
        ? property.description
        : id;
  const common = { id, prompt, optional };
  const choices = (
    options: Array<{ value: string; label: string; description?: string }>,
    multiple: boolean,
  ): HostQuestion => ({ ...common, type: "choice", options, multiple, allowOther: false });
  const fromStrings = (values: string[]) => values.map((value) => ({ value, label: value }));
  const fromTitled = (
    values: Array<{ const: string; title: string; description?: string | null }>,
  ) =>
    values.map(({ const: value, title, description }) => ({
      value,
      label: title,
      ...(description == null ? {} : { description }),
    }));

  if (ElicitationPropertySchema.isArray(property)) {
    const items = property.items;
    const options = MultiSelectItems.isString(items)
      ? fromStrings(items.enum)
      : MultiSelectItems.isTitled(items)
        ? fromTitled(items.anyOf)
        : undefined;
    if (!options?.length) return;
    return {
      question: choices(options, true),
      parse: (answers) => {
        if (!answers.length && optional) return;
        if (
          answers.length < (property.minItems ?? 0) ||
          answers.length > (property.maxItems ?? Infinity)
        )
          throw new Error("Invalid number of selected options");
        return answers;
      },
    };
  }
  if (ElicitationPropertySchema.isBoolean(property)) {
    return {
      question: choices(
        [
          { value: "true", label: "Yes" },
          { value: "false", label: "No" },
        ],
        false,
      ),
      parse: ([answer]) => (answer === undefined ? undefined : answer === "true"),
    };
  }
  if (
    ElicitationPropertySchema.isNumber(property) ||
    ElicitationPropertySchema.isInteger(property)
  ) {
    return {
      question: { ...common, type: "text", multiline: false, secret: false },
      parse: ([answer]) => {
        if (answer === undefined) return;
        const value = Number(answer);
        if (
          !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(answer.trim()) ||
          !Number.isFinite(value) ||
          (property.type === "integer" && !Number.isSafeInteger(value)) ||
          value < (property.minimum ?? -Infinity) ||
          value > (property.maximum ?? Infinity)
        )
          throw new Error("Invalid numeric form answer");
        return value;
      },
    };
  }
  if (!ElicitationPropertySchema.isString(property)) return;
  const pattern = property.pattern == null ? undefined : compilePattern(property.pattern);
  if (property.pattern != null && !pattern) return;
  const options = property.oneOf
    ? fromTitled(property.oneOf)
    : property.enum
      ? fromStrings(property.enum)
      : undefined;
  return {
    question: options
      ? choices(options, false)
      : {
          ...common,
          type: "text",
          multiline: false,
          secret: false,
          ...(property.default == null ? {} : { prefill: property.default }),
        },
    parse: ([answer]) => {
      if (answer === undefined) return;
      const length = Array.from(answer).length;
      if (
        length < (property.minLength ?? 0) ||
        length > (property.maxLength ?? Infinity) ||
        (pattern !== undefined && !pattern.test(answer))
      )
        throw new Error("Invalid text form answer");
      return answer;
    },
  };
}

export class AcpInteractions {
  readonly #pending = new Map<
    string,
    {
      interaction: HostInteraction;
      accept: (response: HostInteractionResponse) => void;
      cancel: () => void;
    }
  >();

  constructor(readonly options: AcpInteractionsOptions) {}

  async requestPermission(
    request: RequestPermissionRequest,
    context: AcpInteractionContext,
  ): Promise<RequestPermissionResponse> {
    const intercepted = this.options.interceptPermission?.(request, context);
    const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
    if (intercepted)
      return this.#request(intercepted.interaction, intercepted.parseResponse, cancelled);
    if (!request.options.length) return cancelled;
    return this.#request(
      {
        type: "approval",
        interactionId: hostInteractionIdSchema.parse(randomUUID()),
        turnId: context.turnId,
        title: request.toolCall.title ?? "Tool approval",
        subject: { type: "nativeAction" },
        actions: request.options.map((option) => ({
          id: option.optionId,
          label: option.name,
          effect: permissionEffects[option.kind],
        })),
      },
      (response) =>
        response.type === "approval"
          ? { outcome: { outcome: "selected", optionId: response.actionId } }
          : cancelled,
      cancelled,
    );
  }

  async requestElicitation(
    request: CreateElicitationRequest,
    context: AcpInteractionContext,
  ): Promise<CreateElicitationResponse> {
    const cancelled: CreateElicitationResponse = { action: "cancel" };
    if (!CreateElicitationRequest.isForm(request)) return cancelled;
    const schema = request.requestedSchema;
    const properties = Object.entries(schema.properties ?? {});
    if (schema.required?.some((id) => !Object.hasOwn(schema.properties ?? {}, id)))
      return cancelled;
    const fields: FormField[] = [];
    for (const [id, property] of properties) {
      const field = formField(id, property, !schema.required?.includes(id));
      if (!field) return cancelled;
      fields.push(field);
    }
    if (!fields.length) return cancelled;
    return this.#request(
      {
        type: "question",
        interactionId: hostInteractionIdSchema.parse(randomUUID()),
        turnId: context.turnId,
        ...(context.itemId ? { itemId: context.itemId } : {}),
        title: schema.title ?? request.message,
        questions: fields.map(({ question }) => question),
      },
      (response) => {
        if (response.type !== "question" || response.cancelled) return cancelled;
        const content = Object.fromEntries(
          fields.flatMap(({ question, parse }) => {
            const answers = Object.hasOwn(response.answers, question.id)
              ? response.answers[question.id]
              : undefined;
            const value = parse(answers ?? []);
            return value === undefined ? [] : [[question.id, value]];
          }),
        );
        return { action: "accept", content };
      },
      cancelled,
    );
  }

  /** Registers a card projected by a Harness-specific ACP extension. */
  async requestInteraction(
    interaction: HostInteraction,
  ): Promise<HostInteractionResponse | undefined> {
    return this.#request(interaction, (response) => response, undefined);
  }

  respond(command: InteractionRespondCommand): HarnessResult<InteractionRespondAccepted> {
    const pending = this.#pending.get(command.interactionId);
    if (!pending)
      return {
        ok: false,
        error: {
          code: "invalidState",
          message: "Interaction is no longer pending",
          retryable: false,
        },
      };
    const error = validateHostInteractionResponse(pending.interaction, command.response);
    if (error) return { ok: false, error };
    try {
      pending.accept(command.response);
    } catch {
      return {
        ok: false,
        error: {
          code: "invalidRequest",
          message: "Interaction Response is invalid for the native request",
          retryable: false,
        },
      };
    }
    this.#pending.delete(command.interactionId);
    this.#closed(pending.interaction, "responded");
    return { ok: true, value: { accepted: true } };
  }

  close(interactionId: string, reason: ClosedReason = "cancelled"): boolean {
    const pending = this.#pending.get(interactionId);
    if (!pending) return false;
    this.#pending.delete(interactionId);
    pending.cancel();
    this.#closed(pending.interaction, reason);
    return true;
  }

  cancelAll(reason: Exclude<ClosedReason, "responded"> = "cancelled"): void {
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const entry of pending) entry.cancel();
    for (const { interaction } of pending) this.#closed(interaction, reason);
  }

  #request<T>(
    interaction: HostInteraction,
    parse: (response: HostInteractionResponse) => T,
    cancelled: T,
  ): Promise<T> {
    if (this.#pending.has(interaction.interactionId)) {
      const error: HarnessError = {
        code: "invalidState",
        message: "Interaction ID is already pending",
        retryable: false,
      };
      return Promise.reject(error);
    }
    const result = Promise.withResolvers<T>();
    this.#pending.set(interaction.interactionId, {
      interaction,
      accept: (response) => result.resolve(parse(response)),
      cancel: () => result.resolve(cancelled),
    });
    try {
      this.options.emit({ kind: "interaction", interaction });
    } catch (error) {
      this.#pending.delete(interaction.interactionId);
      result.reject(error);
    }
    return result.promise;
  }

  #closed(interaction: HostInteraction, reason: ClosedReason): void {
    this.options.emit({
      kind: "event",
      event: {
        type: "interaction.closed",
        interactionId: interaction.interactionId,
        turnId: interaction.turnId,
        reason,
      },
    });
  }
}
