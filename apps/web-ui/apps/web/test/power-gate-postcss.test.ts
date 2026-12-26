import postcss from "postcss";
import { describe, expect, it } from "vitest";
import { windowPowerGatePostcssPlugin } from "../power-gate-postcss.ts";

async function transformCss(input: string): Promise<string> {
  const result = await postcss([windowPowerGatePostcssPlugin()]).process(input, {
    from: undefined,
  });
  return result.css;
}

describe("windowPowerGatePostcssPlugin", () => {
  it("injects animation-play-state right after infinite animation shorthands and iteration counts", async () => {
    const input = `
.spinner {
  animation: spin 1.8s linear infinite;
  opacity: 0.9;
}

.pulse {
  animation-name: pulse;
  animation-duration: 1.5s;
  animation-iteration-count: INFINITE;
}

.multi {
  animation: fade-in 200ms ease, ring-ripple 2.3s steps(8, end) infinite;
}
`;
    const output = await transformCss(input);

    expect(output).toContain(
      "animation: spin 1.8s linear infinite;\n  animation-play-state: var(--dsh-anim-play-state, running);\n  opacity: 0.9;",
    );
    expect(output).toContain(
      "animation-iteration-count: INFINITE;\n  animation-play-state: var(--dsh-anim-play-state, running);",
    );
    expect(output).toContain(
      "animation: fade-in 200ms ease, ring-ripple 2.3s steps(8, end) infinite;\n  animation-play-state: running, var(--dsh-anim-play-state, running);",
    );
    expect(output).not.toContain(
      "animation-play-state: var(--dsh-anim-play-state, running) !important",
    );
  });

  it("respects declaration order when an animation shorthand resets an earlier animation-play-state", async () => {
    const input = `
.resetAfterPlayState {
  animation-play-state: running;
  animation: spin 1s linear infinite;
}

.resetAfterPaused {
  animation: spin 1s linear infinite;
  animation-play-state: paused;
  animation: pulse 2s steps(8, end) infinite;
}

.longhandPreservesPlayState {
  animation-play-state: paused;
  animation-name: spin;
  animation-iteration-count: infinite;
}

.shorthandExplicitPaused {
  animation: spin 1s linear infinite paused;
}
`;
    const output = await transformCss(input);

    expect(output).toContain(
      "animation-play-state: running;\n  animation: spin 1s linear infinite;\n  animation-play-state: var(--dsh-anim-play-state, running);",
    );
    expect(output).toContain(
      "animation: pulse 2s steps(8, end) infinite;\n  animation-play-state: var(--dsh-anim-play-state, running);",
    );
    expect(output).toContain(
      ".longhandPreservesPlayState {\n  animation-play-state: paused;\n  animation-name: spin;\n  animation-iteration-count: infinite;\n}",
    );
    expect(output).toContain(
      ".shorthandExplicitPaused {\n  animation: spin 1s linear infinite paused;\n}",
    );
  });

  it("handles mixed and all-infinite multi-animation layers without splitting commas inside functions", async () => {
    const input = `
.mixedFunctions {
  animation: enter 200ms cubic-bezier(0.2, 0.8, 0.2, 1), spin 1s steps(8, end) infinite, settle 150ms ease-out;
}

.allInfinite {
  animation: spin 1s steps(8, end) infinite, pulse 2s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

.mixedIterationCounts {
  animation-name: enter, spin;
  animation-iteration-count: 1, infinite;
}
`;
    const output = await transformCss(input);

    expect(output).toContain(
      "animation: enter 200ms cubic-bezier(0.2, 0.8, 0.2, 1), spin 1s steps(8, end) infinite, settle 150ms ease-out;\n  animation-play-state: running, var(--dsh-anim-play-state, running), running;",
    );
    expect(output).toContain(
      "animation: spin 1s steps(8, end) infinite, pulse 2s cubic-bezier(0.4, 0, 0.2, 1) infinite;\n  animation-play-state: var(--dsh-anim-play-state, running);",
    );
    expect(output).toContain(
      "animation-iteration-count: 1, infinite;\n  animation-play-state: running, var(--dsh-anim-play-state, running);",
    );

    const twice = await transformCss(output);
    expect(twice).toBe(output);
  });

  it("leaves one-shot animations, explicit play-state rules, root gate rules, and keyframes untouched", async () => {
    const input = `
.enter {
  animation: modal-enter 180ms cubic-bezier(0.22, 1, 0.36, 1);
}

.namedInfinite {
  animation: spin-infinite 300ms ease;
}

.explicitPaused {
  animation: spin 1s linear infinite;
  animation-play-state: paused;
}

.overriddenToNone {
  animation: spin 1s linear infinite;
  animation: none;
}

html[data-codexhost-window-hidden] {
  animation: spin 1s linear infinite;
  backdrop-filter: none !important;
}

html[data-codexhost-window-unfocused] {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  from {
    animation-iteration-count: infinite;
    backdrop-filter: blur(8px);
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

@-webkit-keyframes pulse {
  50% {
    animation: inner 1s infinite;
    -webkit-backdrop-filter: blur(4px);
    opacity: 0.5;
  }
}
`;
    const output = await transformCss(input);
    expect(output).toBe(input);
  });

  it("wraps active backdrop-filter declarations while preserving nested var() and !important", async () => {
    const input = `
.glass {
  -webkit-backdrop-filter: blur(18px) saturate(160%);
  backdrop-filter: blur(18px) saturate(160%);
}

.menu {
  backdrop-filter: var(--dsw-menu-backdrop-filter);
}

.forced {
  -webkit-backdrop-filter: blur(12px) !important;
  backdrop-filter: blur(12px) !important;
}

.inert {
  backdrop-filter: none;
  -webkit-backdrop-filter: none !important;
}

.keywords {
  backdrop-filter: unset;
  -webkit-backdrop-filter: initial;
}

.revertKeywords {
  backdrop-filter: revert;
  -webkit-backdrop-filter: revert-layer;
}

.alreadyGated {
  -webkit-backdrop-filter: var(--dsh-backdrop-override, blur(14px));
  backdrop-filter: var(--dsh-backdrop-override, var(--dsw-menu-backdrop-filter));
}

@supports (backdrop-filter: blur(14px)) {
  .supported {
    backdrop-filter: blur(14px);
  }
}
`;
    const output = await transformCss(input);

    expect(output).toContain(
      "-webkit-backdrop-filter: var(--dsh-backdrop-override, blur(18px) saturate(160%));",
    );
    expect(output).toContain(
      "backdrop-filter: var(--dsh-backdrop-override, blur(18px) saturate(160%));",
    );
    expect(output).toContain(
      "backdrop-filter: var(--dsh-backdrop-override, var(--dsw-menu-backdrop-filter));",
    );
    expect(output).toContain(
      "-webkit-backdrop-filter: var(--dsh-backdrop-override, blur(12px)) !important;",
    );
    expect(output).toContain(
      "backdrop-filter: var(--dsh-backdrop-override, blur(12px)) !important;",
    );
    expect(output).toContain("backdrop-filter: none;");
    expect(output).toContain("-webkit-backdrop-filter: none !important;");
    expect(output).toContain("backdrop-filter: unset;");
    expect(output).toContain("-webkit-backdrop-filter: initial;");
    expect(output).toContain("backdrop-filter: revert;");
    expect(output).toContain("-webkit-backdrop-filter: revert-layer;");
    expect(output).toContain("-webkit-backdrop-filter: var(--dsh-backdrop-override, blur(14px));");
    expect(output).toContain(
      "backdrop-filter: var(--dsh-backdrop-override, var(--dsw-menu-backdrop-filter));",
    );
    expect(output).toContain("@supports (backdrop-filter: blur(14px))");
    expect(output).toContain("backdrop-filter: var(--dsh-backdrop-override, blur(14px));");
  });

  it("is idempotent when applied multiple times", async () => {
    const input = `
.card {
  -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter) !important;
  backdrop-filter: blur(16px);
  animation: shimmer 1.4s steps(12, end) infinite;
}

.dot {
  animation-name: pulse;
  animation-iteration-count: infinite;
}
`;
    const once = await transformCss(input);
    const twice = await transformCss(once);
    expect(twice).toBe(once);
  });
});
