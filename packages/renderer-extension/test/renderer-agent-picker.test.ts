// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

import { isNativeModelControlCandidate } from "../src/renderer-composer-dom.js";
import { codexAccountDisplayName } from "../src/renderer-codex-account-options.js";
import {
  mountRendererAgentPicker,
  renderRendererAgentPicker,
  rendererAgentMenuPlacement,
  rendererAgentPickerTooltip,
  rendererAgentPickerView,
} from "../src/renderer-agent-picker.js";

describe("Renderer Agent picker presentation", () => {
  it("normalizes viewport coordinates against the Codex window zoom", () => {
    expect(
      rendererAgentMenuPlacement(
        { right: 1_440, top: 1_312 },
        { width: 1_920, height: 1_440 },
        1.6,
      ),
    ).toEqual({ left: 676, bottom: 86 });
  });

  it("falls back to unscaled positioning when the Codex window zoom is unavailable", () => {
    expect(
      rendererAgentMenuPlacement(
        { right: 900, top: 820 },
        { width: 1_200, height: 900 },
        Number.NaN,
      ),
    ).toEqual({ left: 676, bottom: 86 });
  });

  it("splits Codex Account email names from their muted domains", () => {
    const account = {
      accountId: "reviewer",
      label: "Reviewer",
      email: "reviewer@example.com",
    };
    expect(codexAccountDisplayName(account)).toEqual({
      local: "reviewer",
      domain: "example.com",
      full: "reviewer@example.com",
    });
    expect(codexAccountDisplayName({ ...account, email: undefined })).toEqual({
      local: "Reviewer",
      domain: null,
      full: "Reviewer",
    });
  });

  it("includes the active Codex Account in the locked hover detail", () => {
    expect(
      rendererAgentPickerTooltip(
        { agent: "codex", phase: "locked" },
        {
          accountId: "reviewer",
          label: "Reviewer",
          email: "reviewer@example.com",
        },
      ),
    ).toBe("Agent: Codex · reviewer@example.com (locked)");
    expect(
      rendererAgentPickerTooltip({ agent: "claude-code", phase: "locked" }, undefined, {
        id: "claude-code" as never,
        name: "Claude Code",
        version: "1",
      }),
    ).toBe("Agent: Claude Code (locked)");
  });

  it("keeps a Codex draft switchable while disabling unavailable external Agents", () => {
    expect(
      rendererAgentPickerView({ agent: "codex", phase: "draft" }, "unsupported", false, [
        "codex",
        "pi",
        "claude-code",
        "grok",
      ]),
    ).toEqual({
      label: "Codex",
      triggerDisabled: false,
      nativeModelHidden: false,
      optionDisabled: { codex: false, pi: true, "claude-code": true, grok: true },
      downloadVisible: { pi: false, "claude-code": false, grok: false },
      errorVisible: { pi: false, "claude-code": false, grok: false },
    });
  });

  it("does not turn multiple Codex Accounts into Harness picker entries", () => {
    expect(
      rendererAgentPickerView({ agent: "codex", phase: "draft" }, "ready", false, ["codex"]),
    ).toMatchObject({
      label: "Codex",
      triggerDisabled: true,
      optionDisabled: { codex: false },
    });
  });

  it("lets an unavailable saved draft explicitly switch to Codex even with an empty plugin directory", () => {
    expect(
      rendererAgentPickerView({ agent: "removed-plugin", phase: "draft" }, "ready", false, [
        "codex",
      ]),
    ).toMatchObject({
      label: "removed-plugin",
      triggerDisabled: false,
      nativeModelHidden: true,
      optionDisabled: { codex: false },
    });
  });

  it("hides the native Model for an external Agent and locks submitted selection", () => {
    expect(
      rendererAgentPickerView(
        { agent: "pi", phase: "locked" },
        "ready",
        false,
        ["codex", "pi"],
        {
          pi: "ready",
        },
        { id: "pi" as never, name: "Pi", version: "1" },
      ),
    ).toEqual({
      label: "Pi",
      triggerDisabled: true,
      nativeModelHidden: true,
      optionDisabled: { codex: true, pi: true },
      downloadVisible: { pi: false },
      errorVisible: { pi: false },
    });
  });

  it("hides the native Model and disables all choices while switching", () => {
    expect(
      rendererAgentPickerView({ agent: "codex", phase: "draft" }, "ready", true, ["codex", "pi"]),
    ).toMatchObject({
      triggerDisabled: true,
      nativeModelHidden: true,
      optionDisabled: { codex: true, pi: true },
      downloadVisible: { pi: false },
    });
  });

  it("disables an uninstalled external Agent and exposes its install action", () => {
    expect(
      rendererAgentPickerView({ agent: "codex", phase: "draft" }, "ready", false, ["codex", "pi"], {
        pi: "notInstalled",
      }),
    ).toEqual({
      label: "Codex",
      triggerDisabled: false,
      nativeModelHidden: false,
      optionDisabled: { codex: false, pi: true },
      downloadVisible: { pi: true },
      errorVisible: { pi: false },
    });
  });

  it("surfaces a distinct error action (not the install action) once a Harness fails", () => {
    expect(
      rendererAgentPickerView({ agent: "codex", phase: "draft" }, "ready", false, ["codex", "pi"], {
        pi: "error",
      }),
    ).toEqual({
      label: "Codex",
      triggerDisabled: false,
      nativeModelHidden: false,
      optionDisabled: { codex: false, pi: true },
      downloadVisible: { pi: false },
      errorVisible: { pi: true },
    });
  });

  it("does not treat a first-load check as a connection error", () => {
    expect(
      rendererAgentPickerView({ agent: "codex", phase: "draft" }, "ready", false, ["codex", "pi"], {
        pi: "checking",
      }),
    ).toMatchObject({
      optionDisabled: { codex: false, pi: true },
      downloadVisible: { pi: false },
      errorVisible: { pi: false },
    });
  });

  it.each([
    { name: "power selection owner", expected: true },
    { name: "missing owner", noOwner: true, expected: false },
    { name: "missing power callback", props: { onCommitPower: undefined }, expected: false },
    { name: "invalid power choices", props: { powerSelections: {} }, expected: false },
    { name: "missing Model callback", props: { onSelectModel: undefined }, expected: false },
    { name: "missing effort", omitEffort: true, expected: false },
    { name: "unrelated menu", navigation: "permissions", expected: false },
    { name: "missing semantic target", navigation: null, expected: false },
    { name: "non-menu button", menu: false, expected: false },
    { name: "Host Model control", owned: "data-codexhost-model-control", expected: false },
    { name: "Host Agent control", owned: "data-codexhost-agent-control", expected: false },
  ])("identifies a native power Model menu: $name", (testCase) => {
    const attributes: Record<string, string> = {
      "data-composer-navigation-target": "reasoning",
    };
    if (testCase.navigation === null) delete attributes["data-composer-navigation-target"];
    else if (testCase.navigation) {
      attributes["data-composer-navigation-target"] = testCase.navigation;
    }
    if (testCase.owned) attributes[testCase.owned] = "fixture";
    const props: Record<string, unknown> = {
      onSelectModel: () => undefined,
      onCommitPower: () => undefined,
      reasoningEffort: "high",
      powerSelections: [],
      ...testCase.props,
    };
    if (testCase.omitEffort) delete props.reasoningEffort;
    const element = {
      getAttribute: (name: string) => attributes[name] ?? null,
      hasAttribute: (name: string) => name in attributes,
      matches: () => testCase.menu !== false,
    } as unknown as Element;
    Object.defineProperty(element, "__reactFiber$test", {
      value: {
        memoizedProps: {},
        return: { memoizedProps: testCase.noOwner ? {} : props, return: null },
      },
    });

    expect(isNativeModelControlCandidate(element)).toBe(testCase.expected);
  });

  it("recognizes only the native React Model menu as the Model candidate", () => {
    const element = (
      ownAttributes: readonly string[],
      matches: boolean,
      modelProps: boolean,
      attributes: Readonly<Record<string, string>> = {},
    ) => {
      const candidate = {
        getAttribute: (name: string) => attributes[name] ?? null,
        hasAttribute: (name: string) => ownAttributes.includes(name) || name in attributes,
        matches: () => matches,
      } as unknown as Element;
      Object.defineProperty(candidate, "__reactFiber$test", {
        value: {
          memoizedProps: modelProps
            ? {
                onSelectModel: () => undefined,
                onSelectReasoningEffort: () => undefined,
                reasoningEffort: "medium",
                fallbackPowerSelection: {},
              }
            : {},
        },
      });
      return candidate;
    };

    expect(isNativeModelControlCandidate(element([], true, true))).toBe(true);
    expect(
      isNativeModelControlCandidate(
        element([], true, false, {
          "data-codex-intelligence-trigger": "true",
          "data-composer-navigation-target": "reasoning",
        }),
      ),
    ).toBe(true);
    expect(isNativeModelControlCandidate(element([], true, false))).toBe(false);
    expect(isNativeModelControlCandidate(element([], false, true))).toBe(false);
    expect(
      isNativeModelControlCandidate(element(["data-codexhost-agent-control"], true, true)),
    ).toBe(false);
  });

  it("keeps the picker openable with selectable ready targets when locked handoff is available", () => {
    expect(
      rendererAgentPickerView(
        { agent: "pi", phase: "locked" },
        "ready",
        false,
        ["codex", "pi", "claude-code", "devin", "cursor-cli"],
        {
          pi: "ready",
          "claude-code": "ready",
          devin: "notInstalled",
          "cursor-cli": "error",
        },
        { id: "pi" as never, name: "Pi", version: "1" },
        true,
      ),
    ).toEqual({
      label: "Pi",
      triggerDisabled: false,
      nativeModelHidden: true,
      optionDisabled: {
        codex: false,
        pi: false,
        "claude-code": false,
        devin: true,
        "cursor-cli": true,
      },
      downloadVisible: {
        pi: false,
        "claude-code": false,
        devin: true,
        "cursor-cli": false,
      },
      errorVisible: {
        pi: false,
        "claude-code": false,
        devin: false,
        "cursor-cli": true,
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it("pauses the spinner animation while hidden, plays while switching, and cancels on dispose", () => {
    const pause = vi.fn();
    const play = vi.fn();
    const cancel = vi.fn();
    const originalAnimate = HTMLElement.prototype.animate;
    Object.defineProperty(HTMLElement.prototype, "animate", {
      configurable: true,
      writable: true,
      value: vi.fn(() => ({ pause, play, cancel })),
    });
    try {
      const control = mountRendererAgentPicker(
        "composer-1",
        ["codex", "pi"],
        () => {},
        () => {},
      );
      document.body.append(control.root);
      expect(control.spinner.style.display).toBe("none");
      expect(pause).toHaveBeenCalledTimes(1);
      expect(play).not.toHaveBeenCalled();

      renderRendererAgentPicker(control, { agent: "codex", phase: "draft" }, "ready", false);
      expect(play).not.toHaveBeenCalled();
      expect(pause).toHaveBeenCalledTimes(1);

      renderRendererAgentPicker(control, { agent: "codex", phase: "draft" }, "ready", true);
      expect(control.spinner.style.display).toBe("block");
      expect(play).toHaveBeenCalledTimes(1);

      renderRendererAgentPicker(control, { agent: "pi", phase: "draft" }, "ready", false);
      expect(control.spinner.style.display).toBe("none");
      expect(pause).toHaveBeenCalledTimes(2);

      control.dispose();
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      if (originalAnimate === undefined) {
        delete (HTMLElement.prototype as { animate?: unknown }).animate;
      } else {
        Object.defineProperty(HTMLElement.prototype, "animate", {
          configurable: true,
          writable: true,
          value: originalAnimate,
        });
      }
    }
  });

  it("renders circular Role avatar and role tooltip on the Composer Agent trigger when bound to a Role", () => {
    const control = mountRendererAgentPicker(
      "composer-role",
      ["codex", "pi"],
      () => {},
      () => {},
    );
    document.body.append(control.root);
    try {
      renderRendererAgentPicker(
        control,
        { agent: "pi", phase: "locked" },
        "ready",
        false,
        { pi: "ready" },
        null,
        false,
        false,
        {
          slug: "reviewer",
          name: "代码审查官",
          avatar: "builtin:reviewer-otter",
          accentColor: "mist",
          avatarUrl: "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
        },
      );
      expect(
        control.iconSlot.querySelector("[data-codexhost-sidebar-role-avatar='reviewer']"),
      ).not.toBeNull();
      expect(control.trigger.title).toContain("代码审查官 · ");
      expect(control.trigger.getAttribute("aria-label")).toContain("代码审查官");

      renderRendererAgentPicker(control, { agent: "pi", phase: "locked" }, "ready", false, {
        pi: "ready",
      });
      expect(control.iconSlot.querySelector("[data-codexhost-sidebar-role-avatar]")).toBeNull();
      expect(control.trigger.title).toMatch(/^Agent: /);
    } finally {
      control.dispose();
    }
  });

  it("renders an optional Settings entry with update status in the Agent menu and closes on click", () => {
    const control = mountRendererAgentPicker(
      "composer-settings",
      ["codex", "pi"],
      () => {},
      () => {},
    );
    document.body.append(control.root);
    try {
      const section = control.menu.querySelector<HTMLElement>("[data-codexhost-picker-settings]");
      const button = control.menu.querySelector<HTMLButtonElement>(
        "[data-codexhost-picker-settings-button]",
      );
      const label = control.menu.querySelector<HTMLElement>(
        "[data-codexhost-picker-settings-label]",
      );
      const updateLabel = control.menu.querySelector<HTMLElement>(
        "[data-codexhost-picker-settings-update-label]",
      );
      const updateDot = control.menu.querySelector<HTMLElement>(
        "[data-codexhost-picker-settings-update-dot]",
      );
      expect(section?.hidden).toBe(true);

      const onOpen = vi.fn();
      control.setSettingsEntry?.({
        label: "CodexHost 设置",
        updateLabel: null,
        onOpen,
      });
      expect(section?.hidden).toBe(false);
      expect(label?.textContent).toBe("CodexHost 设置");
      expect(updateLabel?.style.display).toBe("none");
      expect(updateDot?.style.display).toBe("none");

      control.setSettingsEntry?.({
        label: "CodexHost 设置",
        updateLabel: "重启以更新到 v0.9.0",
        onOpen,
      });
      expect(updateLabel?.textContent).toBe("重启以更新到 v0.9.0");
      expect(updateLabel?.style.display).toBe("block");
      expect(updateDot?.style.display).toBe("inline-block");
      expect(button?.hasAttribute("data-update-available")).toBe(true);

      // Open menu, click Settings entry -> closes menu and invokes onOpen.
      control.trigger.click();
      expect(control.menu.hidden).toBe(false);
      button?.click();
      expect(control.menu.hidden).toBe(true);
      expect(onOpen).toHaveBeenCalledTimes(1);

      // Passing null hides the entry again.
      control.setSettingsEntry?.(null);
      expect(section?.hidden).toBe(true);
    } finally {
      control.dispose();
    }
  });

  it("marks the active draft Role as checked and allows switching back to its plain Agent", () => {
    const onSelect = vi.fn();
    const onSelectRole = vi.fn();
    const control = mountRendererAgentPicker(
      "composer-draft-role",
      ["codex", "pi"],
      onSelect,
      () => {},
    );
    document.body.append(control.root);
    try {
      control.setRoles?.(
        [
          {
            slug: "reviewer",
            name: "代码审查官",
            harnessId: "codex",
            avatar: "builtin:reviewer-otter",
          },
          {
            slug: "builder",
            name: "构建助手",
            harnessId: "pi",
            avatar: "builtin:builder-otter",
          },
        ],
        onSelectRole,
      );
      renderRendererAgentPicker(
        control,
        { agent: "codex", phase: "draft" },
        "ready",
        false,
        { pi: "ready" },
        null,
        false,
        false,
        {
          slug: "reviewer",
          name: "代码审查官",
          avatar: "builtin:reviewer-otter",
          accentColor: "mist",
        },
      );
      const reviewerBtn = control.menu.querySelector<HTMLButtonElement>(
        '[data-codexhost-picker-role="reviewer"]',
      );
      const builderBtn = control.menu.querySelector<HTMLButtonElement>(
        '[data-codexhost-picker-role="builder"]',
      );
      const codexBtn = control.options.codex?.button;
      expect(reviewerBtn?.getAttribute("aria-checked")).toBe("true");
      expect(builderBtn?.getAttribute("aria-checked")).toBe("false");
      expect(codexBtn?.getAttribute("aria-checked")).toBe("false");
      expect(codexBtn?.getAttribute("aria-pressed")).toBe("false");
      expect(
        control.iconSlot.querySelector("[data-codexhost-sidebar-role-avatar='reviewer']"),
      ).not.toBeNull();

      // Clicking the already-selected Role does not re-trigger selection.
      reviewerBtn?.click();
      expect(onSelectRole).not.toHaveBeenCalled();

      // Clicking another Role invokes onSelectRole.
      builderBtn?.click();
      expect(onSelectRole).toHaveBeenCalledExactlyOnceWith("builder");

      // Clicking plain Codex while a Codex Role is active still fires onSelect("codex").
      codexBtn?.click();
      expect(onSelect).toHaveBeenCalledExactlyOnceWith("codex");

      // Clearing the draft Role returns selection state to plain Codex.
      renderRendererAgentPicker(control, { agent: "codex", phase: "draft" }, "ready", false, {
        pi: "ready",
      });
      expect(reviewerBtn?.getAttribute("aria-checked")).toBe("false");
      expect(codexBtn?.getAttribute("aria-checked")).toBe("true");
    } finally {
      control.dispose();
    }
  });
});
