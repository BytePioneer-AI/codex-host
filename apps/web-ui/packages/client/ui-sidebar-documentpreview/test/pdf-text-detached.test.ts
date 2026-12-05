import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  onAppend: undefined as (() => void) | undefined,
  cancelledCount: 0,
  lastDiv: undefined as HTMLDivElement | undefined,
}));

vi.mock("pdfjs-dist", () => ({}));
vi.mock("pdfjs-dist/web/pdf_viewer.mjs", () => ({
  TextLayerBuilder: class MockTextLayerBuilder {
    div: HTMLDivElement;
    constructor(options: { onAppend?: () => void }) {
      this.div = document.createElement("div");
      state.lastDiv = this.div;
      state.onAppend = options.onAppend;
    }
    async render(): Promise<void> {
      state.onAppend?.();
    }
    cancel(): void {
      state.cancelledCount += 1;
    }
  },
}));

import { pdfTextRenderer } from "../src/client/pdf/text.ts";

describe("pdfTextRenderer detached layout (onAppend)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    state.onAppend = undefined;
    state.cancelledCount = 0;
    state.lastDiv = undefined;
  });

  function setupDom() {
    const dom = new JSDOM('<div id="host"></div>', { url: "http://localhost" });
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    return dom.window.document.getElementById("host") as HTMLDivElement;
  }

  it("keeps the text layer detached until onAppend fires during render", async () => {
    const host = setupDom();
    const render = pdfTextRenderer(host);
    const task = render(
      {} as Parameters<ReturnType<typeof pdfTextRenderer>>[0],
      { scale: 1, userUnit: 1, width: 100 } as Parameters<ReturnType<typeof pdfTextRenderer>>[1],
    );

    // Before render resolves onAppend, if onAppend ran synchronously inside render, wait microtask:
    await task.promise;
    expect(host.children.length).toBe(1);
    expect(host.firstChild).toBe(state.lastDiv);
  });

  it("never attaches the text layer if cancelled before onAppend", () => {
    const host = setupDom();
    const render = pdfTextRenderer(host);
    const task = render(
      {} as Parameters<ReturnType<typeof pdfTextRenderer>>[0],
      { scale: 1, userUnit: 1, width: 100 } as Parameters<ReturnType<typeof pdfTextRenderer>>[1],
    );
    // Cancel immediately and fire a late onAppend callback.
    task.cancel();
    state.onAppend?.();
    expect(host.children.length).toBe(0);
    expect(state.cancelledCount).toBeGreaterThanOrEqual(2);
  });
});
