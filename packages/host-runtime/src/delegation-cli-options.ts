import { roleSlugSchema } from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";

/** Options whose value is user text: the next argument is taken verbatim, even empty or dash-leading. */
const FREE_TEXT_OPTIONS: ReadonlySet<string> = new Set([
  "--task",
  "--task-name",
  "--message",
  "--content",
  "--note",
]);
/** Valueless boolean flags that never consume the next positional or option argument. */
const BOOLEAN_SWITCH_OPTIONS: ReadonlySet<string> = new Set(["--interrupt", "--notice", "--clear"]);
/** Boolean flags that default to `true` when bare, and also accept an explicit `true`/`false` value. */
const BOOLEAN_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--fresh",
  "--keep-context",
  "--wait",
  "--all",
]);
/** Options that may be given more than once; every value is kept in order. */
const REPEATABLE_OPTIONS: ReadonlySet<string> = new Set(["--ref"]);

const isExplicitBooleanLiteral = (value: string | undefined): value is "true" | "false" =>
  value === "true" || value === "false";

export interface DelegationCliArguments {
  positionals: string[];
  /** For a repeatable option, the last value; all values are in `repeated`. */
  options: Map<string, string>;
  repeated: Map<string, string[]>;
}

/**
 * Whether `argument` consumes the argument after it as its value. `--name=value` never does.
 * Other options take the next argument unless it looks like another option, so a forgotten
 * value is reported instead of swallowing the following option.
 */
export function consumesNextArgument(argument: string, next: string | undefined): boolean {
  if (!argument.startsWith("--") || argument.includes("=")) return false;
  if (BOOLEAN_SWITCH_OPTIONS.has(argument)) return false;
  if (BOOLEAN_VALUE_OPTIONS.has(argument)) return isExplicitBooleanLiteral(next);
  if (FREE_TEXT_OPTIONS.has(argument)) return true;
  return next !== undefined && !next.startsWith("--");
}

export function parseDelegationRoleSlug(value: string | undefined): string | undefined {
  const slug = roleSlugSchema.optional().safeParse(value);
  if (!slug.success)
    throw new DelegationControlError("INVALID_ARGUMENT", "--role requires a valid Role slug");
  return slug.data;
}

export function parseDelegationTurnRange(options: ReadonlyMap<string, string>): {
  from?: number;
  to?: number;
} {
  const range: { from?: number; to?: number } = {};
  for (const name of ["from", "to"] as const) {
    const raw = options.get(`--${name}`);
    if (raw === undefined) continue;
    const value = Number(raw);
    if (!/^[0-9]+$/u.test(raw) || !Number.isSafeInteger(value) || value < 1) {
      throw new DelegationControlError("INVALID_ARGUMENT", `--${name} must be a positive integer`);
    }
    range[name] = value;
  }
  if (range.from !== undefined && range.to !== undefined && range.from > range.to) {
    throw new DelegationControlError("INVALID_ARGUMENT", "from must not exceed to");
  }
  return range;
}

export function parseDelegationArguments(
  arguments_: readonly string[],
  additionalRepeatable: readonly string[] = [],
): DelegationCliArguments {
  const repeatable = new Set([...REPEATABLE_OPTIONS, ...additionalRepeatable]);
  const positionals: string[] = [];
  const parsed = new Map<string, string>();
  const repeated = new Map<string, string[]>();
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (!argument) continue;
    if (!argument.startsWith("--")) {
      positionals.push(argument);
      continue;
    }
    const separator = argument.indexOf("=");
    const name = separator === -1 ? argument : argument.slice(0, separator);
    if (parsed.has(name) && !repeatable.has(name))
      throw new DelegationControlError("INVALID_ARGUMENT", `${name} may only be provided once`);
    let optionValue: string | undefined;
    if (separator !== -1) {
      optionValue = argument.slice(separator + 1);
    } else if (BOOLEAN_SWITCH_OPTIONS.has(name)) {
      optionValue = "true";
    } else if (BOOLEAN_VALUE_OPTIONS.has(name)) {
      if (isExplicitBooleanLiteral(arguments_[index + 1])) {
        optionValue = arguments_[index + 1];
        index += 1;
      } else {
        optionValue = "true";
      }
    } else if (consumesNextArgument(argument, arguments_[index + 1])) {
      optionValue = arguments_[index + 1];
      index += 1;
    }
    if (optionValue === undefined || (optionValue === "" && !FREE_TEXT_OPTIONS.has(name)))
      throw new DelegationControlError("INVALID_ARGUMENT", `${name} requires a value`);
    parsed.set(name, optionValue);
    if (repeatable.has(name)) repeated.set(name, [...(repeated.get(name) ?? []), optionValue]);
  }
  return { positionals, options: parsed, repeated };
}
