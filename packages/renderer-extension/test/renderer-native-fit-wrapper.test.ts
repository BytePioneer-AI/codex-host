// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  disposeComposerAgentControl,
  mountComposerAgentControl,
  reconcileComposerNativeControls,
  renderComposerAgentControl,
  type ComposerAgentControl,
} from "../src/renderer-composer-dom.js";
import { NATIVE_COMPOSER_REQUEST_ATTRIBUTES } from "../src/renderer-composer-request.js";
import {
  findNativeFitControlGroup,
  findNativeFitControlWrapper,
} from "../src/renderer-native-fit-wrapper.js";
import {
  FIT_WRAPPER_MODE_ATTRIBUTE,
  FIT_WRAPPER_SIZER_ATTRIBUTE,
} from "../src/renderer-trigger-chip-style.js";

const PROBE_MUTATION_ATTRIBUTE_FILTER = [
  "hidden",
  "aria-hidden",
  "aria-label",
  "type",
  "data-codex-composer-root",
  ...NATIVE_COMPOSER_REQUEST_ATTRIBUTES,
];

function attachPermissionFiber(button: HTMLButtonElement): void {
  const owner = {
    memoizedProps: {
      showPermissionsModeDropdown: true,
      permissionsHostId: "local",
      permissionsCwdOverride: null,
    },
    return: null,
  };
  const fiber = {
    memoizedProps: {
      "data-composer-navigation-target": "permissions",
      "aria-haspopup": "menu",
    },
    return: owner,
  };
  Object.defineProperty(button, "__reactFiber$test", { value: fiber, configurable: true });
}

function attachModelFiber(button: HTMLButtonElement): void {
  const owner = {
    memoizedProps: {
      onSelectModel: () => {},
      reasoningEffort: "high",
      onCommitPower: () => {},
      powerSelections: [],
    },
    return: null,
  };
  const fiber = {
    memoizedProps: {
      "data-composer-navigation-target": "reasoning",
      "aria-haspopup": "menu",
    },
    return: owner,
  };
  Object.defineProperty(button, "__reactFiber$test", { value: fiber, configurable: true });
}

interface FitWrapperFixture {
  wrapper: HTMLSpanElement;
  slot: HTMLSpanElement;
  overlay: HTMLSpanElement;
  sizer: HTMLSpanElement;
}

function createNativeFitWrapper(labelText: string, button: HTMLButtonElement): FitWrapperFixture {
  const wrapper = document.createElement("span");
  wrapper.style.position = "relative";
  wrapper.style.display = "flex";

  const slot = document.createElement("span");
  const overlay = document.createElement("span");
  overlay.style.position = "absolute";
  overlay.style.inset = "0";
  overlay.style.display = "flex";
  overlay.append(button);
  slot.append(overlay);

  const sizer = document.createElement("span");
  sizer.setAttribute("aria-hidden", "true");
  sizer.style.visibility = "hidden";
  sizer.textContent = labelText;

  wrapper.append(slot, sizer);
  return { wrapper, slot, overlay, sizer };
}

function createNativeFitGroup(
  children: readonly HTMLElement[],
  options: { flexGrow?: string } = {},
): { groupOuter: HTMLDivElement; groupInner: HTMLDivElement } {
  const groupOuter = document.createElement("div");
  groupOuter.style.minWidth = "min-content";
  if (options.flexGrow !== undefined) groupOuter.style.flexGrow = options.flexGrow;

  const groupInner = document.createElement("div");
  groupInner.style.display = "flex";
  groupInner.style.minWidth = "min-content";
  groupInner.append(...children);

  groupOuter.append(groupInner);
  return { groupOuter, groupInner };
}

function createNativeContextUsage(): {
  leadingSlot: HTMLSpanElement;
  contextWrapper: HTMLSpanElement;
  contextIndicator: HTMLSpanElement;
} {
  // Mirrors Desktop's `leading` container-query slot around the context ring.
  const leadingSlot = document.createElement("span");
  const contextWrapper = document.createElement("span");
  const contextIndicator = document.createElement("span");
  contextIndicator.setAttribute("role", "img");
  contextIndicator.setAttribute("aria-label", "Context usage: 25%");
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.append(
    document.createElementNS("http://www.w3.org/2000/svg", "circle"),
    document.createElementNS("http://www.w3.org/2000/svg", "circle"),
  );
  contextIndicator.append(svg);
  contextWrapper.append(contextIndicator);
  leadingSlot.append(contextWrapper);
  return { leadingSlot, contextWrapper, contextIndicator };
}

function mountFitComposer(
  options: {
    withContextUsage?: boolean;
    withVoiceButton?: boolean;
    nestedSendWrapper?: boolean;
  } = {},
) {
  const { withContextUsage = false, withVoiceButton = false, nestedSendWrapper = true } = options;
  const composer = document.createElement("div");
  composer.setAttribute("data-codex-composer-root", "");

  const footerRow = document.createElement("div");
  footerRow.style.display = "flex";

  const leadingContents = document.createElement("div");
  leadingContents.style.display = "contents";
  const addContext = document.createElement("button");
  addContext.type = "button";
  addContext.textContent = "+";

  const nativePermissionButton = document.createElement("button");
  nativePermissionButton.type = "button";
  nativePermissionButton.setAttribute("aria-haspopup", "menu");
  nativePermissionButton.setAttribute("data-composer-navigation-target", "permissions");
  attachPermissionFiber(nativePermissionButton);
  const permissionFit = createNativeFitWrapper("Default permissions", nativePermissionButton);
  leadingContents.append(addContext, permissionFit.wrapper);

  const nativeModelButton = document.createElement("button");
  nativeModelButton.type = "button";
  nativeModelButton.setAttribute("aria-haspopup", "menu");
  nativeModelButton.setAttribute("data-composer-navigation-target", "reasoning");
  attachModelFiber(nativeModelButton);
  const modelFit = createNativeFitWrapper("GPT-5.3 Codex · High", nativeModelButton);

  let contextParts: ReturnType<typeof createNativeContextUsage> | null = null;
  if (withContextUsage) {
    contextParts = createNativeContextUsage();
    modelFit.overlay.insertBefore(contextParts.leadingSlot, nativeModelButton);
  }

  const trailingActions = document.createElement("div");
  trailingActions.style.display = "flex";
  let voiceButton: HTMLButtonElement | null = null;
  if (withVoiceButton) {
    voiceButton = document.createElement("button");
    voiceButton.type = "button";
    voiceButton.setAttribute("aria-label", "Dictate");
    trailingActions.append(voiceButton);
  }
  const sendButton = document.createElement("button");
  sendButton.type = "submit";
  sendButton.setAttribute("aria-label", "Send");
  let sendWrapper: HTMLDivElement | null = null;
  if (nestedSendWrapper) {
    sendWrapper = document.createElement("div");
    sendWrapper.append(sendButton);
    trailingActions.append(sendWrapper);
  } else {
    trailingActions.append(sendButton);
  }

  footerRow.append(leadingContents, modelFit.wrapper, trailingActions);
  composer.append(footerRow);
  document.body.append(composer);

  const control = mountComposerAgentControl(
    composer,
    "composer-fit-1",
    sendButton,
    ["codex", "claude-code"],
    vi.fn(),
    vi.fn(),
    vi.fn(),
    vi.fn(),
    vi.fn(),
    vi.fn(),
    vi.fn(),
  );

  return {
    composer,
    footerRow,
    leadingContents,
    trailingActions,
    voiceButton,
    sendWrapper,
    sendButton,
    nativePermissionButton,
    permissionFit,
    nativeModelButton,
    modelFit,
    contextParts,
    control,
  };
}

function collectProbeMutations(target: Node, run: () => void): MutationRecord[] {
  const observer = new MutationObserver(() => {});
  observer.observe(target, {
    attributes: true,
    attributeFilter: PROBE_MUTATION_ATTRIBUTE_FILTER,
    characterData: true,
    childList: true,
    subtree: true,
  });
  try {
    run();
    return observer.takeRecords();
  } finally {
    observer.disconnect();
  }
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  document.head.replaceChildren();
});

describe("Composer native fit-control wrapper handling", () => {
  it("respects Desktop visibility changes before and after a picker substitution", () => {
    const { control, nativeModelButton, nativePermissionButton } = mountFitComposer();
    nativeModelButton.hidden = true;
    nativePermissionButton.setAttribute("aria-hidden", "false");
    reconcileComposerNativeControls(control, true, true);
    expect(nativePermissionButton.hidden).toBe(true);
    expect(nativeModelButton.getAttribute("aria-hidden")).toBe("true");

    reconcileComposerNativeControls(control, false, false);
    expect(nativeModelButton.hidden).toBe(true);
    expect(nativeModelButton.hasAttribute("aria-hidden")).toBe(false);
    expect(nativePermissionButton.hidden).toBe(false);
    expect(nativePermissionButton.getAttribute("aria-hidden")).toBe("false");

    nativeModelButton.hidden = false;
    nativePermissionButton.hidden = true;
    reconcileComposerNativeControls(control, false, false);
    disposeComposerAgentControl(control);
    expect(nativeModelButton.hidden).toBe(false);
    expect(nativePermissionButton.hidden).toBe(true);
  });

  it("escapes permissions fit-wrapper, collapses empty fit-wrappers via owned attributes, and emits zero mutations when idle", () => {
    const fixture = mountFitComposer();
    const {
      composer,
      control,
      leadingContents,
      permissionFit,
      modelFit,
      nativePermissionButton,
      nativeModelButton,
    } = fixture;

    reconcileComposerNativeControls(control, true, true);

    // Credits, permission picker, and composer indicators must live outside the
    // absolute-positioned overlay inside Desktop's fit wrapper.
    expect(control.permissionModePicker.root.parentElement).toBe(leadingContents);
    expect(control.credits.root.parentElement).toBe(leadingContents);
    expect(control.composerIndicators.root.parentElement).toBe(leadingContents);
    expect(permissionFit.overlay.contains(control.credits.root)).toBe(false);
    expect(permissionFit.overlay.contains(control.permissionModePicker.root)).toBe(false);
    expect(permissionFit.overlay.contains(control.composerIndicators.root)).toBe(false);
    expect(control.credits.root.nextElementSibling).toBe(control.permissionModePicker.root);
    expect(control.permissionModePicker.root.nextElementSibling).toBe(
      control.composerIndicators.root,
    );
    expect(control.composerIndicators.root.nextElementSibling).toBe(permissionFit.wrapper);

    // Empty native fit-wrappers are hidden through codexhost-owned attributes,
    // without touching Desktop's own `hidden` or `aria-hidden` on the wrappers.
    expect(nativePermissionButton.hidden).toBe(true);
    expect(permissionFit.wrapper.getAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe("hidden");
    expect(permissionFit.wrapper.hidden).toBe(false);

    expect(nativeModelButton.hidden).toBe(true);
    expect(modelFit.wrapper.getAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe("spacer");
    expect(modelFit.sizer.getAttribute(FIT_WRAPPER_SIZER_ATTRIBUTE)).toBe("hidden");
    expect(modelFit.wrapper.hidden).toBe(false);

    // A second identical pass must not trigger MutationObserver rescans.
    const idleMutations = collectProbeMutations(composer, () => {
      reconcileComposerNativeControls(control, true, true);
    });
    expect(idleMutations).toEqual([]);

    // Switching back to native Codex restores both fit-wrappers cleanly while
    // keeping credits outside the native permissions overlay.
    reconcileComposerNativeControls(control, false, false);

    expect(nativePermissionButton.hidden).toBe(false);
    expect(permissionFit.wrapper.hasAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe(false);
    expect(nativeModelButton.hidden).toBe(false);
    expect(modelFit.wrapper.hasAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe(false);
    expect(modelFit.sizer.hasAttribute(FIT_WRAPPER_SIZER_ATTRIBUTE)).toBe(false);
    expect(control.credits.root.parentElement).toBe(leadingContents);
    expect(permissionFit.overlay.contains(control.credits.root)).toBe(false);

    // Desktop's own later `hidden` or inline style updates on native wrappers
    // must never be undone by native Codex reconciliation.
    permissionFit.wrapper.hidden = true;
    modelFit.wrapper.style.minWidth = "120px";
    reconcileComposerNativeControls(control, false, false);
    expect(permissionFit.wrapper.hidden).toBe(true);
    expect(modelFit.wrapper.style.minWidth).toBe("120px");

    disposeComposerAgentControl(control);
  });

  it.each([
    { label: "without Voice button (nested Send wrapper)", withVoiceButton: false },
    { label: "with Voice button (nested Send wrapper)", withVoiceButton: true },
  ])(
    "handles Model fit-wrapper spacer <-> collapsed transitions and anchors Model, Usage, and Commands outside shrink-0 FooterActions ($label)",
    ({ withVoiceButton }) => {
      const fixture = mountFitComposer({
        withContextUsage: false,
        withVoiceButton,
        nestedSendWrapper: true,
      });
      const {
        composer,
        footerRow,
        control,
        modelFit,
        trailingActions,
        sendWrapper,
        nativeModelButton,
      } = fixture;
      const expectedTrailingContainer = withVoiceButton ? trailingActions : sendWrapper!;

      // Render once as an external Harness so control.usage is mounted.
      renderComposerAgentControl(
        control,
        { agent: "claude-code", phase: "ready" },
        "ready",
        false,
        {},
        { status: "ready" },
        { status: "ready" },
        { totalTokens: 12_000 },
        { usedPercent: 5, periodType: "weekly" },
      );

      // Initially no context ring -> Model fit-wrapper becomes a 0-min-width flex spacer
      // while Model, Usage, and Commands share the outer shrinkable row before FooterActions
      // and the fixed-width Agent picker stays inside FooterActions.
      expect(modelFit.wrapper.getAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe("spacer");
      expect(modelFit.sizer.getAttribute(FIT_WRAPPER_SIZER_ATTRIBUTE)).toBe("hidden");
      expect(control.picker.root.parentElement).toBe(expectedTrailingContainer);
      expect(control.modelPicker.root.parentElement).toBe(footerRow);
      expect(control.modelPicker.root.nextElementSibling).toBe(trailingActions);
      expect(control.usage?.root.parentElement).toBe(footerRow);
      expect(control.usage?.root.nextElementSibling).toBe(control.modelPicker.root);
      expect(control.harnessCommands.root.parentElement).toBe(footerRow);
      expect(control.harnessCommands.root.nextElementSibling).toBe(control.usage!.root);
      expect(trailingActions.contains(control.modelPicker.root)).toBe(false);
      expect(trailingActions.contains(control.usage!.root)).toBe(false);
      expect(trailingActions.contains(control.harnessCommands.root)).toBe(false);

      // Later (after turn 1), Desktop mounts the native Context Usage ring inside Model's fit-wrapper.
      const lateContext = createNativeContextUsage();
      modelFit.overlay.insertBefore(lateContext.leadingSlot, nativeModelButton);

      reconcileComposerNativeControls(control, true, true);

      // Model fit-wrapper switches to collapsed mode so the context ring stays visible
      // while the invisible native model sizer stays hidden; outer trailing controls stay put.
      expect(nativeModelButton.hidden).toBe(true);
      expect(modelFit.wrapper.getAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe("collapsed");
      expect(modelFit.sizer.getAttribute(FIT_WRAPPER_SIZER_ATTRIBUTE)).toBe("hidden");
      expect(control.modelPicker.root.parentElement).toBe(footerRow);
      expect(control.modelPicker.root.nextElementSibling).toBe(trailingActions);
      expect(control.usage?.root.parentElement).toBe(footerRow);
      expect(control.usage?.root.nextElementSibling).toBe(control.modelPicker.root);
      expect(control.harnessCommands.root.parentElement).toBe(footerRow);
      expect(control.harnessCommands.root.nextElementSibling).toBe(control.usage!.root);
      expect(modelFit.overlay.contains(control.usage!.root)).toBe(false);

      // Idle collapsed pass must also emit zero probe mutations.
      const idleCollapsedMutations = collectProbeMutations(composer, () => {
        reconcileComposerNativeControls(control, true, true);
      });
      expect(idleCollapsedMutations).toEqual([]);

      // When the context ring unmounts while still external, Model wrapper returns to spacer
      // while Model, Usage, and Commands remain anchored in the outer row.
      lateContext.leadingSlot.remove();
      reconcileComposerNativeControls(control, true, true);
      expect(modelFit.wrapper.getAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe("spacer");
      expect(modelFit.sizer.getAttribute(FIT_WRAPPER_SIZER_ATTRIBUTE)).toBe("hidden");
      expect(control.modelPicker.root.parentElement).toBe(footerRow);
      expect(control.usage?.root.parentElement).toBe(footerRow);
      expect(control.usage?.root.nextElementSibling).toBe(control.modelPicker.root);

      // Re-attach context, switch back to native Codex, and verify wrapper restoration
      // while keeping Usage in the outer row rather than inside the 16px leadingSlot.
      modelFit.overlay.insertBefore(lateContext.leadingSlot, nativeModelButton);
      reconcileComposerNativeControls(control, true, true);
      reconcileComposerNativeControls(control, false, false);
      expect(modelFit.wrapper.hasAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe(false);
      expect(modelFit.sizer.hasAttribute(FIT_WRAPPER_SIZER_ATTRIBUTE)).toBe(false);
      expect(control.usage?.root.parentElement).toBe(footerRow);
      expect(control.usage?.root.nextElementSibling).toBe(control.modelPicker.root);
      expect(lateContext.leadingSlot.contains(control.usage!.root)).toBe(false);

      // Disposing after collapsing cleans up every owned wrapper attribute.
      reconcileComposerNativeControls(control, true, true);
      disposeComposerAgentControl(control);
      expect(modelFit.wrapper.hasAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe(false);
      expect(modelFit.sizer.hasAttribute(FIT_WRAPPER_SIZER_ATTRIBUTE)).toBe(false);
      expect(nativeModelButton.hidden).toBe(false);
    },
  );

  it("revalidates cached fit-wrappers when Desktop replaces a sizer, moves a button, or swaps the native button", () => {
    const fixture = mountFitComposer({ withContextUsage: true });
    const {
      control,
      leadingContents,
      permissionFit,
      modelFit,
      nativePermissionButton,
      nativeModelButton,
    } = fixture;

    reconcileComposerNativeControls(control, true, true);
    expect(modelFit.sizer.getAttribute(FIT_WRAPPER_SIZER_ATTRIBUTE)).toBe("hidden");

    // 1. Desktop replaces the Model sizer span while keeping wrapper and button connected.
    const replacementSizer = document.createElement("span");
    replacementSizer.setAttribute("aria-hidden", "true");
    replacementSizer.style.visibility = "hidden";
    replacementSizer.textContent = "GPT-5.4 · Extra High";
    modelFit.sizer.replaceWith(replacementSizer);

    reconcileComposerNativeControls(control, true, true);
    expect(modelFit.sizer.hasAttribute(FIT_WRAPPER_SIZER_ATTRIBUTE)).toBe(false);
    expect(replacementSizer.getAttribute(FIT_WRAPPER_SIZER_ATTRIBUTE)).toBe("hidden");

    // 2. Desktop moves the same Permissions button into a new fit-wrapper while the
    //    old wrapper stays connected in the DOM.
    const nextPermissionFit = createNativeFitWrapper("Full access", nativePermissionButton);
    leadingContents.append(nextPermissionFit.wrapper);

    reconcileComposerNativeControls(control, true, true);
    expect(permissionFit.wrapper.hasAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe(false);
    expect(nextPermissionFit.wrapper.getAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe("hidden");
    expect(control.credits.root.nextElementSibling).toBe(control.permissionModePicker.root);
    expect(control.permissionModePicker.root.nextElementSibling).toBe(
      control.composerIndicators.root,
    );
    expect(control.composerIndicators.root.nextElementSibling).toBe(nextPermissionFit.wrapper);

    // 3. Desktop replaces the native Model button while hidden.
    const replacementModelButton = document.createElement("button");
    replacementModelButton.type = "button";
    replacementModelButton.setAttribute("aria-haspopup", "menu");
    replacementModelButton.setAttribute("data-composer-navigation-target", "reasoning");
    attachModelFiber(replacementModelButton);
    nativeModelButton.replaceWith(replacementModelButton);

    reconcileComposerNativeControls(control, true, true);
    expect(nativeModelButton.hidden).toBe(false);
    expect(replacementModelButton.hidden).toBe(true);
    expect(modelFit.wrapper.getAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe("collapsed");
    expect(replacementSizer.getAttribute(FIT_WRAPPER_SIZER_ATTRIBUTE)).toBe("hidden");

    // 4. Desktop removes the Permissions sizer, reconciles once (temporary miss),
    //    then reinserts a replacement sizer under the same wrapper without moving
    //    the button. Rediscovery must immediately re-escape the overlay.
    nextPermissionFit.sizer.remove();
    reconcileComposerNativeControls(control, true, true);
    expect(nextPermissionFit.wrapper.hasAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe(false);
    expect(control.permissionModePicker.root.parentElement).toBe(nextPermissionFit.overlay);
    expect(control.credits.root.parentElement).toBe(nextPermissionFit.overlay);

    const restoredPermissionSizer = document.createElement("span");
    restoredPermissionSizer.setAttribute("aria-hidden", "true");
    restoredPermissionSizer.style.visibility = "hidden";
    restoredPermissionSizer.textContent = "Full access";
    nextPermissionFit.wrapper.append(restoredPermissionSizer);

    reconcileComposerNativeControls(control, true, true);
    expect(nextPermissionFit.wrapper.getAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe("hidden");
    expect(control.permissionModePicker.root.parentElement).toBe(leadingContents);
    expect(control.permissionModePicker.root.nextElementSibling).toBe(
      control.composerIndicators.root,
    );
    expect(control.composerIndicators.root.nextElementSibling).toBe(nextPermissionFit.wrapper);
    expect(control.credits.root.parentElement).toBe(leadingContents);
    expect(control.credits.root.nextElementSibling).toBe(control.permissionModePicker.root);
    expect(nextPermissionFit.overlay.contains(control.credits.root)).toBe(false);
    expect(nextPermissionFit.overlay.contains(control.permissionModePicker.root)).toBe(false);

    disposeComposerAgentControl(control);
    expect(replacementModelButton.hidden).toBe(false);
    expect(modelFit.wrapper.hasAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe(false);
    expect(replacementSizer.hasAttribute(FIT_WRAPPER_SIZER_ATTRIBUTE)).toBe(false);
    expect(nextPermissionFit.wrapper.hasAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe(false);
  });

  it("ignores nearer non-shell absolute spans when locating the outer fit-wrapper", () => {
    const composer = document.createElement("div");
    composer.setAttribute("data-codex-composer-root", "");
    const button = document.createElement("button");
    const innerAbsolute = document.createElement("span");
    innerAbsolute.style.position = "absolute";
    innerAbsolute.append(button);

    const wrapper = document.createElement("span");
    wrapper.style.position = "relative";
    const slot = document.createElement("span");
    const overlay = document.createElement("span");
    overlay.style.position = "absolute";
    overlay.append(innerAbsolute);
    slot.append(overlay);
    const sizer = document.createElement("span");
    sizer.setAttribute("aria-hidden", "true");
    sizer.style.visibility = "hidden";
    wrapper.append(slot, sizer);
    composer.append(wrapper);
    document.body.append(composer);

    const matched = findNativeFitControlWrapper(button, composer);
    expect(matched?.wrapper).toBe(wrapper);
    expect(matched?.overlay).toBe(overlay);
    expect(matched?.sizer).toBe(sizer);
  });

  it("falls back cleanly when native controls are not wrapped in a fit-control shell", () => {
    const composer = document.createElement("div");
    composer.setAttribute("data-codex-composer-root", "");

    const toolbar = document.createElement("div");
    toolbar.style.display = "flex";

    const nativePermissionButton = document.createElement("button");
    nativePermissionButton.type = "button";
    nativePermissionButton.setAttribute("aria-haspopup", "menu");
    nativePermissionButton.setAttribute("data-composer-navigation-target", "permissions");
    attachPermissionFiber(nativePermissionButton);

    const nativeModelButton = document.createElement("button");
    nativeModelButton.type = "button";
    nativeModelButton.setAttribute("aria-haspopup", "menu");
    nativeModelButton.setAttribute("data-composer-navigation-target", "reasoning");
    attachModelFiber(nativeModelButton);

    const sendButton = document.createElement("button");
    sendButton.type = "submit";
    sendButton.setAttribute("aria-label", "Send");

    toolbar.append(nativePermissionButton, nativeModelButton, sendButton);
    composer.append(toolbar);
    document.body.append(composer);

    const control: ComposerAgentControl = mountComposerAgentControl(
      composer,
      "composer-plain-1",
      sendButton,
      ["codex", "claude-code"],
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
    );

    reconcileComposerNativeControls(control, true, true);

    const styleSpy = vi.spyOn(window, "getComputedStyle");
    reconcileComposerNativeControls(control, true, true);
    expect(styleSpy).not.toHaveBeenCalled();
    styleSpy.mockRestore();

    expect(toolbar.hidden).toBe(false);
    expect(toolbar.hasAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe(false);
    expect(nativePermissionButton.hidden).toBe(true);
    expect(nativeModelButton.hidden).toBe(true);
    expect(control.credits.root.parentElement).toBe(toolbar);
    expect(control.permissionModePicker.root.parentElement).toBe(toolbar);
    expect(control.permissionModePicker.root.nextElementSibling).toBe(
      control.composerIndicators.root,
    );
    expect(control.composerIndicators.root.nextElementSibling).toBe(nativePermissionButton);

    disposeComposerAgentControl(control);
    expect(nativePermissionButton.hidden).toBe(false);
    expect(nativeModelButton.hidden).toBe(false);
  });

  it("escapes Desktop's leading min-w-min fit-group container without mutating it or disturbing Desktop siblings", () => {
    const fixture = mountFitComposer({ withVoiceButton: true });
    const { composer, leadingContents, permissionFit, nativePermissionButton, control } = fixture;

    const planPill = document.createElement("button");
    planPill.type = "button";
    planPill.textContent = "Plan";
    const { groupOuter, groupInner } = createNativeFitGroup([permissionFit.wrapper, planPill], {
      flexGrow: "2",
    });
    leadingContents.append(groupOuter);

    reconcileComposerNativeControls(control, true, true);

    expect(control.credits.root.parentElement).toBe(leadingContents);
    expect(control.permissionModePicker.root.parentElement).toBe(leadingContents);
    expect(control.composerIndicators.root.parentElement).toBe(leadingContents);
    expect(groupOuter.contains(control.credits.root)).toBe(false);
    expect(groupOuter.contains(control.permissionModePicker.root)).toBe(false);
    expect(groupOuter.contains(control.composerIndicators.root)).toBe(false);
    expect(control.credits.root.nextElementSibling).toBe(control.permissionModePicker.root);
    expect(control.permissionModePicker.root.nextElementSibling).toBe(
      control.composerIndicators.root,
    );
    expect(control.composerIndicators.root.nextElementSibling).toBe(groupOuter);

    // Only the native fit-wrapper is hidden; Desktop's fit-group and siblings stay untouched.
    expect(nativePermissionButton.hidden).toBe(true);
    expect(permissionFit.wrapper.getAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe("hidden");
    expect(groupOuter.hidden).toBe(false);
    expect(groupOuter.hasAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe(false);
    expect(groupInner.hidden).toBe(false);
    expect(groupInner.hasAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe(false);
    expect(planPill.parentElement).toBe(groupInner);
    expect(planPill.hidden).toBe(false);

    // Idle reconcile must emit zero probe mutations and perform zero style flushes.
    const styleSpy = vi.spyOn(window, "getComputedStyle");
    const idleMutations = collectProbeMutations(composer, () => {
      reconcileComposerNativeControls(control, true, true);
    });
    expect(idleMutations).toEqual([]);
    expect(styleSpy).not.toHaveBeenCalled();
    styleSpy.mockRestore();

    // Switching back to native Codex restores the fit-wrapper while keeping Credits outside.
    reconcileComposerNativeControls(control, false, false);
    expect(nativePermissionButton.hidden).toBe(false);
    expect(permissionFit.wrapper.hasAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe(false);
    expect(control.credits.root.parentElement).toBe(leadingContents);
    expect(groupOuter.contains(control.credits.root)).toBe(false);
    expect(planPill.parentElement).toBe(groupInner);

    const idleCodexMutations = collectProbeMutations(composer, () => {
      reconcileComposerNativeControls(control, false, false);
    });
    expect(idleCodexMutations).toEqual([]);

    disposeComposerAgentControl(control);
  });

  it("revalidates cached fit-wrappers when Desktop wraps, unwraps, or replaces the leading fit-group", () => {
    const fixture = mountFitComposer();
    const { composer, leadingContents, permissionFit, control } = fixture;

    reconcileComposerNativeControls(control, true, true);
    expect(control.composerIndicators.root.nextElementSibling).toBe(permissionFit.wrapper);

    // 1. Desktop dynamically wraps the Permissions fit-wrapper in a fit-group container.
    const { groupOuter, groupInner } = createNativeFitGroup([permissionFit.wrapper], {
      flexGrow: "2",
    });
    leadingContents.append(groupOuter);

    reconcileComposerNativeControls(control, true, true);
    expect(control.credits.root.parentElement).toBe(leadingContents);
    expect(control.permissionModePicker.root.parentElement).toBe(leadingContents);
    expect(control.composerIndicators.root.parentElement).toBe(leadingContents);
    expect(control.credits.root.nextElementSibling).toBe(control.permissionModePicker.root);
    expect(control.permissionModePicker.root.nextElementSibling).toBe(
      control.composerIndicators.root,
    );
    expect(control.composerIndicators.root.nextElementSibling).toBe(groupOuter);
    expect(
      collectProbeMutations(composer, () => reconcileComposerNativeControls(control, true, true)),
    ).toEqual([]);

    // 2. Desktop replaces the outer group div around the same inner flex container.
    const replacementOuter = document.createElement("div");
    replacementOuter.style.minWidth = "min-content";
    replacementOuter.style.flexGrow = "2";
    groupOuter.replaceWith(replacementOuter);
    replacementOuter.append(groupInner);

    reconcileComposerNativeControls(control, true, true);
    expect(control.composerIndicators.root.nextElementSibling).toBe(replacementOuter);

    // 3. Desktop unwraps the fit-wrapper back out of the group container.
    replacementOuter.replaceWith(permissionFit.wrapper);

    reconcileComposerNativeControls(control, true, true);
    expect(control.permissionModePicker.root.parentElement).toBe(leadingContents);
    expect(control.composerIndicators.root.nextElementSibling).toBe(permissionFit.wrapper);
    expect(
      collectProbeMutations(composer, () => reconcileComposerNativeControls(control, true, true)),
    ).toEqual([]);

    disposeComposerAgentControl(control);
  });

  it.each([
    {
      label: "native Model control absent, with Voice",
      modelKind: "absent" as const,
      withVoiceButton: true,
    },
    {
      label: "native Model control absent, without Voice (nested Send)",
      modelKind: "absent" as const,
      withVoiceButton: false,
    },
    {
      label: "native Model button without fit-wrapper (nested in FooterAction), with Voice",
      modelKind: "bare" as const,
      withVoiceButton: true,
    },
    {
      label: "native Model button without fit-wrapper, without Voice (nested Send)",
      modelKind: "bare" as const,
      withVoiceButton: false,
    },
  ])(
    "escapes shrink-0 FooterActions through display:contents wrappers when leading fit-group grows ($label)",
    ({ modelKind, withVoiceButton }) => {
      const composer = document.createElement("div");
      composer.setAttribute("data-codex-composer-root", "");

      const footerRow = document.createElement("div");
      footerRow.style.display = "flex";

      const leadingContents = document.createElement("div");
      leadingContents.style.display = "contents";
      const addContext = document.createElement("button");
      addContext.type = "button";
      addContext.textContent = "+";

      const nativePermissionButton = document.createElement("button");
      nativePermissionButton.type = "button";
      nativePermissionButton.setAttribute("aria-haspopup", "menu");
      nativePermissionButton.setAttribute("data-composer-navigation-target", "permissions");
      attachPermissionFiber(nativePermissionButton);
      const permissionFit = createNativeFitWrapper("Default permissions", nativePermissionButton);
      const { groupOuter } = createNativeFitGroup([permissionFit.wrapper], { flexGrow: "2" });
      leadingContents.append(addContext, groupOuter);

      const trailingControls = document.createElement("div");
      trailingControls.style.display = "contents";

      let bareModelButton: HTMLButtonElement | null = null;
      let modelActionWrapper: HTMLDivElement | null = null;
      if (modelKind === "bare") {
        // Mirrors Desktop's FooterExpandingControls > FooterAction (both display: contents).
        const expandingControls = document.createElement("div");
        expandingControls.style.display = "contents";
        modelActionWrapper = document.createElement("div");
        modelActionWrapper.style.display = "contents";
        bareModelButton = document.createElement("button");
        bareModelButton.type = "button";
        bareModelButton.setAttribute("aria-haspopup", "menu");
        bareModelButton.setAttribute("data-composer-navigation-target", "reasoning");
        attachModelFiber(bareModelButton);
        modelActionWrapper.append(bareModelButton);
        expandingControls.append(modelActionWrapper);
        trailingControls.append(expandingControls);
      }

      const footerControls = document.createElement("div");
      footerControls.style.display = "contents";

      const trailingActions = document.createElement("div");
      trailingActions.style.display = "flex";
      let voiceButton: HTMLButtonElement | null = null;
      if (withVoiceButton) {
        voiceButton = document.createElement("button");
        voiceButton.type = "button";
        voiceButton.setAttribute("aria-label", "Dictate");
        trailingActions.append(voiceButton);
      }
      const sendWrapper = document.createElement("div");
      const sendButton = document.createElement("button");
      sendButton.type = "submit";
      sendButton.setAttribute("aria-label", "Send");
      sendWrapper.append(sendButton);
      trailingActions.append(sendWrapper);

      footerControls.append(trailingActions);
      trailingControls.append(footerControls);
      footerRow.append(leadingContents, trailingControls);
      composer.append(footerRow);
      document.body.append(composer);

      const control = mountComposerAgentControl(
        composer,
        `composer-fit-no-model-${modelKind}-${withVoiceButton ? "voice" : "send"}`,
        sendButton,
        ["codex", "claude-code"],
        vi.fn(),
        vi.fn(),
        vi.fn(),
        vi.fn(),
        vi.fn(),
        vi.fn(),
        vi.fn(),
      );

      renderComposerAgentControl(
        control,
        { agent: "claude-code", phase: "ready" },
        "ready",
        false,
        {},
        { status: "ready" },
        { status: "ready" },
        { totalTokens: 12_000 },
        { usedPercent: 5, periodType: "weekly" },
      );

      const expectedAgentContainer = withVoiceButton ? trailingActions : sendWrapper;
      expect(control.picker.root.parentElement).toBe(expectedAgentContainer);
      expect(control.picker.root.nextElementSibling).toBe(
        withVoiceButton ? voiceButton : sendButton,
      );
      expect(control.modelPicker.root.parentElement).toBe(footerControls);
      expect(control.modelPicker.root.nextElementSibling).toBe(trailingActions);
      expect(control.usage?.root.parentElement).toBe(footerControls);
      expect(control.usage?.root.nextElementSibling).toBe(control.modelPicker.root);
      expect(control.harnessCommands.root.parentElement).toBe(footerControls);
      expect(control.harnessCommands.root.nextElementSibling).toBe(control.usage!.root);
      expect(trailingActions.contains(control.modelPicker.root)).toBe(false);
      expect(trailingActions.contains(control.usage!.root)).toBe(false);
      expect(trailingActions.contains(control.harnessCommands.root)).toBe(false);
      if (bareModelButton) {
        expect(bareModelButton.hidden).toBe(true);
        expect(modelActionWrapper?.parentElement?.nextElementSibling).toBe(footerControls);
      }

      // Idle external pass must emit zero probe mutations and perform zero style flushes.
      const styleSpy = vi.spyOn(window, "getComputedStyle");
      const idleMutations = collectProbeMutations(composer, () => {
        reconcileComposerNativeControls(control, true, true);
      });
      expect(idleMutations).toEqual([]);
      expect(styleSpy).not.toHaveBeenCalled();

      // Switching to native Codex keeps idle passes mutation-free and style-read-free.
      reconcileComposerNativeControls(control, false, false);
      if (bareModelButton) expect(bareModelButton.hidden).toBe(false);
      styleSpy.mockClear();
      const idleCodexMutations = collectProbeMutations(composer, () => {
        reconcileComposerNativeControls(control, false, false);
      });
      expect(idleCodexMutations).toEqual([]);
      expect(styleSpy).not.toHaveBeenCalled();
      styleSpy.mockRestore();

      // If Desktop switches footerControls from display:contents to display:flex,
      // the boundary cache invalidates and re-escapes outside footerControls.
      footerControls.style.display = "flex";
      reconcileComposerNativeControls(control, true, true);
      expect(control.modelPicker.root.parentElement).toBe(trailingControls);
      expect(control.modelPicker.root.nextElementSibling).toBe(footerControls);

      disposeComposerAgentControl(control);
      if (bareModelButton) expect(bareModelButton.hidden).toBe(false);
    },
  );

  it("revalidates cached fit-group state when reused DOM nodes change flex-grow or outer child count", () => {
    const composer = document.createElement("div");
    composer.setAttribute("data-codex-composer-root", "");

    const footerRow = document.createElement("div");
    footerRow.style.display = "flex";

    const leadingContents = document.createElement("div");
    leadingContents.style.display = "contents";
    const nativePermissionButton = document.createElement("button");
    nativePermissionButton.type = "button";
    nativePermissionButton.setAttribute("aria-haspopup", "menu");
    nativePermissionButton.setAttribute("data-composer-navigation-target", "permissions");
    attachPermissionFiber(nativePermissionButton);
    const permissionFit = createNativeFitWrapper("Default permissions", nativePermissionButton);
    const { groupOuter, groupInner } = createNativeFitGroup([permissionFit.wrapper], {
      flexGrow: "0",
    });
    // Start with an extra sibling child on groupOuter so initial detection is a miss.
    const extraOuterChild = document.createElement("div");
    groupOuter.append(extraOuterChild);
    leadingContents.append(groupOuter);

    const trailingActions = document.createElement("div");
    trailingActions.style.display = "flex";
    const sendButton = document.createElement("button");
    sendButton.type = "submit";
    sendButton.setAttribute("aria-label", "Send");
    trailingActions.append(sendButton);

    footerRow.append(leadingContents, trailingActions);
    composer.append(footerRow);
    document.body.append(composer);

    const control = mountComposerAgentControl(
      composer,
      "composer-fit-reused-node",
      sendButton,
      ["codex", "claude-code"],
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
    );

    reconcileComposerNativeControls(control, true, true);
    expect(control.permissionModePicker.root.parentElement).toBe(groupInner);
    expect(control.modelPicker.root.parentElement).toBe(trailingActions);

    // 1. Removing the extra outer child turns the cached miss into a matched fit-group.
    extraOuterChild.remove();
    reconcileComposerNativeControls(control, true, true);
    expect(control.permissionModePicker.root.parentElement).toBe(leadingContents);
    expect(control.composerIndicators.root.nextElementSibling).toBe(groupOuter);
    // Still flexGrow: 0 -> Model stays with Agent inside trailingActions.
    expect(control.modelPicker.root.parentElement).toBe(trailingActions);

    // 2. Mutating flex-grow from 0 to 2 on the same groupOuter node invalidates groupGrows.
    groupOuter.style.flexGrow = "2";
    reconcileComposerNativeControls(control, true, true);
    expect(control.modelPicker.root.parentElement).toBe(footerRow);
    expect(control.modelPicker.root.nextElementSibling).toBe(trailingActions);

    // 3. Mutating flex-grow back from 2 to 0 returns Model into trailingActions so ms-auto cannot open a gap.
    groupOuter.style.flexGrow = "0";
    reconcileComposerNativeControls(control, true, true);
    expect(control.modelPicker.root.parentElement).toBe(trailingActions);
    expect(control.modelPicker.root.nextElementSibling).toBe(control.picker.root);

    disposeComposerAgentControl(control);
  });

  it.each([
    { label: "without native Model fit-wrapper", withModelFit: false },
    { label: "with native Model fit-wrapper", withModelFit: true },
  ])(
    "rejects an overlapping fit-group that contains trailing actions without causing MutationObserver churn ($label)",
    ({ withModelFit }) => {
      const composer = document.createElement("div");
      composer.setAttribute("data-codex-composer-root", "");

      const nativePermissionButton = document.createElement("button");
      nativePermissionButton.type = "button";
      nativePermissionButton.setAttribute("aria-haspopup", "menu");
      nativePermissionButton.setAttribute("data-composer-navigation-target", "permissions");
      attachPermissionFiber(nativePermissionButton);
      const permissionFit = createNativeFitWrapper("Default permissions", nativePermissionButton);

      const trailingActions = document.createElement("div");
      trailingActions.style.display = "flex";
      const sendButton = document.createElement("button");
      sendButton.type = "submit";
      sendButton.setAttribute("aria-label", "Send");
      trailingActions.append(sendButton);

      // Synthetic overlapping DOM where the growing fit-group also wraps trailingActions.
      const { groupOuter } = createNativeFitGroup([permissionFit.wrapper, trailingActions], {
        flexGrow: "2",
      });
      const footerRow = document.createElement("div");
      footerRow.style.display = "flex";
      if (withModelFit) {
        const nativeModelButton = document.createElement("button");
        nativeModelButton.type = "button";
        nativeModelButton.setAttribute("aria-haspopup", "menu");
        nativeModelButton.setAttribute("data-composer-navigation-target", "reasoning");
        attachModelFiber(nativeModelButton);
        const modelFit = createNativeFitWrapper("GPT-5.3 Codex · High", nativeModelButton);
        footerRow.append(groupOuter, modelFit.wrapper);
      } else {
        footerRow.append(groupOuter);
      }
      composer.append(footerRow);
      document.body.append(composer);

      const control = mountComposerAgentControl(
        composer,
        `composer-fit-overlap-${withModelFit ? "model" : "nomodel"}`,
        sendButton,
        ["codex", "claude-code"],
        vi.fn(),
        vi.fn(),
        vi.fn(),
        vi.fn(),
        vi.fn(),
        vi.fn(),
        vi.fn(),
      );

      reconcileComposerNativeControls(control, true, true);

      expect(control.composerIndicators.root.nextElementSibling).toBe(groupOuter);
      expect(control.modelPicker.root.parentElement).toBe(trailingActions);
      expect(control.modelPicker.root.nextElementSibling).toBe(control.picker.root);

      const idleMutations = collectProbeMutations(composer, () => {
        reconcileComposerNativeControls(control, true, true);
      });
      expect(idleMutations).toEqual([]);

      disposeComposerAgentControl(control);
    },
  );

  it("keeps trailing controls and Usage together when leading fit-group does not grow, even with standalone native Context", () => {
    const composer = document.createElement("div");
    composer.setAttribute("data-codex-composer-root", "");

    const footerRow = document.createElement("div");
    footerRow.style.display = "flex";

    const leadingContents = document.createElement("div");
    leadingContents.style.display = "contents";
    const nativePermissionButton = document.createElement("button");
    nativePermissionButton.type = "button";
    nativePermissionButton.setAttribute("aria-haspopup", "menu");
    nativePermissionButton.setAttribute("data-composer-navigation-target", "permissions");
    attachPermissionFiber(nativePermissionButton);
    const permissionFit = createNativeFitWrapper("Default permissions", nativePermissionButton);
    const { groupOuter } = createNativeFitGroup([permissionFit.wrapper], { flexGrow: "0" });
    leadingContents.append(groupOuter);

    const standaloneContext = createNativeContextUsage();

    const trailingActions = document.createElement("div");
    trailingActions.style.display = "flex";
    const sendButton = document.createElement("button");
    sendButton.type = "submit";
    sendButton.setAttribute("aria-label", "Send");
    trailingActions.append(sendButton);

    footerRow.append(leadingContents, standaloneContext.contextWrapper, trailingActions);
    composer.append(footerRow);
    document.body.append(composer);

    const control = mountComposerAgentControl(
      composer,
      "composer-fit-non-growing-group",
      sendButton,
      ["codex", "claude-code"],
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
    );

    renderComposerAgentControl(
      control,
      { agent: "claude-code", phase: "ready" },
      "ready",
      false,
      {},
      { status: "ready" },
      { status: "ready" },
      { totalTokens: 12_000 },
      { usedPercent: 5, periodType: "weekly" },
    );

    // Leading controls still escape the min-w-min group container, while Commands,
    // Usage, Model, and Agent all stay together inside trailingActions so ms-auto
    // cannot split Usage away from Model even when standalone Context is mounted.
    expect(control.permissionModePicker.root.parentElement).toBe(leadingContents);
    expect(control.composerIndicators.root.nextElementSibling).toBe(groupOuter);
    expect(control.modelPicker.root.parentElement).toBe(trailingActions);
    expect(control.modelPicker.root.nextElementSibling).toBe(control.picker.root);
    expect(control.usage?.root.parentElement).toBe(trailingActions);
    expect(control.usage?.root.nextElementSibling).toBe(control.modelPicker.root);
    expect(control.harnessCommands.root.parentElement).toBe(trailingActions);
    expect(control.harnessCommands.root.nextElementSibling).toBe(control.usage!.root);

    disposeComposerAgentControl(control);
  });

  it.each([
    {
      label: "direct bare Permissions button without Model fit-wrapper",
      wrapInDisplayContents: false,
      withModelFit: false,
    },
    {
      label: "direct bare Permissions button with Model fit-wrapper",
      wrapInDisplayContents: false,
      withModelFit: true,
    },
    {
      label: "bare Permissions button inside display:contents wrapper without Model fit-wrapper",
      wrapInDisplayContents: true,
      withModelFit: false,
    },
  ])(
    "escapes Desktop's leading min-w-min fit-group around a bare Permissions button ($label)",
    ({ wrapInDisplayContents, withModelFit }) => {
      const composer = document.createElement("div");
      composer.setAttribute("data-codex-composer-root", "");

      const footerRow = document.createElement("div");
      footerRow.style.display = "flex";

      const leadingContents = document.createElement("div");
      leadingContents.style.display = "contents";
      const addContext = document.createElement("button");
      addContext.type = "button";
      addContext.textContent = "+";

      const nativePermissionButton = document.createElement("button");
      nativePermissionButton.type = "button";
      nativePermissionButton.setAttribute("aria-haspopup", "menu");
      nativePermissionButton.setAttribute("data-composer-navigation-target", "permissions");
      attachPermissionFiber(nativePermissionButton);

      let permissionEntry: HTMLElement = nativePermissionButton;
      if (wrapInDisplayContents) {
        const actionWrapper = document.createElement("div");
        actionWrapper.style.display = "contents";
        actionWrapper.append(nativePermissionButton);
        permissionEntry = actionWrapper;
      }

      const planPill = document.createElement("button");
      planPill.type = "button";
      planPill.textContent = "Plan";
      const { groupOuter, groupInner } = createNativeFitGroup([permissionEntry, planPill], {
        flexGrow: "2",
      });
      leadingContents.append(addContext, groupOuter);

      const trailingControls = document.createElement("div");
      trailingControls.style.display = "contents";

      let modelFit: FitWrapperFixture | null = null;
      if (withModelFit) {
        const nativeModelButton = document.createElement("button");
        nativeModelButton.type = "button";
        nativeModelButton.setAttribute("aria-haspopup", "menu");
        nativeModelButton.setAttribute("data-composer-navigation-target", "reasoning");
        attachModelFiber(nativeModelButton);
        modelFit = createNativeFitWrapper("GPT-5.3 Codex · High", nativeModelButton);
        trailingControls.append(modelFit.wrapper);
      }

      const footerControls = document.createElement("div");
      footerControls.style.display = "contents";
      const trailingActions = document.createElement("div");
      trailingActions.style.display = "flex";
      const voiceButton = document.createElement("button");
      voiceButton.type = "button";
      voiceButton.setAttribute("aria-label", "Dictate");
      const sendWrapper = document.createElement("div");
      const sendButton = document.createElement("button");
      sendButton.type = "submit";
      sendButton.setAttribute("aria-label", "Send");
      sendWrapper.append(sendButton);
      trailingActions.append(voiceButton, sendWrapper);
      footerControls.append(trailingActions);
      trailingControls.append(footerControls);

      footerRow.append(leadingContents, trailingControls);
      composer.append(footerRow);
      document.body.append(composer);

      expect(findNativeFitControlWrapper(nativePermissionButton, composer)).toBeNull();
      expect(findNativeFitControlGroup(nativePermissionButton, composer)).toEqual({
        group: groupOuter,
        groupGrows: true,
      });

      const control = mountComposerAgentControl(
        composer,
        `composer-bare-fit-group-${wrapInDisplayContents ? "contents" : "direct"}-${withModelFit ? "model" : "nomodel"}`,
        sendButton,
        ["codex", "claude-code"],
        vi.fn(),
        vi.fn(),
        vi.fn(),
        vi.fn(),
        vi.fn(),
        vi.fn(),
        vi.fn(),
      );

      renderComposerAgentControl(
        control,
        { agent: "claude-code", phase: "ready" },
        "ready",
        false,
        {},
        { status: "ready" },
        { status: "ready" },
        { totalTokens: 12_000 },
        { usedPercent: 18, periodType: "five_hour" },
      );

      // Leading controls (including Credits green ring) escape groupOuter so they
      // cannot bloat min-w-min and trigger a horizontal composer scrollbar.
      expect(control.credits.root.parentElement).toBe(leadingContents);
      expect(control.permissionModePicker.root.parentElement).toBe(leadingContents);
      expect(control.composerIndicators.root.parentElement).toBe(leadingContents);
      expect(groupOuter.contains(control.credits.root)).toBe(false);
      expect(groupOuter.contains(control.permissionModePicker.root)).toBe(false);
      expect(groupOuter.contains(control.composerIndicators.root)).toBe(false);
      expect(control.credits.root.nextElementSibling).toBe(control.permissionModePicker.root);
      expect(control.permissionModePicker.root.nextElementSibling).toBe(
        control.composerIndicators.root,
      );
      expect(control.composerIndicators.root.nextElementSibling).toBe(groupOuter);

      // Native bare button is hidden while Desktop's fit-group and Plan pill remain untouched.
      expect(nativePermissionButton.hidden).toBe(true);
      expect(groupOuter.hidden).toBe(false);
      expect(groupOuter.hasAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe(false);
      expect(groupInner.hidden).toBe(false);
      expect(planPill.parentElement).toBe(groupInner);
      expect(planPill.hidden).toBe(false);

      // Shrinkable trailing controls still escape FooterActions even when Model has no fit-wrapper.
      expect(control.picker.root.parentElement).toBe(trailingActions);
      expect(control.picker.root.nextElementSibling).toBe(voiceButton);
      expect(trailingActions.contains(control.modelPicker.root)).toBe(false);
      expect(trailingActions.contains(control.usage!.root)).toBe(false);
      expect(trailingActions.contains(control.harnessCommands.root)).toBe(false);
      expect(control.usage!.root.nextElementSibling).toBe(control.modelPicker.root);
      expect(control.harnessCommands.root.nextElementSibling).toBe(control.usage!.root);
      if (modelFit) {
        expect(control.modelPicker.root.parentElement).toBe(trailingControls);
        expect(control.modelPicker.root.nextElementSibling).toBe(footerControls);
      } else {
        expect(control.modelPicker.root.parentElement).toBe(footerControls);
        expect(control.modelPicker.root.nextElementSibling).toBe(trailingActions);
      }

      // Idle external pass must emit zero probe mutations and perform zero style flushes.
      const styleSpy = vi.spyOn(window, "getComputedStyle");
      const idleMutations = collectProbeMutations(composer, () => {
        reconcileComposerNativeControls(control, true, true);
      });
      expect(idleMutations).toEqual([]);
      expect(styleSpy).not.toHaveBeenCalled();

      // Switching back to Codex restores the bare button while keeping Credits outside groupOuter.
      reconcileComposerNativeControls(control, false, false);
      expect(nativePermissionButton.hidden).toBe(false);
      expect(control.credits.root.parentElement).toBe(leadingContents);
      expect(groupOuter.contains(control.credits.root)).toBe(false);

      styleSpy.mockClear();
      const idleCodexMutations = collectProbeMutations(composer, () => {
        reconcileComposerNativeControls(control, false, false);
      });
      expect(idleCodexMutations).toEqual([]);
      expect(styleSpy).not.toHaveBeenCalled();
      styleSpy.mockRestore();

      disposeComposerAgentControl(control);
    },
  );

  it("revalidates cached bare fit-group on structural mutations, flex-grow changes, and fit-wrapper upgrade", () => {
    const composer = document.createElement("div");
    composer.setAttribute("data-codex-composer-root", "");

    const footerRow = document.createElement("div");
    footerRow.style.display = "flex";

    const leadingContents = document.createElement("div");
    leadingContents.style.display = "contents";
    const nativePermissionButton = document.createElement("button");
    nativePermissionButton.type = "button";
    nativePermissionButton.setAttribute("aria-haspopup", "menu");
    nativePermissionButton.setAttribute("data-composer-navigation-target", "permissions");
    attachPermissionFiber(nativePermissionButton);
    const { groupOuter, groupInner } = createNativeFitGroup([nativePermissionButton], {
      flexGrow: "0",
    });
    const extraOuterChild = document.createElement("div");
    groupOuter.append(extraOuterChild);
    leadingContents.append(groupOuter);

    const trailingActions = document.createElement("div");
    trailingActions.style.display = "flex";
    const sendButton = document.createElement("button");
    sendButton.type = "submit";
    sendButton.setAttribute("aria-label", "Send");
    trailingActions.append(sendButton);

    footerRow.append(leadingContents, trailingActions);
    composer.append(footerRow);
    document.body.append(composer);

    const control = mountComposerAgentControl(
      composer,
      "composer-bare-fit-group-revalidation",
      sendButton,
      ["codex", "claude-code"],
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
    );

    reconcileComposerNativeControls(control, true, true);
    expect(control.permissionModePicker.root.parentElement).toBe(groupInner);
    expect(control.modelPicker.root.parentElement).toBe(trailingActions);

    // Idle miss stays style-read-free.
    const styleSpy = vi.spyOn(window, "getComputedStyle");
    reconcileComposerNativeControls(control, true, true);
    expect(styleSpy).not.toHaveBeenCalled();
    styleSpy.mockRestore();

    // 1. Removing the extra outer child turns the cached miss into a matched bare fit-group.
    extraOuterChild.remove();
    reconcileComposerNativeControls(control, true, true);
    expect(control.permissionModePicker.root.parentElement).toBe(leadingContents);
    expect(control.composerIndicators.root.nextElementSibling).toBe(groupOuter);
    expect(control.modelPicker.root.parentElement).toBe(trailingActions);

    // 2. Mutating flex-grow from 0 to 2 invalidates groupGrows and escapes Model out of trailingActions.
    groupOuter.style.flexGrow = "2";
    reconcileComposerNativeControls(control, true, true);
    expect(control.modelPicker.root.parentElement).toBe(footerRow);
    expect(control.modelPicker.root.nextElementSibling).toBe(trailingActions);

    // 3. Replacing the outer div around the same inner flex container updates the anchor.
    const replacementOuter = document.createElement("div");
    replacementOuter.style.minWidth = "min-content";
    replacementOuter.style.flexGrow = "2";
    groupOuter.replaceWith(replacementOuter);
    replacementOuter.append(groupInner);
    reconcileComposerNativeControls(control, true, true);
    expect(control.composerIndicators.root.nextElementSibling).toBe(replacementOuter);

    // 4. Upgrading the bare button into a full <span> fit-wrapper inside groupInner seamlessly switches to fitWrapper.
    const upgradedFit = createNativeFitWrapper("Default permissions", nativePermissionButton);
    groupInner.append(upgradedFit.wrapper);
    reconcileComposerNativeControls(control, true, true);
    expect(upgradedFit.wrapper.getAttribute(FIT_WRAPPER_MODE_ATTRIBUTE)).toBe("hidden");
    expect(control.composerIndicators.root.nextElementSibling).toBe(replacementOuter);

    // 5. Downgrading from a <span> fit-wrapper back to a bare button inside the SAME groupOuter > groupInner
    // keeps controls escaped outside replacementOuter and handles flex-grow 2 -> 0 transitions cleanly.
    upgradedFit.wrapper.replaceWith(nativePermissionButton);
    reconcileComposerNativeControls(control, true, true);
    expect(control.permissionModePicker.root.parentElement).toBe(leadingContents);
    expect(control.composerIndicators.root.nextElementSibling).toBe(replacementOuter);
    expect(control.modelPicker.root.parentElement).toBe(footerRow);

    replacementOuter.style.flexGrow = "0";
    reconcileComposerNativeControls(control, true, true);
    expect(control.modelPicker.root.parentElement).toBe(trailingActions);
    expect(control.modelPicker.root.nextElementSibling).toBe(control.picker.root);

    // 6. Unwrapping back to a bare button directly inside leadingContents restores cleanly with zero idle style reads.
    replacementOuter.replaceWith(nativePermissionButton);
    reconcileComposerNativeControls(control, true, true);
    expect(control.permissionModePicker.root.parentElement).toBe(leadingContents);
    expect(control.composerIndicators.root.nextElementSibling).toBe(nativePermissionButton);
    expect(control.modelPicker.root.parentElement).toBe(trailingActions);

    const finalStyleSpy = vi.spyOn(window, "getComputedStyle");
    expect(
      collectProbeMutations(composer, () => reconcileComposerNativeControls(control, true, true)),
    ).toEqual([]);
    expect(finalStyleSpy).not.toHaveBeenCalled();
    finalStyleSpy.mockRestore();

    disposeComposerAgentControl(control);
  });

  it("rejects an overlapping bare Permissions fit-group that contains trailing actions without MutationObserver churn", () => {
    const composer = document.createElement("div");
    composer.setAttribute("data-codex-composer-root", "");

    const nativePermissionButton = document.createElement("button");
    nativePermissionButton.type = "button";
    nativePermissionButton.setAttribute("aria-haspopup", "menu");
    nativePermissionButton.setAttribute("data-composer-navigation-target", "permissions");
    attachPermissionFiber(nativePermissionButton);

    const trailingActions = document.createElement("div");
    trailingActions.style.display = "flex";
    const sendButton = document.createElement("button");
    sendButton.type = "submit";
    sendButton.setAttribute("aria-label", "Send");
    trailingActions.append(sendButton);

    const { groupOuter } = createNativeFitGroup([nativePermissionButton, trailingActions], {
      flexGrow: "2",
    });
    const footerRow = document.createElement("div");
    footerRow.style.display = "flex";
    footerRow.append(groupOuter);
    composer.append(footerRow);
    document.body.append(composer);

    const control = mountComposerAgentControl(
      composer,
      "composer-bare-fit-overlap",
      sendButton,
      ["codex", "claude-code"],
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
      vi.fn(),
    );

    reconcileComposerNativeControls(control, true, true);
    expect(control.composerIndicators.root.nextElementSibling).toBe(groupOuter);
    expect(control.modelPicker.root.parentElement).toBe(trailingActions);
    expect(control.modelPicker.root.nextElementSibling).toBe(control.picker.root);

    const styleSpy = vi.spyOn(window, "getComputedStyle");
    expect(
      collectProbeMutations(composer, () => reconcileComposerNativeControls(control, true, true)),
    ).toEqual([]);
    expect(styleSpy).not.toHaveBeenCalled();
    styleSpy.mockRestore();

    disposeComposerAgentControl(control);
  });
});
