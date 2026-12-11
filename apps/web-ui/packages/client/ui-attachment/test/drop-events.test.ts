// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { installDocumentDropEvents } from "../src/client/drop-events.ts";

type AddFiles = (
  files: readonly File[],
  directories?: ReadonlyMap<File, FileSystemDirectoryEntry | undefined>,
) => void;

/** What WebKit reported for a sidebar row drag after an earlier image drag in the same view. */
const STALE_IMAGE_TYPES = ["Files", "text/uri-list", "text/html"];

function dragEvent(
  type: string,
  types: readonly string[] = [],
  files: File[] = [],
  init: { relatedTarget?: EventTarget | null; clientX?: number; clientY?: number } = {},
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", {
    value: {
      types,
      files,
      items: files.map(() => ({ kind: "file" })),
      dropEffect: "none",
    },
  });
  Object.defineProperties(event, {
    relatedTarget: { value: init.relatedTarget ?? null },
    clientX: { value: init.clientX ?? 100 },
    clientY: { value: init.clientY ?? 100 },
  });
  return event;
}

describe("installDocumentDropEvents", () => {
  let uninstall: () => void;
  let active: boolean[];
  let onAddFiles: Mock<AddFiles>;
  let cleanups: (() => void)[];

  beforeEach(() => {
    active = [];
    cleanups = [];
    onAddFiles = vi.fn<AddFiles>();
    uninstall = installDocumentDropEvents(true, onAddFiles, { current: 0 }, (value) => {
      active.push(value);
    });
  });

  afterEach(() => {
    uninstall();
    for (const cleanup of cleanups) cleanup();
    document.body.innerHTML = "";
  });

  function sidebarRow(): HTMLElement {
    const row = document.createElement("div");
    row.setAttribute("draggable", "true");
    row.textContent = "接力棒";
    document.body.append(row);
    return row;
  }

  function mount(root: HTMLElement, accepts = true) {
    const add = vi.fn<AddFiles>();
    const depth = { current: 0 };
    const state = { active: false };
    const dispose = installDocumentDropEvents(
      accepts,
      add,
      depth,
      (value) => {
        state.active = value;
      },
      root,
    );
    cleanups.push(dispose);
    return { add, depth, state, dispose };
  }

  function split() {
    uninstall();
    document.body.innerHTML = `
      <aside id="sidebar"></aside>
      <section data-split-pane="true" data-split-pane-id="left" data-split-focused="true">
        <header id="left-header"></header>
        <main data-conversation-content><div id="left-body"></div><div id="left-card"></div></main>
      </section>
      <section data-split-pane="true" data-split-pane-id="right" data-split-focused="false">
        <header id="right-header"></header>
        <main data-conversation-content><div id="right-body"></div><div id="right-card"></div></main>
      </section>`;
    const left = mount(document.getElementById("left-card")!);
    const right = mount(document.getElementById("right-card")!);
    return { left, right };
  }

  it.each(["left", "right"])(
    "adds files only to the %s landing pane regardless of focus",
    (side) => {
      const targets = split();
      const file = new File(["x"], "clip.png", { type: "image/png" });
      const body = document.getElementById(`${side}-body`)!;
      body.dispatchEvent(dragEvent("dragenter", ["Files"]));
      body.dispatchEvent(dragEvent("drop", ["Files"], [file]));
      expect(targets[side as "left" | "right"].add).toHaveBeenCalledWith([file], new Map());
      expect(targets[side === "left" ? "right" : "left"].add).not.toHaveBeenCalled();
      expect(targets.left.state.active || targets.right.state.active).toBe(false);
    },
  );

  it("switches highlights on enter or over and ignores a late leave from the old pane", () => {
    const { left, right } = split();
    const leftBody = document.getElementById("left-body")!;
    const rightBody = document.getElementById("right-body")!;
    leftBody.dispatchEvent(dragEvent("dragenter", ["Files"]));
    expect(left.state.active).toBe(true);
    expect(right.state.active).toBe(false);
    rightBody.dispatchEvent(dragEvent("dragenter", ["Files"]));
    leftBody.dispatchEvent(dragEvent("dragleave", ["Files"], [], { relatedTarget: rightBody }));
    expect(left.state.active).toBe(false);
    expect(left.depth.current).toBe(0);
    expect(right.state.active).toBe(true);
    leftBody.dispatchEvent(dragEvent("dragover", ["Files"]));
    expect(left.state.active).toBe(true);
    expect(right.state.active).toBe(false);
    expect(right.depth.current).toBe(0);
    document.documentElement.dispatchEvent(dragEvent("dragleave", ["Files"], [], { clientX: -1 }));
    expect(left.state.active || right.state.active).toBe(false);
    expect(left.depth.current).toBe(0);
  });

  it("balances child transitions before an in-viewport leave and accepts a new drag", () => {
    const { left, right } = split();
    const body = document.getElementById("left-body")!;
    const childA = document.createElement("div");
    const childB = document.createElement("div");
    body.append(childA, childB);
    childA.dispatchEvent(dragEvent("dragenter", ["Files"]));
    for (let index = 0; index < 5; index += 1) {
      childB.dispatchEvent(dragEvent("dragenter", ["Files"]));
      childA.dispatchEvent(dragEvent("dragleave", ["Files"], [], { relatedTarget: childB }));
      childA.dispatchEvent(dragEvent("dragenter", ["Files"]));
      childB.dispatchEvent(dragEvent("dragleave", ["Files"], [], { relatedTarget: childA }));
    }
    expect(left.state.active).toBe(true);
    expect(left.depth.current).toBe(1);
    childA.dispatchEvent(dragEvent("dragleave", ["Files"]));
    expect(left.state.active).toBe(false);
    expect(left.depth.current).toBe(0);
    expect(right.state.active).toBe(false);
    childB.dispatchEvent(dragEvent("dragenter", ["Files"]));
    expect(left.state.active).toBe(true);
    expect(left.depth.current).toBe(1);
    childB.dispatchEvent(dragEvent("drop", ["Files"], [new File(["x"], "clip.png")]));
    expect(left.add).toHaveBeenCalledTimes(1);
    expect(right.add).not.toHaveBeenCalled();
  });

  it("uses pane headers and coordinates without guessing a target outside split panes", () => {
    const { left, right } = split();
    const file = new File(["x"], "file.txt");
    document.getElementById("right-header")!.dispatchEvent(dragEvent("drop", ["Files"], [file]));
    expect(right.add).toHaveBeenCalledWith([file], new Map());
    const pane = document.querySelector('[data-split-pane-id="left"]')!;
    vi.spyOn(pane, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 500,
      top: 0,
      bottom: 700,
    } as DOMRect);
    document.body.dispatchEvent(dragEvent("drop", ["Files"], [file]));
    expect(left.add).toHaveBeenCalledWith([file], new Map());
    left.add.mockClear();
    const outside = dragEvent("drop", ["Files"], [file], { clientX: 900 });
    document.getElementById("sidebar")!.dispatchEvent(outside);
    expect(outside.defaultPrevented).toBe(false);
    expect(left.add).not.toHaveBeenCalled();
  });

  it.each(["hidden", "inert", "display", "visibility", "settling", "detached"])(
    "does not route drops from a %s conversation to its visible sibling",
    (mode) => {
      const { left, right } = split();
      const body = document.getElementById("right-body")!;
      const content = body.parentElement!;
      if (mode === "hidden" || mode === "inert") content.setAttribute(mode, "");
      if (mode === "display") content.style.display = "none";
      if (mode === "visibility") content.style.visibility = "hidden";
      if (mode === "settling") content.setAttribute("data-content-phase", "settling");
      if (mode === "detached") document.getElementById("right-card")!.remove();
      body.dispatchEvent(dragEvent("dragenter", ["Files"]));
      body.dispatchEvent(dragEvent("drop", ["Files"], [new File(["x"], "clip.png")]));
      expect(left.add).not.toHaveBeenCalled();
      expect(right.add).not.toHaveBeenCalled();
      expect(left.state.active || right.state.active).toBe(false);
    },
  );

  it("routes nested conversations exclusively and preserves the single-pane window fallback", () => {
    uninstall();
    document.body.innerHTML = `<aside id="sidebar"></aside><section data-split-pane-id="main">
      <main data-conversation-content><div id="main-card"></div><section data-conversation-content>
      <div id="embedded-body"></div><div id="embedded-card"></div></section></main></section>
      <div hidden><div id="hidden-card"></div></div>`;
    const main = mount(document.getElementById("main-card")!);
    const embedded = mount(document.getElementById("embedded-card")!);
    const hidden = mount(document.getElementById("hidden-card")!);
    const file = new File(["x"], "clip.png");
    document.getElementById("embedded-body")!.dispatchEvent(dragEvent("drop", ["Files"], [file]));
    expect(embedded.add).toHaveBeenCalledWith([file], new Map());
    expect(main.add).not.toHaveBeenCalled();
    embedded.add.mockClear();
    document.getElementById("sidebar")!.dispatchEvent(dragEvent("drop", ["Files"], [file]));
    expect(main.add).toHaveBeenCalledWith([file], new Map());
    expect(embedded.add).not.toHaveBeenCalled();
    expect(hidden.add).not.toHaveBeenCalled();
  });

  it("keeps a sibling embedded view out of single-pane window and header fallback", () => {
    uninstall();
    document.body.innerHTML = `<aside id="sidebar"></aside><section data-split-pane-id="main">
      <header id="header"></header><main data-conversation-content data-conversation-variant="embedded">
      <div id="embedded-card"></div></main>
      <main data-conversation-content data-conversation-variant="main"><div id="main-card"></div></main>
      </section>`;
    const embedded = mount(document.getElementById("embedded-card")!);
    const main = mount(document.getElementById("main-card")!);
    const file = new File(["x"], "clip.png");
    document.getElementById("sidebar")!.dispatchEvent(dragEvent("drop", ["Files"], [file]));
    document.getElementById("header")!.dispatchEvent(dragEvent("drop", ["Files"], [file]));
    expect(main.add).toHaveBeenCalledTimes(2);
    expect(embedded.add).not.toHaveBeenCalled();
  });

  it("leaves Group Chat and foreground modal drops to their own surfaces", () => {
    split();
    const group = document.createElement("div");
    group.setAttribute("data-group-chat-page", "room");
    document.body.append(group);
    const groupDrop = dragEvent("drop", ["Files"], [new File(["x"], "clip.png")]);
    group.dispatchEvent(groupDrop);
    expect(groupDrop.defaultPrevented).toBe(false);
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    Object.defineProperty(modal, "checkVisibility", { value: () => true });
    document.body.append(modal);
    const background = dragEvent("drop", ["Files"], [new File(["x"], "clip.png")]);
    document.getElementById("left-body")!.dispatchEvent(background);
    expect(background.defaultPrevented).toBe(false);
    const modalTarget = mount(modal);
    modal.dispatchEvent(dragEvent("drop", ["Files"], [new File(["x"], "clip.png")]));
    expect(modalTarget.add).toHaveBeenCalledTimes(1);
  });

  it("preserves directory entry and native File identity on the selected pane synchronously", () => {
    const { left, right } = split();
    const file = new File([], "folder");
    const entry = { isDirectory: true } as FileSystemDirectoryEntry;
    const drop = dragEvent("drop", ["Files"], [file]);
    (drop as DragEvent).dataTransfer!.items[0]!.webkitGetAsEntry = () => entry;
    document.getElementById("right-body")!.dispatchEvent(drop);
    expect(right.add).toHaveBeenCalledWith([file], new Map([[file, entry]]));
    expect(right.add.mock.calls[0]![0][0]).toBe(file);
    expect(left.add).not.toHaveBeenCalled();
  });

  it("keeps stale WebKit element drags blocked across multiple mounts", () => {
    const { left, right } = split();
    const row = sidebarRow();
    row.dispatchEvent(dragEvent("dragstart", ["text/plain"]));
    document
      .getElementById("right-body")!
      .dispatchEvent(dragEvent("drop", STALE_IMAGE_TYPES, [new File(["x"], "Unknown.png")]));
    expect(left.add).not.toHaveBeenCalled();
    expect(right.add).not.toHaveBeenCalled();
    expect(left.state.active || right.state.active).toBe(false);
  });

  it("cleans up active views on blur and unmount and rejects disabled targets without fallback", () => {
    const { left, right } = split();
    const body = document.getElementById("left-body")!;
    body.dispatchEvent(dragEvent("dragenter", ["Files"]));
    window.dispatchEvent(new Event("blur"));
    expect(left.state.active).toBe(false);
    expect(left.depth.current).toBe(0);
    body.dispatchEvent(dragEvent("dragenter", ["Files"]));
    left.dispose();
    expect(left.state.active).toBe(false);
    const blocked = mount(document.getElementById("left-card")!, false);
    const over = dragEvent("dragover", ["Files"]);
    body.dispatchEvent(over);
    expect((over as DragEvent).dataTransfer!.dropEffect).toBe("none");
    body.dispatchEvent(dragEvent("drop", ["Files"], [new File(["x"], "clip.png")]));
    expect(blocked.add).not.toHaveBeenCalled();
    expect(right.add).not.toHaveBeenCalled();
  });

  it("clears a stale active pane on dragleave without disrupting a healthy new active pane", () => {
    const { left, right } = split();
    const leftBody = document.getElementById("left-body")!;
    const rightBody = document.getElementById("right-body")!;
    const sidebar = document.getElementById("sidebar")!;

    // Left pane becomes settling mid-drag, then pointer leaves into the sidebar inside viewport.
    leftBody.dispatchEvent(dragEvent("dragenter", ["Files"]));
    expect(left.state.active).toBe(true);
    leftBody.parentElement!.setAttribute("data-content-phase", "settling");
    leftBody.dispatchEvent(
      dragEvent("dragleave", ["Files"], [], { clientX: 50, clientY: 50, relatedTarget: sidebar }),
    );
    expect(left.state.active).toBe(false);
    expect(left.depth.current).toBe(0);

    // A late dragleave from the settling left pane must not clear the healthy active right pane.
    rightBody.dispatchEvent(dragEvent("dragenter", ["Files"]));
    expect(right.state.active).toBe(true);
    leftBody.dispatchEvent(
      dragEvent("dragleave", ["Files"], [], { clientX: 50, clientY: 50, relatedTarget: sidebar }),
    );
    expect(right.state.active).toBe(true);
    expect(right.depth.current).toBe(1);
  });

  it("shows the drop target for an external file drag and adds its files", () => {
    const file = new File(["x"], "clip.png", { type: "image/png" });
    document.body.dispatchEvent(dragEvent("dragenter", ["Files"]));
    const over = dragEvent("dragover", ["Files"]);
    document.body.dispatchEvent(over);
    document.body.dispatchEvent(dragEvent("drop", ["Files"], [file]));

    expect(active).toEqual([true, false]);
    expect(over.defaultPrevented).toBe(true);
    expect(onAddFiles).toHaveBeenCalledWith([file], new Map());
  });

  it("ignores an app-defined element drag that WebKit reports with stale file data", () => {
    const row = sidebarRow();
    row.dispatchEvent(dragEvent("dragstart", ["text/plain"]));
    const file = new File(["png"], "Unknown.png", { type: "image/png" });
    document.body.dispatchEvent(dragEvent("dragenter", STALE_IMAGE_TYPES));
    const over = dragEvent("dragover", STALE_IMAGE_TYPES);
    document.body.dispatchEvent(over);
    const drop = dragEvent("drop", STALE_IMAGE_TYPES, [file]);
    document.body.dispatchEvent(drop);

    expect(active).toEqual([]);
    expect(over.defaultPrevented).toBe(false);
    expect(drop.defaultPrevented).toBe(false);
    expect(onAddFiles).not.toHaveBeenCalled();
  });

  it("accepts external files again once the element drag ends", () => {
    const row = sidebarRow();
    row.dispatchEvent(dragEvent("dragstart", ["text/plain"]));
    row.dispatchEvent(dragEvent("dragend"));
    document.body.dispatchEvent(dragEvent("dragenter", ["Files"]));

    expect(active).toEqual([false, true]);
  });

  it("does not stay blocked when the dragged row left the document without a dragend", () => {
    const row = sidebarRow();
    row.dispatchEvent(dragEvent("dragstart", ["text/plain"]));
    row.remove();
    document.body.dispatchEvent(dragEvent("dragenter", ["Files"]));

    expect(active).toEqual([true]);
  });

  it("still treats a dragged page image as files", () => {
    const image = document.createElement("img");
    document.body.append(image);
    image.dispatchEvent(dragEvent("dragstart", STALE_IMAGE_TYPES));
    document.body.dispatchEvent(dragEvent("dragenter", STALE_IMAGE_TYPES));

    expect(active).toEqual([true]);
  });
});
