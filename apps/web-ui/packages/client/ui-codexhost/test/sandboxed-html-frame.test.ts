// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { buildSandboxedSrcDoc } from "../src/client/ui-cards/SandboxedHtmlFrame.tsx";
import { UiCardsStore } from "../src/client/ui-cards/ui-cards-store.ts";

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
