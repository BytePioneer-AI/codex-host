import type { JsonObject, JsonValue } from "@codexhost/protocol-core";
import type { ClientInteraction } from "@codexhost/shared-contracts";
import {
  nativeElicitationApproval,
  nativeElicitationApprovalResponse,
} from "./native-elicitation.js";

export interface NativeInteractionSpec {
  readonly kind: "approval" | "question";
  readonly interaction: ClientInteraction["interaction"];
}

export interface NativeInteractionPending extends NativeInteractionSpec {
  readonly method: string;
  readonly params: JsonObject;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function availableDecisions(params: Record<string, unknown>): string[] {
  if (!Array.isArray(params.availableDecisions)) return ["accept", "decline"];
  return params.availableDecisions.filter((value): value is string => typeof value === "string");
}

function decisionLabel(decision: string): string {
  switch (decision) {
    case "accept":
      return "Allow once";
    case "acceptForSession":
      return "Allow for session";
    case "acceptWithExecpolicyAmendment":
      return "Allow and remember";
    case "decline":
      return "Decline";
    case "cancel":
      return "Cancel";
    default:
      return decision;
  }
}

function decisionEffect(decision: string): string {
  switch (decision) {
    case "accept":
      return "allowOnce";
    case "acceptForSession":
      return "allowForSession";
    case "acceptWithExecpolicyAmendment":
      return "allowAlways";
    case "decline":
    case "cancel":
      return "deny";
    default:
      return "unknown";
  }
}

function approvalInteraction(
  method: string,
  params: JsonObject,
): NativeInteractionSpec | undefined {
  if (
    method !== "item/commandExecution/requestApproval" &&
    method !== "item/fileChange/requestApproval"
  )
    return undefined;
  const decisions = availableDecisions(params);
  const actions = decisions.map((id) => ({
    id,
    label: decisionLabel(id),
    effect: decisionEffect(id),
  }));
  const command = stringValue(params.command);
  const cwd = stringValue(params.cwd);
  const description = [command, cwd ? `Working directory: ${cwd}` : undefined]
    .filter(Boolean)
    .join("\n\n");
  const reason = stringValue(params.reason);
  return {
    kind: "approval",
    interaction: {
      type: "approval",
      title:
        reason ??
        (method === "item/commandExecution/requestApproval"
          ? "Allow command execution?"
          : "Allow file changes?"),
      ...(description ? { description } : {}),
      subject: params,
      actions,
    },
  };
}

function optionValue(value: unknown): string | undefined {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    return String(value);
  return undefined;
}

type ClientQuestion = Extract<ClientInteraction["interaction"], { type: "question" }>;
type ClientQuestionItem = ClientQuestion["questions"][number];

function nativeQuestions(params: JsonObject): ClientQuestion | undefined {
  if (!Array.isArray(params.questions)) return undefined;
  const questions: ClientQuestion["questions"] = [];
  params.questions.forEach((value, index) => {
    if (!isRecord(value)) return;
    const id = stringValue(value.id) ?? `question-${index + 1}`;
    const prompt = stringValue(value.question) ?? stringValue(value.header) ?? id;
    const options = Array.isArray(value.options)
      ? value.options.flatMap((option) => {
          if (!isRecord(option)) return [];
          const optionValueText =
            optionValue(option.value) ?? optionValue(option.label) ?? optionValue(option.name);
          if (!optionValueText) return [];
          return [
            {
              value: optionValueText,
              label: stringValue(option.label) ?? optionValueText,
              ...(stringValue(option.description)
                ? { description: stringValue(option.description) }
                : {}),
            },
          ];
        })
      : [];
    const question: ClientQuestionItem = options.length
      ? {
          type: "choice",
          id,
          prompt,
          multiple: value.multiSelect === true,
          allowOther: value.isOther === true,
          options,
        }
      : {
          type: "text",
          id,
          prompt,
          ...(value.isSecret === true ? { secret: true } : {}),
          ...(value.optional === true ? { optional: true } : {}),
        };
    questions.push(question);
  });
  return { type: "question", questions };
}

function schemaQuestions(params: JsonObject): ClientQuestion | undefined {
  const schema = isRecord(params.requestedSchema) ? params.requestedSchema : undefined;
  if (!schema || !isRecord(schema.properties)) return undefined;
  const properties = schema.properties;
  for (const value of Object.values(properties)) {
    if (!isRecord(value)) return undefined;
    if (value.type !== undefined && value.type !== "string") return undefined;
    if (Array.isArray(value.enum) && value.enum.some((entry) => typeof entry !== "string"))
      return undefined;
  }
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((value): value is string => typeof value === "string")
      : [],
  );
  const questions: ClientQuestion["questions"] = [];
  for (const [id, value] of Object.entries(properties)) {
    if (!isRecord(value)) continue;
    const prompt = stringValue(value.title) ?? stringValue(value.description) ?? id;
    const enumValues = Array.isArray(value.enum)
      ? value.enum.filter((entry): entry is string => typeof entry === "string")
      : [];
    const question: ClientQuestionItem = enumValues.length
      ? {
          type: "choice",
          id,
          prompt,
          multiple: false,
          allowOther: false,
          ...(required.has(id) ? {} : { optional: true }),
          options: enumValues.map((option) => ({ value: option, label: option })),
        }
      : {
          type: "text",
          id,
          prompt,
          ...(required.has(id) ? {} : { optional: true }),
        };
    questions.push(question);
  }
  return questions.length > 0 ? { type: "question", questions } : undefined;
}

export function nativeInteraction(
  method: string,
  params: JsonObject,
): NativeInteractionSpec | undefined {
  const approval = approvalInteraction(method, params);
  if (approval) return approval;
  if (method === "item/tool/requestUserInput") {
    // The browser question card has no masked-input contract.
    if (
      Array.isArray(params.questions) &&
      params.questions.some((question) => isRecord(question) && question.isSecret === true)
    )
      return undefined;
    const interaction = nativeQuestions(params);
    return interaction ? { kind: "question", interaction } : undefined;
  }
  if (method === "mcpServer/elicitation/request") {
    if (params.mode !== undefined && params.mode !== "form") return undefined;
    const approval = nativeElicitationApproval(params);
    if (approval) return { kind: "approval", interaction: approval };
    const meta = isRecord(params._meta) ? params._meta : {};
    if (meta.codex_approval_kind === "mcp_tool_call") return undefined;
    const interaction = schemaQuestions(params);
    return interaction ? { kind: "question", interaction } : undefined;
  }
  if (method === "item/permissions/requestApproval") return undefined;
  return undefined;
}

function answersContent(value: unknown): JsonObject {
  if (!isRecord(value)) return {};
  const answers = isRecord(value.answers) ? value.answers : value;
  return Object.fromEntries(
    Object.entries(answers).flatMap(([id, answer]) => {
      if (isRecord(answer) && Array.isArray(answer.answers)) {
        return [[id, answer.answers.length === 1 ? answer.answers[0] : answer.answers]];
      }
      return [[id, answer]];
    }),
  ) as JsonObject;
}

function validMcpContent(params: JsonObject, content: JsonObject): boolean {
  const schema = isRecord(params.requestedSchema) ? params.requestedSchema : undefined;
  if (!schema || !isRecord(schema.properties)) return false;
  const properties = schema.properties;
  const required = Array.isArray(schema.required)
    ? schema.required.filter((entry): entry is string => typeof entry === "string")
    : [];
  if (required.some((key) => !Object.hasOwn(content, key))) return false;
  for (const [key, value] of Object.entries(content)) {
    const definition = properties[key];
    if (!isRecord(definition)) return false;
    if (definition.type === "string" && typeof value !== "string") return false;
    if (definition.type === "number" && typeof value !== "number") return false;
    if (definition.type === "integer" && (!Number.isInteger(value) || typeof value !== "number"))
      return false;
    if (definition.type === "boolean" && typeof value !== "boolean") return false;
    if (Array.isArray(definition.enum) && !definition.enum.some((entry) => Object.is(entry, value)))
      return false;
  }
  return true;
}

function validatedDecision(pending: NativeInteractionPending, value: JsonValue): JsonObject {
  const allowed = availableDecisions(pending.params);
  if (!isRecord(value)) throw new Error("Native approval response must be an object");
  if (typeof value.decision === "string") {
    if (!allowed.includes(value.decision))
      throw new Error(`Native approval decision '${value.decision}' is not available`);
    return value as JsonObject;
  }
  const action = typeof value.action === "string" ? value.action : undefined;
  const content = isRecord(value.content) ? value.content : undefined;
  const actionId = content && stringValue(content.actionId);
  const decision = actionId ?? action;
  if (!decision || !allowed.includes(decision))
    throw new Error("Native approval response does not select an available decision");
  return { decision };
}

export function nativeResponse(pending: NativeInteractionPending, value: JsonValue): JsonValue {
  if (pending.method === "item/commandExecution/requestApproval") {
    return validatedDecision(pending, value);
  }
  if (pending.method === "item/fileChange/requestApproval") {
    return validatedDecision(pending, value);
  }
  if (pending.method === "mcpServer/elicitation/request" && pending.interaction.type === "approval")
    return nativeElicitationApprovalResponse(pending.params, value, pending.interaction);
  if (pending.method === "mcpServer/elicitation/request" && isRecord(value)) {
    if (typeof value.action === "string") return value as JsonObject;
    if (isRecord(value.answers)) {
      const content = answersContent(value);
      if (!validMcpContent(pending.params, content))
        throw new Error("Native elicitation response does not match its schema");
      return { action: "accept", content };
    }
  }
  return value;
}
