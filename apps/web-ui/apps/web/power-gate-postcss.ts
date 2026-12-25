import type { AtRule, Declaration, Node, Plugin, Rule } from "postcss";

const ANIM_PLAY_STATE_VALUE = "var(--dsh-anim-play-state, running)";
const BACKDROP_OVERRIDE_VAR = "--dsh-backdrop-override";
const STANDALONE_INFINITE_RE = /(?<![\w-])infinite(?![\w-])/iu;
const STANDALONE_PAUSED_RE = /(?<![\w-])paused(?![\w-])/iu;
const BACKDROP_OVERRIDE_RE = /(?<![\w-])--dsh-backdrop-override(?![\w-])/u;
const KEYFRAMES_ATRULE_RE = /^(?:-[a-z]+-)?keyframes$/iu;
const ROOT_POWER_GATE_SELECTOR_RE = /\[data-codexhost-window-(?:hidden|unfocused)(?:[\]=~\s]|$)/u;
const INERT_BACKDROP_VALUES: ReadonlySet<string> = new Set([
  "none",
  "unset",
  "initial",
  "revert",
  "revert-layer",
]);

function splitCommaSeparatedLayers(value: string): string[] {
  const layers: string[] = [];
  let depth = 0;
  let quote = "";
  let escape = false;
  let start = 0;

  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      continue;
    }
    if (quote !== "") {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[") {
      depth += 1;
      continue;
    }
    if (ch === ")" || ch === "]") {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (ch === "," && depth === 0) {
      layers.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  layers.push(value.slice(start).trim());
  return layers;
}

function computePlayStateValue(declValue: string, isShorthand: boolean): string | undefined {
  const layers = splitCommaSeparatedLayers(declValue);
  let hasGatedInfinite = false;
  let allGatedInfinite = layers.length > 0;

  const states = layers.map((layer) => {
    if (isShorthand && STANDALONE_PAUSED_RE.test(layer)) {
      allGatedInfinite = false;
      return "paused";
    }
    if (STANDALONE_INFINITE_RE.test(layer)) {
      hasGatedInfinite = true;
      return ANIM_PLAY_STATE_VALUE;
    }
    allGatedInfinite = false;
    return "running";
  });

  if (!hasGatedInfinite) return undefined;
  return allGatedInfinite ? ANIM_PLAY_STATE_VALUE : states.join(", ");
}

function isInsideKeyframes(rule: Rule): boolean {
  let parent: Node | undefined = rule.parent;
  while (parent !== undefined) {
    if (parent.type === "atrule" && KEYFRAMES_ATRULE_RE.test((parent as AtRule).name)) {
      return true;
    }
    parent = parent.parent;
  }
  return false;
}

function isInsideRootPowerGateRule(rule: Rule): boolean {
  let current: Node | undefined = rule;
  while (current !== undefined) {
    if (current.type === "rule" && ROOT_POWER_GATE_SELECTOR_RE.test((current as Rule).selector)) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

/**
 * Build-time PostCSS plugin that wires built-in infinite CSS animations and
 * active `backdrop-filter` declarations into the three-state window power gate
 * (`--dsh-anim-play-state` / `--dsh-backdrop-override`) without runtime CSSOM scans.
 */
export function windowPowerGatePostcssPlugin(): Plugin {
  return {
    postcssPlugin: "dsh-window-power-gate",
    Once(root, { Declaration: DeclarationCtor }) {
      root.walkRules((rule) => {
        if (isInsideKeyframes(rule) || isInsideRootPowerGateRule(rule)) {
          return;
        }

        let playStateDeclaredAfterAnim = false;
        let lastInfiniteAnimDecl: Declaration | undefined;
        let pendingPlayStateValue: string | undefined;

        for (const node of rule.nodes) {
          if (node.type !== "decl") continue;
          const prop = node.prop.toLowerCase();

          if (prop === "backdrop-filter" || prop === "-webkit-backdrop-filter") {
            const trimmed = node.value.trim();
            if (
              trimmed.length > 0 &&
              !INERT_BACKDROP_VALUES.has(trimmed.toLowerCase()) &&
              !BACKDROP_OVERRIDE_RE.test(trimmed)
            ) {
              node.value = `var(${BACKDROP_OVERRIDE_VAR}, ${trimmed})`;
              delete node.raws.value;
            }
            continue;
          }

          if (prop === "animation-play-state") {
            playStateDeclaredAfterAnim = true;
            continue;
          }

          if (prop === "animation") {
            // The `animation` shorthand resets any earlier `animation-play-state`.
            playStateDeclaredAfterAnim = false;
            pendingPlayStateValue = computePlayStateValue(node.value, true);
            lastInfiniteAnimDecl = pendingPlayStateValue !== undefined ? node : undefined;
            continue;
          }

          if (prop === "animation-iteration-count") {
            pendingPlayStateValue = computePlayStateValue(node.value, false);
            lastInfiniteAnimDecl = pendingPlayStateValue !== undefined ? node : undefined;
          }
        }

        if (
          !playStateDeclaredAfterAnim &&
          lastInfiniteAnimDecl !== undefined &&
          pendingPlayStateValue !== undefined
        ) {
          lastInfiniteAnimDecl.after(
            new DeclarationCtor({
              prop: "animation-play-state",
              value: pendingPlayStateValue,
              source: lastInfiniteAnimDecl.source,
            }),
          );
        }
      });
    },
  };
}
