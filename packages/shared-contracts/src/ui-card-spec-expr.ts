export const UI_CARD_SPEC_MAX_EXPR_CHARS = 256;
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
  if (FORBIDDEN_SPEC_KEYS.has(key)) return true;
  if (key.includes(".")) {
    return key.split(".").some((segment) => FORBIDDEN_SPEC_KEYS.has(segment));
  }
  return false;
}

type TokenKind =
  | "number"
  | "string"
  | "boolean"
  | "null"
  | "ident"
  | "op"
  | "lparen"
  | "rparen"
  | "comma"
  | "dot"
  | "question"
  | "colon"
  | "eof";

interface Token {
  readonly kind: TokenKind;
  readonly value: string | number | boolean | null;
  readonly pos: number;
}

type ExprNode =
  | { readonly kind: "literal"; readonly value: UiCardSpecPrimitive }
  | { readonly kind: "ident"; readonly name: string }
  | { readonly kind: "member"; readonly object: ExprNode; readonly property: string }
  | { readonly kind: "unary"; readonly op: "-" | "+" | "!"; readonly operand: ExprNode }
  | {
      readonly kind: "binary";
      readonly op:
        "*" | "/" | "%" | "+" | "-" | "<" | "<=" | ">" | ">=" | "==" | "!=" | "&&" | "||";
      readonly left: ExprNode;
      readonly right: ExprNode;
    }
  | {
      readonly kind: "ternary";
      readonly test: ExprNode;
      readonly consequent: ExprNode;
      readonly alternate: ExprNode;
    }
  | { readonly kind: "call"; readonly callee: string; readonly args: readonly ExprNode[] };

class SpecExprError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpecExprError";
  }
}

interface FunctionSpec {
  readonly minArgs: number;
  readonly maxArgs: number;
}

const ALLOWED_FUNCTIONS: Readonly<Record<string, FunctionSpec>> = {
  round: { minArgs: 1, maxArgs: 2 },
  floor: { minArgs: 1, maxArgs: 1 },
  ceil: { minArgs: 1, maxArgs: 1 },
  abs: { minArgs: 1, maxArgs: 1 },
  min: { minArgs: 1, maxArgs: 32 },
  max: { minArgs: 1, maxArgs: 32 },
  clamp: { minArgs: 3, maxArgs: 3 },
  formatNumber: { minArgs: 1, maxArgs: 2 },
  len: { minArgs: 1, maxArgs: 1 },
};

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || isDigit(code);
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const length = source.length;
  let index = 0;

  while (index < length) {
    const code = source.charCodeAt(index);

    if (isWhitespace(code)) {
      index += 1;
      continue;
    }

    const start = index;

    if (
      isDigit(code) ||
      (code === 46 && index + 1 < length && isDigit(source.charCodeAt(index + 1)))
    ) {
      let hasDot = false;
      while (index < length) {
        const ch = source.charCodeAt(index);
        if (isDigit(ch)) {
          index += 1;
        } else if (ch === 46 && !hasDot) {
          hasDot = true;
          index += 1;
        } else {
          break;
        }
      }
      const raw = source.slice(start, index);
      if (raw.endsWith(".")) {
        throw new SpecExprError(`Invalid number literal "${raw}" at position ${start}`);
      }
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) {
        throw new SpecExprError(`Number literal "${raw}" is not finite`);
      }
      tokens.push({ kind: "number", value: parsed, pos: start });
      continue;
    }

    if (code === 34 || code === 39) {
      const quote = code;
      index += 1;
      let text = "";
      let closed = false;
      while (index < length) {
        const ch = source.charCodeAt(index);
        if (ch === quote) {
          index += 1;
          closed = true;
          break;
        }
        if (ch === 92) {
          index += 1;
          if (index >= length) {
            throw new SpecExprError(`Unterminated escape sequence at position ${start}`);
          }
          const escaped = source.charAt(index);
          index += 1;
          switch (escaped) {
            case "n":
              text += "\n";
              break;
            case "r":
              text += "\r";
              break;
            case "t":
              text += "\t";
              break;
            case "\\":
              text += "\\";
              break;
            case "'":
              text += "'";
              break;
            case '"':
              text += '"';
              break;
            default:
              text += escaped;
              break;
          }
          continue;
        }
        text += source.charAt(index);
        index += 1;
      }
      if (!closed) {
        throw new SpecExprError(`Unterminated string literal at position ${start}`);
      }
      tokens.push({ kind: "string", value: text, pos: start });
      continue;
    }

    if (isIdentStart(code)) {
      index += 1;
      while (index < length && isIdentPart(source.charCodeAt(index))) {
        index += 1;
      }
      const word = source.slice(start, index);
      if (word === "true") {
        tokens.push({ kind: "boolean", value: true, pos: start });
      } else if (word === "false") {
        tokens.push({ kind: "boolean", value: false, pos: start });
      } else if (word === "null") {
        tokens.push({ kind: "null", value: null, pos: start });
      } else {
        tokens.push({ kind: "ident", value: word, pos: start });
      }
      continue;
    }

    const three = source.slice(index, index + 3);
    if (three === "===" || three === "!==") {
      tokens.push({ kind: "op", value: three === "===" ? "==" : "!=", pos: start });
      index += 3;
      continue;
    }

    const two = source.slice(index, index + 2);
    if (
      two === "==" ||
      two === "!=" ||
      two === "<=" ||
      two === ">=" ||
      two === "&&" ||
      two === "||"
    ) {
      tokens.push({ kind: "op", value: two, pos: start });
      index += 2;
      continue;
    }

    const one = source.charAt(index);
    index += 1;
    switch (one) {
      case "(":
        tokens.push({ kind: "lparen", value: one, pos: start });
        break;
      case ")":
        tokens.push({ kind: "rparen", value: one, pos: start });
        break;
      case ",":
        tokens.push({ kind: "comma", value: one, pos: start });
        break;
      case ".":
        tokens.push({ kind: "dot", value: one, pos: start });
        break;
      case "?":
        tokens.push({ kind: "question", value: one, pos: start });
        break;
      case ":":
        tokens.push({ kind: "colon", value: one, pos: start });
        break;
      case "+":
      case "-":
      case "*":
      case "/":
      case "%":
      case "<":
      case ">":
      case "!":
        tokens.push({ kind: "op", value: one, pos: start });
        break;
      default:
        throw new SpecExprError(`Unexpected character "${one}" at position ${start}`);
    }
  }

  tokens.push({ kind: "eof", value: null, pos: length });
  return tokens;
}

class Parser {
  readonly #tokens: readonly Token[];
  #index = 0;
  #depth = 0;

  constructor(tokens: readonly Token[]) {
    this.#tokens = tokens;
  }

  parse(): ExprNode {
    const node = this.#parseConditional();
    const trailing = this.#peek();
    if (trailing.kind !== "eof") {
      throw new SpecExprError(
        `Unexpected token "${String(trailing.value)}" at position ${trailing.pos}`,
      );
    }
    return node;
  }

  #peek(): Token {
    return this.#tokens[this.#index] ?? this.#tokens[this.#tokens.length - 1]!;
  }

  #advance(): Token {
    const current = this.#peek();
    if (this.#index < this.#tokens.length - 1) {
      this.#index += 1;
    }
    return current;
  }

  #matchOp(...ops: readonly string[]): string | null {
    const token = this.#peek();
    if (token.kind === "op" && typeof token.value === "string" && ops.includes(token.value)) {
      this.#advance();
      return token.value;
    }
    return null;
  }

  #withDepth<T>(fn: () => T): T {
    this.#depth += 1;
    if (this.#depth > UI_CARD_SPEC_MAX_AST_DEPTH) {
      throw new SpecExprError(
        `Expression exceeds maximum nesting depth of ${UI_CARD_SPEC_MAX_AST_DEPTH}`,
      );
    }
    try {
      return fn();
    } finally {
      this.#depth -= 1;
    }
  }

  #parseConditional(): ExprNode {
    return this.#withDepth(() => {
      const test = this.#parseLogicalOr();
      if (this.#peek().kind === "question") {
        this.#advance();
        const consequent = this.#parseConditional();
        if (this.#peek().kind !== "colon") {
          throw new SpecExprError(
            `Expected ":" in conditional expression at position ${this.#peek().pos}`,
          );
        }
        this.#advance();
        const alternate = this.#parseConditional();
        return { kind: "ternary", test, consequent, alternate };
      }
      return test;
    });
  }

  #parseLogicalOr(): ExprNode {
    let left = this.#parseLogicalAnd();
    while (this.#matchOp("||") !== null) {
      const right = this.#parseLogicalAnd();
      left = { kind: "binary", op: "||", left, right };
    }
    return left;
  }

  #parseLogicalAnd(): ExprNode {
    let left = this.#parseEquality();
    while (this.#matchOp("&&") !== null) {
      const right = this.#parseEquality();
      left = { kind: "binary", op: "&&", left, right };
    }
    return left;
  }

  #parseEquality(): ExprNode {
    let left = this.#parseComparison();
    let op = this.#matchOp("==", "!=");
    while (op !== null) {
      const right = this.#parseComparison();
      left = { kind: "binary", op: op as "==" | "!=", left, right };
      op = this.#matchOp("==", "!=");
    }
    return left;
  }

  #parseComparison(): ExprNode {
    let left = this.#parseAdditive();
    let op = this.#matchOp("<", "<=", ">", ">=");
    while (op !== null) {
      const right = this.#parseAdditive();
      left = { kind: "binary", op: op as "<" | "<=" | ">" | ">=", left, right };
      op = this.#matchOp("<", "<=", ">", ">=");
    }
    return left;
  }

  #parseAdditive(): ExprNode {
    let left = this.#parseMultiplicative();
    let op = this.#matchOp("+", "-");
    while (op !== null) {
      const right = this.#parseMultiplicative();
      left = { kind: "binary", op: op as "+" | "-", left, right };
      op = this.#matchOp("+", "-");
    }
    return left;
  }

  #parseMultiplicative(): ExprNode {
    let left = this.#parseUnary();
    let op = this.#matchOp("*", "/", "%");
    while (op !== null) {
      const right = this.#parseUnary();
      left = { kind: "binary", op: op as "*" | "/" | "%", left, right };
      op = this.#matchOp("*", "/", "%");
    }
    return left;
  }

  #parseUnary(): ExprNode {
    const op = this.#matchOp("-", "+", "!");
    if (op !== null) {
      return this.#withDepth(() => {
        const operand = this.#parseUnary();
        return { kind: "unary", op: op as "-" | "+" | "!", operand };
      });
    }
    return this.#parsePostfix();
  }

  #parsePostfix(): ExprNode {
    let node = this.#parsePrimary();
    while (this.#peek().kind === "dot") {
      this.#advance();
      const prop = this.#peek();
      if (prop.kind !== "ident" || typeof prop.value !== "string") {
        throw new SpecExprError(`Expected property identifier after "." at position ${prop.pos}`);
      }
      this.#advance();
      if (FORBIDDEN_SPEC_KEYS.has(prop.value)) {
        throw new SpecExprError(`Access to forbidden property "${prop.value}" is not allowed`);
      }
      node = { kind: "member", object: node, property: prop.value };
    }
    return node;
  }

  #parsePrimary(): ExprNode {
    const token = this.#peek();
    if (
      token.kind === "number" ||
      token.kind === "string" ||
      token.kind === "boolean" ||
      token.kind === "null"
    ) {
      this.#advance();
      return { kind: "literal", value: token.value };
    }

    if (token.kind === "ident" && typeof token.value === "string") {
      this.#advance();
      const name = token.value;
      if (FORBIDDEN_SPEC_KEYS.has(name)) {
        throw new SpecExprError(`Access to forbidden identifier "${name}" is not allowed`);
      }
      if (this.#peek().kind === "lparen") {
        this.#advance();
        const spec = Object.prototype.hasOwnProperty.call(ALLOWED_FUNCTIONS, name)
          ? ALLOWED_FUNCTIONS[name]
          : undefined;
        if (!spec) {
          throw new SpecExprError(`Unknown or disallowed function "${name}"`);
        }
        const args: ExprNode[] = [];
        if (this.#peek().kind !== "rparen") {
          while (true) {
            args.push(this.#parseConditional());
            if (this.#peek().kind === "comma") {
              this.#advance();
              continue;
            }
            break;
          }
        }
        if (this.#peek().kind !== "rparen") {
          throw new SpecExprError(
            `Expected ")" after arguments to "${name}" at position ${this.#peek().pos}`,
          );
        }
        this.#advance();
        if (args.length < spec.minArgs || args.length > spec.maxArgs) {
          throw new SpecExprError(
            `Function "${name}" expects ${
              spec.minArgs === spec.maxArgs
                ? String(spec.minArgs)
                : `${spec.minArgs}..${spec.maxArgs}`
            } arguments, got ${args.length}`,
          );
        }
        return { kind: "call", callee: name, args };
      }
      return { kind: "ident", name };
    }

    if (token.kind === "lparen") {
      this.#advance();
      const inner = this.#parseConditional();
      if (this.#peek().kind !== "rparen") {
        throw new SpecExprError(`Expected closing ")" at position ${this.#peek().pos}`);
      }
      this.#advance();
      return inner;
    }

    throw new SpecExprError(
      token.kind === "eof"
        ? "Unexpected end of expression"
        : `Unexpected token "${String(token.value)}" at position ${token.pos}`,
    );
  }
}

type EvalValue = UiCardSpecPrimitive | readonly string[] | Readonly<Record<string, unknown>>;

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEvalTruthy(value: EvalValue): boolean {
  if (value === null) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0 && Number.isFinite(value);
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return Object.keys(value).length > 0;
}

function areValuesEqual(left: EvalValue, right: EvalValue): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] !== right[index]) return false;
    }
    return true;
  }
  return left === right;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function assertFiniteNumber(value: EvalValue, context: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new SpecExprError(`${context} requires a finite number`);
  }
  return value;
}

function parseDecimalsArg(value: EvalValue, fnName: string): number {
  const num = assertFiniteNumber(value, `${fnName} decimals`);
  if (!Number.isInteger(num) || num < 0 || num > 12) {
    throw new SpecExprError(`${fnName} decimals must be an integer between 0 and 12`);
  }
  return num;
}

function formatNumberValue(value: number, decimals?: number): string {
  const normalized = normalizeZero(value);
  const negative = normalized < 0;
  const absValue = Math.abs(normalized);
  const fixed = decimals !== undefined ? absValue.toFixed(decimals) : String(absValue);
  if (fixed.includes("e") || fixed.includes("E")) {
    return negative ? `-${fixed}` : fixed;
  }
  const dotIndex = fixed.indexOf(".");
  const intPart = dotIndex === -1 ? fixed : fixed.slice(0, dotIndex);
  const fracPart = dotIndex === -1 ? "" : fixed.slice(dotIndex);
  let grouped = "";
  const length = intPart.length;
  for (let index = 0; index < length; index += 1) {
    if (index > 0 && (length - index) % 3 === 0) {
      grouped += ",";
    }
    grouped += intPart[index]!;
  }
  const isZero = Number(fixed) === 0;
  return `${negative && !isZero ? "-" : ""}${grouped}${fracPart}`;
}

function readOwnProperty(container: unknown, key: string): EvalValue {
  if (FORBIDDEN_SPEC_KEYS.has(key)) {
    throw new SpecExprError(`Access to forbidden property "${key}" is not allowed`);
  }
  if (!isPlainRecord(container)) {
    return null;
  }
  if (!Object.prototype.hasOwnProperty.call(container, key)) {
    return null;
  }
  const raw = container[key];
  if (
    raw === null ||
    typeof raw === "string" ||
    typeof raw === "boolean" ||
    (typeof raw === "number" && Number.isFinite(raw))
  ) {
    return raw;
  }
  if (Array.isArray(raw) && raw.every((entry) => typeof entry === "string")) {
    return raw as readonly string[];
  }
  if (isPlainRecord(raw)) {
    return raw;
  }
  return null;
}

function evaluateCall(callee: string, args: readonly EvalValue[]): EvalValue {
  switch (callee) {
    case "round": {
      const value = assertFiniteNumber(args[0]!, "round()");
      const decimals = args.length === 2 ? parseDecimalsArg(args[1]!, "round()") : 0;
      const factor = 10 ** decimals;
      const scaled = value * factor;
      if (!Number.isFinite(scaled)) {
        throw new SpecExprError("round() overflowed finite range");
      }
      return normalizeZero(Math.round(scaled) / factor);
    }
    case "floor":
      return normalizeZero(Math.floor(assertFiniteNumber(args[0]!, "floor()")));
    case "ceil":
      return normalizeZero(Math.ceil(assertFiniteNumber(args[0]!, "ceil()")));
    case "abs":
      return normalizeZero(Math.abs(assertFiniteNumber(args[0]!, "abs()")));
    case "min": {
      const nums = args.map((arg) => assertFiniteNumber(arg, "min()"));
      return normalizeZero(Math.min(...nums));
    }
    case "max": {
      const nums = args.map((arg) => assertFiniteNumber(arg, "max()"));
      return normalizeZero(Math.max(...nums));
    }
    case "clamp": {
      const value = assertFiniteNumber(args[0]!, "clamp()");
      const lo = assertFiniteNumber(args[1]!, "clamp()");
      const hi = assertFiniteNumber(args[2]!, "clamp()");
      if (lo > hi) {
        throw new SpecExprError("clamp() lower bound must be <= upper bound");
      }
      return normalizeZero(Math.min(hi, Math.max(lo, value)));
    }
    case "formatNumber": {
      const value = assertFiniteNumber(args[0]!, "formatNumber()");
      const decimals = args.length === 2 ? parseDecimalsArg(args[1]!, "formatNumber()") : undefined;
      return formatNumberValue(value, decimals);
    }
    case "len": {
      const target = args[0]!;
      if (typeof target === "string" || Array.isArray(target)) {
        return target.length;
      }
      if (target === null) {
        return 0;
      }
      throw new SpecExprError("len() requires a string or array");
    }
    default:
      throw new SpecExprError(`Unknown or disallowed function "${callee}"`);
  }
}

function parseExpressionAst(expr: string): ExprNode {
  if (typeof expr !== "string") {
    throw new SpecExprError("Expression must be a string");
  }
  if (expr.length > UI_CARD_SPEC_MAX_EXPR_CHARS) {
    throw new SpecExprError(
      `Expression exceeds maximum length of ${UI_CARD_SPEC_MAX_EXPR_CHARS} characters`,
    );
  }
  if (expr.trim().length === 0) {
    throw new SpecExprError("Expression is empty");
  }
  const tokens = tokenize(expr);
  return new Parser(tokens).parse();
}

function evaluateAstInternal(ast: ExprNode, state: UiCardSpecState, maxSteps: number): EvalValue {
  let steps = 0;

  function step(): void {
    steps += 1;
    if (steps > maxSteps) {
      throw new SpecExprError(`Expression exceeded maximum evaluation step limit (${maxSteps})`);
    }
  }

  function evalNode(node: ExprNode): EvalValue {
    step();
    switch (node.kind) {
      case "literal":
        return node.value;
      case "ident":
        return readOwnProperty(state, node.name);
      case "member": {
        const target = evalNode(node.object);
        return readOwnProperty(target, node.property);
      }
      case "unary": {
        const value = evalNode(node.operand);
        if (node.op === "!") {
          return !isEvalTruthy(value);
        }
        if (node.op === "-") {
          return normalizeZero(-assertFiniteNumber(value, 'Unary "-"'));
        }
        if (typeof value === "number" && Number.isFinite(value)) {
          return normalizeZero(value);
        }
        if (typeof value === "string" && value.trim().length > 0) {
          const parsed = Number(value);
          if (Number.isFinite(parsed)) return normalizeZero(parsed);
        }
        throw new SpecExprError('Unary "+" requires a finite number or numeric string');
      }
      case "binary": {
        if (node.op === "&&") {
          const left = evalNode(node.left);
          return isEvalTruthy(left) ? evalNode(node.right) : left;
        }
        if (node.op === "||") {
          const left = evalNode(node.left);
          return isEvalTruthy(left) ? left : evalNode(node.right);
        }

        const left = evalNode(node.left);
        const right = evalNode(node.right);

        switch (node.op) {
          case "==":
            return areValuesEqual(left, right);
          case "!=":
            return !areValuesEqual(left, right);
          case "<":
          case "<=":
          case ">":
          case ">=": {
            if (typeof left === "number" && typeof right === "number") {
              if (!Number.isFinite(left) || !Number.isFinite(right)) {
                throw new SpecExprError("Comparison operands must be finite numbers");
              }
              if (node.op === "<") return left < right;
              if (node.op === "<=") return left <= right;
              if (node.op === ">") return left > right;
              return left >= right;
            }
            if (typeof left === "string" && typeof right === "string") {
              if (node.op === "<") return left < right;
              if (node.op === "<=") return left <= right;
              if (node.op === ">") return left > right;
              return left >= right;
            }
            throw new SpecExprError(
              `Operator "${node.op}" requires matching number or string operands`,
            );
          }
          case "+": {
            if (typeof left === "number" && typeof right === "number") {
              const sum = left + right;
              if (!Number.isFinite(sum)) throw new SpecExprError("Addition result is not finite");
              return normalizeZero(sum);
            }
            if (typeof left === "string" || typeof right === "string") {
              const leftStr =
                left === null
                  ? ""
                  : typeof left === "string" ||
                      typeof left === "number" ||
                      typeof left === "boolean"
                    ? String(left)
                    : Array.isArray(left)
                      ? left.join(", ")
                      : null;
              const rightStr =
                right === null
                  ? ""
                  : typeof right === "string" ||
                      typeof right === "number" ||
                      typeof right === "boolean"
                    ? String(right)
                    : Array.isArray(right)
                      ? right.join(", ")
                      : null;
              if (leftStr === null || rightStr === null) {
                throw new SpecExprError('String concatenation with "+" does not accept objects');
              }
              return leftStr + rightStr;
            }
            throw new SpecExprError('Operator "+" requires numbers or strings');
          }
          case "-": {
            const diff =
              assertFiniteNumber(left, 'Operator "-"') - assertFiniteNumber(right, 'Operator "-"');
            if (!Number.isFinite(diff)) throw new SpecExprError("Subtraction result is not finite");
            return normalizeZero(diff);
          }
          case "*": {
            const product =
              assertFiniteNumber(left, 'Operator "*"') * assertFiniteNumber(right, 'Operator "*"');
            if (!Number.isFinite(product))
              throw new SpecExprError("Multiplication result is not finite");
            return normalizeZero(product);
          }
          case "/": {
            const dividend = assertFiniteNumber(left, 'Operator "/"');
            const divisor = assertFiniteNumber(right, 'Operator "/"');
            if (divisor === 0) throw new SpecExprError("Division by zero");
            const quotient = dividend / divisor;
            if (!Number.isFinite(quotient))
              throw new SpecExprError("Division result is not finite");
            return normalizeZero(quotient);
          }
          case "%": {
            const dividend = assertFiniteNumber(left, 'Operator "%"');
            const divisor = assertFiniteNumber(right, 'Operator "%"');
            if (divisor === 0) throw new SpecExprError("Division by zero");
            const remainder = dividend % divisor;
            if (!Number.isFinite(remainder))
              throw new SpecExprError("Remainder result is not finite");
            return normalizeZero(remainder);
          }
        }
      }
      case "ternary": {
        const cond = evalNode(node.test);
        return isEvalTruthy(cond) ? evalNode(node.consequent) : evalNode(node.alternate);
      }
      case "call": {
        const args = node.args.map((arg) => evalNode(arg));
        return evaluateCall(node.callee, args);
      }
    }
  }

  return evalNode(ast);
}

function resolveMaxSteps(options?: EvaluateSpecExpressionOptions): number {
  if (options?.maxSteps === undefined) return UI_CARD_SPEC_DEFAULT_MAX_STEPS;
  if (!Number.isFinite(options.maxSteps)) return UI_CARD_SPEC_DEFAULT_MAX_STEPS;
  return Math.max(1, Math.min(Math.floor(options.maxSteps), UI_CARD_SPEC_DEFAULT_MAX_STEPS));
}

function toPrimitiveResult(value: EvalValue): UiCardSpecPrimitive {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new SpecExprError("Expression evaluated to a non-finite number");
    }
    return normalizeZero(value);
  }
  if (Array.isArray(value)) {
    return value.join(", ");
  }
  throw new SpecExprError("Expression must evaluate to a primitive value");
}

function resolveDotPath(state: UiCardSpecState, keyPath: string): EvalValue {
  if (!keyPath || keyPath.trim().length === 0) {
    throw new SpecExprError("State key path must not be empty");
  }
  if (isForbiddenSpecKey(keyPath)) {
    throw new SpecExprError(`Access to forbidden property "${keyPath}" is not allowed`);
  }
  if (Object.prototype.hasOwnProperty.call(state, keyPath)) {
    return readOwnProperty(state, keyPath);
  }
  const segments = keyPath.split(".");
  let current: unknown = state;
  for (const segment of segments) {
    if (segment.length === 0) {
      throw new SpecExprError(`Invalid state key path "${keyPath}"`);
    }
    current = readOwnProperty(current, segment);
  }
  return current as EvalValue;
}

/** Validate syntax, length, AST depth, forbidden keys, and whitelisted function names without evaluating. */
export function validateSpecExpressionSyntax(expr: string): UiCardSpecSyntaxResult {
  try {
    parseExpressionAst(expr);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Safely evaluate a declarative UI card expression against local card state without eval/Function. */
export function evaluateSpecExpression(
  expr: string,
  state: UiCardSpecState,
  options?: EvaluateSpecExpressionOptions,
): UiCardSpecEvalResult {
  try {
    const ast = parseExpressionAst(expr);
    const raw = evaluateAstInternal(ast, state, resolveMaxSteps(options));
    return { ok: true, value: toPrimitiveResult(raw) };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Evaluate a node's visibleWhen rule (structured predicate or expression string), failing closed on errors. */
export function evaluateSpecVisibleWhen(
  condition: UiCardSpecVisibleWhen | undefined,
  state: UiCardSpecState,
): boolean {
  if (condition === undefined) return true;
  if (typeof condition === "string") {
    try {
      const ast = parseExpressionAst(condition);
      const raw = evaluateAstInternal(ast, state, UI_CARD_SPEC_DEFAULT_MAX_STEPS);
      return isEvalTruthy(raw);
    } catch {
      return false;
    }
  }
  try {
    const current = resolveDotPath(state, condition.key);
    let hasRule = false;
    if (condition.eq !== undefined) {
      hasRule = true;
      if (!areValuesEqual(current, condition.eq)) return false;
    }
    if (condition.neq !== undefined) {
      hasRule = true;
      if (areValuesEqual(current, condition.neq)) return false;
    }
    if (condition.truthy !== undefined) {
      hasRule = true;
      if (isEvalTruthy(current) !== condition.truthy) return false;
    }
    if (condition.in !== undefined) {
      hasRule = true;
      if (Array.isArray(current) || isPlainRecord(current)) return false;
      if (!condition.in.some((candidate) => candidate === current)) return false;
    }
    return hasRule ? true : isEvalTruthy(current);
  } catch {
    return false;
  }
}

function findClosingMustache(template: string, start: number): number {
  let index = start;
  const length = template.length;
  let activeQuote: number | null = null;
  while (index < length) {
    const code = template.charCodeAt(index);
    if (activeQuote !== null) {
      if (code === 92) {
        index += 2;
        continue;
      }
      if (code === activeQuote) {
        activeQuote = null;
      }
      index += 1;
      continue;
    }
    if (code === 34 || code === 39) {
      activeQuote = code;
      index += 1;
      continue;
    }
    if (code === 125 && index + 1 < length && template.charCodeAt(index + 1) === 125) {
      return index;
    }
    index += 1;
  }
  return -1;
}

/** Interpolate `{{ expr }}` placeholders in text, degrading errors or null/non-finite results to `fallback` ("—"). */
export function interpolateSpecText(
  template: string,
  state: UiCardSpecState,
  options?: InterpolateSpecTextOptions,
): string {
  if (!template.includes("{{")) return template;
  const fallback = options?.fallback ?? "—";
  const evalOptions = options?.maxSteps !== undefined ? { maxSteps: options.maxSteps } : undefined;
  let output = "";
  let cursor = 0;

  while (cursor < template.length) {
    const openIndex = template.indexOf("{{", cursor);
    if (openIndex === -1) {
      output += template.slice(cursor);
      break;
    }
    output += template.slice(cursor, openIndex);
    const closeIndex = findClosingMustache(template, openIndex + 2);
    if (closeIndex === -1) {
      output += template.slice(openIndex);
      break;
    }
    const rawExpr = template.slice(openIndex + 2, closeIndex);
    const result = evaluateSpecExpression(rawExpr, state, evalOptions);
    if (
      !result.ok ||
      result.value === null ||
      (typeof result.value === "number" && !Number.isFinite(result.value))
    ) {
      output += fallback;
    } else {
      output += String(result.value);
    }
    cursor = closeIndex + 2;
  }

  return output;
}
