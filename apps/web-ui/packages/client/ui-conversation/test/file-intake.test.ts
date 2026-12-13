import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createComposerFileIntake } from "../src/client/input/file-intake.ts";

function installDom(html: string) {
  const dom = new JSDOM(html, { url: "http://localhost" });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("Element", dom.window.Element);
  vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
  vi.stubGlobal("Node", dom.window.Node);
  vi.stubGlobal("File", dom.window.File);
  return dom;
}

function dispatchFilePaste(
  dom: JSDOM,
  target: EventTarget,
  files: File[],
  options: { defaultPrevented?: boolean; isDirectory?: boolean } = {},
): Event {
  const event = new dom.window.Event("paste", { bubbles: true, cancelable: true, composed: true });
  const items = files.map((file) => ({
    kind: "file",
    getAsFile: () => file,
    webkitGetAsEntry: () => ({ isDirectory: options.isDirectory === true }),
  }));
  Object.defineProperty(event, "clipboardData", { value: { items } });
  if (options.defaultPrevented) event.preventDefault();
  target.dispatchEvent(event);
  return event;
}

describe("createComposerFileIntake", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("routes window-level paste to main composer and prefers the last focused composer", () => {
    const dom = installDom(`
      <div id="empty">empty</div>
      <div id="main-card"><button id="main-btn">m</button></div>
      <div id="embedded-card"><button id="embedded-btn">e</button></div>
    `);
    const doc = dom.window.document;
    const register = createComposerFileIntake();
    const mainAdd = vi.fn();
    const embeddedAdd = vi.fn();
    const disposeMain = register({
      card: doc.getElementById("main-card") as HTMLElement,
      occurrence: "main",
      accepts: () => true,
      add: mainAdd,
    });
    const disposeEmbedded = register({
      card: doc.getElementById("embedded-card") as HTMLElement,
      occurrence: "embedded",
      accepts: () => true,
      add: embeddedAdd,
    });

    try {
      const file = new dom.window.File(["img"], "shot.png", { type: "image/png" });
      expect(dispatchFilePaste(dom, doc.getElementById("empty")!, [file]).defaultPrevented).toBe(
        true,
      );
      expect(mainAdd).toHaveBeenCalledWith([file], undefined);

      doc
        .getElementById("embedded-btn")!
        .dispatchEvent(new dom.window.FocusEvent("focusin", { bubbles: true }));
      dispatchFilePaste(dom, doc.getElementById("empty")!, [file]);
      expect(embeddedAdd).toHaveBeenCalledTimes(1);
      expect(mainAdd).toHaveBeenCalledTimes(1);
    } finally {
      disposeEmbedded();
      disposeMain();
    }
  });

  it("routes strictly to the focused split pane even after another split pane previously held focus", () => {
    const dom = installDom(`
      <div id="empty">empty</div>
      <div id="pane-left" data-split-pane="true" data-split-focused="true">
        <div id="left-card"><button id="left-btn">L</button></div>
      </div>
      <div id="pane-right" data-split-pane="true" data-split-focused="false">
        <div id="right-card"><button id="right-btn">R</button></div>
      </div>
    `);
    const doc = dom.window.document;
    const register = createComposerFileIntake();
    const leftAdd = vi.fn();
    const rightAdd = vi.fn();
    const disposeLeft = register({
      card: doc.getElementById("left-card") as HTMLElement,
      occurrence: "main",
      accepts: () => true,
      add: leftAdd,
    });
    const disposeRight = register({
      card: doc.getElementById("right-card") as HTMLElement,
      occurrence: "main",
      accepts: () => true,
      add: rightAdd,
    });

    try {
      doc
        .getElementById("left-btn")!
        .dispatchEvent(new dom.window.FocusEvent("focusin", { bubbles: true }));
      doc.getElementById("pane-left")!.setAttribute("data-split-focused", "false");
      doc.getElementById("pane-right")!.setAttribute("data-split-focused", "true");

      const file = new dom.window.File(["img"], "shot.png", { type: "image/png" });
      expect(dispatchFilePaste(dom, doc.getElementById("empty")!, [file]).defaultPrevented).toBe(
        true,
      );
      expect(rightAdd).toHaveBeenCalledTimes(1);
      expect(leftAdd).not.toHaveBeenCalled();
    } finally {
      disposeRight();
      disposeLeft();
    }
  });

  it("does not intercept paste in editable controls, shadow inputs, xterm terminals, modals, inert containers, or Group Chat", () => {
    const dom = installDom(`
      <div id="empty">empty</div>
      <input id="text-input" />
      <div class="xterm"><div id="term-screen"></div></div>
      <div id="shadow-host"></div>
      <div id="modal" role="dialog" aria-modal="true"></div>
      <div data-group-chat-page="room-1"><div id="group-empty">group</div></div>
      <div id="wrapper"><div id="main-card"></div></div>
    `);
    const doc = dom.window.document;
    const modal = doc.getElementById("modal") as HTMLDivElement;
    Object.defineProperty(modal, "checkVisibility", { value: () => true });
    const shadowRoot = (doc.getElementById("shadow-host") as HTMLDivElement).attachShadow({
      mode: "open",
    });
    const shadowInput = doc.createElement("input");
    shadowRoot.appendChild(shadowInput);

    const register = createComposerFileIntake();
    const add = vi.fn();
    const dispose = register({
      card: doc.getElementById("main-card") as HTMLElement,
      occurrence: "main",
      accepts: () => true,
      add,
    });

    try {
      const file = new dom.window.File(["img"], "shot.png", { type: "image/png" });
      expect(dispatchFilePaste(dom, doc.getElementById("empty")!, [file]).defaultPrevented).toBe(
        false,
      );
      modal.remove();

      for (const target of [
        doc.getElementById("text-input")!,
        doc.getElementById("term-screen")!,
        shadowInput,
        doc.getElementById("group-empty")!,
      ]) {
        expect(dispatchFilePaste(dom, target, [file]).defaultPrevented).toBe(false);
      }

      const wrapper = doc.getElementById("wrapper")!;
      wrapper.setAttribute("inert", "");
      expect(dispatchFilePaste(dom, doc.getElementById("empty")!, [file]).defaultPrevented).toBe(
        false,
      );
      expect(add).not.toHaveBeenCalled();

      wrapper.removeAttribute("inert");
      expect(dispatchFilePaste(dom, doc.getElementById("empty")!, [file]).defaultPrevented).toBe(
        true,
      );
      expect(add).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });
});
