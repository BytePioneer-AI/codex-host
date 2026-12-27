// @vitest-environment jsdom
import { StrictMode, act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SandboxedHtmlFrame,
  buildSandboxedSrcDoc,
} from "../src/client/ui-cards/SandboxedHtmlFrame.tsx";
import { UiCardsStore } from "../src/client/ui-cards/ui-cards-store.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CSP_MARKER = '<meta http-equiv="Content-Security-Policy"';
const BASE_THEME = { colorScheme: "light" as const, vars: {} };

function renderDoc(html: string): string {
  return buildSandboxedSrcDoc({
    html,
    token: "test-token",
    initialTheme: BASE_THEME,
    initialState: undefined,
    readonly: false,
    fillContainer: false,
  });
}

describe("buildSandboxedSrcDoc CSP injection", () => {
  it("injects CSP meta after single-quoted '>' in <html> and double-quoted '>' in <head>", () => {
    const html = `<html data-x='>'><head data-y=">"></head><body>ok</body></html>`;
    const doc = renderDoc(html);
    const openEnd = `<html data-x='>'><head data-y=">">`;
    expect(doc.startsWith(openEnd)).toBe(true);
    const afterOpen = doc.slice(openEnd.length);
    expect(afterOpen.trimStart().startsWith(`<meta charset="utf-8">\n${CSP_MARKER}`)).toBe(true);
  });

  it("injects <head> with CSP meta after single-quoted '>' in <html> when <head> is absent", () => {
    const html = `<html data-x='>'><body>ok</body></html>`;
    const doc = renderDoc(html);
    const htmlOpen = `<html data-x='>'>`;
    expect(doc.startsWith(htmlOpen)).toBe(true);
    const afterHtml = doc.slice(htmlOpen.length).trimStart();
    expect(afterHtml.startsWith("<head>")).toBe(true);
    expect(afterHtml.indexOf(CSP_MARKER)).toBeLessThan(afterHtml.indexOf("<body>ok</body>"));
  });

  it("injects CSP meta after double-quoted '>' in standalone <head> fragments", () => {
    const html = `<head data-x=">"><title>demo</title></head><body>ok</body>`;
    const doc = renderDoc(html);
    const headOpen = `<head data-x=">">`;
    expect(doc.startsWith(headOpen)).toBe(true);
    const afterHead = doc.slice(headOpen.length).trimStart();
    expect(afterHead.startsWith(`<meta charset="utf-8">\n${CSP_MARKER}`)).toBe(true);
    expect(afterHead.indexOf(CSP_MARKER)).toBeLessThan(afterHead.indexOf("<title>demo</title>"));
  });

  it("skips HTML comments containing '>' inside opening tags", () => {
    const html = `<html <!-- > --> data-x="ok"><body>ok</body></html>`;
    const doc = renderDoc(html);
    const htmlOpen = `<html <!-- > --> data-x="ok">`;
    expect(doc.startsWith(htmlOpen)).toBe(true);
    const afterHtml = doc.slice(htmlOpen.length).trimStart();
    expect(afterHtml.startsWith("<head>")).toBe(true);
    expect(afterHtml.indexOf(CSP_MARKER)).toBeLessThan(afterHtml.indexOf("<body>ok</body>"));
  });

  it("falls back to placing trusted CSP meta before untrusted HTML when start tag is unclosed", () => {
    const html = `<html data-x='><head></head><body>ok</body></html>`;
    const doc = renderDoc(html);
    const cspIdx = doc.indexOf(CSP_MARKER);
    const untrustedIdx = doc.indexOf(html);
    expect(cspIdx).toBeGreaterThan(-1);
    expect(untrustedIdx).toBeGreaterThan(cspIdx);
  });
});

describe("UiCardsStore silent draft sync", () => {
  it("stores latest HTML draft synchronously without notifying subscribers until flushed", () => {
    const store = new UiCardsStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribeCardDraft("card-1", listener);

    store.setCardDraft("card-1", { kind: "html", state: { step: 1 } }, { notify: false });
    expect(store.getCardDraft("card-1")).toEqual({ kind: "html", state: { step: 1 } });
    expect(listener).not.toHaveBeenCalled();

    store.setCardDraft("card-1", { kind: "html", state: { step: 2 } }, { notify: false });
    expect(store.getCardDraft("card-1")).toEqual({ kind: "html", state: { step: 2 } });
    expect(listener).not.toHaveBeenCalled();

    store.setCardDraft("card-1", { kind: "html", state: { step: 2 } });
    expect(listener).toHaveBeenCalledTimes(1);

    store.clearCardDraft("card-1");
    expect(store.getCardDraft("card-1")).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    store.dispose();
  });
});

describe("SandboxedHtmlFrame blob: URL loading", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    vi.restoreAllMocks();
  });

  it("loads via same-origin blob: src with sandbox=allow-scripts and revokes URLs on html/resetKey changes and unmount", () => {
    let seq = 0;
    const createdBlobs: Blob[] = [];
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      seq += 1;
      if (blob instanceof Blob) createdBlobs.push(blob);
      const url = `blob:https://codexhost.local/card-${String(seq)}`;
      createdUrls.push(url);
      return url;
    });
    const revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: revokeObjectURL,
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        createElement(
          StrictMode,
          null,
          createElement(SandboxedHtmlFrame, {
            html: "<p>hello mobile</p>",
            title: "Demo card",
            interactionMode: "informational",
            resetKey: 0,
          }),
        ),
      );
    });

    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("src")).toBe(createdUrls.at(-1));
    expect(iframe?.getAttribute("src")?.startsWith("blob:")).toBe(true);
    expect(iframe?.hasAttribute("srcdoc")).toBe(false);
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(createdBlobs.at(-1)?.type).toBe("text/html;charset=utf-8");

    const activeAfterMount = createdUrls.at(-1)!;
    // StrictMode double-invocation revokes the discarded first URL while keeping the active one live.
    expect(revokedUrls).not.toContain(activeAfterMount);

    // Updating resetKey creates a fresh blob URL and revokes the previous active URL.
    act(() => {
      root?.render(
        createElement(
          StrictMode,
          null,
          createElement(SandboxedHtmlFrame, {
            html: "<p>hello mobile</p>",
            title: "Demo card",
            interactionMode: "informational",
            resetKey: 1,
          }),
        ),
      );
    });

    const iframeAfterReset = container.querySelector("iframe");
    const activeAfterReset = createdUrls.at(-1)!;
    expect(activeAfterReset).not.toBe(activeAfterMount);
    expect(iframeAfterReset?.getAttribute("src")).toBe(activeAfterReset);
    expect(iframeAfterReset?.hasAttribute("srcdoc")).toBe(false);
    expect(revokedUrls).toContain(activeAfterMount);
    expect(revokedUrls).not.toContain(activeAfterReset);

    // Updating html also swaps and revokes.
    act(() => {
      root?.render(
        createElement(
          StrictMode,
          null,
          createElement(SandboxedHtmlFrame, {
            html: "<p>updated</p>",
            title: "Demo card",
            interactionMode: "informational",
            resetKey: 1,
          }),
        ),
      );
    });

    const activeAfterHtmlChange = createdUrls.at(-1)!;
    expect(activeAfterHtmlChange).not.toBe(activeAfterReset);
    expect(container.querySelector("iframe")?.getAttribute("src")).toBe(activeAfterHtmlChange);
    expect(revokedUrls).toContain(activeAfterReset);

    // Unmounting revokes the final active URL.
    act(() => {
      root?.unmount();
    });
    root = null;
    expect(revokedUrls).toContain(activeAfterHtmlChange);
    expect(revokedUrls.length).toBe(createdUrls.length);
  });

  it("falls back to srcDoc when URL.createObjectURL is unavailable", () => {
    const originalCreate = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: undefined,
    });

    try {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);

      act(() => {
        root?.render(
          createElement(SandboxedHtmlFrame, {
            html: "<p>fallback</p>",
            title: "Fallback card",
            interactionMode: "informational",
          }),
        );
      });

      const iframe = container.querySelector("iframe");
      expect(iframe).not.toBeNull();
      expect(iframe?.hasAttribute("src")).toBe(false);
      expect(iframe?.getAttribute("srcdoc")).toContain("<p>fallback</p>");
      expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    } finally {
      if (originalCreate) {
        Object.defineProperty(URL, "createObjectURL", originalCreate);
      } else {
        delete (URL as { createObjectURL?: unknown }).createObjectURL;
      }
    }
  });
});
