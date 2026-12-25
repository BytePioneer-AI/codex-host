import { roleSlugSchema } from "@codexhost/shared-contracts";
import { DelegationControlError } from "./delegation-types.js";

/** Options whose value is user text: the next argument is taken verbatim, even empty or dash-leading. */
const FREE_TEXT_OPTIONS: ReadonlySet<string> = new Set([
  "--task",
  "--task-name",
  "--message",
  "--content",
  "--note",
  "--name",
  "--title",
  "--prompt",
  "--title-prefix",
  "--description",
  "--memory",
]);
/** Valueless boolean flags that never consume the next positional or option argument. */
const BOOLEAN_SWITCH_OPTIONS: ReadonlySet<string> = new Set([
  "--interrupt",
  "--notice",
  "--clear",
  "--replace",
]);
/** Boolean options that are `true` alone and take `true`/`false` only when that word follows. */
const BOOLEAN_VALUE_OR_SWITCH_OPTIONS: ReadonlySet<string> = new Set([
  "--refresh",
  "--refresh-account",
  "--archive-threads",
  "--include-recent-history",
]);
/** Options that may be given more than once; every value is kept in order. */
const REPEATABLE_OPTIONS: ReadonlySet<string> = new Set(["--ref", "--skip-question"]);

export interface DelegationCliArguments {
  positionals: string[];
  /** For a repeatable option, the last value; all values are in `repeated`. */
  options: Map<string, string>;
  repeated: Map<string, string[]>;
  /** Repeatable option occurrences in original CLI argument order. */
  repeatedEntries: Array<{ name: string; value: string }>;
}

/**
 * Whether `argument` consumes the argument after it as its value. `--name=value` never does.
 * Other options take the next argument unless it looks like another option, so a forgotten
 * value is reported instead of swallowing the following option.
 */
export function consumesNextArgument(argument: string, next: string | undefined): boolean {
  if (!argument.startsWith("--") || argument.includes("=")) return false;
  if (BOOLEAN_SWITCH_OPTIONS.has(argument)) return false;
  if (BOOLEAN_VALUE_OR_SWITCH_OPTIONS.has(argument)) return next === "true" || next === "false";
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
  const repeatedEntries: Array<{ name: string; value: string }> = [];
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === undefined) continue;
    if (!argument.startsWith("--")) {
      // "" stays: a command rejects an explicitly empty target instead of reading it as none,
      // which for an optional target means every target.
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
    } else if (
      BOOLEAN_VALUE_OR_SWITCH_OPTIONS.has(name) &&
      !consumesNextArgument(argument, arguments_[index + 1])
    ) {
      optionValue = "true";
    } else if (consumesNextArgument(argument, arguments_[index + 1])) {
      optionValue = arguments_[index + 1];
      index += 1;
    }
    if (optionValue === undefined || (optionValue === "" && !FREE_TEXT_OPTIONS.has(name)))
      throw new DelegationControlError("INVALID_ARGUMENT", `${name} requires a value`);
    parsed.set(name, optionValue);
    if (repeatable.has(name)) {
      repeated.set(name, [...(repeated.get(name) ?? []), optionValue]);
      repeatedEntries.push({ name, value: optionValue });
    }
  }
  return { positionals, options: parsed, repeated, repeatedEntries };
}

export function watchSetTurns(
  parsed: DelegationCliArguments,
): { thread: string; turnId: string }[] {
  return (parsed.repeated.get("--turn") ?? []).map((value) => {
    const index = value.lastIndexOf("=");
    if (index <= 0 || index === value.length - 1)
      throw new DelegationControlError("INVALID_ARGUMENT", "--turn requires <thread>=<turnId>");
    return { thread: value.slice(0, index), turnId: value.slice(index + 1) };
  });
}
