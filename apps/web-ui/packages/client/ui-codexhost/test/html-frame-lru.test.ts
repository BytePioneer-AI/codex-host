// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { SandboxedHtmlFrame } from "../src/client/ui-cards/SandboxedHtmlFrame.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("evicts the least recently accessed preview, excluding pending prompts and stages", () => {
  const createObjectURL = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: undefined });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  function render(count: number) {
    act(() =>
      root.render(
        Array.from({ length: count }, (_, i) =>
          createElement(SandboxedHtmlFrame, {
            key: i,
            title: `Card ${i}`,
            html: "<p>Demo</p>",
            interactionMode: i === 0 || i === 3 ? "blocking" : "passive",
            readonly: i === 3,
            initialState: { step: i },
            fillContainer: i === 1,
          }),
        ),
      ),
    );
  }
  const find = (i: number) =>
    container.querySelector<HTMLIFrameElement>(`iframe[title="Card ${i}"]`);
  try {
    render(8);
    expect(container.querySelectorAll("iframe")).toHaveLength(8);
    act(() => {
      find(2)!.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    });
    render(9);
    expect(container.querySelectorAll("iframe")).toHaveLength(8);
    expect(find(3)).toBeNull();
    expect(container.querySelector("button")?.parentElement?.textContent).toContain("Card 3");
    act(() => container.querySelector("button")!.focus());
    expect(find(3)?.parentElement?.dataset.sandboxReadonly).toBe("true");
    expect(find(3)?.srcdoc).toContain('"initialState":{"step":3}');
    expect(find(4)).toBeNull();
    act(() => container.querySelector("button")!.click());
    expect(find(4)).not.toBeNull();
    expect(find(5)).toBeNull();
    for (const i of [0, 1, 2]) expect(find(i)).not.toBeNull();
  } finally {
    act(() => root.unmount());
    container.remove();
    if (createObjectURL) Object.defineProperty(URL, "createObjectURL", createObjectURL);
    else Reflect.deleteProperty(URL, "createObjectURL");
  }
});
