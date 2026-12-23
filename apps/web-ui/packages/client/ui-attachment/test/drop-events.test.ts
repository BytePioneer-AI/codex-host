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
    row.textContent = "row";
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
        <main data-conversation-content><div id="left-body"></div><div id="left-card"></div></main>
      </section>
      <section data-split-pane="true" data-split-pane-id="right" data-split-focused="false">
        <main data-conversation-content><div id="right-body"></div><div id="right-card"></div></main>
      </section>`;
    const left = mount(document.getElementById("left-card")!);
    const right = mount(document.getElementById("right-card")!);
    return { left, right };
  }

  it.each(["left", "right"] as const)(
    "adds files only to the %s landing pane regardless of focus",
    (side) => {
      const targets = split();
      const file = new File(["x"], "clip.png", { type: "image/png" });
      const body = document.getElementById(`${side}-body`)!;
      body.dispatchEvent(dragEvent("dragenter", ["Files"]));
      body.dispatchEvent(dragEvent("drop", ["Files"], [file]));
      expect(targets[side].add).toHaveBeenCalledWith([file], new Map());
      expect(targets[side === "left" ? "right" : "left"].add).not.toHaveBeenCalled();
    },
  );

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

  it("blocks stale WebKit element drags with file payloads across single and multi-mount targets", () => {
    const row = sidebarRow();
    row.dispatchEvent(dragEvent("dragstart", ["text/plain"]));
    const file = new File(["png"], "Unknown.png", { type: "image/png" });
    const over = dragEvent("dragover", STALE_IMAGE_TYPES);
    const drop = dragEvent("drop", STALE_IMAGE_TYPES, [file]);
    document.body.dispatchEvent(dragEvent("dragenter", STALE_IMAGE_TYPES));
    document.body.dispatchEvent(over);
    document.body.dispatchEvent(drop);
    expect(over.defaultPrevented).toBe(false);
    expect(drop.defaultPrevented).toBe(false);
    expect(onAddFiles).not.toHaveBeenCalled();

    // Recovers once element drag ends or dragged row leaves the document.
    row.dispatchEvent(dragEvent("dragend"));
    document.body.dispatchEvent(dragEvent("drop", ["Files"], [file]));
    expect(onAddFiles).toHaveBeenCalledWith([file], new Map());

    // Multi-mount split panes also stay blocked during an active element drag.
    const { left, right } = split();
    const row2 = sidebarRow();
    row2.dispatchEvent(dragEvent("dragstart", ["text/plain"]));
    document
      .getElementById("right-body")!
      .dispatchEvent(dragEvent("drop", STALE_IMAGE_TYPES, [file]));
    expect(left.add).not.toHaveBeenCalled();
    expect(right.add).not.toHaveBeenCalled();
  });

  it("rejects disabled targets without falling back to another pane", () => {
    const { left, right } = split();
    left.dispose();
    const blocked = mount(document.getElementById("left-card")!, false);
    const body = document.getElementById("left-body")!;
    const over = dragEvent("dragover", ["Files"]);
    body.dispatchEvent(over);
    expect((over as DragEvent).dataTransfer!.dropEffect).toBe("none");
    body.dispatchEvent(dragEvent("drop", ["Files"], [new File(["x"], "clip.png")]));
    expect(blocked.add).not.toHaveBeenCalled();
    expect(right.add).not.toHaveBeenCalled();
  });

  it("clears the main drop overlay when dragging into Side Chat and dropping with stopPropagation", () => {
    uninstall();
    document.body.innerHTML = `
      <section data-split-pane-id="main">
        <main data-conversation-content><div id="main-body"></div><div id="main-card"></div></main>
      </section>
      <aside data-sidebar-right-panel="push">
        <div data-side-chat-viewer="sidechat">
          <div id="side-transcript"></div>
          <div id="side-composer" data-side-chat-composer="reply"></div>
        </div>
      </aside>`;
    const main = mount(document.getElementById("main-card")!);
    const mainBody = document.getElementById("main-body")!;
    const sideTranscript = document.getElementById("side-transcript")!;
    const sideComposer = document.getElementById("side-composer")!;
    const sideDrops: File[][] = [];

    // Mirror SideChatComposer's isolated file-drop handlers (preventDefault + stopPropagation).
    sideComposer.addEventListener("dragenter", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    sideComposer.addEventListener("dragover", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    sideComposer.addEventListener("drop", (event) => {
      event.preventDefault();
      event.stopPropagation();
      sideDrops.push(Array.from((event as DragEvent).dataTransfer!.files));
    });

    const file = new File(["png"], "shot.png", { type: "image/png" });

    // Entering the main conversation opens the main overlay.
    mainBody.dispatchEvent(dragEvent("dragenter", ["Files"]));
    mainBody.dispatchEvent(dragEvent("dragover", ["Files"]));
    expect(main.state.active).toBe(true);

    // Moving into the Side Chat viewer clears the main overlay and safely refuses non-composer drops.
    sideTranscript.dispatchEvent(dragEvent("dragenter", ["Files"]));
    expect(main.state.active).toBe(false);
    const transcriptOver = dragEvent("dragover", ["Files"]);
    sideTranscript.dispatchEvent(transcriptOver);
    expect(transcriptOver.defaultPrevented).toBe(true);
    expect((transcriptOver as DragEvent).dataTransfer!.dropEffect).toBe("none");
    const transcriptDrop = dragEvent("drop", ["Files"], [file]);
    sideTranscript.dispatchEvent(transcriptDrop);
    expect(transcriptDrop.defaultPrevented).toBe(true);
    expect(main.add).not.toHaveBeenCalled();

    // Moving directly from main chat onto SideChatComposer clears the main overlay even when
    // SideChatComposer stops dragenter/dragover/drop propagation.
    mainBody.dispatchEvent(dragEvent("dragenter", ["Files"]));
    expect(main.state.active).toBe(true);
    sideComposer.dispatchEvent(dragEvent("dragenter", ["Files"]));
    expect(main.state.active).toBe(false);
    sideComposer.dispatchEvent(dragEvent("dragover", ["Files"]));
    expect(main.state.active).toBe(false);
    sideComposer.dispatchEvent(dragEvent("drop", ["Files"], [file]));
    expect(main.state.active).toBe(false);
    expect(main.depth.current).toBe(0);
    expect(main.add).not.toHaveBeenCalled();
    expect(sideDrops).toEqual([[file]]);

    // Subsequent drops on the main conversation still work normally.
    mainBody.dispatchEvent(dragEvent("dragenter", ["Files"]));
    expect(main.state.active).toBe(true);
    mainBody.dispatchEvent(dragEvent("drop", ["Files"], [file]));
    expect(main.state.active).toBe(false);
    expect(main.add).toHaveBeenCalledWith([file], new Map());
  });

  it("resets an active drop overlay when a local drop handler stops drop propagation", () => {
    uninstall();
    document.body.innerHTML = `
      <section data-split-pane-id="main">
        <main data-conversation-content><div id="main-body"></div><div id="main-card"></div></main>
      </section>
      <div id="custom-drop-zone"></div>`;
    const main = mount(document.getElementById("main-card")!);
    const mainBody = document.getElementById("main-body")!;
    const customZone = document.getElementById("custom-drop-zone")!;

    customZone.addEventListener("drop", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });

    mainBody.dispatchEvent(dragEvent("dragenter", ["Files"]));
    expect(main.state.active).toBe(true);
    customZone.dispatchEvent(dragEvent("drop", ["Files"], [new File(["x"], "clip.png")]));
    expect(main.state.active).toBe(false);
    expect(main.depth.current).toBe(0);
    expect(main.add).not.toHaveBeenCalled();
  });
});
