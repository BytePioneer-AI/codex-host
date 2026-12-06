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
import { findNativeFitControlWrapper } from "../src/renderer-native-fit-wrapper.js";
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
    expect(control.permissionModePicker.root.nextElementSibling).toBe(permissionFit.wrapper);
    expect(permissionFit.wrapper.nextElementSibling).toBe(control.composerIndicators.root);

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
    expect(control.permissionModePicker.root.nextElementSibling).toBe(nextPermissionFit.wrapper);
    expect(control.credits.root.nextElementSibling).toBe(control.permissionModePicker.root);
    expect(nextPermissionFit.wrapper.nextElementSibling).toBe(control.composerIndicators.root);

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
    expect(control.permissionModePicker.root.nextElementSibling).toBe(nextPermissionFit.wrapper);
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
    expect(control.permissionModePicker.root.nextElementSibling).toBe(nativePermissionButton);

    disposeComposerAgentControl(control);
    expect(nativePermissionButton.hidden).toBe(false);
    expect(nativeModelButton.hidden).toBe(false);
  });
});
