/**
 * Native `<input type="checkbox|radio">` visibility/occlusion probing and tolerant check/click
 * helpers for collaborative sidebar browser actions.
 */

import type { Locator, Page } from "playwright-core";
import type { SidebarBrowserTargetRect } from "@codexhost/shared-contracts/sidebar-browser";

const CHECKABLE_PROBE_MS = 500;
const CHECK_FORCE_FALLBACK_TIMEOUT_MS = 3_000;

export interface CheckableProbe {
  readonly isNativeCheckable: boolean;
  readonly isHiddenCheckable: boolean;
  readonly isOccluded?: boolean;
  readonly inputType?: string;
  readonly checked?: boolean;
  readonly labelTarget?: { kind: "for-id"; id: string } | { kind: "ancestor" };
  readonly labelBox?: { x: number; y: number; width: number; height: number };
  readonly elementBox?: { x: number; y: number; width: number; height: number };
}

export async function probeCheckable(
  locator: Locator,
  timeoutMs: number,
): Promise<CheckableProbe | undefined> {
  try {
    return await locator.evaluate(
      (element) => {
        if (!(element instanceof HTMLInputElement)) {
          return { isNativeCheckable: false, isHiddenCheckable: false };
        }
        const type = element.type.toLowerCase();
        if (type !== "checkbox" && type !== "radio") {
          return { isNativeCheckable: false, isHiddenCheckable: false };
        }
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        const elementBox =
          rect.width > 0 && rect.height > 0
            ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
            : undefined;
        const opacity = Number.parseFloat(style.opacity);
        const appearance = style.appearance || style.webkitAppearance || "";
        let isOccluded = false;
        if (rect.width > 1 && rect.height > 1) {
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          if (cx >= 0 && cy >= 0 && cx <= window.innerWidth && cy <= window.innerHeight) {
            const hit = document.elementFromPoint(cx, cy);
            if (hit !== null && hit !== element && !element.contains(hit)) {
              isOccluded = true;
            }
          }
        }
        const isHidden =
          style.display === "none" ||
          style.visibility === "hidden" ||
          (Number.isFinite(opacity) && opacity < 0.05) ||
          rect.width <= 1 ||
          rect.height <= 1 ||
          style.clipPath === "inset(50%)" ||
          style.clip === "rect(0px, 0px, 0px, 0px)" ||
          style.pointerEvents === "none" ||
          (appearance === "none" && (rect.width <= 2 || rect.height <= 2 || isOccluded));

        let labelTarget: CheckableProbe["labelTarget"];
        let labelBox: CheckableProbe["labelBox"];
        if (element.id) {
          const explicit = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
          if (explicit instanceof HTMLElement) {
            const st = getComputedStyle(explicit);
            const r = explicit.getBoundingClientRect();
            if (
              st.display !== "none" &&
              st.visibility !== "hidden" &&
              r.width > 1 &&
              r.height > 1
            ) {
              labelTarget = { kind: "for-id" as const, id: element.id };
              labelBox = { x: r.x, y: r.y, width: r.width, height: r.height };
            }
          }
        }
        if (labelTarget === undefined) {
          const ancestor = element.closest("label");
          if (ancestor instanceof HTMLElement) {
            const st = getComputedStyle(ancestor);
            const r = ancestor.getBoundingClientRect();
            if (
              st.display !== "none" &&
              st.visibility !== "hidden" &&
              r.width > 1 &&
              r.height > 1
            ) {
              labelTarget = { kind: "ancestor" as const };
              labelBox = { x: r.x, y: r.y, width: r.width, height: r.height };
            }
          }
        }

        return {
          isNativeCheckable: true,
          isHiddenCheckable: isHidden,
          isOccluded,
          inputType: type,
          checked: element.checked,
          ...(labelTarget === undefined ? {} : { labelTarget }),
          ...(labelBox === undefined ? {} : { labelBox }),
          ...(elementBox === undefined ? {} : { elementBox }),
        };
      },
      undefined,
      { timeout: Math.min(CHECKABLE_PROBE_MS, timeoutMs) },
    );
  } catch {
    return undefined;
  }
}

function toXPathStringLiteral(value: string): string {
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  const parts = value.split("'").map((part) => `'${part}'`);
  return `concat(${parts.join(`, "'", `)})`;
}

function resolveLabelLocator(
  inputLocator: Locator,
  labelTarget: NonNullable<CheckableProbe["labelTarget"]>,
): Locator {
  return labelTarget.kind === "for-id"
    ? inputLocator
        .locator(`xpath=ancestor::*[last()]//label[@for=${toXPathStringLiteral(labelTarget.id)}]`)
        .first()
    : inputLocator.locator("xpath=ancestor::label[1]");
}

async function readNativeChecked(
  locator: Locator,
  timeoutMs: number,
): Promise<boolean | undefined> {
  try {
    return await locator.evaluate(
      (el) => (el instanceof HTMLInputElement ? el.checked : undefined),
      undefined,
      { timeout: Math.min(CHECKABLE_PROBE_MS, timeoutMs) },
    );
  } catch {
    return undefined;
  }
}

async function setCheckedWithForceFallback(params: {
  readonly locator: Locator;
  readonly desired: boolean;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly assertActive: () => void;
}): Promise<void> {
  const { locator, desired, timeoutMs, signal } = params;
  try {
    await locator.setChecked(desired, { force: true, timeout: timeoutMs, signal });
    return;
  } catch (error) {
    params.assertActive();
    if (signal.aborted) throw error;
    const toggled = await locator
      .evaluate(
        (el, target) => {
          if (!(el instanceof HTMLInputElement)) return false;
          const type = el.type.toLowerCase();
          if (type !== "checkbox" && type !== "radio") return false;
          if (el.disabled) return false;
          if (el.checked !== target) {
            el.click();
          }
          return el.checked === target;
        },
        desired,
        { timeout: Math.min(CHECKABLE_PROBE_MS, timeoutMs) },
      )
      .catch(() => false);
    if (!toggled) throw error;
  }
}

export async function executeTolerantCheck(params: {
  readonly page: Page;
  readonly locator: Locator;
  readonly desired: boolean;
  readonly force: boolean | undefined;
  readonly label: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly toTargetRect: (box: {
    x: number;
    y: number;
    width: number;
    height: number;
  }) => SidebarBrowserTargetRect;
  readonly reportAction: (label: string, targetRect?: SidebarBrowserTargetRect) => void;
  readonly assertActive: () => void;
}): Promise<void> {
  const { locator, desired, force, label, timeoutMs, signal } = params;
  const checkActive = () => {
    params.assertActive();
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Action aborted");
    }
  };
  const probe = await probeCheckable(locator, timeoutMs);
  checkActive();

  if (force === true) {
    const box = probe?.labelBox ?? probe?.elementBox;
    params.reportAction(label, box ? params.toTargetRect(box) : undefined);
    checkActive();
    await setCheckedWithForceFallback({
      locator,
      desired,
      timeoutMs,
      signal,
      assertActive: checkActive,
    });
    return;
  }

  if (probe?.isNativeCheckable && (probe.isHiddenCheckable || probe.isOccluded)) {
    const preferredBox = probe.labelBox ?? probe.elementBox;
    if (probe.checked === desired) {
      params.reportAction(label, preferredBox ? params.toTargetRect(preferredBox) : undefined);
      return;
    }
    if (force === false) {
      params.reportAction(label, preferredBox ? params.toTargetRect(preferredBox) : undefined);
      checkActive();
      await locator.setChecked(desired, { force: false, timeout: timeoutMs, signal });
      return;
    }
    if (probe.labelTarget !== undefined) {
      params.reportAction(label, probe.labelBox ? params.toTargetRect(probe.labelBox) : undefined);
      checkActive();
      const labelLocator = resolveLabelLocator(locator, probe.labelTarget);
      try {
        await labelLocator.click({
          timeout: Math.min(timeoutMs, CHECK_FORCE_FALLBACK_TIMEOUT_MS),
          signal,
        });
        checkActive();
        const after = await readNativeChecked(locator, timeoutMs);
        if (after === desired) return;
      } catch (error) {
        checkActive();
        if (signal.aborted) throw error;
      }
      checkActive();
      await setCheckedWithForceFallback({
        locator,
        desired,
        timeoutMs,
        signal,
        assertActive: checkActive,
      });
      return;
    }
    params.reportAction(
      label,
      probe.elementBox ? params.toTargetRect(probe.elementBox) : undefined,
    );
    checkActive();
    await setCheckedWithForceFallback({
      locator,
      desired,
      timeoutMs,
      signal,
      assertActive: checkActive,
    });
    return;
  }

  const box =
    probe?.elementBox ??
    (await locator.boundingBox({ timeout: 400 }).catch(() => null)) ??
    undefined;
  checkActive();
  params.reportAction(label, box ? params.toTargetRect(box) : undefined);
  checkActive();

  try {
    await locator.setChecked(desired, {
      ...(force === undefined ? {} : { force }),
      timeout: timeoutMs,
      signal,
    });
  } catch (error) {
    checkActive();
    if (signal.aborted || force === false || !probe?.isNativeCheckable) {
      throw error;
    }
    await setCheckedWithForceFallback({
      locator,
      desired,
      timeoutMs: Math.min(timeoutMs, CHECK_FORCE_FALLBACK_TIMEOUT_MS),
      signal,
      assertActive: checkActive,
    });
  }
}

export async function tryHandleHiddenCheckableClick(params: {
  readonly page: Page;
  readonly locator: Locator;
  readonly force: boolean | undefined;
  readonly label: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly toTargetRect: (box: {
    x: number;
    y: number;
    width: number;
    height: number;
  }) => SidebarBrowserTargetRect;
  readonly reportAction: (label: string, targetRect?: SidebarBrowserTargetRect) => void;
  readonly assertActive: () => void;
  readonly createActionError: (message: string) => Error;
}): Promise<boolean> {
  const { locator, force, label, timeoutMs, signal } = params;
  const checkActive = () => {
    params.assertActive();
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Action aborted");
    }
  };
  const probe = await probeCheckable(locator, timeoutMs);
  checkActive();
  if (!probe?.isHiddenCheckable) return false;

  if (probe.labelTarget !== undefined) {
    params.reportAction(label, probe.labelBox ? params.toTargetRect(probe.labelBox) : undefined);
    checkActive();
    const labelLocator = resolveLabelLocator(locator, probe.labelTarget);
    await labelLocator.click({ timeout: timeoutMs, signal });
    return true;
  }
  if (force === true) {
    params.reportAction(
      label,
      probe.elementBox ? params.toTargetRect(probe.elementBox) : undefined,
    );
    checkActive();
    await locator.click({ force: true, timeout: timeoutMs, signal });
    return true;
  }
  throw params.createActionError(
    `Hidden native <input type="${probe.inputType}"> has no visible <label>; click its visible wrapper control or pass force: true.`,
  );
}
