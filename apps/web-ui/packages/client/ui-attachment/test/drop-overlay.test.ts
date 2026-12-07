// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComposerAttachmentsProps } from "@deepseek-ai/dsh-client-ui-conversation/client";
import { ComposerAttachments } from "../src/client/ComposerAttachments.tsx";
import css from "../src/DropOverlay.module.css";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function fileDragEnter(target: Element): void {
  const event = new Event("dragenter", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", {
    value: { types: ["Files"], files: [new File(["payload"], "payload.txt")], items: [] },
  });
  target.dispatchEvent(event);
}

function props(): ComposerAttachmentsProps {
  return {
    attachments: [],
    canAcceptDrop: true,
    onAddFiles: vi.fn(),
    onRemoveAttachment: vi.fn(),
    uploads: {},
    onRetryFile: vi.fn(),
    t: vi.fn((key: string) => key) as ComposerAttachmentsProps["t"],
  } as ComposerAttachmentsProps;
}

function mountHost(attributes: Record<string, string> = {}) {
  const host = document.createElement("div");
  for (const [name, value] of Object.entries(attributes)) host.setAttribute(name, value);
  document.body.append(host);
  const root = createRoot(host);
  act(() => {
    root.render(createElement(ComposerAttachments, props()));
  });
  return { host, root };
}

function overlay(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="status"]');
}

describe("ComposerAttachments drop overlay placement", () => {
  let mounted: { host: HTMLElement; root: Root }[] = [];

  afterEach(() => {
    for (const { root, host } of mounted) {
      act(() => root.unmount());
      host.remove();
    }
    mounted = [];
    document.body.innerHTML = "";
  });

  it("keeps the single-pane overlay on document.body", () => {
    const single = mountHost();
    mounted.push(single);

    act(() => fileDragEnter(single.host));

    expect(overlay()?.parentElement).toBe(document.body);
    expect(overlay()?.classList.contains(css.local)).toBe(false);
  });

  it("moves the overlay between the split panes as the drag crosses them", () => {
    const left = mountHost({ "data-split-pane": "true", "data-split-pane-id": "left" });
    const right = mountHost({ "data-split-pane": "true", "data-split-pane-id": "right" });
    mounted.push(left, right);

    act(() => fileDragEnter(left.host));
    expect(overlay()?.parentElement).toBe(left.host);
    expect(overlay()?.classList.contains(css.local)).toBe(true);

    act(() => fileDragEnter(right.host));
    expect(overlay()?.parentElement).toBe(right.host);
    expect(left.host.querySelector('[role="status"]')).toBeNull();
    expect(document.querySelectorAll('[role="status"]')).toHaveLength(1);
  });

  it("places embedded-session overlays inside the embedded container", () => {
    const embedded = mountHost({ "data-conversation-variant": "embedded" });
    mounted.push(embedded);
    const pane = document.createElement("div");
    pane.setAttribute("data-split-pane", "true");
    pane.setAttribute("data-split-pane-id", "outer");
    document.body.append(pane);
    pane.append(embedded.host);

    act(() => fileDragEnter(embedded.host));

    expect(overlay()?.parentElement).toBe(embedded.host);
  });

  it("resolves the container again when a mounted composer switches between single and split layout", () => {
    const single = mountHost({ "data-split-pane-id": "reused" });
    mounted.push(single);
    act(() => fileDragEnter(single.host));
    expect(overlay()?.parentElement).toBe(document.body);

    act(() => window.dispatchEvent(new Event("blur")));
    single.host.setAttribute("data-split-pane", "true");
    act(() => fileDragEnter(single.host));
    expect(overlay()?.parentElement).toBe(single.host);

    act(() => window.dispatchEvent(new Event("blur")));
    single.host.removeAttribute("data-split-pane");
    act(() => fileDragEnter(single.host));
    expect(overlay()?.parentElement).toBe(document.body);
  });
});
