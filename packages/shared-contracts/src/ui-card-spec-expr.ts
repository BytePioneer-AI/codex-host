import { UI_CARD_SPEC_LIMITS } from "./ui-card-spec-limits.js";

export const UI_CARD_SPEC_MAX_EXPR_CHARS = UI_CARD_SPEC_LIMITS.maxExprChars;
export const UI_CARD_SPEC_DEFAULT_MAX_STEPS = 500;
export const UI_CARD_SPEC_MAX_AST_DEPTH = 32;

const FORBIDDEN_SPEC_KEYS = new Set<string>([
  "__proto__",
  "constructor",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

export type UiCardSpecPrimitive = string | number | boolean | null;
export type UiCardSpecStateValue = UiCardSpecPrimitive | string[];
export type UiCardSpecState = Record<string, UiCardSpecStateValue>;

export interface UiCardSpecVisibleWhenCondition {
  key: string;
  eq?: UiCardSpecPrimitive | undefined;
  neq?: UiCardSpecPrimitive | undefined;
  truthy?: boolean | undefined;
  in?: UiCardSpecPrimitive[] | undefined;
}

export type UiCardSpecVisibleWhen = string | UiCardSpecVisibleWhenCondition;

export type UiCardSpecEvalResult =
  | { readonly ok: true; readonly value: UiCardSpecPrimitive }
  | { readonly ok: false; readonly error: string };

export type UiCardSpecSyntaxResult =
  { readonly ok: true } | { readonly ok: false; readonly error: string };

export interface EvaluateSpecExpressionOptions {
  readonly maxSteps?: number | undefined;
}

export interface InterpolateSpecTextOptions {
  readonly fallback?: string | undefined;
  readonly maxSteps?: number | undefined;
}

export function isForbiddenSpecKey(key: string): boolean {
  return key.includes(".")
    ? key.split(".").some((segment) => FORBIDDEN_SPEC_KEYS.has(segment))
    : FORBIDDEN_SPEC_KEYS.has(key);
}

type Value = UiCardSpecStateValue | Readonly<Record<string, unknown>>;
type Node =
  | { kind: "literal"; value: UiCardSpecPrimitive }
  | { kind: "ident"; name: string }
  | { kind: "member"; target: Node; key: string | Node }
  | { kind: "call"; fn: SpecBuiltinFn; args: Node[] }
  | { kind: "unary"; op: string; arg: Node }
  | { kind: "binary"; op: string; left: Node; right: Node }
  | { kind: "conditional"; test: Node; yes: Node; no: Node };

function fail(message: string): never {
  throw new Error(message);
}

function safeKey(key: string): string {
  if (isForbiddenSpecKey(key)) fail(`Access to forbidden property "${key}" is not allowed`);
  return key;
}

function readOwn(target: Value, key: string): Value {
  safeKey(key);
  if (!target || typeof target !== "object" || Array.isArray(target)) return null;
  const raw: unknown = Object.getOwnPropertyDescriptor(target, key)?.value;
  if (typeof raw === "string" || typeof raw === "boolean") return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (Array.isArray(raw)) return raw.every((item) => typeof item === "string") ? raw : null;
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
}

function subscript(target: Value, index: Value): Value {
  if (typeof index === "string") safeKey(index);
  else if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) {
    fail("Expected a string key or nonnegative integer index");
  }
  const key = String(index);
  if (Array.isArray(target) || typeof target === "string") {
    if (!/^(0|[1-9]\d*)$/u.test(key) || Number(key) >= target.length) return null;
    if (Array.isArray(target) && !Object.hasOwn(target, key)) return null;
    return target[Number(key)] ?? null;
  }
  return readOwn(target, key);
}

function truthy(value: Value): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return Boolean(value);
}

function equal(a: Value, b: Value): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return a === b;
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

function finite(value: Value): number {
  if (typeof value !== "number" || !Number.isFinite(value)) fail("Expected a finite number");
  return value === 0 ? 0 : value;
}

function primitive(value: Value): UiCardSpecPrimitive {
  if (Array.isArray(value)) return value.join(", ");
  if (value !== null && typeof value === "object")
    fail("Expression must evaluate to a primitive value");
  return typeof value === "number" ? finite(value) : value;
}

function decimals(value: Value): number {
  const n = finite(value);
  if (!Number.isInteger(n) || n < 0 || n > 12) fail("Decimals must be an integer between 0 and 12");
  return n;
}

function formatNumber(value: Value, digits?: Value): string {
  const n = finite(value);
  const abs = Math.abs(n);
  const text = digits === undefined ? String(abs) : abs.toFixed(decimals(digits));
  const sign = n < 0 && Number(text) !== 0 ? "-" : "";
  if (text.includes("e")) return sign + text;
  const [integer, fraction] = text.split(".");
  return sign + integer!.replace(/\B(?=(\d{3})+(?!\d))/gu, ",") + (fraction ? `.${fraction}` : "");
}

interface SpecBuiltinFn {
  min: number;
  max: number;
  run: (...args: Value[]) => UiCardSpecPrimitive;
}

const BUILTINS: ReadonlyMap<string, SpecBuiltinFn> = new Map<string, SpecBuiltinFn>([
  ["floor", { min: 1, max: 1, run: (x) => Math.floor(finite(x)) }],
  ["ceil", { min: 1, max: 1, run: (x) => Math.ceil(finite(x)) }],
  ["abs", { min: 1, max: 1, run: (x) => Math.abs(finite(x)) }],
  ["min", { min: 1, max: 32, run: (...args) => Math.min(...args.map(finite)) }],
  ["max", { min: 1, max: 32, run: (...args) => Math.max(...args.map(finite)) }],
  ["formatNumber", { min: 1, max: 2, run: formatNumber }],
  [
    "round",
    {
      min: 1,
      max: 2,
      run(x, digits = 0) {
        const factor = 10 ** decimals(digits);
        return finite(Math.round(finite(x) * factor) / factor);
      },
    },
  ],
  [
    "clamp",
    {
      min: 3,
      max: 3,
      run(x, lower, upper) {
        const lo = finite(lower);
        const hi = finite(upper);
        if (lo > hi) fail("clamp() lower bound must be <= upper bound");
        return Math.min(hi, Math.max(lo, finite(x)));
      },
    },
  ],
  [
    "len",
    {
      min: 1,
      max: 1,
      run(x) {
        if (x === null) return 0;
        if (typeof x === "string" || Array.isArray(x)) return x.length;
        return fail("len() requires a string or array");
      },
    },
  ],
]);

// Keep quotes on string tokens so literal text can never be interpreted as an operator.
function scan(source: string): string[] {
  const pattern =
    /[ \t\r\n]+|\d+\.?\d*|\.\d+|[a-zA-Z_$][\w$]*|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[!=]==?|[<>]=|&&|\|\||[()[\].,?:+*/%<>!-]/uy;
  const tokens: string[] = [];
  while (pattern.lastIndex < source.length) {
    const pos = pattern.lastIndex;
    const token = pattern.exec(source)?.[0] ?? fail(`Unexpected character at position ${pos}`);
    if (!token.trim()) continue;
    if (token.length > 1 && token.endsWith(".")) fail(`Invalid number literal "${token}"`);
    tokens.push(token === "===" ? "==" : token === "!==" ? "!=" : token);
  }
  return tokens;
}

const PRECEDENCE = new Map<string, number>([
  ["?", 1],
  ["||", 2],
  ["&&", 3],
  ["==", 4],
  ["!=", 4],
  ["<", 5],
  ["<=", 5],
  [">", 5],
  [">=", 5],
  ["+", 6],
  ["-", 6],
  ["*", 7],
  ["/", 7],
  ["%", 7],
  [".", 9],
  ["[", 9],
]);
const UNARY = 8;
const literals = new Map<string, UiCardSpecPrimitive>([
  ["true", true],
  ["false", false],
  ["null", null],
]);
const identifier = /^[a-zA-Z_$]/u;

function parse(source: string): Node {
  if (typeof source !== "string") fail("Expression must be a string");
  if (source.length > UI_CARD_SPEC_MAX_EXPR_CHARS) {
    fail(`Expression exceeds maximum length of ${UI_CARD_SPEC_MAX_EXPR_CHARS} characters`);
  }
  if (!source.trim()) fail("Expression is empty");
  const tokens = scan(source);
  let cursor = 0;
  const peek = () => tokens[cursor] ?? "";
  const take = () => tokens[cursor++] ?? fail("Unexpected end of expression");
  function expect(token: string): void {
    if (take() !== token) fail(`Expected "${token}" at token ${cursor}`);
  }

  function prefix(depth: number): Node {
    const token = take();
    if (token === "(") {
      const inner = expression(depth + 1);
      expect(")");
      return inner;
    }
    if (["!", "+", "-"].includes(token)) {
      return { kind: "unary", op: token, arg: expression(depth + 1, UNARY) };
    }
    if (token[0] === "'" || token[0] === '"') {
      const value = token
        .slice(1, -1)
        .replace(/\\([\s\S])/gu, (_, c: string) =>
          c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c,
        );
      return { kind: "literal", value };
    }
    if (/^[.\d]/u.test(token)) return { kind: "literal", value: finite(Number(token)) };
    if (literals.has(token)) return { kind: "literal", value: literals.get(token)! };
    if (!identifier.test(token)) fail(`Unexpected token "${token}"`);
    const name = safeKey(token);
    if (peek() !== "(") return { kind: "ident", name };
    const fn = BUILTINS.get(name) ?? fail(`Unknown or disallowed function "${name}"`);
    take();
    const args: Node[] = [];
    if (peek() !== ")") {
      args.push(expression(depth + 1));
      while (peek() === ",") {
        take();
        args.push(expression(depth + 1));
      }
    }
    expect(")");
    if (args.length < fn.min || args.length > fn.max) {
      fail(`Function "${name}" expects ${fn.min}..${fn.max} arguments, got ${args.length}`);
    }
    return { kind: "call", fn, args };
  }

  // Depth counts nested syntax, not the length of a flat binary chain.
  function expression(depth: number, min = 1): Node {
    if (depth > UI_CARD_SPEC_MAX_AST_DEPTH) {
      fail(`Expression exceeds maximum nesting depth of ${UI_CARD_SPEC_MAX_AST_DEPTH}`);
    }
    let left = prefix(depth);
    while ((PRECEDENCE.get(peek()) ?? 0) >= min) {
      const op = take();
      if (op === ".") {
        const key = take();
        if (!identifier.test(key) || literals.has(key))
          fail('Expected property identifier after "."');
        left = { kind: "member", target: left, key: safeKey(key) };
      } else if (op === "[") {
        const key = expression(depth + 1);
        expect("]");
        if (key.kind === "literal" && typeof key.value === "string") safeKey(key.value);
        left = { kind: "member", target: left, key };
      } else if (op === "?") {
        const yes = expression(depth + 1);
        expect(":");
        left = { kind: "conditional", test: left, yes, no: expression(depth + 1) };
      } else {
        left = { kind: "binary", op, left, right: expression(depth, PRECEDENCE.get(op)! + 1) };
      }
    }
    return left;
  }
  const result = expression(1);
  if (peek()) fail(`Unexpected token "${peek()}"`);
  return result;
}

function binary(op: string, a: Value, b: Value): Value {
  if (op === "==" || op === "!=") return equal(a, b) === (op === "==");
  if (op === "+" && (typeof a === "string" || typeof b === "string")) {
    return String(primitive(a) ?? "") + String(primitive(b) ?? "");
  }
  if (["<", "<=", ">", ">="].includes(op)) {
    if (!(
      (typeof a === "number" && typeof b === "number") ||
      (typeof a === "string" && typeof b === "string")
    )) {
      fail(`Operator "${op}" requires matching number or string operands`);
    }
    if (op === "<") return a < b;
    if (op === "<=") return a <= b;
    if (op === ">") return a > b;
    return a >= b;
  }
  const x = finite(a);
  const y = finite(b);
  if ((op === "/" || op === "%") && y === 0) fail("Division by zero");
  switch (op) {
    case "+":
      return finite(x + y);
    case "-":
      return finite(x - y);
    case "*":
      return finite(x * y);
    case "/":
      return finite(x / y);
    case "%":
      return finite(x % y);
    default:
      return fail(`Unknown operator "${op}"`);
  }
}

function evaluate(
  source: string,
  state: UiCardSpecState,
  limit = UI_CARD_SPEC_DEFAULT_MAX_STEPS,
): Value {
  const max = UI_CARD_SPEC_DEFAULT_MAX_STEPS;
  let remaining = Number.isFinite(limit) ? Math.max(1, Math.min(max, Math.floor(limit))) : max;
  function visit(node: Node): Value {
    if (--remaining < 0) fail("Expression exceeded maximum evaluation step limit");
    switch (node.kind) {
      case "literal":
        return node.value;
      case "ident":
        return readOwn(state, node.name);
      case "member": {
        const target = visit(node.target);
        return typeof node.key === "string"
          ? readOwn(target, node.key)
          : subscript(target, visit(node.key));
      }
      case "call":
        return node.fn.run(...node.args.map(visit));
      case "conditional":
        return visit(truthy(visit(node.test)) ? node.yes : node.no);
      case "unary": {
        const x = visit(node.arg);
        if (node.op === "!") return !truthy(x);
        if (node.op === "-") return finite(-finite(x));
        return finite(typeof x === "string" && x.trim() ? Number(x) : x);
      }
      case "binary": {
        const left = visit(node.left);
        if (node.op === "&&") return truthy(left) ? visit(node.right) : left;
        if (node.op === "||") return truthy(left) ? left : visit(node.right);
        return binary(node.op, left, visit(node.right));
      }
    }
  }
  return visit(parse(source));
}

export function validateSpecExpressionSyntax(expr: string): UiCardSpecSyntaxResult {
  try {
    parse(expr);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function evaluateSpecExpression(
  expr: string,
  state: UiCardSpecState,
  options?: EvaluateSpecExpressionOptions,
): UiCardSpecEvalResult {
  try {
    return { ok: true, value: primitive(evaluate(expr, state, options?.maxSteps)) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function evaluateLegacyVisibleWhenObject(
  rule: UiCardSpecVisibleWhenCondition,
  state: UiCardSpecState,
): boolean {
  const { key, eq, neq, truthy: expected, in: choices } = rule;
  if (!key.trim() || isForbiddenSpecKey(key)) return false;
  const path = Object.hasOwn(state, key) ? [key] : key.split(".");
  if (path.includes("")) return false;
  const value = path.reduce<Value>(readOwn, state);
  if (eq === undefined && neq === undefined && expected === undefined && choices === undefined) {
    return truthy(value);
  }
  if (eq !== undefined && !equal(value, eq)) return false;
  if (neq !== undefined && equal(value, neq)) return false;
  if (expected !== undefined && truthy(value) !== expected) return false;
  return (
    choices === undefined ||
    ((value === null || typeof value !== "object") && choices.some((item) => item === value))
  );
}

export function evaluateSpecVisibleWhen(
  condition: UiCardSpecVisibleWhen | undefined,
  state: UiCardSpecState,
): boolean {
  if (condition === undefined) return true;
  try {
    return typeof condition === "string"
      ? truthy(evaluate(condition, state))
      : evaluateLegacyVisibleWhenObject(condition, state);
  } catch {
    return false;
  }
}

function findClosingMustache(template: string, start: number): number {
  let quote = "";
  for (let i = start; i < template.length; i++) {
    const c = template.charAt(i);
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (template.startsWith("}}", i)) return i;
  }
  return -1;
}

export function interpolateSpecText(
  template: string,
  state: UiCardSpecState,
  options?: InterpolateSpecTextOptions,
): string {
  let output = "";
  let cursor = 0;
  while (cursor < template.length) {
    const open = template.indexOf("{{", cursor);
    if (open < 0) break;
    const close = findClosingMustache(template, open + 2);
    if (close < 0) break;
    const result = evaluateSpecExpression(template.slice(open + 2, close), state, options);
    output += template.slice(cursor, open);
    output +=
      result.ok && result.value !== null ? String(result.value) : (options?.fallback ?? "—");
    cursor = close + 2;
  }
  return output + template.slice(cursor);
}
