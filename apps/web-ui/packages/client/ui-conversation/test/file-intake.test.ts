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

  it("routes window-level file paste to the main composer when nothing editable is focused", () => {
    const dom = installDom(`
      <div id="empty">empty area</div>
      <div id="main-card"><div id="main-btn" tabindex="0"></div></div>
    `);
    const doc = dom.window.document;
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
      const event = dispatchFilePaste(dom, doc.getElementById("empty")!, [file]);
      expect(event.defaultPrevented).toBe(true);
      expect(add).toHaveBeenCalledTimes(1);
      expect(add).toHaveBeenCalledWith([file], undefined);
    } finally {
      dispose();
    }
  });

  it("prefers the last focused composer over main fallback", () => {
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
      const embeddedBtn = doc.getElementById("embedded-btn") as HTMLButtonElement;
      embeddedBtn.dispatchEvent(new dom.window.FocusEvent("focusin", { bubbles: true }));
      const file = new dom.window.File(["img"], "shot.png", { type: "image/png" });
      dispatchFilePaste(dom, doc.getElementById("empty")!, [file]);
      expect(embeddedAdd).toHaveBeenCalledTimes(1);
      expect(mainAdd).not.toHaveBeenCalled();
    } finally {
      disposeEmbedded();
      disposeMain();
    }
  });

  it("does not intercept paste inside editable controls, shadow inputs, or xterm terminals", () => {
    const dom = installDom(`
      <input id="text-input" />
      <div class="xterm"><div id="term-screen"></div></div>
      <div id="shadow-host"></div>
      <div id="main-card"></div>
    `);
    const doc = dom.window.document;
    const shadowHost = doc.getElementById("shadow-host") as HTMLDivElement;
    const shadowRoot = shadowHost.attachShadow({ mode: "open" });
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
      expect(
        dispatchFilePaste(dom, doc.getElementById("text-input")!, [file]).defaultPrevented,
      ).toBe(false);
      expect(
        dispatchFilePaste(dom, doc.getElementById("term-screen")!, [file]).defaultPrevented,
      ).toBe(false);
      expect(dispatchFilePaste(dom, shadowInput, [file]).defaultPrevented).toBe(false);
      expect(add).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("blocks routing behind a modal dialog, inside hidden/inert containers, or from Group Chat", () => {
    const dom = installDom(`
      <div id="empty">empty</div>
      <div id="wrapper"><div id="main-card"></div></div>
      <div id="group" data-group-chat-page="room-1"><div id="group-empty">group body</div></div>
      <div id="modal" role="dialog" aria-modal="true"></div>
    `);
    const doc = dom.window.document;
    const register = createComposerFileIntake();
    const add = vi.fn();
    const mainCard = doc.getElementById("main-card") as HTMLElement;
    const wrapper = doc.getElementById("wrapper") as HTMLElement;
    const modal = doc.getElementById("modal") as HTMLElement;
    Object.defineProperty(modal, "checkVisibility", { value: () => true });
    const dispose = register({
      card: mainCard,
      occurrence: "main",
      accepts: () => true,
      add,
    });

    try {
      const file = new dom.window.File(["img"], "shot.png", { type: "image/png" });
      // Modal present in DOM blocks background main composer.
      expect(dispatchFilePaste(dom, doc.getElementById("empty")!, [file]).defaultPrevented).toBe(
        false,
      );
      expect(add).not.toHaveBeenCalled();

      // Remove modal; paste inside Group Chat still must not route to background main composer.
      modal.remove();
      expect(
        dispatchFilePaste(dom, doc.getElementById("group-empty")!, [file]).defaultPrevented,
      ).toBe(false);
      expect(add).not.toHaveBeenCalled();

      // Hidden/inert wrapper blocks routing.
      wrapper.setAttribute("inert", "");
      expect(dispatchFilePaste(dom, doc.getElementById("empty")!, [file]).defaultPrevented).toBe(
        false,
      );
      expect(add).not.toHaveBeenCalled();

      // Removing inert restores routing on empty non-group surface.
      wrapper.removeAttribute("inert");
      expect(dispatchFilePaste(dom, doc.getElementById("empty")!, [file]).defaultPrevented).toBe(
        true,
      );
      expect(add).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it("routes to the focused split pane even after another split pane previously held focus", () => {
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
      // Focus left composer first.
      doc
        .getElementById("left-btn")!
        .dispatchEvent(new dom.window.FocusEvent("focusin", { bubbles: true }));

      // User clicks right split pane transcript (no composer focusin) so right pane becomes focused.
      doc.getElementById("pane-left")!.setAttribute("data-split-focused", "false");
      doc.getElementById("pane-right")!.setAttribute("data-split-focused", "true");

      const file = new dom.window.File(["img"], "shot.png", { type: "image/png" });
      const event = dispatchFilePaste(dom, doc.getElementById("empty")!, [file]);
      expect(event.defaultPrevented).toBe(true);
      expect(rightAdd).toHaveBeenCalledTimes(1);
      expect(leftAdd).not.toHaveBeenCalled();
    } finally {
      disposeRight();
      disposeLeft();
    }
  });

  it("ignores invisible dialogs/menus and settling hidden embedded composers", () => {
    const dom = installDom(`
      <div id="empty">empty</div>
      <div id="hidden-dialog" role="dialog" aria-modal="true" style="display:none"></div>
      <div id="hidden-menu" role="menu" style="visibility:hidden"></div>
      <div id="hidden-search-menu" data-menu-popup="" hidden></div>
      <div id="main-card"></div>
      <div id="embedded-body" data-conversation-content="" data-content-phase="settling">
        <div id="embedded-card"><button id="embedded-btn">E</button></div>
      </div>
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
      // Even if the settling embedded composer previously received focus, it must be skipped.
      doc
        .getElementById("embedded-btn")!
        .dispatchEvent(new dom.window.FocusEvent("focusin", { bubbles: true }));
      const file = new dom.window.File(["img"], "shot.png", { type: "image/png" });
      const event = dispatchFilePaste(dom, doc.getElementById("empty")!, [file]);
      expect(event.defaultPrevented).toBe(true);
      expect(mainAdd).toHaveBeenCalledTimes(1);
      expect(embeddedAdd).not.toHaveBeenCalled();

      // Making the searchable menu popup visible blocks background composer routing.
      const searchMenu = doc.getElementById("hidden-search-menu") as HTMLElement;
      searchMenu.removeAttribute("hidden");
      Object.defineProperty(searchMenu, "checkVisibility", { value: () => true });
      const blocked = dispatchFilePaste(dom, doc.getElementById("empty")!, [file]);
      expect(blocked.defaultPrevented).toBe(false);
      expect(mainAdd).toHaveBeenCalledTimes(1);
    } finally {
      disposeEmbedded();
      disposeMain();
    }
  });
});
