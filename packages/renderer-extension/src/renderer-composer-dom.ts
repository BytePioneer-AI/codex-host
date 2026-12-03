import type {
  ComposerAgentPhase,
  ExternalRendererAgent,
  RendererAgent,
  PickerAgentAvailability,
} from "./agent-selection-state.js";
import { catalogModelForRef } from "@codexhost/shared-contracts";
import type {
  AccountBalanceSnapshot,
  AccountCreditsSnapshot,
  CodexAccountSummary,
  HarnessPluginDescriptor,
  ThreadUsageSnapshot,
} from "@codexhost/shared-contracts";
import {
  CONTROL_ATTRIBUTE,
  mountRendererAgentPicker,
  renderRendererAgentPicker,
  type RendererAgentPickerControl,
} from "./renderer-agent-picker.js";
import {
  mountRendererModelPicker,
  renderRendererModelPicker,
  syncRendererModelTriggerClass,
  thinkingOptionsForModel,
  type RendererModelControlView,
  type RendererModelPickerControl,
} from "./renderer-model-picker.js";
import {
  isPermissionModeControlReady,
  mountRendererPermissionModePicker,
  renderRendererPermissionModePicker,
  syncRendererPermissionModeTriggerClass,
  type RendererPermissionModeControlView,
  type RendererPermissionModePickerControl,
} from "./renderer-permission-mode-picker.js";
import {
  mountRendererCreditsControl,
  renderRendererCreditsControl,
  type RendererCreditsControl,
} from "./renderer-credits-control.js";
import {
  mountRendererUsageControl,
  renderRendererUsageControl,
  type RendererUsageControl,
} from "./renderer-usage-control.js";
import {
  mountRendererComposerIndicators,
  type RendererComposerIndicators,
} from "./renderer-composer-indicators.js";
import type { RendererSettingsLocale } from "./settings/localization.js";
import type { RendererAdapterStatus } from "./versioned-renderer-adapter.js";
import { isOrbitComposer } from "./renderer-composer-kind.js";
import { hasNativeComposerRequest, isNativeComposerRequest } from "./renderer-composer-request.js";
import {
  mountRendererHarnessCommandControl,
  type RendererHarnessCommandControl,
} from "./renderer-harness-command-control.js";
import { observeRendererCompactComposer } from "./renderer-trigger-chip-style.js";
import { isNativeModelLoadingButton } from "./renderer-native-model-loading.js";
import { isNativeModelRetryButton } from "./renderer-native-model-retry.js";

export { CONTROL_ATTRIBUTE };
export type ExternalModelControlView = RendererModelControlView;
export type ExternalPermissionModeControlView = RendererPermissionModeControlView;
export type PiModelControlView = ExternalModelControlView;
export const CODEX_COMPOSER_SELECTOR = "[data-codex-composer-root]";
export const EDITOR_SELECTOR = 'textarea, [contenteditable="true"], [role="textbox"]';

interface NativeControlState {
  element: HTMLElement;
  hidden: HTMLElement["hidden"];
  ariaHidden: string | null;
}

type NativeModelControlState = NativeControlState;
type NativePermissionModeControlState = NativeControlState;

export interface RendererComposerContractInspection {
  composerCount: number;
  visibleComposerCount: number;
  activeComposerCount: number;
  modelCandidateCount: number;
  verifiedModelCandidateCount: number;
  permissionCandidateCount: number;
  verifiedPermissionCandidateCount: number;
  contextUsageCandidateCount: number;
  verifiedContextUsageCandidateCount: number;
  sendButtonCount: number;
  trailingActionOwnerCount: number;
}

export type ComposerControlPart =
  | "agent"
  | "model"
  | "permission"
  | "usage"
  | "credits"
  | "handoff"
  | "submission"
  | "native"
  | "commands";

export interface ComposerAgentControl {
  composer: Element;
  root: HTMLElement;
  picker: RendererAgentPickerControl;
  setPlugins(plugins: readonly HarnessPluginDescriptor[]): void;
  modelPicker: RendererModelPickerControl;
  permissionModePicker: RendererPermissionModePickerControl;
  nativeModelControl: NativeModelControlState | null;
  nativePermissionModeControl: NativePermissionModeControlState | null;
  nativeContextUsageControl?: NativeControlState | null;
  nativePermissionModeControlVerified: boolean;
  credits: RendererCreditsControl;
  composerIndicators: RendererComposerIndicators;
  usage: RendererUsageControl | null;
  composerId: string;
  harnessCommands: RendererHarnessCommandControl;
  sendButton: HTMLButtonElement;
  sendDisabledBeforeSwitch: boolean | null;
  stopCompactLayout?: () => void;
}

export function eventElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  return target instanceof Node ? target.parentElement : null;
}

function controlDescription(element: Element): string {
  const typed = element as HTMLButtonElement;
  const read = (name: string): string | null =>
    typeof element.getAttribute === "function" ? element.getAttribute(name) : null;
  return [typed.type, read("aria-label"), read("title"), read("data-testid")]
    .filter((value): value is string => typeof value === "string")
    .join(" ")
    .toLowerCase();
}

function buttonText(button: HTMLButtonElement): string {
  return controlDescription(button);
}

function isOwnedRendererControl(element: Element): boolean {
  return (
    element.hasAttribute(CONTROL_ATTRIBUTE) ||
    element.hasAttribute("data-codexhost-model-control") ||
    element.hasAttribute("data-codexhost-permission-mode-control") ||
    element.hasAttribute("data-codexhost-usage-control") ||
    element.hasAttribute("data-codexhost-credits-control") ||
    element.hasAttribute("data-codexhost-composer-indicators") ||
    element.hasAttribute("data-codexhost-harness-command-control") ||
    element.hasAttribute("data-codexhost-handoff-control")
  );
}

export function isComposerSubmitButton(button: HTMLButtonElement): boolean {
  if (button.type === "submit") return true;
  return /(^|\s)(send|submit|发送|提交)(\s|$)/u.test(buttonText(button));
}

const VOICE_CONTROL_PATTERN =
  /(dictat|microphone|speech(?:[-_\s]?to[-_\s]?text)?|voice[-_\s]?input|(^|\s)voice(\s|$)|composer[-_](?:speech|dictat|mic)|语音|听写|麦克风|pause|暂停|stop recording|stop dictation|停止录音|停止听写|(^|\s)stop(\s|$))/iu;
const CANCEL_CONTROL_PATTERN = /(cancel|discard|close|dismiss|取消|关闭|丢弃)/iu;
const TRAILING_ACTION_WALK_DEPTH = 3;

function isComposerCancelButton(element: Element): boolean {
  if (isOwnedRendererControl(element)) return false;
  return CANCEL_CONTROL_PATTERN.test(controlDescription(element));
}

export function isComposerVoiceButton(element: Element): boolean {
  if (isOwnedRendererControl(element) || isComposerCancelButton(element)) return false;
  const description = controlDescription(element);
  if (/(^|\s)(send|submit|发送|提交)(\s|$)/u.test(description)) return false;
  return VOICE_CONTROL_PATTERN.test(description);
}

function isComposerTrailingActionButton(element: Element): boolean {
  return isComposerVoiceButton(element) || isComposerSubmitButton(element as HTMLButtonElement);
}

function isTrailingActionNode(element: Element): boolean {
  if (isComposerCancelButton(element)) return false;
  if (isComposerTrailingActionButton(element)) return true;
  if (typeof element.querySelectorAll !== "function") return false;
  const buttons = [...element.querySelectorAll("button")];
  return buttons.length > 0 && buttons.every((button) => isComposerTrailingActionButton(button));
}

export function composerButtonsWithin(root: Element): HTMLButtonElement[] {
  return [...root.querySelectorAll<HTMLButtonElement>("button")].filter(
    (button) => !isNativeComposerRequest(button),
  );
}

export function sendButtonWithin(root: Element): HTMLButtonElement | null {
  return composerButtonsWithin(root).find(isComposerSubmitButton) ?? null;
}

function leftmostTrailingSibling(container: Element, before: Element): HTMLElement | null {
  for (const child of container.children) {
    if (child === before) break;
    if (typeof (child as HTMLElement).hasAttribute !== "function") continue;
    const element = child as HTMLElement;
    if (isOwnedRendererControl(element) || isComposerCancelButton(element)) continue;
    if (isTrailingActionNode(element)) return element;
  }
  return null;
}

export function trailingActionAnchor(sendButton: HTMLButtonElement): HTMLElement {
  let container: HTMLElement | null = sendButton.parentElement;
  let before: HTMLElement = sendButton;
  for (let depth = 0; container && depth < TRAILING_ACTION_WALK_DEPTH; depth += 1) {
    if (typeof container.matches === "function" && container.matches(CODEX_COMPOSER_SELECTOR)) {
      break;
    }
    const candidate = leftmostTrailingSibling(container, before);
    if (candidate) return candidate;
    before = container;
    container = container.parentElement;
  }
  return sendButton;
}

export function editorForElement(element: Element): Element | null {
  return element.matches(EDITOR_SELECTOR) ? element : element.closest(EDITOR_SELECTOR);
}

export function isComposerInputIntent(event: KeyboardEvent): boolean {
  if (event.key === "Backspace" || event.key === "Delete" || event.key === "Enter") return true;
  if (event.key === "Process") return true;
  if ((event.ctrlKey || event.metaKey) && ["v", "x"].includes(event.key.toLowerCase())) return true;
  return event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
}

export function isComposerSubmissionKey(event: KeyboardEvent): boolean {
  return event.key === "Enter" && !event.shiftKey && !event.isComposing;
}

export function composerForEditor(editor: Element): Element | null {
  return composerForElement(editor);
}

export function composerForElement(element: Element): Element | null {
  const composer = element.closest(CODEX_COMPOSER_SELECTOR);
  return composer && !hasNativeComposerRequest(composer) && !isOrbitComposer(composer)
    ? composer
    : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const NATIVE_CONTROL_FIBER_WALK_DEPTH = 120;

export function isNativeModelControlCandidate(element: Element): boolean {
  if (
    element.hasAttribute(CONTROL_ATTRIBUTE) ||
    element.hasAttribute("data-codexhost-model-control") ||
    !element.matches('button[aria-haspopup="menu"]')
  ) {
    return false;
  }
  if (
    element.getAttribute("data-codex-intelligence-trigger") === "true" &&
    element.getAttribute("data-composer-navigation-target") === "reasoning"
  ) {
    return true;
  }
  const fiberName = Object.getOwnPropertyNames(element).find((name) =>
    name.startsWith("__reactFiber$"),
  );
  let fiber = fiberName
    ? (Object.getOwnPropertyDescriptor(element, fiberName)?.value as {
        return?: unknown;
        memoizedProps?: unknown;
      } | null)
    : null;
  for (let depth = 0; fiber && depth < NATIVE_CONTROL_FIBER_WALK_DEPTH; depth += 1) {
    const props = fiber.memoizedProps;
    if (
      isRecord(props) &&
      typeof props.onSelectModel === "function" &&
      "reasoningEffort" in props &&
      ((typeof props.onSelectReasoningEffort === "function" &&
        isRecord(props.fallbackPowerSelection)) ||
        (element.getAttribute("data-composer-navigation-target") === "reasoning" &&
          typeof props.onCommitPower === "function" &&
          Array.isArray(props.powerSelections)))
    ) {
      return true;
    }
    const parent = fiber.return;
    fiber =
      (typeof parent === "object" || typeof parent === "function") && parent !== null
        ? (parent as typeof fiber)
        : null;
  }
  return false;
}

export function isNativePermissionModeControlCandidate(element: Element): boolean {
  if (
    element.hasAttribute(CONTROL_ATTRIBUTE) ||
    element.hasAttribute("data-codexhost-permission-mode-control") ||
    !element.matches('button[aria-haspopup="menu"][data-composer-navigation-target="permissions"]')
  ) {
    return false;
  }
  const fiberName = Object.getOwnPropertyNames(element).find((name) =>
    name.startsWith("__reactFiber$"),
  );
  let fiber = fiberName
    ? (Object.getOwnPropertyDescriptor(element, fiberName)?.value as {
        return?: unknown;
        memoizedProps?: unknown;
      } | null)
    : null;
  let ownsTrigger = false;
  let ownsComposerPermissionState = false;
  for (let depth = 0; fiber && depth < NATIVE_CONTROL_FIBER_WALK_DEPTH; depth += 1) {
    const props = fiber.memoizedProps;
    if (isRecord(props)) {
      if (
        props["data-composer-navigation-target"] === "permissions" &&
        props["aria-haspopup"] === "menu"
      ) {
        ownsTrigger = true;
      }
      if (
        typeof props.showPermissionsModeDropdown === "boolean" &&
        typeof props.permissionsHostId === "string" &&
        "permissionsCwdOverride" in props
      ) {
        ownsComposerPermissionState = true;
      }
    }
    const parent = fiber.return;
    fiber =
      (typeof parent === "object" || typeof parent === "function") && parent !== null
        ? (parent as typeof fiber)
        : null;
  }
  return ownsTrigger && ownsComposerPermissionState;
}

function semanticNativePermissionModeControlForComposer(composer: Element): HTMLElement | null {
  const candidates = [
    ...composer.querySelectorAll<HTMLElement>(
      'button[aria-haspopup="menu"][data-composer-navigation-target="permissions"]',
    ),
  ].filter((element) => !element.hasAttribute("data-codexhost-permission-mode-control"));
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

function nativePermissionModeControlForComposer(composer: Element): HTMLElement | null {
  const candidate = semanticNativePermissionModeControlForComposer(composer);
  return candidate && isNativePermissionModeControlCandidate(candidate) ? candidate : null;
}

function nativeModelControlForComposer(composer: Element): HTMLElement | null {
  const candidates = [
    ...composer.querySelectorAll<HTMLButtonElement>(
      'button[aria-haspopup="menu"], button[data-composer-navigation-target="reasoning"]',
    ),
  ].filter(
    (button) =>
      !isOwnedRendererControl(button) &&
      button.closest(CODEX_COMPOSER_SELECTOR) === composer &&
      (isNativeModelControlCandidate(button) ||
        isNativeModelRetryButton(button, composer) ||
        isNativeModelLoadingButton(button, composer)),
  );
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

export function isNativeContextUsageControlCandidate(element: Element): boolean {
  if (
    element.hasAttribute("data-codexhost-usage-control") ||
    element.hasAttribute("data-codexhost-credits-control")
  ) {
    return false;
  }
  // Codex's current Composer footer renders Context Usage as this exact
  // accessible radial indicator. The DOM shape is more stable than its
  // localized aria-label or generated CSS module class names.
  return (
    element.matches('span[role="img"][aria-label]') &&
    element.querySelectorAll("svg > circle").length === 2
  );
}

export function nativeContextUsageControlForComposer(composer: Element): HTMLElement | null {
  const candidates = [
    ...composer.querySelectorAll<HTMLElement>('span[role="img"][aria-label]'),
  ].filter(isNativeContextUsageControlCandidate);
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

export function contractElementVisible(element: Element): boolean {
  const typed = element as HTMLElement;
  const bounds = typed.getBoundingClientRect?.();
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return false;
  if (typed.hidden || typed.getAttribute?.("aria-hidden") === "true") return false;
  const view = element.ownerDocument?.defaultView;
  const style = view?.getComputedStyle?.(typed);
  return !style || (style.display !== "none" && style.visibility !== "hidden");
}

export function inspectRendererComposerContract(
  root: ParentNode = document,
): RendererComposerContractInspection {
  const composers = [...root.querySelectorAll<Element>(CODEX_COMPOSER_SELECTOR)];
  const result: RendererComposerContractInspection = {
    composerCount: composers.length,
    visibleComposerCount: 0,
    activeComposerCount: 0,
    modelCandidateCount: 0,
    verifiedModelCandidateCount: 0,
    permissionCandidateCount: 0,
    verifiedPermissionCandidateCount: 0,
    contextUsageCandidateCount: 0,
    verifiedContextUsageCandidateCount: 0,
    sendButtonCount: 0,
    trailingActionOwnerCount: 0,
  };
  for (const composer of composers) {
    if (hasNativeComposerRequest(composer)) continue;
    if (contractElementVisible(composer)) result.visibleComposerCount += 1;
    const editors = [...composer.querySelectorAll<HTMLElement>(EDITOR_SELECTOR)].filter(
      contractElementVisible,
    );
    const allButtons = composerButtonsWithin(composer);
    const sendButton = sendButtonWithin(composer) ?? allButtons.at(-1) ?? null;
    if (editors.length === 1 && sendButton !== null) result.activeComposerCount += 1;
    if (sendButton) {
      result.sendButtonCount += 1;
      if (trailingActionAnchor(sendButton).parentElement !== null) {
        result.trailingActionOwnerCount += 1;
      }
    }
    const modelCandidates = [
      ...composer.querySelectorAll<HTMLElement>('button[aria-haspopup="menu"]'),
    ].filter((element) => !isOwnedRendererControl(element));
    result.modelCandidateCount += modelCandidates.length;
    result.verifiedModelCandidateCount += modelCandidates.filter(
      isNativeModelControlCandidate,
    ).length;
    const permissionCandidates = [
      ...composer.querySelectorAll<HTMLElement>(
        'button[aria-haspopup="menu"][data-composer-navigation-target="permissions"]',
      ),
    ].filter((element) => !element.hasAttribute("data-codexhost-permission-mode-control"));
    result.permissionCandidateCount += permissionCandidates.length;
    result.verifiedPermissionCandidateCount += permissionCandidates.filter(
      isNativePermissionModeControlCandidate,
    ).length;
    const contextCandidates = [
      ...composer.querySelectorAll<HTMLElement>('span[role="img"][aria-label]'),
    ].filter((element) => !isOwnedRendererControl(element));
    result.contextUsageCandidateCount += contextCandidates.length;
    result.verifiedContextUsageCandidateCount += contextCandidates.filter(
      isNativeContextUsageControlCandidate,
    ).length;
  }
  return result;
}

function captureNativeControl(element: HTMLElement | null): NativeControlState | null {
  return element
    ? {
        element,
        hidden: element.hidden,
        ariaHidden: element.getAttribute("aria-hidden"),
      }
    : null;
}

function restoreNativeControl(state: NativeControlState | null | undefined): void {
  if (!state) return;
  if (state.element.hidden !== state.hidden) state.element.hidden = state.hidden;
  if (state.element.getAttribute("aria-hidden") !== state.ariaHidden) {
    if (state.ariaHidden === null) state.element.removeAttribute("aria-hidden");
    else state.element.setAttribute("aria-hidden", state.ariaHidden);
  }
}

function refreshNativeContextUsageControl(control: ComposerAgentControl): void {
  const candidate = nativeContextUsageControlForComposer(control.composer);
  if (candidate === control.nativeContextUsageControl?.element) return;
  restoreNativeControl(control.nativeContextUsageControl);
  control.nativeContextUsageControl = captureNativeControl(candidate);
}

function refreshNativeModelControl(control: ComposerAgentControl): void {
  const candidate = nativeModelControlForComposer(control.composer);
  if (candidate === (control.nativeModelControl?.element ?? null)) return;
  restoreNativeControl(control.nativeModelControl);
  control.nativeModelControl = captureNativeControl(candidate);
  if (candidate) syncRendererModelTriggerClass(control.modelPicker);
}

function usagePlacementAnchor(control: ComposerAgentControl): HTMLElement | null {
  const context = control.nativeContextUsageControl?.element;
  // The native radial indicator is wrapped by a text/line-height span inside
  // FooterInlineControls. Place Usage beside that wrapper so its 28px control
  // participates in the footer's flex alignment instead of being nested in
  // the wrapper's 18px line box.
  const contextWrapper = context?.parentElement;
  if (contextWrapper?.parentElement) return contextWrapper;
  // External Harnesses can publish reliable cache, token, or cost Usage before
  // the native Context control exists. The renderer-owned Model control is a
  // stable footer anchor, so early Usage remains visible instead of waiting for
  // a later Context observation to create the native indicator.
  const modelRoot = control.modelPicker?.root;
  return modelRoot?.parentElement ? modelRoot : null;
}

/**
 * Credits stays attached to the renderer-owned permission-mode slot. It is
 * independent from the native context indicator because Credits describes
 * account limits, not the current thread's context window.
 */
export function creditsPlacementAnchor(control: ComposerAgentControl): HTMLElement | null {
  // An unverified picker can be mounted at the Composer's end, outside the toolbar.
  if (!control.nativePermissionModeControlVerified) return null;
  const root = control.permissionModePicker?.root;
  return root?.parentElement ? root : null;
}

/**
 * Mirrors the mount-time `allButtons.at(-1)` fallback for Composers whose
 * action button is neither `type="submit"` nor labelled as send. After mount
 * the Composer also contains our own controls, so skip their buttons.
 */
function lastNativeButtonWithin(composer: Element): HTMLButtonElement | null {
  const buttons = composerButtonsWithin(composer);
  for (let index = buttons.length - 1; index >= 0; index -= 1) {
    const button = buttons[index];
    if (button && !isInsideOwnedRendererControl(button, composer)) return button;
  }
  return null;
}

function isInsideOwnedRendererControl(element: Element, composer: Element): boolean {
  for (let node: Element | null = element; node && node !== composer; node = node.parentElement) {
    if (typeof node.hasAttribute === "function" && isOwnedRendererControl(node)) return true;
  }
  return false;
}

/**
 * Codex re-renders the trailing action cluster (for example when the draft
 * becomes non-empty or a turn starts/stops), which replaces the send button
 * and its wrapper. Follow the live button so placement never anchors to a
 * detached subtree: moving owned controls there disconnects them, and the
 * next scan would dispose and remount the whole control (closing open menus).
 */
export function refreshSendButton(control: ComposerAgentControl): HTMLButtonElement | null {
  if (hasNativeComposerRequest(control.composer)) return null;
  const current = control.sendButton;
  if (current?.isConnected && control.composer.contains(current)) return current;
  // Only a Composer that was mounted through the unlabelled fallback keeps
  // using it; otherwise a Stop/Attach button would be mistaken for send.
  const replacement =
    sendButtonWithin(control.composer) ??
    (current && !isComposerSubmitButton(current) ? lastNativeButtonWithin(control.composer) : null);
  if (!replacement) return null;
  if (control.sendDisabledBeforeSwitch !== null) {
    control.sendDisabledBeforeSwitch = replacement.disabled;
    replacement.disabled = true;
  }
  control.sendButton = replacement;
  return replacement;
}

function refreshTrailingClusterPlacement(control: ComposerAgentControl): void {
  const sendButton = refreshSendButton(control);
  const modelRoot = control.modelPicker?.root;
  const agentRoot = control.root ?? control.picker?.root;
  if (!sendButton || !modelRoot || !agentRoot) return;
  const anchor = trailingActionAnchor(sendButton);
  const parent = anchor.parentElement;
  if (!parent || typeof parent.insertBefore !== "function") return;
  if (!parent.isConnected || !control.composer.contains(parent)) return;
  if (
    modelRoot.parentElement === parent &&
    agentRoot.parentElement === parent &&
    modelRoot.nextElementSibling === agentRoot &&
    agentRoot.nextElementSibling === anchor
  ) {
    return;
  }
  parent.insertBefore(modelRoot, anchor);
  parent.insertBefore(agentRoot, anchor);
}

function refreshUsagePlacement(control: ComposerAgentControl): void {
  const anchor = usagePlacementAnchor(control);
  if (!anchor || !control.usage) {
    if (control.usage?.anchor) control.usage.root.remove();
    if (control.usage) control.usage.anchor = null;
    return;
  }
  const previousUsageParent = control.usage.root.parentElement;
  const previousUsageNextSibling = control.usage.root.nextElementSibling;
  control.usage.place(anchor);
  const usagePositionChanged =
    previousUsageParent !== control.usage.root.parentElement ||
    previousUsageNextSibling !== control.usage.root.nextElementSibling;
  if (usagePositionChanged) control.harnessCommands?.placeBefore(control.usage.root);
}

// Deliberately independent of `refreshUsagePlacement`: Credits no longer
// derives its position from where Usage happens to land, so it stays put
// even when Usage's own anchor is still resolving (or has none at all).
function refreshCreditsPlacement(control: ComposerAgentControl): void {
  const anchor = creditsPlacementAnchor(control);
  if (!anchor) {
    if (control.credits.anchor) control.credits.root.remove();
    control.credits.anchor = null;
    return;
  }
  control.credits.place(anchor);
}

function refreshNativePermissionModeControl(control: ComposerAgentControl): void {
  const semanticCandidate = semanticNativePermissionModeControlForComposer(control.composer);
  const previousCandidate = control.nativePermissionModeControl?.element ?? null;
  const wasVerified = control.nativePermissionModeControlVerified;
  if (semanticCandidate !== previousCandidate) {
    restoreNativeControl(control.nativePermissionModeControl);
    control.nativePermissionModeControl = captureNativeControl(semanticCandidate);
  }
  const candidate = nativePermissionModeControlForComposer(control.composer);
  control.nativePermissionModeControlVerified =
    candidate === semanticCandidate && candidate !== null;
  if (!candidate) return;
  if (!wasVerified || previousCandidate !== candidate) {
    syncRendererPermissionModeTriggerClass(control.permissionModePicker);
  }
  const parent = candidate.parentElement;
  if (
    parent &&
    (control.permissionModePicker.root.parentElement !== parent ||
      control.permissionModePicker.root.nextElementSibling !== candidate)
  ) {
    parent.insertBefore(control.permissionModePicker.root, candidate);
  }
}

function setNativeControlHidden(
  state: NativeControlState | null | undefined,
  hidden: boolean,
): void {
  if (!state) return;
  if (!hidden) {
    restoreNativeControl(state);
    return;
  }
  if (state.element.hidden && state.element.getAttribute("aria-hidden") === "true") return;
  const active = typeof document !== "undefined" ? document.activeElement : null;
  if (
    active &&
    typeof (active as HTMLElement).blur === "function" &&
    state.element.contains(active)
  ) {
    (active as HTMLElement).blur();
  }
  if (state.element.getAttribute("aria-expanded") === "true") state.element.click();
  state.element.hidden = true;
  state.element.setAttribute("aria-hidden", "true");
}

export function reconcileComposerNativeControls(
  control: ComposerAgentControl,
  hideModel: boolean,
  hidePermissionMode: boolean,
): void {
  refreshNativeContextUsageControl(control);
  refreshNativeModelControl(control);
  // Resolve the permission-mode picker's position before Credits anchors to
  // it below, so Credits never reads a stale (e.g. mount-time fallback)
  // location for it within this same pass.
  refreshNativePermissionModeControl(control);
  refreshTrailingClusterPlacement(control);
  refreshUsagePlacement(control);
  refreshCreditsPlacement(control);
  control.composerIndicators?.place(
    control.nativePermissionModeControlVerified
      ? (control.nativePermissionModeControl?.element ?? null)
      : null,
  );
  setNativeControlHidden(control.nativeModelControl, hideModel);
  // Context usage is shared by Codex and external Harnesses. External Usage
  // data is projected into the same native Codex indicator, so it must remain
  // visible when the external Model control is substituted.
  setNativeControlHidden(control.nativeContextUsageControl, false);
  setNativeControlHidden(control.nativePermissionModeControl, hidePermissionMode);
}

export function mountComposerAgentControl(
  composer: Element,
  composerId: string,
  sendButton: HTMLButtonElement,
  enabledAgents: readonly RendererAgent[],
  onSelect: (agent: RendererAgent) => void,
  onDownload: (agent: ExternalRendererAgent) => void,
  onOpenProviderPicker: () => void,
  onSelectModel: (modelId: string) => void,
  onSelectThinking: (thinkingOptionId: string) => void,
  onSelectPermissionMode: (permissionModeId: string) => void,
  onOpenCommandMenu: () => void,
  onRefreshModels?: () => void,
  onHandoff?: (agent: RendererAgent, anchor: HTMLButtonElement) => void,
): ComposerAgentControl {
  // External Harnesses inject more footer chips than native Codex. Let the
  // thread column shrink under sidebar / narrow-window pressure so those chips
  // can flex-shrink and ellipsis instead of overlapping (issue #284).
  if (composer instanceof HTMLElement) composer.style.minWidth = "0";
  const nativeModelControl = captureNativeControl(nativeModelControlForComposer(composer));
  const nativeContextUsageControl = captureNativeControl(
    nativeContextUsageControlForComposer(composer),
  );
  const semanticNativePermissionModeControl =
    semanticNativePermissionModeControlForComposer(composer);
  const nativePermissionModeControl = captureNativeControl(semanticNativePermissionModeControl);
  const nativePermissionModeControlVerified =
    semanticNativePermissionModeControl !== null &&
    nativePermissionModeControlForComposer(composer) === semanticNativePermissionModeControl;
  const picker = mountRendererAgentPicker(
    composerId,
    enabledAgents,
    onSelect,
    onDownload,
    onOpenProviderPicker,
    undefined,
    undefined,
    onHandoff,
  );
  const modelPicker = mountRendererModelPicker(
    composerId,
    onSelectModel,
    onSelectThinking,
    onRefreshModels,
  );
  const permissionModePicker = mountRendererPermissionModePicker(
    composerId,
    onSelectPermissionMode,
  );
  const credits = mountRendererCreditsControl(composerId);
  const composerIndicators = mountRendererComposerIndicators(composer);

  const toolbar = sendButton.parentElement;
  const harnessCommands = mountRendererHarnessCommandControl(
    toolbar ?? composer,
    trailingActionAnchor(sendButton),
    onOpenCommandMenu,
  );

  const permissionParent = nativePermissionModeControl?.element.parentElement;
  if (permissionParent && nativePermissionModeControl && nativePermissionModeControlVerified) {
    permissionParent.insertBefore(permissionModePicker.root, nativePermissionModeControl.element);
  } else {
    composer.append(permissionModePicker.root);
  }

  if (!toolbar) composer.append(modelPicker.root, picker.root);
  const control: ComposerAgentControl = {
    composer,
    composerId,
    root: picker.root,
    picker,
    setPlugins(plugins: readonly HarnessPluginDescriptor[]) {
      // Rendering can produce a new array (and remote presentation objects)
      // without changing the catalog. Replacing the picker closes its popover.
      const current = control.picker.plugins;
      if (
        current === plugins ||
        (current.length === plugins.length &&
          current.every((plugin, index) => {
            const next = plugins[index];
            return (
              plugin === next ||
              (next !== undefined &&
                plugin.id === next.id &&
                plugin.name === next.name &&
                plugin.icon === next.icon &&
                JSON.stringify(plugin.iconStyle) === JSON.stringify(next.iconStyle))
            );
          }))
      ) {
        return;
      }
      const next = mountRendererAgentPicker(
        composerId,
        ["codex", ...plugins.map(({ id }) => id)],
        onSelect,
        onDownload,
        onOpenProviderPicker,
        undefined,
        plugins,
        onHandoff,
      );
      control.picker.root.replaceWith(next.root);
      control.picker.dispose();
      control.picker = next;
      control.root = next.root;
    },
    modelPicker,
    permissionModePicker,
    nativeModelControl,
    nativePermissionModeControl,
    nativeContextUsageControl,
    nativePermissionModeControlVerified,
    credits,
    composerIndicators,
    usage: null,
    harnessCommands,
    sendButton,
    sendDisabledBeforeSwitch: null,
  };
  refreshTrailingClusterPlacement(control);
  refreshUsagePlacement(control);
  refreshCreditsPlacement(control);
  control.stopCompactLayout = observeRendererCompactComposer(composer);
  return control;
}

function nativeSendDisabled(button: HTMLButtonElement, fallback: boolean): boolean {
  const key = Object.getOwnPropertyNames(button).find((name) => name.startsWith("__reactProps$"));
  const props: unknown = key ? Object.getOwnPropertyDescriptor(button, key)?.value : undefined;
  return typeof props === "object" &&
    props !== null &&
    "disabled" in props &&
    typeof props.disabled === "boolean"
    ? props.disabled
    : fallback;
}

function isModelReadyForSubmission(view: ExternalModelControlView): boolean {
  if (view.status === "selecting" || !catalogModelForRef(view.catalog, view.selected)) return false;
  if (view.thinkingSelectionSupported === false) return true;
  const options = thinkingOptionsForModel(view.catalog, view.selected);
  return options.length === 0 || options.some(({ id }) => id === view.selectedThinkingOptionId);
}

/**
 * Returns whether this Composer is ready to submit to an external Harness:
 * not Codex, Adapter ready, and no codexhost submission blocker.
 */
export function renderComposerAgentControl(
  control: ComposerAgentControl,
  state: { agent: RendererAgent; phase: ComposerAgentPhase },
  adapterState: RendererAdapterStatus["state"],
  switching: boolean,
  availability: Partial<Record<ExternalRendererAgent, PickerAgentAvailability>> = {},
  modelView: ExternalModelControlView = { status: "idle" },
  permissionModeView: RendererPermissionModeControlView = { status: "idle" },
  usage: ThreadUsageSnapshot | null = null,
  accountCredits: AccountCreditsSnapshot | null = null,
  locale: RendererSettingsLocale = "en",
  currentCodexAccount: CodexAccountSummary | null = null,
  ownershipError = false,
  accountBalance: AccountBalanceSnapshot | null = null,
  handoffAvailable = false,
  parts?: Pick<ReadonlySet<ComposerControlPart>, "has">,
): boolean {
  const updates = (part: ComposerControlPart): boolean => parts === undefined || parts.has(part);
  const external = state.agent !== "codex";
  const submissionBlocked =
    switching ||
    ownershipError ||
    (external &&
      (adapterState !== "ready" ||
        !isPermissionModeControlReady(permissionModeView) ||
        !isModelReadyForSubmission(modelView)));
  if (updates("submission")) {
    if (submissionBlocked && control.sendDisabledBeforeSwitch === null) {
      control.sendDisabledBeforeSwitch = control.sendButton.disabled;
      control.sendButton.disabled = true;
    } else if (!submissionBlocked && control.sendDisabledBeforeSwitch !== null) {
      // Native blockers may have changed while switching. Restore the latest native props.
      control.sendButton.disabled = nativeSendDisabled(
        control.sendButton,
        control.sendDisabledBeforeSwitch,
      );
      control.sendDisabledBeforeSwitch = null;
    }
  }
  if (updates("agent") || updates("handoff")) {
    renderRendererAgentPicker(
      control.picker,
      state,
      adapterState,
      switching,
      availability,
      currentCodexAccount,
      ownershipError,
      handoffAvailable,
    );
  }
  if (updates("usage") && control.usage === null) {
    control.usage = mountRendererUsageControl(control.composerId, locale);
    if (!updates("native")) refreshUsagePlacement(control);
  }
  const previousPermissionVerified = control.nativePermissionModeControlVerified;
  const previousCreditsAnchored = Boolean(control.credits.anchor?.parentElement);
  if (updates("native")) {
    const hideCodexControls = switching || external;
    reconcileComposerNativeControls(control, hideCodexControls, hideCodexControls);
  }
  if (updates("model")) {
    renderRendererModelPicker(control.modelPicker, modelView, external, state.agent, locale);
  }
  const permissionAnchorChanged =
    previousPermissionVerified !== control.nativePermissionModeControlVerified;
  const permissionModeVisible =
    external &&
    permissionModeView.status !== "idle" &&
    permissionModeView.status !== "loading" &&
    permissionModeView.status !== "unsupported" &&
    control.nativePermissionModeControlVerified;
  if (updates("permission") || permissionAnchorChanged) {
    renderRendererPermissionModePicker(
      control.permissionModePicker,
      permissionModeView,
      permissionModeVisible,
      locale,
    );
  }
  if (updates("usage") || updates("permission") || permissionAnchorChanged) {
    control.composerIndicators?.render(
      permissionModeVisible ? (usage?.composerIndicators ?? []) : [],
      locale,
    );
  }
  if (updates("usage") && control.usage) {
    renderRendererUsageControl(control.usage, usage, locale);
  }
  if (updates("commands")) {
    control.harnessCommands.setLocale(locale);
    const root = control.harnessCommands.root;
    if (root.hidden === external) root.hidden = !external;
    const display = external ? "inline-flex" : "none";
    if (root.style.display !== display) root.style.display = display;
  }
  if (
    updates("credits") ||
    previousCreditsAnchored !== Boolean(control.credits.anchor?.parentElement)
  ) {
    renderRendererCreditsControl(control.credits, accountCredits, locale, accountBalance);
  }
  return external && !submissionBlocked;
}

export function disposeComposerAgentControl(control: ComposerAgentControl): void {
  control.stopCompactLayout?.();
  if (control.sendDisabledBeforeSwitch !== null) {
    control.sendButton.disabled = nativeSendDisabled(
      control.sendButton,
      control.sendDisabledBeforeSwitch,
    );
  }
  restoreNativeControl(control.nativeModelControl);
  restoreNativeControl(control.nativeContextUsageControl);
  restoreNativeControl(control.nativePermissionModeControl);
  control.composerIndicators?.dispose();
  control.credits.dispose();
  control.usage?.dispose();
  control.usage = null;
  control.harnessCommands.dispose();
  control.permissionModePicker.dispose();
  control.modelPicker.dispose();
  control.picker.dispose();
}
