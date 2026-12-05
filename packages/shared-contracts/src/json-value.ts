import { z } from "zod";

export type JsonPrimitive = string | number | boolean | null;
export type JsonArray = JsonValue[];
export type JsonObject = { [key: string]: JsonValue };
export type JsonValue = JsonPrimitive | JsonArray | JsonObject;

export function rejectExplicitUndefined(keys: readonly string[]) {
  return (value: object, context: z.RefinementCtx): void => {
    for (const key of keys) {
      if (Object.hasOwn(value, key) && (value as Record<string, unknown>)[key] === undefined) {
        context.addIssue({
          code: "custom",
          path: [key],
          message: "Explicit undefined is not valid JSON",
        });
      }
    }
  };
}

export const jsonPrimitiveSchema: z.ZodType<JsonPrimitive> = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

const JSON_VALIDATION_LEAVE = Symbol("json-validation-leave");

/**
 * Single-pass iterative validator for strict JSON values: rejects circular references,
 * non-finite numbers, undefined properties/elements, functions, symbols, bigints, and
 * non-plain objects (Date, Map, Set, etc.) while allowing shared DAG references.
 */
function isValidJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return true;
  }
  if (typeof value !== "object") return false;

  const ancestors = new Set<object>();
  const stack: Array<unknown> = [value];

  try {
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === JSON_VALIDATION_LEAVE) {
        ancestors.delete(stack.pop() as object);
        continue;
      }
      if (
        current === null ||
        typeof current === "string" ||
        typeof current === "boolean" ||
        (typeof current === "number" && Number.isFinite(current))
      ) {
        continue;
      }
      if (typeof current !== "object") return false;
      if (ancestors.has(current)) return false;

      if (Array.isArray(current)) {
        ancestors.add(current);
        stack.push(current, JSON_VALIDATION_LEAVE);
        for (let index = current.length - 1; index >= 0; index -= 1) {
          stack.push(current[index]);
        }
        continue;
      }

      if (!isPlainObject(current)) return false;
      ancestors.add(current);
      stack.push(current, JSON_VALIDATION_LEAVE);
      for (const key in current) {
        if (Object.hasOwn(current, key)) {
          if (key === "__proto__") return false;
          stack.push(current[key]);
        }
      }
    }
  } catch {
    return false;
  }

  return true;
}

export const jsonValueSchema: z.ZodType<JsonValue> = z.custom<JsonValue>(isValidJsonValue, {
  message: "Invalid JSON value",
});
export const jsonArraySchema: z.ZodType<JsonArray> = z.custom<JsonArray>(
  (value): value is JsonArray => Array.isArray(value) && isValidJsonValue(value),
  { message: "Invalid JSON array" },
);
export const jsonObjectSchema: z.ZodType<JsonObject> = z.custom<JsonObject>(
  (value): value is JsonObject =>
    typeof value === "object" && value !== null && !Array.isArray(value) && isValidJsonValue(value),
  { message: "Invalid JSON object" },
);
