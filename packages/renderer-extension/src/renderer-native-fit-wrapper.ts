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
 * On newer Desktop builds, the leading Permissions fit-wrapper (and optional
 * siblings such as mode pills) is further wrapped in a non-shrinking fit-group
 * container:
 *   <div (min-width: min-content; flex-grow: 2)>       <- group
 *     <div (display: flex; min-width: min-content)>
 *       <span ... />                                   <- wrapper
 *       [optional Desktop siblings, e.g. Plan pill]
 *     </div>
 *   </div>
 *
 * Injecting codexhost controls into `overlay` confines them to the width
 * budgeted for a single native button, injecting them inside `group` traps
 * them in a `min-width: min-content` block that cannot flex-shrink (causing
 * composer overflow and a horizontal scrollbar), and hiding only the inner
 * `<button>` leaves `wrapper` + `sizer` claiming flex space as a blank spacer.
 * `group` itself is never hidden or mutated so Desktop's own siblings stay intact.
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

export interface NativeFitControlGroup {
  group: HTMLElement;
  groupGrows: boolean;
}

export interface NativeFitControlWrapper {
  wrapper: HTMLElement;
  slot: HTMLElement;
  overlay: HTMLElement;
  sizer: HTMLElement;
  /** Optional outer `min-width: min-content` fit-group container around `wrapper`. */
  group: HTMLElement | null;
  /** Whether `group` carries positive `flex-grow` (acts as a spacer before trailing actions). */
  groupGrows: boolean;
}

interface FitWrapperGroupSnapshot {
  parent: HTMLElement | null;
  grandparent: HTMLElement | null;
  grandparentHasSingleChild: boolean;
  parentClass: string | null;
  parentStyle: string | null;
  grandparentClass: string | null;
  grandparentStyle: string | null;
}

const fitWrapperGroupSnapshots = new WeakMap<NativeFitControlWrapper, FitWrapperGroupSnapshot>();

function readElementAttribute(element: Element | null | undefined, name: string): string | null {
  return element && typeof element.getAttribute === "function" ? element.getAttribute(name) : null;
}

function captureGroupSnapshot(wrapper: HTMLElement): FitWrapperGroupSnapshot {
  const parent = wrapper.parentElement;
  const grandparent = parent?.parentElement ?? null;
  const grandparentHasSingleChild =
    grandparent !== null && grandparent.children.length === 1 && grandparent.children[0] === parent;
  return {
    parent,
    grandparent,
    grandparentHasSingleChild,
    parentClass: grandparentHasSingleChild ? readElementAttribute(parent, "class") : null,
    parentStyle: grandparentHasSingleChild ? readElementAttribute(parent, "style") : null,
    grandparentClass: grandparentHasSingleChild ? readElementAttribute(grandparent, "class") : null,
    grandparentStyle: grandparentHasSingleChild ? readElementAttribute(grandparent, "style") : null,
  };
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
  property: "position" | "visibility" | "display" | "minWidth" | "flexGrow",
): string {
  const computed = readComputedStyle(element)?.[property];
  if (computed) return computed;
  return (element as HTMLElement).style?.[property] ?? "";
}

function isDisplayContentsElement(element: Element): boolean {
  return effectiveStyleValue(element, "display") === "contents";
}

function isSpan(element: Element | null | undefined): element is HTMLElement {
  return element !== null && element !== undefined && element.localName === "span";
}

function isDiv(element: Element | null | undefined): element is HTMLElement {
  return element !== null && element !== undefined && element.localName === "div";
}

function matchDirectNativeFitControlGroup(
  node: Element,
  composer: Element,
): NativeFitControlGroup | null {
  const groupInner = node.parentElement;
  const groupOuter = groupInner?.parentElement;
  if (
    !isDiv(groupInner) ||
    !isDiv(groupOuter) ||
    groupInner === composer ||
    groupOuter === composer ||
    !groupOuter.parentElement
  ) {
    return null;
  }
  if (typeof composer.contains === "function" && !composer.contains(groupOuter)) {
    return null;
  }
  if (groupOuter.children.length !== 1 || groupOuter.children[0] !== groupInner) {
    return null;
  }
  const innerDisplay = effectiveStyleValue(groupInner, "display");
  if (
    (innerDisplay !== "flex" && innerDisplay !== "inline-flex") ||
    effectiveStyleValue(groupInner, "minWidth") !== "min-content" ||
    effectiveStyleValue(groupOuter, "minWidth") !== "min-content"
  ) {
    return null;
  }
  const flexGrow = Number.parseFloat(effectiveStyleValue(groupOuter, "flexGrow"));
  return {
    group: groupOuter,
    groupGrows: Number.isFinite(flexGrow) && flexGrow > 0,
  };
}

/**
 * Detects Desktop's outer `min-width: min-content` fit-group container around
 * a native composer control even when the button has no `<span>` fit-wrapper
 * (for example, Desktop builds that render the Permissions button without
 * `fitLabel` directly inside the fit-group).
 */
export function findNativeFitControlGroup(
  element: Element | null | undefined,
  composer: Element,
): NativeFitControlGroup | null {
  if (!element) return null;
  // Check the pure-DOM `div > div` single-child structure before reading
  // computed styles so plain non-fit layouts never flush styles.
  const intermediateNodes: Element[] = [];
  let anchor: Element | null = element;
  // `depth === 0` checks `element` directly inside `groupInner > groupOuter`;
  // `depth` 1..MAX_OVERLAY_WALK_DEPTH walks past up to `MAX_OVERLAY_WALK_DEPTH`
  // intermediate `display: contents` wrappers (matching `captureFitGroupPath`'s
  // `MAX_OVERLAY_WALK_DEPTH + 2` ancestor budget).
  for (
    let depth = 0;
    anchor && anchor !== composer && depth <= MAX_OVERLAY_WALK_DEPTH;
    depth += 1
  ) {
    const groupInner: HTMLElement | null = anchor.parentElement;
    const groupOuter: HTMLElement | null = groupInner?.parentElement ?? null;
    if (
      isDiv(groupInner) &&
      isDiv(groupOuter) &&
      groupInner !== composer &&
      groupOuter !== composer &&
      groupOuter.parentElement &&
      (typeof composer.contains !== "function" || composer.contains(groupOuter)) &&
      groupOuter.children.length === 1 &&
      groupOuter.children[0] === groupInner &&
      intermediateNodes.every(isDisplayContentsElement)
    ) {
      const matched = matchDirectNativeFitControlGroup(anchor, composer);
      if (matched) return matched;
    }
    if (!groupInner || groupInner === composer) break;
    intermediateNodes.push(groupInner);
    anchor = groupInner;
  }
  return null;
}

interface CachedFitGroupPathNode {
  element: HTMLElement;
  parent: HTMLElement | null;
  hasSingleChild: boolean;
  firstChild: Element | null;
  hidden: boolean;
  classAttr: string | null;
  styleAttr: string | null;
}

interface CachedFitControlGroup {
  composer: Element;
  element: Element;
  elementParent: HTMLElement | null;
  result: NativeFitControlGroup | null;
  path: readonly CachedFitGroupPathNode[];
}

const fitControlGroupCache = new WeakMap<object, CachedFitControlGroup>();

function captureFitGroupPath(
  element: Element,
  composer: Element,
  stopAt: HTMLElement | null,
): CachedFitGroupPathNode[] {
  const path: CachedFitGroupPathNode[] = [];
  const maxSteps = MAX_OVERLAY_WALK_DEPTH + 2;
  let node: HTMLElement | null = element.parentElement;
  for (let step = 0; node && node !== composer && step < maxSteps; step += 1) {
    const hasSingleChild = node.children.length === 1;
    path.push({
      element: node,
      parent: node.parentElement,
      hasSingleChild,
      firstChild: hasSingleChild ? (node.children[0] ?? null) : null,
      hidden: Boolean(node.hidden),
      classAttr: readElementAttribute(node, "class"),
      styleAttr: readElementAttribute(node, "style"),
    });
    if (node === stopAt) break;
    node = node.parentElement;
  }
  return path;
}

function isCachedFitControlGroupCurrent(
  cached: CachedFitControlGroup,
  element: Element,
  composer: Element,
): boolean {
  if (cached.composer !== composer || cached.element !== element || !element.isConnected) {
    return false;
  }
  if (typeof composer.contains === "function" && !composer.contains(element)) return false;
  if (element.parentElement !== cached.elementParent) return false;
  if (cached.result) {
    if (
      cached.result.group === composer ||
      !cached.result.group.isConnected ||
      !cached.result.group.parentElement ||
      (typeof composer.contains === "function" && !composer.contains(cached.result.group))
    ) {
      return false;
    }
  }
  for (const node of cached.path) {
    if (!node.element.isConnected || node.element.parentElement !== node.parent) return false;
    if (Boolean(node.element.hidden) !== node.hidden) return false;
    const hasSingleChild = node.element.children.length === 1;
    if (hasSingleChild !== node.hasSingleChild) return false;
    if (hasSingleChild && node.element.children[0] !== node.firstChild) return false;
    if (
      readElementAttribute(node.element, "class") !== node.classAttr ||
      readElementAttribute(node.element, "style") !== node.styleAttr
    ) {
      return false;
    }
  }
  return true;
}

export function clearNativeFitControlGroupCache(cacheKey: object): void {
  fitControlGroupCache.delete(cacheKey);
}

/**
 * Pure-DOM-cached wrapper around {@link findNativeFitControlGroup} so idle
 * reconciles on both fit and non-fit layouts perform zero `getComputedStyle`
 * calls until the ancestor chain, single-child structure, `hidden`, `class`,
 * or `style` actually changes.
 */
export function resolveNativeFitControlGroup(
  cacheKey: object,
  element: Element | null | undefined,
  composer: Element,
): NativeFitControlGroup | null {
  if (!element || !element.isConnected) {
    fitControlGroupCache.delete(cacheKey);
    return null;
  }
  const cached = fitControlGroupCache.get(cacheKey);
  if (cached && isCachedFitControlGroupCurrent(cached, element, composer)) {
    return cached.result;
  }
  const result = findNativeFitControlGroup(element, composer);
  fitControlGroupCache.set(cacheKey, {
    composer,
    element,
    elementParent: element.parentElement,
    result,
    path: captureFitGroupPath(element, composer, result?.group ?? null),
  });
  return result;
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
  return { wrapper, slot, overlay, sizer: sibling, group: null, groupGrows: false };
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
        const matchedGroup = matchDirectNativeFitControlGroup(structural.wrapper, composer);
        const result: NativeFitControlWrapper = {
          ...structural,
          group: matchedGroup?.group ?? null,
          groupGrows: matchedGroup?.groupGrows ?? false,
        };
        fitWrapperGroupSnapshots.set(result, captureGroupSnapshot(structural.wrapper));
        return result;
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
  const currentParent = state.wrapper.parentElement;
  if (!currentParent) return false;
  const currentGrandparent = currentParent.parentElement;
  const snapshot = fitWrapperGroupSnapshots.get(state);
  if (snapshot) {
    if (currentParent !== snapshot.parent || currentGrandparent !== snapshot.grandparent) {
      return false;
    }
    const currentSingleChild =
      currentGrandparent !== null &&
      currentGrandparent.children.length === 1 &&
      currentGrandparent.children[0] === currentParent;
    if (currentSingleChild !== snapshot.grandparentHasSingleChild) {
      return false;
    }
    if (
      currentSingleChild &&
      (readElementAttribute(currentParent, "class") !== snapshot.parentClass ||
        readElementAttribute(currentParent, "style") !== snapshot.parentStyle ||
        readElementAttribute(currentGrandparent, "class") !== snapshot.grandparentClass ||
        readElementAttribute(currentGrandparent, "style") !== snapshot.grandparentStyle)
    ) {
      return false;
    }
  }
  if (state.group) {
    if (
      state.group === composer ||
      !state.group.isConnected ||
      !state.group.parentElement ||
      (typeof composer.contains === "function" && !composer.contains(state.group)) ||
      state.group.children.length !== 1 ||
      state.group.children[0] !== currentParent ||
      currentGrandparent !== state.group
    ) {
      return false;
    }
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

interface CachedTrailingPathNode {
  element: HTMLElement;
  parent: HTMLElement | null;
  classAttr: string | null;
  styleAttr: string | null;
}

interface CachedTrailingBoundary {
  reference: HTMLElement;
  referenceChain: readonly { element: HTMLElement; parent: HTMLElement | null }[];
  trailingAnchor: HTMLElement;
  lca: HTMLElement;
  boundary: HTMLElement;
  path: readonly CachedTrailingPathNode[];
}

const trailingBoundaryCache = new WeakMap<object, CachedTrailingBoundary>();

function collectChainToAncestor(
  start: HTMLElement,
  ancestor: HTMLElement,
): { element: HTMLElement; parent: HTMLElement | null }[] {
  const chain: { element: HTMLElement; parent: HTMLElement | null }[] = [];
  for (let node: HTMLElement | null = start; node && node !== ancestor; node = node.parentElement) {
    chain.push({ element: node, parent: node.parentElement });
  }
  return chain;
}

function isCachedTrailingBoundaryCurrent(
  cached: CachedTrailingBoundary,
  reference: HTMLElement,
  trailingAnchor: HTMLElement,
  composer: Element,
): boolean {
  if (
    cached.reference !== reference ||
    cached.trailingAnchor !== trailingAnchor ||
    !cached.lca.isConnected ||
    !cached.boundary.isConnected
  ) {
    return false;
  }
  if (typeof composer.contains === "function" && !composer.contains(cached.lca)) return false;
  for (const link of cached.referenceChain) {
    if (!link.element.isConnected || link.element.parentElement !== link.parent) return false;
  }
  for (const node of cached.path) {
    if (
      !node.element.isConnected ||
      node.element.parentElement !== node.parent ||
      readElementAttribute(node.element, "class") !== node.classAttr ||
      readElementAttribute(node.element, "style") !== node.styleAttr
    ) {
      return false;
    }
  }
  return true;
}

export function clearOuterTrailingBoundaryCache(cacheKey: object): void {
  trailingBoundaryCache.delete(cacheKey);
}

/**
 * Resolves the outer trailing boundary (typically `FooterControls` or
 * `FooterActions`) directly before which shrinkable trailing controls
 * (`modelPicker`, `usage`, `harnessCommands`) should be inserted on Desktop's
 * fit-control footer so they sit in the shrinkable outer flex row rather than
 * inside `shrink-0` `FooterActions`.
 */
export function findOuterTrailingBoundaryForFitFooter(
  cacheKey: object,
  composer: Element,
  trailingAnchor: HTMLElement,
  options: {
    modelWrapper?: HTMLElement | null | undefined;
    permissionFit?: NativeFitControlWrapper | null | undefined;
    permissionGroup?: NativeFitControlGroup | null | undefined;
    permissionAnchor?: HTMLElement | null | undefined;
  },
): HTMLElement | null {
  if (!trailingAnchor.parentElement) {
    trailingBoundaryCache.delete(cacheKey);
    return null;
  }
  const { modelWrapper, permissionFit, permissionGroup, permissionAnchor } = options;
  const resolvedPermissionGroup =
    permissionFit?.group && permissionFit.groupGrows
      ? permissionFit.group
      : permissionGroup?.groupGrows
        ? permissionGroup.group
        : null;
  const reference = modelWrapper ?? resolvedPermissionGroup;
  if (!reference || reference.contains?.(trailingAnchor)) {
    trailingBoundaryCache.delete(cacheKey);
    return null;
  }
  if (!modelWrapper) {
    const cached = trailingBoundaryCache.get(cacheKey);
    if (cached && isCachedTrailingBoundaryCurrent(cached, reference, trailingAnchor, composer)) {
      return cached.boundary === permissionAnchor ? null : cached.boundary;
    }
  } else {
    trailingBoundaryCache.delete(cacheKey);
  }
  const ancestors = new Set<HTMLElement>();
  for (
    let node: HTMLElement | null = reference.parentElement;
    node && node !== composer;
    node = node.parentElement
  ) {
    ancestors.add(node);
  }
  const trailingPath: HTMLElement[] = [];
  for (
    let child: HTMLElement | null = trailingAnchor;
    child && child !== composer;
    child = child.parentElement
  ) {
    trailingPath.push(child);
    const parent = child.parentElement;
    if (parent && ancestors.has(parent)) {
      if (modelWrapper) {
        return child === permissionAnchor ? null : child;
      }
      // Without a Model fit-wrapper, `reference` is the growing leading fit-group
      // whose LCA with `trailingAnchor` is the outer flex row. Unwrap any
      // `display: contents` wrappers (`trailingControls`, `FooterControls`) so
      // shrinkable trailing chips land directly before `FooterActions` instead
      // of jumping ahead of a sibling native Model button.
      let boundary: HTMLElement = trailingAnchor;
      for (let index = trailingPath.length - 1; index > 0; index -= 1) {
        const candidate = trailingPath[index];
        if (candidate && !isDisplayContentsElement(candidate)) {
          boundary = candidate;
          break;
        }
      }
      trailingBoundaryCache.set(cacheKey, {
        reference,
        referenceChain: collectChainToAncestor(reference, parent),
        trailingAnchor,
        lca: parent,
        boundary,
        path: trailingPath.map((element) => ({
          element,
          parent: element.parentElement,
          classAttr: readElementAttribute(element, "class"),
          styleAttr: readElementAttribute(element, "style"),
        })),
      });
      return boundary === permissionAnchor ? null : boundary;
    }
  }
  trailingBoundaryCache.delete(cacheKey);
  return null;
}
