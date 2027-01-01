// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_UI_ICON_STROKE_WIDTH,
  IconMicrophoneOffOutlineRegular,
  IconMicrophoneOutlineRegular,
  IconSoundwaveOutlineRegular,
  IconVolumeOffOutlineRegular,
  IconVolumeOnOutlineRegular,
} from "../src/index.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("unified composer voice icons (#3647)", () => {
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

  it("renders all composer voice icons with unified 1.5 stroke weight on the 24x24 grid", async () => {
    const icons = [
      IconMicrophoneOutlineRegular,
      IconMicrophoneOffOutlineRegular,
      IconSoundwaveOutlineRegular,
      IconVolumeOnOutlineRegular,
      IconVolumeOffOutlineRegular,
    ];
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          ...icons.map((Icon, index) => createElement(Icon, { key: index, size: 16 })),
        ),
      );
    });

    const svgs = Array.from(host.querySelectorAll("svg"));
    expect(svgs).toHaveLength(icons.length);
    for (const svg of svgs) {
      expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
      expect(svg.style.width).toBe("16px");
      expect(svg.style.height).toBe("16px");
      expect(svg.style.strokeWidth).toBe(String(DEFAULT_UI_ICON_STROKE_WIDTH));
      expect(svg.getAttribute("aria-hidden")).toBe("true");
    }
    // Minimal microphone uses one clean path without interior grill dashes.
    expect(svgs[0]?.querySelectorAll("path")).toHaveLength(1);
    expect(svgs[1]?.querySelectorAll("path")).toHaveLength(1);
  });
});
