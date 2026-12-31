// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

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
  it("leaves an unchanged picker alone and updates installation and error states", () => {
    const picker = mountRendererAgentPicker(
      "composer",
      ["codex", "pi"],
      () => {},
      () => {},
    );
    const observe = new MutationObserver(() => {});
    const render = (pi: "notInstalled" | "error") =>
      renderRendererAgentPicker(picker, { agent: "codex", phase: "locked" }, "ready", false, {
        pi,
      });
    try {
      render("notInstalled");
      for (const node of [picker.root, picker.menu]) {
        observe.observe(node, { subtree: true, childList: true, attributes: true });
      }
      render("notInstalled");
      expect(observe.takeRecords().length).toBe(0);
      const action = picker.options.pi?.action;
      expect(action?.textContent).toBe("+");
      render("error");
      expect(action?.textContent).toBe("!");
      expect(action?.getAttribute("aria-label")).toContain("connection error");
      render("notInstalled");
      expect(action?.textContent).toBe("+");
      expect(action?.title).toContain("Install");
    } finally {
      observe.disconnect();
      picker.dispose();
    }
  });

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
      setupVisible: { pi: false, "claude-code": false, grok: false },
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
      setupVisible: { pi: false },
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
      setupVisible: { pi: false },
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
      setupVisible: { pi: false },
    });
  });

  it("surfaces a soft guidance setup action (never red error) for auth/config/credential states", () => {
    expect(
      rendererAgentPickerView(
        { agent: "codex", phase: "draft" },
        "ready",
        false,
        ["codex", "grok", "kimi-code", "zcode"],
        {
          grok: "authenticationRequired",
          "kimi-code": "configurationRequired",
          zcode: "credentialAccessRequired",
        },
      ),
    ).toEqual({
      label: "Codex",
      triggerDisabled: false,
      nativeModelHidden: false,
      optionDisabled: { codex: false, grok: true, "kimi-code": true, zcode: false },
      downloadVisible: { grok: false, "kimi-code": false, zcode: false },
      errorVisible: { grok: false, "kimi-code": false, zcode: false },
      setupVisible: { grok: true, "kimi-code": true, zcode: true },
    });

    const picker = mountRendererAgentPicker(
      "composer-setup",
      ["codex", "grok", "pi"],
      () => {},
      () => {},
    );
    try {
      renderRendererAgentPicker(picker, { agent: "codex", phase: "draft" }, "ready", false, {
        grok: "authenticationRequired",
        pi: "error",
      });
      const grokAction = picker.options.grok?.action;
      expect(grokAction?.dataset.mode).toBe("setup");
      expect(grokAction?.dataset.setupKind).toBe("authenticationRequired");
      expect(grokAction?.textContent).toMatch(/^(Sign in|去登录)$/);
      expect(grokAction?.style.background).toBe("transparent");
      expect(grokAction?.querySelector("svg")).toBeNull();
      expect(picker.menu.querySelector("[data-codexhost-picker-harness-header]")).not.toBeNull();
      expect(picker.menu.querySelector("[data-codexhost-picker-manage]")).not.toBeNull();
      const piAction = picker.options.pi?.action;
      expect(piAction?.dataset.mode).toBe("error");
      expect(piAction?.textContent).toBe("!");

      // Explicit locale overrides navigator.languages for setup action text and tooltip.
      renderRendererAgentPicker(
        picker,
        { agent: "grok", phase: "draft" },
        "ready",
        false,
        { grok: "authenticationRequired" },
        null,
        false,
        false,
        undefined,
        "en",
      );
      expect(grokAction?.dataset.mode).toBe("setup");
      expect(grokAction?.textContent).toBe("Sign in");
      expect(grokAction?.title).toContain("open Settings to sign in");
      expect(picker.options.grok?.check.style.visibility).toBe("hidden");
    } finally {
      picker.dispose();
    }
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
      setupVisible: { pi: false },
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
      setupVisible: {
        pi: false,
        "claude-code": false,
        devin: false,
        "cursor-cli": false,
      },
    });
  });
});
