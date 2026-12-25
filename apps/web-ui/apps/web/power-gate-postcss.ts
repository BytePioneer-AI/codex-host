import type { AtRule, Declaration, Node, Plugin, Rule } from "postcss";

const ANIM_PLAY_STATE_VALUE = "var(--dsh-anim-play-state, running)";
const BACKDROP_OVERRIDE_VAR = "--dsh-backdrop-override";
const STANDALONE_INFINITE_RE = /(?<![\w-])infinite(?![\w-])/iu;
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

        let hasExplicitPlayState = false;
        let lastInfiniteAnimDecl: Declaration | undefined;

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
            hasExplicitPlayState = true;
            continue;
          }

          if (prop === "animation" || prop === "animation-iteration-count") {
            lastInfiniteAnimDecl = STANDALONE_INFINITE_RE.test(node.value) ? node : undefined;
          }
        }

        if (!hasExplicitPlayState && lastInfiniteAnimDecl !== undefined) {
          lastInfiniteAnimDecl.after(
            new DeclarationCtor({
              prop: "animation-play-state",
              value: ANIM_PLAY_STATE_VALUE,
              source: lastInfiniteAnimDecl.source,
            }),
          );
        }
      });
    },
  };
}
