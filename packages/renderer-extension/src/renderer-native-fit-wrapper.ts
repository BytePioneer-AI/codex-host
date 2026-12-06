import {
  FIT_WRAPPER_MODE_ATTRIBUTE,
  FIT_WRAPPER_SIZER_ATTRIBUTE,
} from "./renderer-trigger-chip-style.js";

/**
 * Detects and manages Codex Desktop's fit-control wrapper around native
 * composer buttons (Permissions Mode and Model Picker).
 *
 * When Desktop's adaptive composer footer enables fit controls, each native
 * button is wrapped in:
 *   <span (position: relative; flex)>                  <- wrapper
 *     <span (container-type: inline-size; grow)>       <- slot
 *       <span (position: absolute; inset: 0; flex)>    <- overlay
 *         [optional leading accessory, e.g. context ring]
 *         <button ... />
 *       </span>
 *     </span>
 *     <span aria-hidden="true" (visibility: hidden)>   <- sizer (native label)
 *       ...
 *     </span>
 *   </span>
 *
 * Injecting codexhost controls into `overlay` confines them to the width
 * budgeted for a single native button, and hiding only the inner `<button>`
 * leaves `wrapper` + `sizer` claiming flex space as a blank spacer.
 *
 * Overrides use codexhost-owned data attributes styled by
 * `ensureRendererTriggerChipStyle` (already mounted alongside composer chips)
 * rather than mutating Desktop's `hidden`, `aria-hidden`, or inline `style`:
 *   - stays outside the probe's `MutationObserver` attribute filter (no scan loop),
 *   - never overwrites Desktop's own later visibility or style updates, and
 *   - beats Tailwind `flex`/`grid` utility classes with `display: none !important`.
 *
 * Detection relies only on DOM structure and computed CSS (never generated
 * class hashes), so it degrades cleanly to `null` on older or non-fit layouts.
 */

const MAX_OVERLAY_WALK_DEPTH = 4;

export interface NativeFitControlWrapper {
  wrapper: HTMLElement;
  slot: HTMLElement;
  overlay: HTMLElement;
  sizer: HTMLElement;
}

export type NativeFitWrapperMode = "visible" | "hidden" | "spacer" | "collapsed-for-leading";

function readComputedStyle(element: Element): CSSStyleDeclaration | null {
  const view = element.ownerDocument?.defaultView;
  if (typeof view?.getComputedStyle !== "function") return null;
  try {
    return view.getComputedStyle(element);
  } catch {
    return null;
  }
}

function effectiveStyleValue(
  element: Element,
  property: "position" | "visibility" | "display",
): string {
  const computed = readComputedStyle(element)?.[property];
  if (computed) return computed;
  return (element as HTMLElement).style?.[property] ?? "";
}

function isSpan(element: Element | null | undefined): element is HTMLElement {
  return element !== null && element !== undefined && element.localName === "span";
}

function matchStructuralFitShell(
  overlay: HTMLElement,
  composer: Element,
): NativeFitControlWrapper | null {
  const slot = overlay.parentElement;
  const wrapper = slot?.parentElement;
  if (
    !isSpan(slot) ||
    !isSpan(wrapper) ||
    slot === composer ||
    wrapper === composer ||
    !wrapper.parentElement
  ) {
    return null;
  }
  if (typeof composer.contains === "function" && !composer.contains(wrapper)) return null;
  if (slot.children.length !== 1 || wrapper.children.length !== 2) return null;
  const sibling = wrapper.children[0] === slot ? wrapper.children[1] : wrapper.children[0];
  if (
    !isSpan(sibling) ||
    sibling === slot ||
    typeof sibling.getAttribute !== "function" ||
    sibling.getAttribute("aria-hidden") !== "true"
  ) {
    return null;
  }
  return { wrapper, slot, overlay, sizer: sibling };
}

export function findNativeFitControlWrapper(
  element: Element | null | undefined,
  composer: Element,
): NativeFitControlWrapper | null {
  if (!element) return null;
  // Run pure-DOM structural checks before any `getComputedStyle` calls so
  // non-fit layouts and temporarily incomplete shells avoid style flushes
  // while still rediscovering wrappers as soon as Desktop inserts a sizer.
  const intermediateNonSpans: Element[] = [];
  let candidate: Element | null = element.parentElement;
  for (
    let depth = 0;
    candidate && candidate !== composer && depth < MAX_OVERLAY_WALK_DEPTH;
    depth += 1
  ) {
    if (isSpan(candidate)) {
      const structural = matchStructuralFitShell(candidate, composer);
      if (
        structural &&
        intermediateNonSpans.every((node) => effectiveStyleValue(node, "display") === "contents") &&
        effectiveStyleValue(structural.overlay, "position") === "absolute" &&
        effectiveStyleValue(structural.wrapper, "position") === "relative" &&
        effectiveStyleValue(structural.sizer, "visibility") === "hidden"
      ) {
        return structural;
      }
    } else {
      intermediateNonSpans.push(candidate);
    }
    candidate = candidate.parentElement;
  }
  return null;
}

/**
 * Pure DOM structural check (no `getComputedStyle`) to detect when Desktop
 * replaces the sizer, re-parents the button into a new fit shell, or detaches
 * any part of the cached shell.
 */
export function isNativeFitWrapperCurrent(
  state: NativeFitControlWrapper,
  element: HTMLElement,
  composer: Element,
): boolean {
  if (
    !state.wrapper.isConnected ||
    !state.slot.isConnected ||
    !state.overlay.isConnected ||
    !state.sizer.isConnected
  ) {
    return false;
  }
  if (typeof composer.contains === "function" && !composer.contains(state.wrapper)) {
    return false;
  }
  return (
    state.overlay.parentElement === state.slot &&
    state.slot.parentElement === state.wrapper &&
    state.sizer.parentElement === state.wrapper &&
    state.slot.children.length === 1 &&
    state.wrapper.children.length === 2 &&
    state.overlay.contains(element)
  );
}

function setAttributeIfChanged(element: HTMLElement, name: string, value: string | null): void {
  if (value === null) {
    if (element.hasAttribute(name)) element.removeAttribute(name);
    return;
  }
  if (element.getAttribute(name) !== value) element.setAttribute(name, value);
}

export function restoreNativeFitWrapper(state: NativeFitControlWrapper | null | undefined): void {
  if (!state) return;
  setAttributeIfChanged(state.wrapper, FIT_WRAPPER_MODE_ATTRIBUTE, null);
  setAttributeIfChanged(state.sizer, FIT_WRAPPER_SIZER_ATTRIBUTE, null);
}

export function setNativeFitWrapperMode(
  state: NativeFitControlWrapper | null | undefined,
  mode: NativeFitWrapperMode,
): void {
  if (!state) return;
  if (mode === "visible") {
    restoreNativeFitWrapper(state);
    return;
  }
  if (mode === "hidden") {
    setAttributeIfChanged(state.sizer, FIT_WRAPPER_SIZER_ATTRIBUTE, null);
    setAttributeIfChanged(state.wrapper, FIT_WRAPPER_MODE_ATTRIBUTE, "hidden");
    return;
  }
  if (mode === "spacer") {
    setAttributeIfChanged(state.wrapper, FIT_WRAPPER_MODE_ATTRIBUTE, "spacer");
    setAttributeIfChanged(state.sizer, FIT_WRAPPER_SIZER_ATTRIBUTE, "hidden");
    return;
  }
  setAttributeIfChanged(state.wrapper, FIT_WRAPPER_MODE_ATTRIBUTE, "collapsed");
  setAttributeIfChanged(state.sizer, FIT_WRAPPER_SIZER_ATTRIBUTE, "hidden");
}
