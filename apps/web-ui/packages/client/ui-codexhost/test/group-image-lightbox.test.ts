// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GroupImageLightbox,
  type GroupPreviewImageState,
} from "../src/client/groups/GroupLinkMenu.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("GroupImageLightbox modal focus management", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
  });

  const renderLightbox = (image: GroupPreviewImageState | null, onClose: () => void): void => {
    act(() => {
      root.render(
        createElement(GroupImageLightbox, {
          image,
          closeLabel: "Close preview",
          onClose,
        }),
      );
    });
  };

  it("moves initial focus into the dialog, traps Tab, closes on Escape, and restores trigger focus", () => {
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "Inline preview";
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const onClose = vi.fn();
    renderLightbox({ url: "https://example.test/diagram.png", name: "diagram.png" }, onClose);

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
    const closeButton = dialog?.querySelector<HTMLButtonElement>(
      'button[aria-label="Close preview"]',
    );
    expect(dialog).not.toBeNull();
    expect(closeButton).not.toBeNull();
    expect(document.activeElement).toBe(closeButton);

    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    document.dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeButton);

    const shiftTabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(shiftTabEvent);
    expect(shiftTabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeButton);

    const escEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(escEvent);
    expect(escEvent.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    renderLightbox(null, onClose);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    trigger.remove();
  });

  it("closes once on backdrop or close-button click and ignores clicks on the image", () => {
    const onClose = vi.fn();
    renderLightbox({ url: "https://example.test/shot.png", name: "shot.png" }, onClose);

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
    const closeButton = dialog?.querySelector<HTMLButtonElement>(
      'button[aria-label="Close preview"]',
    );
    const img = dialog?.querySelector<HTMLImageElement>("img");
    expect(dialog).not.toBeNull();
    expect(closeButton).not.toBeNull();
    expect(img).not.toBeNull();

    act(() => {
      img!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(0);

    act(() => {
      closeButton!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => {
      dialog!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("restores focus to an explicit returnFocusTarget when opened from an unmounting context menu", () => {
    const linkTrigger = document.createElement("button");
    linkTrigger.type = "button";
    linkTrigger.textContent = "docs/diagram.png";
    document.body.appendChild(linkTrigger);

    // Simulate clicking a portaled menu item that still holds focus when lightbox mounts
    // and is detached before lightbox closes (matching real Menu -> Lightbox transition).
    const transientMenuItem = document.createElement("button");
    transientMenuItem.type = "button";
    transientMenuItem.textContent = "Preview image";
    document.body.appendChild(transientMenuItem);
    transientMenuItem.focus();

    const onClose = vi.fn();
    renderLightbox(
      {
        url: "https://example.test/diagram.png",
        name: "diagram.png",
        returnFocusTarget: linkTrigger,
      },
      onClose,
    );
    transientMenuItem.remove();

    const closeButton = document.querySelector<HTMLButtonElement>(
      '[role="dialog"][aria-modal="true"] button[aria-label="Close preview"]',
    );
    expect(closeButton).not.toBeNull();
    expect(document.activeElement).toBe(closeButton);

    renderLightbox(null, onClose);
    expect(document.activeElement).toBe(linkTrigger);

    linkTrigger.remove();
  });
});
