import { list } from "postcss";
import type { AtRule, Node, Plugin, Rule } from "postcss";

const HOVER_GATE_PARAMS = "(hover: hover)";
const HOVER_PSEUDO_RE = /:hover(?![\w-])/iu;
const HOVER_MEDIA_RE = /(?<![\w-])(?:any-)?hover(?![\w-])/iu;
const NOT_PSEUDO_RE = /:not\(/giu;
const IS_PSEUDO_RE = /:(?:is|where)\(/giu;

/** Index just past the `)` that closes the group opened right before `start`. */
function groupEnd(selector: string, start: number): number {
  let depth = 1;
  let i = start;
  while (i < selector.length && depth > 0) {
    if (selector[i] === "(") depth += 1;
    else if (selector[i] === ")") depth -= 1;
    i += 1;
  }
  return i;
}

/** Drop `:not(...)` groups: `:not(:hover)` matches at rest, so gating it would hide it on touch. */
function withoutNotGroups(selector: string): string {
  let result = "";
  let last = 0;
  for (const match of selector.matchAll(NOT_PSEUDO_RE)) {
    if (match.index < last) continue;
    result += selector.slice(last, match.index);
    last = groupEnd(selector, match.index + match[0].length);
  }
  return result + selector.slice(last);
}

/**
 * Split `:is(:hover, :focus-visible)` into `:is(:focus-visible)` and `:is(:hover)`, so the
 * non-hover alternatives keep working on touch screens once the hover one is gated.
 */
function splitMixedIsGroups(selector: string): string[] {
  const notGroups = [...selector.matchAll(NOT_PSEUDO_RE)].map((match) => [
    match.index,
    groupEnd(selector, match.index + match[0].length),
  ]);
  for (const match of selector.matchAll(IS_PSEUDO_RE)) {
    if (notGroups.some(([start, end]) => match.index > start! && match.index < end!)) continue;
    const open = match.index + match[0].length;
    const close = groupEnd(selector, open);
    const args = list.comma(selector.slice(open, close - 1));
    const hover = args.filter(needsHoverGate);
    if (hover.length === 0 || hover.length === args.length) continue;
    const rest = args.filter((arg) => !needsHoverGate(arg));
    const head = selector.slice(0, open);
    const tail = selector.slice(close - 1);
    return [`${head}${rest.join(", ")}${tail}`, `${head}${hover.join(", ")}${tail}`].flatMap(
      splitMixedIsGroups,
    );
  }
  return [selector];
}

function needsHoverGate(selector: string): boolean {
  return HOVER_PSEUDO_RE.test(withoutNotGroups(selector));
}

function isInsideHoverMedia(rule: Rule): boolean {
  let parent: Node | undefined = rule.parent;
  while (parent !== undefined) {
    if (parent.type === "atrule") {
      const atRule = parent as AtRule;
      if (atRule.name.toLowerCase() === "media" && HOVER_MEDIA_RE.test(atRule.params)) return true;
    }
    parent = parent.parent;
  }
  return false;
}

/**
 * Build-time PostCSS plugin that moves `:hover` selectors into `@media (hover: hover)`
 * so a tap on a touch screen no longer leaves a sticky hover background behind.
 * Selectors grouped with `:hover` (`:active`, `:focus-visible`, ...) keep applying everywhere.
 */
export function hoverGatePostcssPlugin(): Plugin {
  return {
    postcssPlugin: "dsh-hover-gate",
    Once(root, { AtRule: AtRuleCtor }) {
      const gates = new WeakSet<AtRule>();
      const rules: Rule[] = [];
      root.walkRules((rule) => {
        if (!isInsideHoverMedia(rule) && rule.selectors.some(needsHoverGate)) rules.push(rule);
      });

      const newGate = (rule: Rule): AtRule => {
        const gate = new AtRuleCtor({ name: "media", params: HOVER_GATE_PARAMS });
        if (rule.source !== undefined) gate.source = rule.source;
        gates.add(gate);
        return gate;
      };

      for (const rule of rules) {
        const selectors = rule.selectors.flatMap(splitMixedIsGroups);
        const rest = selectors.filter((selector) => !needsHoverGate(selector));
        if (rest.length > 0) {
          const gate = newGate(rule);
          gate.append(rule.clone({ selectors: selectors.filter(needsHoverGate) }));
          rule.selectors = rest;
          rule.after(gate);
          continue;
        }
        // Merge runs of hover-only rules into one block to keep the CSS small.
        const previous = rule.prev();
        if (previous?.type === "atrule" && gates.has(previous)) {
          previous.append(rule);
          continue;
        }
        const gate = newGate(rule);
        rule.replaceWith(gate);
        gate.append(rule);
      }
    },
  };
}
