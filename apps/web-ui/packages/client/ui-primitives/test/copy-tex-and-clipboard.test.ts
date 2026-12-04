import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeClipboard } from "../src/clipboard.ts";
import { copyKatexAsTex } from "../src/markdown/copy-tex.ts";

function installDom(html: string) {
  const dom = new JSDOM(html, { url: "http://localhost" });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("Element", dom.window.Element);
  vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
  vi.stubGlobal("Node", dom.window.Node);
  return dom;
}

function makeCopyEvent(dom: JSDOM): {
  event: ClipboardEvent;
  data: Map<string, string>;
} {
  const data = new Map<string, string>();
  const event = new dom.window.Event("copy", { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", {
    value: {
      setData: (type: string, value: string) => {
        data.set(type, value);
      },
    },
  });
  return { event, data };
}

describe("copyKatexAsTex", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rewrites inline and display KaTeX formulas to $...$ and $$...$$ in clipboard data", () => {
    const dom = installDom(`
      <div id="md">
        <p>Before <span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex"> E = mc^2 </annotation></semantics></math></span><span class="katex-html">E=mc2</span></span> after.</p>
        <span class="katex-display"><span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">\\int_0^1 x^2\\,dx</annotation></semantics></math></span><span class="katex-html">integral</span></span></span>
      </div>
    `);
    const doc = dom.window.document;
    const root = doc.getElementById("md") as HTMLElement;
    const selection = doc.getSelection()!;
    const range = doc.createRange();
    range.selectNodeContents(root);
    selection.removeAllRanges();
    selection.addRange(range);

    const { event, data } = makeCopyEvent(dom);
    copyKatexAsTex(event, root);

    expect(event.defaultPrevented).toBe(true);
    expect(data.get("text/plain")).toContain("$E = mc^2$");
    expect(data.get("text/plain")).toContain("$$\\int_0^1 x^2\\,dx$$");
    expect(data.get("text/html")).toContain("$E = mc^2$");
    expect(data.get("text/html")).toContain("$$\\int_0^1 x^2\\,dx$$");
  });

  it("preserves internal newlines of multi-line display TeX under browser innerText whitespace rules", () => {
    const multilineTex = "\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}";
    const dom = installDom(`
      <div id="md">
        <p>Intro text</p>
        <span class="katex-display"><span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">${multilineTex}</annotation></semantics></math></span><span class="katex-html">aligned</span></span></span>
      </div>
    `);
    const doc = dom.window.document;
    const root = doc.getElementById("md") as HTMLElement;

    // Simulate Chromium innerText: collapses whitespace/newlines unless an ancestor sets pre/pre-wrap/pre-line.
    const serializeInnerText = (node: Node, preserveNewlines: boolean): string => {
      if (node.nodeType === dom.window.Node.TEXT_NODE) {
        const text = node.textContent ?? "";
        return preserveNewlines ? text : text.replace(/\s+/g, " ");
      }
      if (!(node instanceof dom.window.Element)) return "";
      const ws = dom.window.getComputedStyle(node).whiteSpace;
      const nextPreserve =
        preserveNewlines || ws === "pre" || ws === "pre-wrap" || ws === "pre-line";
      return [...node.childNodes].map((child) => serializeInnerText(child, nextPreserve)).join("");
    };
    Object.defineProperty(dom.window.HTMLElement.prototype, "innerText", {
      configurable: true,
      get(this: HTMLElement) {
        return serializeInnerText(this, false).trim();
      },
    });

    const selection = doc.getSelection()!;
    const range = doc.createRange();
    range.selectNodeContents(root);
    selection.removeAllRanges();
    selection.addRange(range);

    const { event, data } = makeCopyEvent(dom);
    copyKatexAsTex(event, root);

    expect(event.defaultPrevented).toBe(true);
    expect(data.get("text/plain")).toContain(`$$${multilineTex}$$`);
    expect(data.get("text/html")).toContain(
      "$$\\begin{aligned}\na &amp;= b \\\\\nc &amp;= d\n\\end{aligned}$$",
    );
  });

  it("extends a partial selection inside a formula in clipboard only without changing visible selection", () => {
    const dom = installDom(`
      <div id="md">
        <p><span class="katex"><span class="katex-mathml"><math><semantics><annotation encoding="application/x-tex">a^2 + b^2 = c^2</annotation></semantics></math></span><span class="katex-html" id="vis">a2+b2=c2</span></span></p>
      </div>
    `);
    const doc = dom.window.document;
    const root = doc.getElementById("md") as HTMLElement;
    const visText = doc.getElementById("vis")!.firstChild!;
    const selection = doc.getSelection()!;
    const range = doc.createRange();
    range.setStart(visText, 1);
    range.setEnd(visText, 4);
    selection.removeAllRanges();
    selection.addRange(range);

    const { event, data } = makeCopyEvent(dom);
    copyKatexAsTex(event, root);

    expect(event.defaultPrevented).toBe(true);
    expect(data.get("text/plain")).toBe("$a^2 + b^2 = c^2$");
    // Original selection stays untouched.
    expect(selection.getRangeAt(0).startOffset).toBe(1);
    expect(selection.getRangeAt(0).endOffset).toBe(4);
  });

  it("leaves copies without math or outside root untouched", () => {
    const dom = installDom(`
      <div id="outside">outside</div>
      <div id="md"><p id="plain">ordinary text</p></div>
    `);
    const doc = dom.window.document;
    const root = doc.getElementById("md") as HTMLElement;
    const selection = doc.getSelection()!;

    // Plain text inside root: no math, do not preventDefault.
    const r1 = doc.createRange();
    r1.selectNodeContents(doc.getElementById("plain")!);
    selection.removeAllRanges();
    selection.addRange(r1);
    const c1 = makeCopyEvent(dom);
    copyKatexAsTex(c1.event, root);
    expect(c1.event.defaultPrevented).toBe(false);
    expect(c1.data.size).toBe(0);

    // Selection outside root: ignore.
    const r2 = doc.createRange();
    r2.selectNodeContents(doc.getElementById("outside")!);
    selection.removeAllRanges();
    selection.addRange(r2);
    const c2 = makeCopyEvent(dom);
    copyKatexAsTex(c2.event, root);
    expect(c2.event.defaultPrevented).toBe(false);
    expect(c2.data.size).toBe(0);
  });
});

describe("writeClipboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("falls back to execCommand('copy') when navigator.clipboard.writeText rejects and restores focus", async () => {
    const dom = installDom(`<button id="copy-btn" type="button">Copy</button>`);
    const doc = dom.window.document;
    const btn = doc.getElementById("copy-btn") as HTMLButtonElement;
    btn.focus();
    const focusSpy = vi.spyOn(btn, "focus");

    const writeText = vi.fn(async () => {
      throw new Error("NotAllowedError");
    });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const execCommand = vi.fn(() => true);
    (doc as unknown as { execCommand: typeof execCommand }).execCommand = execCommand;

    const ok = await writeClipboard("hello clipboard");

    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith("hello clipboard");
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(doc.activeElement).toBe(btn);
    expect(doc.querySelector("textarea")).toBeNull();
  });
});
