// @vitest-environment jsdom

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

  it("marks active root with data-shimmer without duplicating text or inert overlay nodes", async () => {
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
    expect(shimmerRoot?.querySelector("[aria-hidden]")).toBeNull();
    expect(shimmerRoot?.querySelector("[data-shimmer-text]")).toBeNull();
  });

  it("omits data-shimmer when inactive", async () => {
    await act(async () => {
      root.render(createElement(TextShimmer, { active: false }, "Idle"));
    });

    expect(host.querySelector("[data-shimmer]")).toBeNull();
    expect(host.textContent).toBe("Idle");
  });

  it("shares the outer shimmer across nested TextShimmer and preserves data-shimmer-decoration", async () => {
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
  });
});
