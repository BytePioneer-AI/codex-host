import type { CreateElicitationRequest, CreateElicitationResponse } from "@agentclientprotocol/sdk";
import type { HostQuestion, HostQuestionResponse } from "@codexhost/harness-adapter";
import { nativeId, record } from "./native.js";

type Field = { question: HostQuestion; otherKey?: string };

export function questionnaireRequestId(result: unknown): string | undefined {
  const details = record(record(result)?.details);
  const id = details?.request_id;
  if (
    details?.schema_version === 2 &&
    details.waiting_for_user === true &&
    typeof id === "string" &&
    /^ask_[0-9a-f]{24}$/u.test(id)
  )
    return id;
}

export function questionnaire(request: CreateElicitationRequest): Field[] | undefined {
  if (request.mode !== "form") return;
  const schema = record(request.requestedSchema);
  const properties = record(schema?.properties);
  if (schema?.type !== "object" || !properties) return;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const used = new Set<string>();
  const fields: Field[] = [];
  for (const [id, value] of Object.entries(properties)) {
    if (used.has(id)) continue;
    const property = record(value);
    if (!nativeId(id) || !nativeId(property?.title)) return;
    const { title: prompt, type } = property;
    const optional = !required.has(id);
    const multiple = type === "array";
    const variants = multiple ? record(property.items)?.anyOf : property.oneOf;
    if (!multiple && type === "string" && variants === undefined) {
      fields.push({
        question: { id, type: "text", prompt, multiline: false, secret: false, optional },
      });
      continue;
    }
    if ((!multiple && type !== "string") || !Array.isArray(variants) || !variants.length) return;
    const options: Extract<HostQuestion, { type: "choice" }>["options"] = [];
    for (const variant of variants) {
      const option = record(variant);
      if (
        !nativeId(option?.const) ||
        !nativeId(option?.title) ||
        options.some(({ value }) => value === option.const)
      )
        return;
      options.push({
        value: option.const,
        label: option.title,
        ...(typeof option.description === "string" && option.description
          ? { description: option.description }
          : {}),
      });
    }
    const otherKey = Object.keys(properties).find((key) => {
      if (!key.startsWith(`${id}__other`) || !/^_*$/u.test(key.slice(id.length + 7))) return false;
      const candidate = record(properties[key]);
      return (
        candidate?.type === "string" &&
        candidate.title === `${prompt} — Other` &&
        candidate.oneOf === undefined
      );
    });
    if (otherKey) used.add(otherKey);
    fields.push({
      question: {
        id,
        type: "choice",
        prompt,
        optional,
        options,
        multiple,
        allowOther: otherKey !== undefined,
      },
      ...(otherKey ? { otherKey } : {}),
    });
  }
  return fields.length ? fields : undefined;
}

export function questionnaireResponse(
  fields: Field[],
  response: HostQuestionResponse,
): CreateElicitationResponse {
  if (response.cancelled) return { action: "cancel" };
  const content: Array<[string, string | string[]]> = [];
  for (const { question, otherKey } of fields) {
    const answers = response.answers[question.id];
    if (!answers?.length) continue;
    if (question.type === "text") {
      if (answers[0] !== undefined) content.push([question.id, answers[0]]);
      continue;
    }
    const options = new Set(question.options.map(({ value }) => value));
    const selected = answers.filter((answer) => options.has(answer));
    if (selected[0] !== undefined)
      content.push([question.id, question.multiple ? selected : selected[0]]);
    const other = answers.filter((answer) => !options.has(answer));
    if (otherKey && other.length) content.push([otherKey, other.join("\n")]);
  }
  return { action: "accept", content: Object.fromEntries(content) };
}
