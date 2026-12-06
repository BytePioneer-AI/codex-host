// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { installDocumentDropEvents } from "../src/client/drop-events.ts";

type AddFiles = (
  files: readonly File[],
  directories?: ReadonlyMap<File, FileSystemDirectoryEntry | undefined>,
) => void;

/** What WebKit reported for a sidebar row drag after an earlier image drag in the same view. */
const STALE_IMAGE_TYPES = ["Files", "text/uri-list", "text/html"];

function dragEvent(type: string, types: readonly string[] = [], files: File[] = []): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", {
    value: {
      types,
      files,
      items: files.map(() => ({ kind: "file" })),
      dropEffect: "none",
    },
  });
  return event;
}

describe("installDocumentDropEvents", () => {
  let uninstall: () => void;
  let active: boolean[];
  let onAddFiles: Mock<AddFiles>;

  beforeEach(() => {
    active = [];
    onAddFiles = vi.fn<AddFiles>();
    uninstall = installDocumentDropEvents(true, onAddFiles, { current: 0 }, (value) => {
      active.push(value);
    });
  });

  afterEach(() => {
    uninstall();
    document.body.innerHTML = "";
  });

  function sidebarRow(): HTMLElement {
    const row = document.createElement("div");
    row.setAttribute("draggable", "true");
    row.textContent = "接力棒";
    document.body.append(row);
    return row;
  }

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
