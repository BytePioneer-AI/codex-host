// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TextShimmer } from "../src/TextShimmer.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("TextShimmer", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
  });

  it("renders active GPU-composited sweep overlay without duplicating textContent", async () => {
    await act(async () => {
      root.render(
        createElement(
          TextShimmer,
          { active: true, className: "owner-root", contentClassName: "owner-content" },
          "Running task",
        ),
      );
    });

    const shimmerRoot = host.querySelector<HTMLElement>('[data-shimmer="true"]');
    expect(shimmerRoot).not.toBeNull();
    expect(shimmerRoot?.classList.contains("owner-root")).toBe(true);
    expect(shimmerRoot?.querySelector(".owner-content")).not.toBeNull();
    expect(shimmerRoot?.textContent).toBe("Running task");
    const overlay = shimmerRoot?.querySelector<HTMLElement>('[aria-hidden="true"]');
    expect(overlay).not.toBeNull();
    expect(overlay?.hasAttribute("inert")).toBe(true);
    expect(overlay?.querySelector('[data-shimmer-text="Running task"]')).not.toBeNull();
  });

  it("omits data-shimmer and inert overlay nodes when inactive", async () => {
    await act(async () => {
      root.render(createElement(TextShimmer, { active: false }, "Idle"));
    });

    expect(host.querySelector("[data-shimmer]")).toBeNull();
    expect(host.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(host.querySelector("[data-shimmer-text]")).toBeNull();
    expect(host.textContent).toBe("Idle");
  });

  it("shares the outer shimmer across nested TextShimmer without duplicating textContent", async () => {
    await act(async () => {
      root.render(
        createElement(
          TextShimmer,
          { active: true },
          createElement(TextShimmer, { active: true, className: "title-part" }, "Thinking"),
          createElement("span", { "data-shimmer-decoration": "", "aria-hidden": true }),
          createElement(TextShimmer, { className: "summary-part" }, "3 steps"),
        ),
      );
    });

    expect(host.querySelectorAll('[data-shimmer="true"]')).toHaveLength(1);
    expect(host.querySelector(".title-part")?.textContent).toBe("Thinking");
    expect(host.querySelector(".summary-part")?.textContent).toBe("3 steps");
    expect(host.querySelector("[data-shimmer-decoration]")).not.toBeNull();
    expect(host.textContent).toBe("Thinking3 steps");
    expect(host.querySelector('[data-shimmer-text="Thinking"]')).not.toBeNull();
    expect(host.querySelector('[data-shimmer-text="3 steps"]')).not.toBeNull();
  });

  it("animates only compositor-friendly transform properties and gates with --dsh-anim-play-state", () => {
    const cssText = readFileSync(
      resolve(__dirname, "../src/TextShimmer.module.css"),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//gu, "");
    expect(cssText).not.toContain("background-position");
    expect(cssText).not.toContain("background-clip");
    expect(cssText).toContain("translate3d(");
    expect(cssText).toContain("var(--dsh-anim-play-state, running)");
  });
});
