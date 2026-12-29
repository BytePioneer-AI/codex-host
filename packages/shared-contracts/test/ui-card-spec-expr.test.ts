import { describe, expect, it } from "vitest";
import {
  UI_CARD_SPEC_DEFAULT_MAX_STEPS,
  UI_CARD_SPEC_MAX_AST_DEPTH,
  UI_CARD_SPEC_MAX_EXPR_CHARS,
  evaluateSpecExpression,
  evaluateSpecVisibleWhen,
  interpolateSpecText,
  validateSpecExpressionSyntax,
  type UiCardSpecState,
} from "../src/index.js";

describe("ui-card-spec-expr AST engine", () => {
  it("evaluates literals, arithmetic precedence, parentheses, unary operators, and string concatenation", () => {
    const state: UiCardSpecState = {
      price: 12.5,
      qty: 4,
      discount: 5,
      label: "Total",
      active: true,
      empty: null,
      numericText: "42.5",
    };

    expect(evaluateSpecExpression("42", state)).toEqual({ ok: true, value: 42 });
    expect(evaluateSpecExpression("3.14", state)).toEqual({ ok: true, value: 3.14 });
    expect(evaluateSpecExpression(".5", state)).toEqual({ ok: true, value: 0.5 });
    expect(evaluateSpecExpression("'hello\\nworld'", state)).toEqual({
      ok: true,
      value: "hello\nworld",
    });
    expect(evaluateSpecExpression('"say \\"hi\\""', state)).toEqual({
      ok: true,
      value: 'say "hi"',
    });
    expect(evaluateSpecExpression("true", state)).toEqual({ ok: true, value: true });
    expect(evaluateSpecExpression("false", state)).toEqual({ ok: true, value: false });
    expect(evaluateSpecExpression("null", state)).toEqual({ ok: true, value: null });

    expect(evaluateSpecExpression("price * qty - discount", state)).toEqual({
      ok: true,
      value: 45,
    });
    expect(evaluateSpecExpression("(price + 2.5) * qty", state)).toEqual({
      ok: true,
      value: 60,
    });
    expect(evaluateSpecExpression("17 % 5", state)).toEqual({ ok: true, value: 2 });
    expect(evaluateSpecExpression("-price + 2.5", state)).toEqual({ ok: true, value: -10 });
    expect(evaluateSpecExpression("+numericText + 0.5", state)).toEqual({ ok: true, value: 43 });
    expect(evaluateSpecExpression("!active", state)).toEqual({ ok: true, value: false });
    expect(evaluateSpecExpression("!empty", state)).toEqual({ ok: true, value: true });
    expect(evaluateSpecExpression('label + ": $" + (price * qty)', state)).toEqual({
      ok: true,
      value: "Total: $50",
    });
  });

  it("evaluates comparisons, strict equality semantics, short-circuit logic, and ternary expressions", () => {
    const state: UiCardSpecState = {
      count: 0,
      limit: 10,
      mode: "fast",
      note: "",
    };

    expect(evaluateSpecExpression("count < limit", state)).toEqual({ ok: true, value: true });
    expect(evaluateSpecExpression("limit <= 10", state)).toEqual({ ok: true, value: true });
    expect(evaluateSpecExpression("limit > 5", state)).toEqual({ ok: true, value: true });
    expect(evaluateSpecExpression("limit >= 11", state)).toEqual({ ok: true, value: false });
    expect(evaluateSpecExpression('"b" > "a"', state)).toEqual({ ok: true, value: true });

    // Unified strict equality semantics (no loose coercion)
    expect(evaluateSpecExpression("count == 0", state)).toEqual({ ok: true, value: true });
    expect(evaluateSpecExpression('count == "0"', state)).toEqual({ ok: true, value: false });
    expect(evaluateSpecExpression('count != "0"', state)).toEqual({ ok: true, value: true });
    expect(evaluateSpecExpression("false == 0", state)).toEqual({ ok: true, value: false });
    expect(evaluateSpecExpression('mode === "fast"', state)).toEqual({ ok: true, value: true });
    expect(evaluateSpecExpression('mode !== "slow"', state)).toEqual({ ok: true, value: true });

    // Short-circuiting prevents division by zero on the untaken branch
    expect(evaluateSpecExpression("count != 0 && 100 / count > 1", state)).toEqual({
      ok: true,
      value: false,
    });
    expect(evaluateSpecExpression("limit > 0 || 100 / count > 1", state)).toEqual({
      ok: true,
      value: true,
    });
    expect(evaluateSpecExpression('note || "Default Note"', state)).toEqual({
      ok: true,
      value: "Default Note",
    });
    expect(evaluateSpecExpression("count == 0 ? 'none' : 100 / count", state)).toEqual({
      ok: true,
      value: "none",
    });
    expect(
      evaluateSpecExpression("limit > 5 ? (limit > 20 ? 'high' : 'mid') : 'low'", state),
    ).toEqual({
      ok: true,
      value: "mid",
    });
  });

  it("supports all whitelisted pure functions and rejects unknown functions", () => {
    const state: UiCardSpecState = {
      ratio: 3.14159,
      neg: -7.2,
      revenue: 1234567.891,
      name: "codexhost",
      tags: ["alpha", "beta", "gamma"],
      missing: null,
    };

    expect(evaluateSpecExpression("round(ratio)", state)).toEqual({ ok: true, value: 3 });
    expect(evaluateSpecExpression("round(ratio, 2)", state)).toEqual({ ok: true, value: 3.14 });
    expect(evaluateSpecExpression("floor(ratio)", state)).toEqual({ ok: true, value: 3 });
    expect(evaluateSpecExpression("ceil(ratio)", state)).toEqual({ ok: true, value: 4 });
    expect(evaluateSpecExpression("abs(neg)", state)).toEqual({ ok: true, value: 7.2 });
    expect(evaluateSpecExpression("min(10, 3, 8, -2)", state)).toEqual({ ok: true, value: -2 });
    expect(evaluateSpecExpression("max(10, 3, 8, -2)", state)).toEqual({ ok: true, value: 10 });
    expect(evaluateSpecExpression("clamp(150, 0, 100)", state)).toEqual({ ok: true, value: 100 });
    expect(evaluateSpecExpression("clamp(-5, 0, 100)", state)).toEqual({ ok: true, value: 0 });
    expect(evaluateSpecExpression("clamp(42, 0, 100)", state)).toEqual({ ok: true, value: 42 });
    expect(evaluateSpecExpression("formatNumber(revenue, 2)", state)).toEqual({
      ok: true,
      value: "1,234,567.89",
    });
    expect(evaluateSpecExpression("formatNumber(-9876.5)", state)).toEqual({
      ok: true,
      value: "-9,876.5",
    });
    expect(evaluateSpecExpression("formatNumber(0, 2)", state)).toEqual({
      ok: true,
      value: "0.00",
    });
    expect(evaluateSpecExpression("len(name)", state)).toEqual({ ok: true, value: 9 });
    expect(evaluateSpecExpression("len(tags)", state)).toEqual({ ok: true, value: 3 });
    expect(evaluateSpecExpression("len(missing)", state)).toEqual({ ok: true, value: 0 });

    expect(evaluateSpecExpression("eval('1+1')", state).ok).toBe(false);
    expect(evaluateSpecExpression("alert(1)", state).ok).toBe(false);
    expect(evaluateSpecExpression("clamp(5, 10, 1)", state).ok).toBe(false);
    expect(evaluateSpecExpression("round(1.2, 99)", state).ok).toBe(false);
    expect(evaluateSpecExpression("len(123)", state).ok).toBe(false);
  });

  it("blocks prototype pollution, inherited Object.prototype reads, and method calls", () => {
    const nestedState = {
      user: { name: "Alice", tier: "pro" },
      text: "hello",
    } as unknown as UiCardSpecState;

    expect(evaluateSpecExpression("user.name", nestedState)).toEqual({
      ok: true,
      value: "Alice",
    });

    expect(evaluateSpecExpression('user["name"][0]', nestedState)).toEqual({
      ok: true,
      value: "A",
    });
    expect(evaluateSpecExpression("tags[i + 1]", { tags: ["a", "b"], i: 0 })).toEqual({
      ok: true,
      value: "b",
    });
    expect(evaluateSpecExpression("tags[2]", { tags: ["a"] })).toEqual({ ok: true, value: null });
    expect(evaluateSpecExpression('user["con" + "structor"]', nestedState).ok).toBe(false);
    expect(evaluateSpecExpression("text[0]()", nestedState).ok).toBe(false);

    // Inherited properties on Object.prototype must never leak
    expect(evaluateSpecExpression("toString", nestedState)).toEqual({ ok: true, value: null });
    expect(evaluateSpecExpression("valueOf", nestedState)).toEqual({ ok: true, value: null });
    expect(evaluateSpecExpression("user.toString", nestedState)).toEqual({ ok: true, value: null });
    expect(evaluateSpecExpression("text.toUpperCase", nestedState)).toEqual({
      ok: true,
      value: null,
    });

    // Explicitly blocked forbidden prototype keys
    for (const forbidden of [
      "__proto__",
      "constructor",
      "prototype",
      "__defineGetter__",
      "__defineSetter__",
      "__lookupGetter__",
      "__lookupSetter__",
    ]) {
      expect(evaluateSpecExpression(forbidden, nestedState).ok).toBe(false);
      expect(evaluateSpecExpression(`user.${forbidden}`, nestedState).ok).toBe(false);
      expect(validateSpecExpressionSyntax(forbidden).ok).toBe(false);
      expect(validateSpecExpressionSyntax(`user.${forbidden}`).ok).toBe(false);
      expect(validateSpecExpressionSyntax(`user["${forbidden}"]`).ok).toBe(false);
    }

    // Method invocations on values are syntactically rejected
    expect(evaluateSpecExpression("text.slice(0, 1)", nestedState).ok).toBe(false);
    expect(evaluateSpecExpression("user.constructor('return 1')()", nestedState).ok).toBe(false);
  });

  it("enforces expression length, AST depth, step budget, and division-by-zero protection", () => {
    const state: UiCardSpecState = { x: 10, zero: 0 };

    // Length ceiling
    const atLimit = "1+".repeat(UI_CARD_SPEC_MAX_EXPR_CHARS / 2 - 1) + "10";
    expect(evaluateSpecExpression(atLimit, state)).toEqual({ ok: true, value: 201 });
    const longExpr = atLimit + " ";
    expect(longExpr.length).toBeGreaterThan(UI_CARD_SPEC_MAX_EXPR_CHARS);
    expect(validateSpecExpressionSyntax(longExpr).ok).toBe(false);
    expect(evaluateSpecExpression(longExpr, state).ok).toBe(false);

    // AST nesting depth ceiling
    const deepParens = `${"(".repeat(UI_CARD_SPEC_MAX_AST_DEPTH + 2)}1${")".repeat(UI_CARD_SPEC_MAX_AST_DEPTH + 2)}`;
    expect(validateSpecExpressionSyntax(deepParens).ok).toBe(false);
    expect(evaluateSpecExpression(deepParens, state).ok).toBe(false);

    const conditional = "false ? 1 : true ? 2 : 3";
    expect(evaluateSpecExpression(conditional, state, { maxSteps: 5 })).toEqual({
      ok: true,
      value: 2,
    });
    expect(evaluateSpecExpression(conditional, state, { maxSteps: 4 }).ok).toBe(false);

    // Step limit ceiling
    const multiStepExpr = "1 + 2 + 3 + 4 + 5 + 6 + 7 + 8";
    expect(evaluateSpecExpression(multiStepExpr, state, { maxSteps: 5 }).ok).toBe(false);
    expect(
      evaluateSpecExpression(multiStepExpr, state, { maxSteps: UI_CARD_SPEC_DEFAULT_MAX_STEPS }),
    ).toEqual({ ok: true, value: 36 });

    // Division and modulo by zero fail gracefully without throwing
    expect(evaluateSpecExpression("x / zero", state).ok).toBe(false);
    expect(evaluateSpecExpression("x % zero", state).ok).toBe(false);
    expect(evaluateSpecExpression("1 +", state).ok).toBe(false);
    expect(evaluateSpecExpression("", state).ok).toBe(false);
  });

  it("interpolates {{expr}} templates and degrades errors, division by zero, or null to em-dash", () => {
    const state: UiCardSpecState = {
      interval: 30,
      runsPerDay: 48,
      zero: 0,
      empty: null,
      flag: true,
    };

    expect(
      interpolateSpecText("Every {{interval}}m ({{formatNumber(runsPerDay * 30)}}/mo)", state),
    ).toBe("Every 30m (1,440/mo)");

    // Quoted "}}" inside an expression must not terminate the mustache prematurely
    expect(interpolateSpecText('Marker: {{flag ? "a}}" : "b"}}!', state)).toBe("Marker: a}}!");

    // Errors, null, and division by zero degrade cleanly to "—"
    expect(interpolateSpecText("Rate: {{100 / zero}}%", state)).toBe("Rate: —%");
    expect(interpolateSpecText("Syntax: {{1 + }}", state)).toBe("Syntax: —");
    expect(interpolateSpecText("Missing: {{empty}}", state)).toBe("Missing: —");
    expect(interpolateSpecText("Custom: {{100 / zero}}", state, { fallback: "N/A" })).toBe(
      "Custom: N/A",
    );

    // Unclosed mustache stays literal without crashing
    expect(interpolateSpecText("Literal {{unclosed", state)).toBe("Literal {{unclosed");
  });

  it("evaluates visibleWhen in both structured predicate and expression forms with fail-closed fallback", () => {
    const state: UiCardSpecState = {
      mode: "schedule",
      enabled: true,
      retries: 3,
      tags: ["a", "b"],
      emptyTags: [],
    };

    expect(evaluateSpecVisibleWhen(undefined, state)).toBe(true);
    expect(evaluateSpecVisibleWhen({ key: "mode", eq: "schedule" }, state)).toBe(true);
    expect(evaluateSpecVisibleWhen({ key: "mode", eq: "manual" }, state)).toBe(false);
    expect(evaluateSpecVisibleWhen({ key: "mode", neq: "manual" }, state)).toBe(true);
    expect(evaluateSpecVisibleWhen({ key: "enabled", truthy: true }, state)).toBe(true);
    expect(evaluateSpecVisibleWhen({ key: "emptyTags", truthy: true }, state)).toBe(false);
    expect(evaluateSpecVisibleWhen({ key: "tags", truthy: true }, state)).toBe(true);
    expect(evaluateSpecVisibleWhen({ key: "mode", in: ["schedule", "cron"] }, state)).toBe(true);
    expect(evaluateSpecVisibleWhen({ key: "mode", in: ["manual", "once"] }, state)).toBe(false);
    expect(evaluateSpecVisibleWhen({ key: "enabled" }, state)).toBe(true);

    // Expression string form
    expect(evaluateSpecVisibleWhen('mode == "schedule" && retries >= 2', state)).toBe(true);
    expect(evaluateSpecVisibleWhen("len(tags) > 2", state)).toBe(false);
    expect(evaluateSpecVisibleWhen("len(tags) >= 2", state)).toBe(true);

    // Invalid expression or forbidden key fails closed to false
    expect(evaluateSpecVisibleWhen("1 / 0 > 1", state)).toBe(false);
    expect(evaluateSpecVisibleWhen("constructor", state)).toBe(false);
    expect(evaluateSpecVisibleWhen({ key: "__proto__", truthy: true }, state)).toBe(false);

    // Flat dotted state keys resolve before nested path traversal
    expect(
      evaluateSpecVisibleWhen({ key: "budget.enabled", truthy: true }, { "budget.enabled": true }),
    ).toBe(true);
    expect(
      evaluateSpecVisibleWhen({ key: "budget.enabled", eq: false }, { "budget.enabled": false }),
    ).toBe(true);
    expect(
      evaluateSpecVisibleWhen(
        { key: "budget.__proto__", truthy: true },
        { "budget.__proto__": true },
      ),
    ).toBe(false);
  });
});
