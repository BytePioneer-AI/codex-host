/**
 * Native `<select>` popup proxy for streamed sidebar browser tabs.
 *
 * Headless Chromium renders native `<select>` dropdowns in an external popup widget that is not
 * composited into CDP screencast frames. When a viewer clicks an eligible popup-style `<select>`,
 * this module extracts its geometry and options across open Shadow DOM and same-origin iframes,
 * holds an `ElementHandle` for the active popup, and commits chosen indices back with standard
 * `input` and `change` events.
 */

import type { ElementHandle, Page } from "playwright-core";
import {
  SIDEBAR_BROWSER_MAX_SELECT_INDEX,
  SIDEBAR_BROWSER_MAX_SELECT_LABEL_LENGTH,
  SIDEBAR_BROWSER_MAX_SELECT_OPTIONS,
  type SidebarBrowserSelectOption,
  type SidebarBrowserSelectPopup,
  type SidebarBrowserSelectRect,
} from "@codexhost/shared-contracts/sidebar-browser";
import type { SidebarBrowserInput } from "./sidebar-browser-input-batcher.ts";

const MAX_FRAME_DEPTH = 12;
const CLICK_RECT_TOLERANCE_PX = 4;

interface SelectOptionIdentity {
  readonly value: string;
  readonly label: string;
}

interface ActiveSelectPopup {
  readonly id: number;
  readonly page: Page;
  readonly handle: ElementHandle<HTMLSelectElement>;
  readonly popup: SidebarBrowserSelectPopup;
  readonly identities: ReadonlyMap<number, SelectOptionIdentity>;
}

interface ExtractedSelectPayload {
  readonly rect: SidebarBrowserSelectRect;
  readonly selectedIndex: number;
  readonly options: readonly SidebarBrowserSelectOption[];
  readonly identities: readonly (readonly [number, SelectOptionIdentity])[];
}

export interface SidebarBrowserInputViewer {
  readonly heldKeys: Set<string>;
  readonly heldButtons: Set<"left" | "middle" | "right">;
}

/** Manages the active native `<select>` popup handle and click inspection for one browser tab. */
export class SidebarBrowserSelectPopupManager {
  private active: ActiveSelectPopup | undefined;
  private nextId = 0;
  private generation = 0;
  private pendingDown = new WeakMap<object, { readonly x: number; readonly y: number }>();

  constructor(private readonly broadcast: (popup: SidebarBrowserSelectPopup | null) => void) {}

  get current(): SidebarBrowserSelectPopup | undefined {
    return this.active?.popup;
  }

  recordMouseDown(viewer: object, x: number, y: number, button: "left" | "middle" | "right"): void {
    this.clear();
    if (button === "left") {
      this.pendingDown.set(viewer, { x, y });
    } else {
      this.pendingDown.delete(viewer);
    }
  }

  clearViewer(viewer: object): void {
    this.pendingDown.delete(viewer);
  }

  async inspectAfterMouseUp(
    viewer: object,
    page: Page,
    x: number,
    y: number,
    button: "left" | "middle" | "right",
  ): Promise<SidebarBrowserSelectPopup | undefined> {
    const down = this.pendingDown.get(viewer);
    this.pendingDown.delete(viewer);
    if (button !== "left" || down === undefined) return undefined;

    const mainFrame = typeof page.mainFrame === "function" ? page.mainFrame() : undefined;
    if (mainFrame === undefined || typeof mainFrame.evaluateHandle !== "function") return undefined;

    const generation = ++this.generation;
    let wrapper: Awaited<ReturnType<typeof mainFrame.evaluateHandle>> | undefined;
    let elementHandle: ElementHandle<HTMLSelectElement> | undefined;
    try {
      wrapper = await mainFrame.evaluateHandle(
        ({
          x: clickX,
          y: clickY,
          downX,
          downY,
          maxDepth,
          tolerance,
          maxOptions,
          maxIndex,
          maxLabelLength,
        }) => {
          let currentDoc: Document = document;
          let curX = clickX;
          let curY = clickY;
          let offX = 0;
          let offY = 0;
          let scX = 1;
          let scY = 1;

          for (let depth = 0; depth < maxDepth; depth += 1) {
            let hit: Element | null = currentDoc.elementFromPoint(curX, curY);
            while (hit?.shadowRoot != null) {
              const inner: Element | null = hit.shadowRoot.elementFromPoint(curX, curY);
              if (inner === null || inner === hit) break;
              hit = inner;
            }
            if (hit === null) return null;

            const tag = hit.tagName.toUpperCase();
            if (tag === "IFRAME" || tag === "FRAME") {
              const frameEl = hit as HTMLIFrameElement;
              const rect = frameEl.getBoundingClientRect();
              const sx = frameEl.offsetWidth > 0 ? rect.width / frameEl.offsetWidth : 1;
              const sy = frameEl.offsetHeight > 0 ? rect.height / frameEl.offsetHeight : 1;
              const contentLeft = rect.left + frameEl.clientLeft * sx;
              const contentTop = rect.top + frameEl.clientTop * sy;
              const contentWidth = frameEl.clientWidth * sx;
              const contentHeight = frameEl.clientHeight * sy;
              if (
                contentWidth <= 0 ||
                contentHeight <= 0 ||
                curX < contentLeft ||
                curX > contentLeft + contentWidth ||
                curY < contentTop ||
                curY > contentTop + contentHeight
              ) {
                return null;
              }
              let childDoc: Document | null = null;
              let childWin: Window | null = null;
              try {
                childDoc = frameEl.contentDocument;
                childWin = frameEl.contentWindow;
              } catch {
                return null;
              }
              if (childDoc === null || childWin === null) return null;
              const innerW = childWin.innerWidth || contentWidth || 1;
              const innerH = childWin.innerHeight || contentHeight || 1;
              const frameScaleX = contentWidth / innerW;
              const frameScaleY = contentHeight / innerH;
              offX += contentLeft * scX;
              offY += contentTop * scY;
              scX *= frameScaleX;
              scY *= frameScaleY;
              curX = (curX - contentLeft) / frameScaleX;
              curY = (curY - contentTop) / frameScaleY;
              currentDoc = childDoc;
              continue;
            }

            const selectEl =
              tag === "SELECT"
                ? (hit as HTMLSelectElement)
                : tag === "OPTION" || tag === "OPTGROUP"
                  ? (hit.closest("select") as HTMLSelectElement | null)
                  : null;
            if (selectEl === null) return null;
            if (selectEl.matches(":disabled") || selectEl.multiple || selectEl.size > 1) {
              return null;
            }
            const view = currentDoc.defaultView ?? window;
            const style = view.getComputedStyle(selectEl);
            if (style.visibility !== "visible" || style.display === "none") return null;

            const rawRect = selectEl.getBoundingClientRect();
            if (rawRect.width <= 0 || rawRect.height <= 0) return null;
            const rect = {
              x: offX + rawRect.left * scX,
              y: offY + rawRect.top * scY,
              width: rawRect.width * scX,
              height: rawRect.height * scY,
            };
            if (
              downX < rect.x - tolerance ||
              downX > rect.x + rect.width + tolerance ||
              downY < rect.y - tolerance ||
              downY > rect.y + rect.height + tolerance
            ) {
              return null;
            }

            const options: SidebarBrowserSelectOption[] = [];
            const identities: Array<readonly [number, SelectOptionIdentity]> = [];
            for (const opt of Array.from(selectEl.options)) {
              if (options.length >= maxOptions || opt.index > maxIndex) break;
              if (opt.hidden) continue;
              if (view.getComputedStyle(opt).display === "none") continue;
              const parent = opt.parentElement;
              const groupEl =
                parent !== null && parent.tagName.toUpperCase() === "OPTGROUP"
                  ? (parent as HTMLOptGroupElement)
                  : null;
              if (
                groupEl !== null &&
                (groupEl.hidden || view.getComputedStyle(groupEl).display === "none")
              ) {
                continue;
              }
              const rawGroup =
                groupEl === null ? undefined : (groupEl.label || "").replace(/\s+/gu, " ").trim();
              const group =
                rawGroup === undefined
                  ? undefined
                  : rawGroup.length > maxLabelLength
                    ? rawGroup.slice(0, maxLabelLength)
                    : rawGroup;
              const rawLabel = (opt.label || opt.textContent || "").replace(/\s+/gu, " ").trim();
              const label =
                rawLabel.length > maxLabelLength ? rawLabel.slice(0, maxLabelLength) : rawLabel;
              const disabled = Boolean(
                opt.disabled || groupEl?.disabled || opt.matches(":disabled"),
              );
              identities.push([opt.index, { value: opt.value, label: rawLabel }]);
              options.push({
                index: opt.index,
                label,
                disabled,
                ...(group === undefined ? {} : { group }),
              });
            }
            if (options.length === 0) return null;
            const rawSelectedIndex = selectEl.selectedIndex;
            const selectedIndex =
              rawSelectedIndex >= -1 && rawSelectedIndex <= maxIndex ? rawSelectedIndex : -1;

            return {
              element: selectEl,
              payload: {
                rect,
                selectedIndex,
                options,
                identities,
              },
            };
          }
          return null;
        },
        {
          x,
          y,
          downX: down.x,
          downY: down.y,
          maxDepth: MAX_FRAME_DEPTH,
          tolerance: CLICK_RECT_TOLERANCE_PX,
          maxOptions: SIDEBAR_BROWSER_MAX_SELECT_OPTIONS,
          maxIndex: SIDEBAR_BROWSER_MAX_SELECT_INDEX,
          maxLabelLength: SIDEBAR_BROWSER_MAX_SELECT_LABEL_LENGTH,
        },
      );

      const elementProp = await wrapper.getProperty("element").catch(() => undefined);
      const payloadProp = await wrapper.getProperty("payload").catch(() => undefined);
      const element = elementProp?.asElement() as
        ElementHandle<HTMLSelectElement> | null | undefined;
      if (element === null || element === undefined || payloadProp === undefined) {
        await elementProp?.dispose().catch(() => undefined);
        await payloadProp?.dispose().catch(() => undefined);
        return undefined;
      }
      elementHandle = element;
      const payload = (await payloadProp.jsonValue()) as ExtractedSelectPayload;
      await payloadProp.dispose().catch(() => undefined);

      if (this.generation !== generation || page.isClosed()) {
        await elementHandle.dispose().catch(() => undefined);
        return undefined;
      }

      this.disposeActiveHandle();
      const id = ++this.nextId;
      const popup: SidebarBrowserSelectPopup = {
        id,
        rect: payload.rect,
        selectedIndex: payload.selectedIndex,
        options: payload.options,
      };
      this.active = {
        id,
        page,
        handle: elementHandle,
        popup,
        identities: new Map(payload.identities),
      };
      elementHandle = undefined;
      this.broadcast(popup);
      return popup;
    } catch {
      await elementHandle?.dispose().catch(() => undefined);
      return undefined;
    } finally {
      await wrapper?.dispose().catch(() => undefined);
    }
  }

  async selectOption(page: Page, id: number, index: number): Promise<boolean> {
    const active = this.active;
    if (active === undefined || active.id !== id || active.page !== page) return false;
    this.active = undefined;
    this.generation += 1;
    this.broadcast(null);
    const expected = active.identities.get(index);
    if (expected === undefined) {
      await active.handle.dispose().catch(() => undefined);
      return false;
    }
    try {
      return await active.handle.evaluate(
        (select, { optionIndex, expectedValue, expectedLabel }) => {
          if (!select.isConnected || select.matches(":disabled")) return false;
          const option = select.options[optionIndex];
          if (option === undefined || option.disabled || option.matches(":disabled")) return false;
          const currentLabel = (option.label || option.textContent || "")
            .replace(/\s+/gu, " ")
            .trim();
          if (option.value !== expectedValue || currentLabel !== expectedLabel) return false;
          const changed = select.selectedIndex !== optionIndex;
          select.selectedIndex = optionIndex;
          option.selected = true;
          if (changed) {
            const win = select.ownerDocument.defaultView ?? window;
            select.dispatchEvent(new win.Event("input", { bubbles: true, composed: true }));
            select.dispatchEvent(new win.Event("change", { bubbles: true }));
          }
          return true;
        },
        { optionIndex: index, expectedValue: expected.value, expectedLabel: expected.label },
      );
    } catch {
      return false;
    } finally {
      await active.handle.dispose().catch(() => undefined);
    }
  }

  dismiss(id?: number): void {
    if (id !== undefined && this.active?.id !== id) return;
    this.clear();
  }

  clear(): void {
    this.generation += 1;
    this.pendingDown = new WeakMap();
    if (this.active === undefined) return;
    this.disposeActiveHandle();
    this.broadcast(null);
  }

  private disposeActiveHandle(): void {
    const previous = this.active;
    this.active = undefined;
    if (previous !== undefined) {
      void previous.handle.dispose().catch(() => undefined);
    }
  }
}

/** Execute one coalesced viewer input event against the page and synchronize `<select>` popups. */
export async function applySidebarBrowserInput(
  page: Page,
  viewer: SidebarBrowserInputViewer,
  message: SidebarBrowserInput,
  selectPopups: SidebarBrowserSelectPopupManager,
  lastMousePosition?: { readonly x: number; readonly y: number },
  { suppressSelectPopup = false }: { readonly suppressSelectPopup?: boolean } = {},
): Promise<{ readonly x: number; readonly y: number } | undefined> {
  switch (message.type) {
    case "mouse": {
      await page.mouse.move(message.x, message.y);
      const nextPos = { x: message.x, y: message.y };
      if (message.action === "move") return nextPos;
      const button = message.button === "none" ? "left" : message.button;
      const options = { button, clickCount: Math.max(1, message.clickCount) };
      if (message.action === "down") {
        if (!suppressSelectPopup)
          selectPopups.recordMouseDown(viewer, message.x, message.y, button);
        await page.mouse.down(options);
        viewer.heldButtons.add(button);
        return nextPos;
      }
      await page.mouse.up(options);
      viewer.heldButtons.delete(button);
      if (suppressSelectPopup) selectPopups.clearViewer(viewer);
      else await selectPopups.inspectAfterMouseUp(viewer, page, message.x, message.y, button);
      return nextPos;
    }
    case "wheel": {
      selectPopups.clear();
      let nextPos = lastMousePosition;
      if (lastMousePosition?.x !== message.x || lastMousePosition?.y !== message.y) {
        await page.mouse.move(message.x, message.y);
        nextPos = { x: message.x, y: message.y };
      }
      await page.mouse.wheel(message.deltaX, message.deltaY);
      return nextPos;
    }
    case "key":
      if (message.action === "down") selectPopups.clear();
      await (message.action === "down"
        ? page.keyboard.down(message.key)
        : page.keyboard.up(message.key));
      if (message.action === "down") viewer.heldKeys.add(message.key);
      else viewer.heldKeys.delete(message.key);
      return lastMousePosition;
    case "text":
      selectPopups.clear();
      await page.keyboard.insertText(message.text);
      return lastMousePosition;
    case "select-option":
      await selectPopups.selectOption(page, message.id, message.index);
      return lastMousePosition;
  }
}
