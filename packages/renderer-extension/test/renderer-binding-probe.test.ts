import {
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  encodeHarnessPluginRoute,
  harnessIdSchema,
  harnessPermissionModeCatalogSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostThreadIdSchema,
  roleSlugSchema,
  decodeHarnessPluginRoute,
} from "@codexhost/shared-contracts";
import { describe, expect, it, vi } from "vitest";
import { DraftAgentController } from "../src/agent-selection-state.js";
import { modelSelectionForAgent } from "../src/versioned-renderer-adapter.js";

import {
  applyComposerModelWrite,
  draftPermissionMode,
  draftThinkingOptionForModel,
  retainedThinkingOptionIdForModel,
  isLateConversationTarget,
  isComposerModelWriteAllowed,
  isOwnershipSubmissionBlocked,
  lockedPermissionMode,
  permissionModeSelectionLocked,
  lateConversationTargetResolution,
  harnessAvailabilityDuringInspect,
  passiveHarnessAvailabilityAgents,
  refreshConnectionHosts,
  restoredThreadOwnership,
  retryableHarnessAvailabilityAgents,
  resolveCurrentCodexAccountId,
  shouldRefreshCodexAccountsForAdapterState,
  rendererUsageRefreshDelay,
  canScheduleExternalThreadUsageRefresh,
  hasExternalThreadUsageEvidence,
  shouldPersistNewThreadConfigurationSelection,
  shouldReloadExternalCatalogAfterAvailabilityRefresh,
  shouldRetryExternalThreadUsage,
  shouldTransferComposerState,
  openLocalDesktopThread,
} from "../src/renderer-binding-probe.js";
import {
  editorForElement,
  isComposerInputIntent,
  isComposerSubmissionKey,
  isComposerSubmitButton,
  isComposerVoiceButton,
  creditsPlacementAnchor,
  CODEX_COMPOSER_SELECTOR,
  isNativeContextUsageControlCandidate,
  nativeContextUsageControlForComposer,
  reconcileComposerNativeControls,
  refreshSendButton,
  trailingActionAnchor,
  type ComposerAgentControl,
} from "../src/renderer-composer-dom.js";
import {
  formatRendererCacheHitRate,
  formatRendererCost,
  formatRendererTokenCount,
  rendererUsageTriggerMaxWidth,
} from "../src/renderer-usage-control.js";

// Layout-only doubles represent chat Composers with no native request surface.
const noNativeRequest = { closest: () => null, querySelector: () => null };

describe("Renderer connection diagnostics", () => {
  it.each(["kiro-cli", "codebuddy", "workbuddy", "workbuddy-cn"] as const)(
    "round trips %s effort without reviving a choice cleared by the native model",
    (agent) => {
      const model = harnessModelRefSchema.parse({ id: "adjustable" });
      const high = harnessThinkingOptionIdSchema.parse("high");
      const selection = modelSelectionForAgent(null, "medium", agent, model, high);
      if (!selection || typeof selection.model !== "string")
        throw new Error("Missing Kiro carrier");
      expect(decodeHarnessPluginRoute(selection.model)).toMatchObject({
        harnessId: agent,
        model,
        thinkingOptionId: high,
      });
      const inspection = {
        owner: "external" as const,
        harnessId: agent,
        transportModelId: selection.model,
        locked: true as const,
        effectiveModel: model,
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: true },
      };
      expect(
        restoredThreadOwnership({
          ...inspection,
          effectiveThinkingOptionId: high,
          availableThinkingOptions: [{ id: high, label: "High" }],
        }).thinkingOptionId,
      ).toBe(high);
      expect(
        restoredThreadOwnership({
          ...inspection,
          effectiveModel: harnessModelRefSchema.parse({ id: "fixed-paid" }),
          availableThinkingOptions: [],
        }).thinkingOptionId,
      ).toBeUndefined();
      expect(restoredThreadOwnership(inspection).thinkingOptionId).toBe(high);
    },
  );

  it("round trips Qoder carrier route and restores Thread ownership", () => {
    const model = harnessModelRefSchema.parse({ id: "qoder-default" });
    const selection = modelSelectionForAgent(null, "medium", "qoder", model);
    if (!selection || typeof selection.model !== "string") throw new Error("Missing Qoder carrier");
    expect(decodeHarnessPluginRoute(selection.model)).toMatchObject({
      harnessId: "qoder",
      model,
    });
    const inspection = {
      owner: "external" as const,
      harnessId: "qoder",
      transportModelId: selection.model,
      locked: true as const,
      effectiveModel: model,
      history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
    };
    expect(restoredThreadOwnership(inspection)).toMatchObject({
      agent: "qoder",
      model,
    });
  });

  it("resolves only the Host-wide current Codex Account", () => {
    const accounts = [
      { accountId: "old", label: "Old" },
      { accountId: "new", label: "New" },
    ];
    expect(resolveCurrentCodexAccountId(accounts, "new")).toBe("new");
    expect(resolveCurrentCodexAccountId(accounts, "missing")).toBeNull();
  });

  it("retries the Codex Account list when the request adapter becomes ready", () => {
    expect(shouldRefreshCodexAccountsForAdapterState("installing")).toBe(false);
    expect(shouldRefreshCodexAccountsForAdapterState("unsupported")).toBe(false);
    expect(shouldRefreshCodexAccountsForAdapterState("ready")).toBe(true);
  });

  it("waits for every Host refresh before completing", async () => {
    let resolveLocal!: () => void;
    let resolveRemote!: () => void;
    const local = new Promise<void>((resolve) => {
      resolveLocal = resolve;
    });
    const remote = new Promise<void>((resolve) => {
      resolveRemote = resolve;
    });
    const refreshHost = vi.fn((hostId: string) => (hostId === "local" ? local : remote));
    let completed = false;
    const refresh = refreshConnectionHosts(["local", "remote"], refreshHost).then(() => {
      completed = true;
    });

    await Promise.resolve();
    expect(refreshHost).toHaveBeenCalledTimes(2);
    expect(completed).toBe(false);
    resolveLocal();
    await Promise.resolve();
    expect(completed).toBe(false);
    resolveRemote();
    await refresh;
    expect(completed).toBe(true);
  });

  it.each([false, true])(
    "starts a new target Host inspection after pending diagnostics settle (failure=%s)",
    async (failed) => {
      const pending = Promise.withResolvers<undefined>();
      const fresh = Promise.withResolvers<undefined>();
      let observed = "notInstalled";
      const refreshHost = vi.fn(async () => {
        await fresh.promise;
        observed = "ready";
      });
      const pendingHost = vi.fn(() => pending.promise);
      const refresh = refreshConnectionHosts(["remote"], refreshHost, pendingHost);
      expect(pendingHost).toHaveBeenCalledExactlyOnceWith("remote");
      expect(refreshHost).not.toHaveBeenCalled();
      if (failed) pending.reject(new Error("old inspection failed"));
      else pending.resolve(undefined);
      await vi.waitFor(() => expect(refreshHost).toHaveBeenCalledExactlyOnceWith("remote"));
      expect(observed).toBe("notInstalled");
      fresh.resolve(undefined);
      await refresh;
      expect(observed).toBe("ready");
    },
  );

  it("propagates fresh inspection failure after draining the old request", async () => {
    await expect(
      refreshConnectionHosts(
        ["local"],
        async () => {
          throw new Error("fresh failure");
        },
        () => Promise.resolve(),
      ),
    ).rejects.toThrow("fresh failure");
  });

  it("rejects when one Host refresh fails", async () => {
    await expect(
      refreshConnectionHosts(["local", "remote"], (hostId) =>
        hostId === "remote" ? Promise.reject(new Error("remote unavailable")) : Promise.resolve(),
      ),
    ).rejects.toThrow("remote unavailable");
  });
});

describe("Renderer Composer DOM behavior", () => {
  it("does not re-probe ready Agents when an optional Harness is not installed", () => {
    expect(
      retryableHarnessAvailabilityAgents(
        {
          pi: "ready",
          "claude-code": "ready",
          "deepseek-harness": "notInstalled",
          opencode: "ready",
          grok: "ready",
          omp: "ready",
          antigravity: "ready",
        },
        {
          pi: undefined,
          "claude-code": undefined,
          "deepseek-harness": {
            code: "notInstalled",
            message: "DeepSeek Harness is not installed",
            retryable: false,
          },
          opencode: undefined,
          grok: undefined,
          omp: undefined,
          antigravity: undefined,
          "kiro-cli": undefined,
          qoder: undefined,
        },
      ),
    ).toEqual([]);

    expect(
      retryableHarnessAvailabilityAgents(
        {
          pi: "ready",
          "claude-code": "ready",
          "deepseek-harness": "error",
          opencode: "ready",
          grok: "ready",
          omp: "ready",
          antigravity: "ready",
        },
        {
          pi: undefined,
          "claude-code": undefined,
          "deepseek-harness": {
            code: "internalError",
            message: "Remote request manager is temporarily unavailable",
            retryable: true,
          },
          opencode: undefined,
          grok: undefined,
          omp: undefined,
          antigravity: undefined,
          "kiro-cli": undefined,
          qoder: undefined,
        },
      ),
    ).toEqual(["deepseek-harness"]);

    expect(
      retryableHarnessAvailabilityAgents(
        {
          pi: "ready",
          "claude-code": "ready",
          "deepseek-harness": "unavailable",
          opencode: "ready",
          grok: "ready",
          omp: "ready",
          antigravity: "ready",
        },
        {
          pi: undefined,
          "claude-code": undefined,
          "deepseek-harness": {
            code: "unavailable",
            message: "DeepSeek Harness is temporarily unavailable",
            retryable: true,
          },
          opencode: undefined,
          grok: undefined,
          omp: undefined,
          antigravity: undefined,
          "kiro-cli": undefined,
          qoder: undefined,
        },
      ),
    ).toEqual(["deepseek-harness"]);
  });

  it("keeps terminal Harness availability stable across passive focus refreshes", () => {
    expect(
      passiveHarnessAvailabilityAgents(
        {
          pi: "checking",
          "claude-code": "checking",
          "deepseek-harness": "checking",
          opencode: "checking",
          grok: "checking",
          omp: "checking",
          antigravity: "checking",
        },
        {
          pi: undefined,
          "claude-code": undefined,
          "deepseek-harness": undefined,
          opencode: undefined,
          grok: undefined,
          omp: undefined,
          antigravity: undefined,
          "kiro-cli": undefined,
          qoder: undefined,
        },
      ),
    ).toEqual(["pi", "claude-code", "deepseek-harness", "opencode", "grok", "omp", "antigravity"]);

    expect(
      passiveHarnessAvailabilityAgents(
        {
          pi: "ready",
          "claude-code": "ready",
          "deepseek-harness": "notInstalled",
          opencode: "ready",
          grok: "ready",
          omp: "ready",
          antigravity: "ready",
        },
        {
          pi: undefined,
          "claude-code": undefined,
          "deepseek-harness": {
            code: "notInstalled",
            message: "DeepSeek Harness is not installed",
            retryable: false,
          },
          opencode: undefined,
          grok: undefined,
          omp: undefined,
          antigravity: undefined,
          "kiro-cli": undefined,
          qoder: undefined,
        },
      ),
    ).toEqual([]);

    expect(
      passiveHarnessAvailabilityAgents(
        {
          pi: "ready",
          "claude-code": "ready",
          "deepseek-harness": "unavailable",
          opencode: "ready",
          grok: "ready",
          omp: "ready",
          antigravity: "ready",
        },
        {
          pi: undefined,
          "claude-code": undefined,
          "deepseek-harness": {
            code: "unavailable",
            message: "DeepSeek Harness is temporarily unavailable",
            retryable: true,
          },
          opencode: undefined,
          grok: undefined,
          omp: undefined,
          antigravity: undefined,
          "kiro-cli": undefined,
          qoder: undefined,
        },
      ),
    ).toEqual(["deepseek-harness"]);
  });

  it("keeps a failed Harness availability visible while inspect retries", () => {
    expect(harnessAvailabilityDuringInspect(undefined)).toBe("checking");
    expect(harnessAvailabilityDuringInspect("checking")).toBe("checking");
    expect(harnessAvailabilityDuringInspect("error")).toBe("error");
    expect(harnessAvailabilityDuringInspect("unavailable")).toBe("unavailable");
    expect(harnessAvailabilityDuringInspect("notInstalled")).toBe("notInstalled");
    expect(harnessAvailabilityDuringInspect("ready")).toBe("ready");
  });

  it("keeps a ready external Model catalog stable during repeated availability checks", () => {
    expect(shouldReloadExternalCatalogAfterAvailabilityRefresh("checking", "ready", true)).toBe(
      false,
    );
    expect(shouldReloadExternalCatalogAfterAvailabilityRefresh("checking", "ready", false)).toBe(
      true,
    );
    expect(
      shouldReloadExternalCatalogAfterAvailabilityRefresh("checking", "ready", true, true),
    ).toBe(true);
    expect(shouldReloadExternalCatalogAfterAvailabilityRefresh("ready", "ready", true)).toBe(false);
    expect(shouldReloadExternalCatalogAfterAvailabilityRefresh("ready", "ready", false)).toBe(true);
    expect(shouldReloadExternalCatalogAfterAvailabilityRefresh("error", "ready", true)).toBe(true);
    expect(shouldReloadExternalCatalogAfterAvailabilityRefresh("ready", "error", true)).toBe(true);
    expect(shouldReloadExternalCatalogAfterAvailabilityRefresh("ready", "ready", true, true)).toBe(
      true,
    );
  });

  it("retries external Usage after an early empty inspection", () => {
    expect(shouldRetryExternalThreadUsage(false, null)).toBe(true);
    expect(shouldRetryExternalThreadUsage(true, null)).toBe(true);
    expect(shouldRetryExternalThreadUsage(true, { totalCostUsd: 0.168 })).toBe(true);
    expect(
      shouldRetryExternalThreadUsage(
        true,
        { totalCostUsd: 0.168 },
        {
          usedPercent: 33,
          periodType: "five_hour",
        },
      ),
    ).toBe(false);
    expect(shouldRetryExternalThreadUsage(false, { totalCostUsd: 0.168 })).toBe(false);
    expect(
      shouldRetryExternalThreadUsage(true, { totalCostUsd: 0.168 }, null, {
        amount: 12.34,
        currency: "CNY",
      }),
    ).toBe(false);
    expect(shouldRetryExternalThreadUsage(true, { totalCostUsd: 0.168 })).toBe(true);
    expect(
      shouldRetryExternalThreadUsage(
        true,
        { totalCostUsd: 0.168 },
        {
          usedPercent: 33,
          periodType: "weekly",
        },
      ),
    ).toBe(false);
    // Any plugin advertising quota gets the same retry, even after Usage has arrived.
    expect(shouldRetryExternalThreadUsage(true, { totalCostUsd: 0.168 })).toBe(true);
    expect(
      shouldRetryExternalThreadUsage(
        true,
        { totalCostUsd: 0.168 },
        { usedPercent: 62, periodType: "five_hour" },
      ),
    ).toBe(false);
    expect(rendererUsageRefreshDelay(0)).toBe(250);
    expect(rendererUsageRefreshDelay(1)).toBe(500);
    expect(rendererUsageRefreshDelay(99)).toBe(8000);
  });

  it("stops polling after a bounded retry pass when usage is still missing", () => {
    expect(canScheduleExternalThreadUsageRefresh(0)).toBe(true);
    expect(canScheduleExternalThreadUsageRefresh(5)).toBe(true);
    expect(canScheduleExternalThreadUsageRefresh(6)).toBe(false);
  });

  it("restarts bounded usage retries only when a notification has usable Thread usage", () => {
    expect(hasExternalThreadUsageEvidence({ usage: null })).toBe(false);
    expect(
      hasExternalThreadUsageEvidence({
        usage: null,
        accountCredits: { usedPercent: 33, periodType: "five_hour" },
      }),
    ).toBe(false);
    expect(
      hasExternalThreadUsageEvidence({
        usage: null,
        accountBalance: { amount: 12.34, currency: "CNY" },
      }),
    ).toBe(false);
    expect(hasExternalThreadUsageEvidence({ usage: { totalCostUsd: 0.168 } })).toBe(true);
  });

  it("replaces only an unambiguous native Model control and restores stale controls", () => {
    class FakeElement {
      readonly attributes = new Map<string, string>();
      children: {
        localName: string;
        firstChild: { nodeName: string; nodeValue: string };
        textContent: string;
      }[] = [];
      className = "";
      disabled = false;
      hidden = false;
      readonly style: Record<string, string> = {};

      click(): void {}
      contains(): boolean {
        return false;
      }
      getAttribute(name: string): string | null {
        return this.attributes.get(name) ?? null;
      }
      hasAttribute(name: string): boolean {
        return this.attributes.has(name);
      }
      matches(selector: string): boolean {
        return (
          selector === "button" ||
          (selector === 'button[aria-haspopup="menu"]' &&
            this.getAttribute("aria-haspopup") === "menu")
        );
      }
      closest(selector: string): Element | null {
        return selector === CODEX_COMPOSER_SELECTOR ? composer : null;
      }
      removeAttribute(name: string): void {
        this.attributes.delete(name);
      }
      setAttribute(name: string, value: string): void {
        this.attributes.set(name, value);
      }
    }
    vi.stubGlobal("HTMLElement", FakeElement);
    vi.stubGlobal("document", { activeElement: null });
    const previous = new FakeElement();
    previous.hidden = true;
    previous.setAttribute("aria-hidden", "true");
    const replacement = new FakeElement();
    replacement.className = "native-model";
    replacement.setAttribute("aria-haspopup", "menu");
    replacement.setAttribute("data-codex-intelligence-trigger", "true");
    replacement.setAttribute("data-composer-navigation-target", "reasoning");
    const navigation = "data-composer-navigation-target";
    const retry = new FakeElement();
    retry.setAttribute(navigation, "reasoning");
    const loading = new FakeElement();
    loading.setAttribute(navigation, "reasoning");
    loading.setAttribute("aria-busy", "true");
    loading.disabled = true;
    const carrier = encodeHarnessPluginRoute({ harnessId: harnessIdSchema.parse("pi") });
    const loadingWithLabel = (label: string) => {
      const button = new FakeElement();
      button.setAttribute(navigation, "reasoning");
      button.setAttribute("aria-busy", "true");
      button.disabled = true;
      button.children = [
        {
          localName: "span",
          firstChild: { nodeName: "#text", nodeValue: label },
          textContent: `${label} High`,
        },
      ];
      return button;
    };
    const carrierLoading = loadingWithLabel(carrier);
    carrierLoading.setAttribute("aria-hidden", "false");
    const malformedLoading = loadingWithLabel("codexhost/plugin-v1@7069");
    const embeddedCarrierLoading = loadingWithLabel(`Model: ${carrier}`);
    const nested = new FakeElement();
    nested.setAttribute(navigation, "reasoning");
    nested.closest = () => ({}) as Element;
    const injected = new FakeElement();
    injected.setAttribute(navigation, "reasoning");
    injected.setAttribute("data-codexhost-model-control", "");
    const attachRetryFiber = (button: FakeElement) => {
      const onClick = () => {
        throw new Error("Replacing the retry button must not click it");
      };
      const props = {
        [navigation]: "reasoning",
        onClick,
        children: [
          null,
          { props: { children: { props: { id: "composer.modelPicker.retryModels" } } } },
        ],
      };
      Object.assign(button, {
        __reactProps$fixture: props,
        __reactFiber$fixture: {
          stateNode: button,
          memoizedProps: props,
          return: {
            memoizedProps: { content: { props: { id: "composer.modelPicker.modelsUnavailable" } } },
          },
        },
      });
    };
    for (const button of [retry, nested, injected, loading]) attachRetryFiber(button);
    let live = [replacement];
    const composer = {
      ...noNativeRequest,
      querySelectorAll: (selector: string) =>
        selector.includes('data-composer-navigation-target="reasoning"') ? live : [],
    } as unknown as Element;
    const trigger = new FakeElement();
    const control = {
      composer,
      modelPicker: { trigger, root: { parentElement: {} } },
      nativeModelControl: { element: previous, hidden: false, ariaHidden: null },
      nativePermissionModeControl: null,
      nativeContextUsageControl: null,
      credits: {
        anchor: null,
        place: vi.fn(),
        root: { remove: vi.fn() },
      },
      usage: {
        anchor: null,
        place: vi.fn(),
        dispose: vi.fn(),
        root: { remove: vi.fn() },
      },
      composerId: "test-composer",
    } as unknown as ComposerAgentControl;

    reconcileComposerNativeControls(control, true, true);

    expect(previous.hidden).toBe(false);
    expect(previous.getAttribute("aria-hidden")).toBeNull();
    expect(replacement.hidden).toBe(true);
    expect(replacement.getAttribute("aria-hidden")).toBe("true");
    expect(control.nativeModelControl?.element).toBe(replacement);

    live = [retry, nested, injected, loading];
    reconcileComposerNativeControls(control, true, true);
    expect(replacement.hidden).toBe(false);
    expect(retry.hidden).toBe(true);
    expect(retry.getAttribute("aria-hidden")).toBe("true");
    expect([nested.hidden, injected.hidden, loading.hidden]).toEqual([false, false, false]);

    live = [retry, replacement];
    reconcileComposerNativeControls(control, true, true);
    expect(retry.hidden).toBe(false);
    expect(retry.getAttribute("aria-hidden")).toBeNull();
    expect(replacement.hidden).toBe(false);
    expect(control.nativeModelControl).toBeNull();

    live = [retry];
    reconcileComposerNativeControls(control, true, true);
    expect(retry.hidden).toBe(true);
    live = [];
    reconcileComposerNativeControls(control, true, true);
    expect(retry.hidden).toBe(false);
    expect(control.nativeModelControl).toBeNull();

    live = [carrierLoading, loading, malformedLoading, embeddedCarrierLoading];
    reconcileComposerNativeControls(control, true, true);
    expect(carrierLoading.hidden).toBe(true);
    expect(carrierLoading.getAttribute("aria-hidden")).toBe("true");
    for (const button of [loading, malformedLoading, embeddedCarrierLoading]) {
      expect(button.hidden).toBe(false);
      expect(button.getAttribute("aria-hidden")).toBeNull();
    }

    reconcileComposerNativeControls(control, false, false);
    expect(carrierLoading.hidden).toBe(false);
    expect(carrierLoading.getAttribute("aria-hidden")).toBe("false");

    for (const other of [replacement, retry]) {
      live = [carrierLoading];
      reconcileComposerNativeControls(control, true, true);
      expect(carrierLoading.hidden).toBe(true);
      live = [carrierLoading, other];
      reconcileComposerNativeControls(control, true, true);
      expect(carrierLoading.hidden).toBe(false);
      expect(carrierLoading.getAttribute("aria-hidden")).toBe("false");
      expect(other.hidden).toBe(false);
      expect(other.getAttribute("aria-hidden")).toBeNull();
      expect(control.nativeModelControl).toBeNull();
    }

    const skeletonLoadingWithOwner = (
      ownerProps: Record<string, unknown> | null,
      options: { outsideComposer?: boolean; textContent?: string } = {},
    ) => {
      const button = new FakeElement();
      button.setAttribute(navigation, "reasoning");
      button.setAttribute("aria-busy", "true");
      button.setAttribute("aria-label", "Loading model\u2026");
      button.disabled = true;
      const placeholder = new FakeElement();
      placeholder.setAttribute("aria-hidden", "true");
      placeholder.setAttribute("data-size", "sm");
      Object.assign(placeholder, {
        localName: "span",
        textContent: options.textContent ?? "",
      });
      button.children = [placeholder];
      if (ownerProps) {
        const hostFiber: Record<string, unknown> = {
          stateNode: button,
          memoizedProps: {
            [navigation]: "reasoning",
            "aria-busy": true,
            disabled: true,
          },
          child: null,
        };
        const ownerFiber: Record<string, unknown> = {
          stateNode: null,
          memoizedProps: ownerProps,
        };
        const composerFiber: Record<string, unknown> = {
          stateNode: composer,
          memoizedProps: {},
        };
        const rootFiber: Record<string, unknown> = {
          stateNode: {},
          return: null,
        };
        (rootFiber.stateNode as Record<string, unknown>).current = rootFiber;
        const chain = options.outsideComposer
          ? [rootFiber, ownerFiber, composerFiber, hostFiber]
          : [rootFiber, composerFiber, ownerFiber, hostFiber];
        for (let index = 1; index < chain.length; index += 1) {
          const parent = chain[index - 1]!;
          const child = chain[index]!;
          parent.child = child;
          child.return = parent;
        }
        Object.assign(button, { __reactFiber$fixture: hostFiber });
      }
      return button;
    };

    const threadSkeletonLoading = skeletonLoadingWithOwner({
      conversationId: "thread-1",
      permissionsHostId: "local",
      permissionsCwdOverride: null,
      hasThreadResumeFailed: false,
      serviceTierDefaults: undefined,
    });
    const homeSkeletonLoading = skeletonLoadingWithOwner({
      conversationId: null,
      home: { modelSettingsSource: "native" },
      permissionsHostId: "local",
      permissionsCwdOverride: null,
    });
    const unownedSkeletonLoading = skeletonLoadingWithOwner(null);
    const skeletonOutsideComposer = skeletonLoadingWithOwner(
      {
        conversationId: "thread-1",
        permissionsHostId: "local",
        permissionsCwdOverride: null,
        hasThreadResumeFailed: false,
      },
      { outsideComposer: true },
    );
    const labeledSkeletonLoading = skeletonLoadingWithOwner(
      {
        conversationId: "thread-1",
        permissionsHostId: "local",
        permissionsCwdOverride: null,
        hasThreadResumeFailed: false,
      },
      { textContent: "Loading" },
    );

    live = [
      threadSkeletonLoading,
      loading,
      unownedSkeletonLoading,
      skeletonOutsideComposer,
      labeledSkeletonLoading,
    ];
    reconcileComposerNativeControls(control, true, true);
    expect(threadSkeletonLoading.hidden).toBe(true);
    expect(threadSkeletonLoading.getAttribute("aria-hidden")).toBe("true");
    for (const button of [
      loading,
      unownedSkeletonLoading,
      skeletonOutsideComposer,
      labeledSkeletonLoading,
    ]) {
      expect(button.hidden).toBe(false);
      expect(button.getAttribute("aria-hidden")).toBeNull();
    }

    reconcileComposerNativeControls(control, false, false);
    expect(threadSkeletonLoading.hidden).toBe(false);
    expect(threadSkeletonLoading.getAttribute("aria-hidden")).toBeNull();

    live = [homeSkeletonLoading];
    reconcileComposerNativeControls(control, true, true);
    expect(homeSkeletonLoading.hidden).toBe(true);
    expect(homeSkeletonLoading.getAttribute("aria-hidden")).toBe("true");

    for (const other of [replacement, retry, carrierLoading]) {
      live = [threadSkeletonLoading];
      reconcileComposerNativeControls(control, true, true);
      expect(threadSkeletonLoading.hidden).toBe(true);
      live = [threadSkeletonLoading, other];
      reconcileComposerNativeControls(control, true, true);
      expect(threadSkeletonLoading.hidden).toBe(false);
      expect(threadSkeletonLoading.getAttribute("aria-hidden")).toBeNull();
      expect(other.hidden).toBe(false);
      expect(control.nativeModelControl).toBeNull();
    }
    vi.unstubAllGlobals();
  });

  describe("stale send button after Codex re-renders the trailing actions", () => {
    const button = (connected: boolean, disabled = false) =>
      ({
        closest: () => null,
        type: "submit",
        disabled,
        isConnected: connected,
        parentElement: null,
      }) as unknown as HTMLButtonElement;
    const fakeControl = (sendButton: HTMLButtonElement, liveButtons: HTMLButtonElement[]) => {
      const composer = {
        ...noNativeRequest,
        contains: (node: unknown) =>
          node === composer ||
          liveButtons.includes(node as HTMLButtonElement) ||
          node === liveParent,
        querySelectorAll: (selector: string) => (selector === "button" ? liveButtons : []),
      } as unknown as Element;
      const liveParent = {
        isConnected: true,
        insertBefore: vi.fn(),
        children: [] as unknown[],
        parentElement: null,
      };
      const detachedParent = {
        isConnected: false,
        insertBefore: vi.fn(),
        children: [] as unknown[],
        parentElement: null,
      };
      for (const live of liveButtons) {
        Object.assign(live, { parentElement: liveParent });
        liveParent.children.push(live);
      }
      if (!liveButtons.includes(sendButton)) {
        Object.assign(sendButton, { parentElement: detachedParent });
        detachedParent.children.push(sendButton);
      }
      const modelRoot = { parentElement: null, nextElementSibling: null };
      const agentRoot = { parentElement: null, nextElementSibling: null };
      const control = {
        composer,
        composerId: "test-composer",
        sendButton,
        sendDisabledBeforeSwitch: null,
        root: agentRoot,
        modelPicker: { root: modelRoot },
        nativeModelControl: null,
        nativePermissionModeControl: null,
        nativeContextUsageControl: null,
        credits: { anchor: null, place: vi.fn(), root: { remove: vi.fn() } },
        usage: null,
      } as unknown as ComposerAgentControl;
      return { control, liveParent, detachedParent, modelRoot, agentRoot };
    };

    it("follows the live send button and carries the switch lock over", () => {
      const stale = button(false);
      const live = button(true, false);
      const { control } = fakeControl(stale, [live]);
      control.sendDisabledBeforeSwitch = false;

      expect(refreshSendButton(control)).toBe(live);
      expect(control.sendButton).toBe(live);
      expect(live.disabled).toBe(true);
      expect(control.sendDisabledBeforeSwitch).toBe(false);
    });

    it("keeps the mount-time last-button fallback for unlabelled action buttons", () => {
      const stale = { ...button(false), type: "button" } as unknown as HTMLButtonElement;
      const owned = {
        closest: () => null,
        type: "button",
        disabled: false,
        isConnected: true,
        hasAttribute: (name: string) => name === "data-codexhost-agent-control",
        parentElement: null,
      } as unknown as HTMLButtonElement;
      const action = {
        closest: () => null,
        type: "button",
        disabled: false,
        isConnected: true,
        hasAttribute: () => false,
        getAttribute: () => null,
        textContent: "",
        parentElement: null,
      } as unknown as HTMLButtonElement;
      const { control } = fakeControl(stale, [action, owned]);

      expect(refreshSendButton(control)).toBe(action);
    });

    it("does not mistake a Stop button for send once a labelled send button is replaced", () => {
      const stale = button(false);
      const stop = {
        closest: () => null,
        type: "button",
        disabled: false,
        isConnected: true,
        hasAttribute: () => false,
        getAttribute: (name: string) => (name === "aria-label" ? "Stop" : null),
        textContent: "",
        parentElement: null,
      } as unknown as HTMLButtonElement;
      const { control } = fakeControl(stale, [stop]);

      expect(refreshSendButton(control)).toBeNull();
      expect(control.sendButton).toBe(stale);
    });

    it("never moves owned controls into the detached trailing cluster", () => {
      const stale = button(false);
      const { control, detachedParent } = fakeControl(stale, []);

      reconcileComposerNativeControls(control, false, false);

      expect(detachedParent.insertBefore).not.toHaveBeenCalled();
      expect(control.sendButton).toBe(stale);
    });

    it("places the Agent and Model controls beside the replacement send button", () => {
      const stale = button(false);
      const live = button(true);
      const { control, liveParent, detachedParent, modelRoot, agentRoot } = fakeControl(stale, [
        live,
      ]);

      reconcileComposerNativeControls(control, false, false);

      expect(detachedParent.insertBefore).not.toHaveBeenCalled();
      expect(liveParent.insertBefore).toHaveBeenNthCalledWith(1, modelRoot, live);
      expect(liveParent.insertBefore).toHaveBeenNthCalledWith(2, agentRoot, live);
    });
  });

  it("resolves an inner contenteditable paragraph to its editor", () => {
    const editor = {} as Element;
    const paragraph = {
      matches: vi.fn(() => false),
      closest: vi.fn(() => editor),
    } as unknown as Element;

    expect(editorForElement(paragraph)).toBe(editor);
    expect(paragraph.closest).toHaveBeenCalledWith(
      'textarea, [contenteditable="true"], [role="textbox"]',
    );
  });

  it("recognizes keyboard input before contenteditable mutation events", () => {
    const event = (key: string, overrides: Partial<KeyboardEvent> = {}) =>
      ({ key, ctrlKey: false, metaKey: false, altKey: false, ...overrides }) as KeyboardEvent;

    expect(isComposerInputIntent(event("p"))).toBe(true);
    expect(isComposerInputIntent(event("Backspace"))).toBe(true);
    expect(isComposerInputIntent(event("v", { ctrlKey: true }))).toBe(true);
    expect(isComposerInputIntent(event("Process"))).toBe(true);
    expect(isComposerInputIntent(event("Delete"))).toBe(true);
    expect(isComposerInputIntent(event("ArrowLeft"))).toBe(false);
    expect(isComposerInputIntent(event("c", { ctrlKey: true }))).toBe(false);
  });

  it("recognizes only a uniquely described native context control", () => {
    const native = {
      hasAttribute: vi.fn(() => false),
      matches: (selector: string) => selector === 'span[role="img"][aria-label]',
      querySelectorAll: () => [{}, {}],
    } as unknown as HTMLElement;
    const composer = {
      querySelectorAll: vi.fn(() => [native]),
    } as unknown as Element;

    expect(isNativeContextUsageControlCandidate(native)).toBe(true);
    expect(nativeContextUsageControlForComposer(composer)).toBe(native);
    expect(formatRendererCacheHitRate(99.9)).toBe("99.9%");
    expect(formatRendererCost(0.168)).toBe("$0.168");
    expect(formatRendererTokenCount(87000)).toBe("87K");
    expect(formatRendererTokenCount(6700)).toBe("6.7K");
    expect(formatRendererTokenCount(375000)).toBe("375K");
    expect(rendererUsageTriggerMaxWidth()).toBe("min(240px, 30vw)");
  });

  it("places Usage beside the native context wrapper when it is present", () => {
    const modelRoot = {
      parentElement: { kind: "model" } as unknown as HTMLElement,
    } as HTMLElement;
    const footer = {} as HTMLElement;
    const contextWrapper = { parentElement: footer } as HTMLElement;
    const nativeContext = {
      parentElement: contextWrapper,
      hidden: false,
      hasAttribute: () => false,
      matches: (selector: string) => selector === 'span[role="img"][aria-label]',
      getAttribute: () => "Context usage: 20%",
      querySelectorAll: () => [{}, {}],
      setAttribute: vi.fn(),
      removeAttribute: vi.fn(),
      contains: () => false,
    } as unknown as HTMLElement;
    const placeUsage = vi.fn();
    const placeCredits = vi.fn();
    const usageRoot = { remove: vi.fn() };
    const control = {
      composer: {
        ...noNativeRequest,
        querySelectorAll: (selector: string) =>
          selector.includes("[aria-label]") ? [nativeContext] : [],
      },
      modelPicker: { root: modelRoot, trigger: {} },
      nativeModelControl: null,
      nativePermissionModeControl: null,
      nativeContextUsageControl: { element: nativeContext, hidden: false, ariaHidden: null },
      credits: {
        anchor: null,
        place: placeCredits,
        root: { remove: vi.fn() },
      },
      usage: {
        anchor: null,
        place: placeUsage,
        root: usageRoot,
      },
    } as unknown as ComposerAgentControl;

    reconcileComposerNativeControls(control, false, false);

    expect(placeUsage).toHaveBeenCalledWith(contextWrapper);
    expect(placeUsage).not.toHaveBeenCalledWith(modelRoot);
    expect(placeCredits).not.toHaveBeenCalled();
  });

  it("places Usage before the Model control when native Context is not ready", () => {
    const modelParent = {} as HTMLElement;
    const modelRoot = { parentElement: modelParent } as HTMLElement;
    const placeUsage = vi.fn();
    const placeCredits = vi.fn();
    const usageRoot = { remove: vi.fn() };
    const control = {
      composer: { ...noNativeRequest, querySelectorAll: () => [] },
      modelPicker: { root: modelRoot, trigger: {} },
      nativeModelControl: null,
      nativePermissionModeControl: null,
      nativeContextUsageControl: null,
      credits: {
        anchor: null,
        place: placeCredits,
        root: { remove: vi.fn() },
      },
      usage: {
        anchor: null,
        place: placeUsage,
        root: usageRoot,
      },
    } as unknown as ComposerAgentControl;

    reconcileComposerNativeControls(control, true, false);

    expect(placeUsage).toHaveBeenCalledWith(modelRoot);
    expect(placeCredits).not.toHaveBeenCalled();
  });

  it.each([true, false])("anchors credits only in a verified permission slot (%s)", (verified) => {
    const permissionModeRoot = { parentElement: {} } as HTMLElement;
    const control = {
      permissionModePicker: { root: permissionModeRoot },
      nativePermissionModeControlVerified: verified,
    } as unknown as ComposerAgentControl;

    expect(creditsPlacementAnchor(control)).toBe(verified ? permissionModeRoot : null);
  });

  it("does not anchor credits until the permission-mode picker has been inserted into the DOM", () => {
    const permissionModeRoot = { parentElement: null } as unknown as HTMLElement;
    const control = {
      permissionModePicker: { root: permissionModeRoot },
      nativePermissionModeControlVerified: true,
    } as unknown as ComposerAgentControl;

    expect(creditsPlacementAnchor(control)).toBeNull();
  });

  it("removes credits when the native permission slot is unavailable", () => {
    const permissionModeRoot = { parentElement: {} } as HTMLElement;
    const placeUsage = vi.fn();
    const placeCredits = vi.fn();
    const removeCredits = vi.fn();
    const control = {
      composer: { ...noNativeRequest, querySelectorAll: () => [] },
      modelPicker: { root: {}, trigger: {} },
      nativeModelControl: null,
      nativePermissionModeControl: null,
      nativeContextUsageControl: null,
      permissionModePicker: { root: permissionModeRoot },
      credits: {
        anchor: permissionModeRoot,
        place: placeCredits,
        root: { remove: removeCredits },
      },
      usage: {
        anchor: null,
        place: placeUsage,
        root: { remove: vi.fn() },
      },
    } as unknown as ComposerAgentControl;

    reconcileComposerNativeControls(control, true, false);

    expect(placeCredits).not.toHaveBeenCalled();
    expect(removeCredits).toHaveBeenCalledOnce();
    expect(control.credits.anchor).toBeNull();
  });

  it("does not treat codexhost Usage controls as native anchors", () => {
    const usage = {
      hasAttribute: (name: string) => name === "data-codexhost-usage-control",
      getAttribute: () => "Context window usage",
    } as unknown as HTMLElement;
    const credits = {
      hasAttribute: (name: string) => name === "data-codexhost-credits-control",
      getAttribute: () => "Weekly limit",
    } as unknown as HTMLElement;
    expect(isNativeContextUsageControlCandidate(usage)).toBe(false);
    expect(isNativeContextUsageControlCandidate(credits)).toBe(false);
  });

  it("does not treat attachment controls as submission", () => {
    const button = (label: string, type = "button") =>
      ({
        type,
        getAttribute(name: string) {
          return name === "aria-label" ? label : null;
        },
      }) as HTMLButtonElement;

    expect(isComposerSubmitButton(button("Attach files"))).toBe(false);
    expect(isComposerSubmitButton(button("Send"))).toBe(true);
    expect(isComposerSubmitButton(button("", "submit"))).toBe(true);
  });

  it("recognizes a dictation control without treating attach or send as voice", () => {
    const button = (label: string, type = "button") =>
      ({
        type,
        hasAttribute: () => false,
        getAttribute(name: string) {
          return name === "aria-label" ? label : null;
        },
      }) as unknown as HTMLButtonElement;

    expect(isComposerVoiceButton(button("Dictation"))).toBe(true);
    expect(isComposerVoiceButton(button("语音"))).toBe(true);
    expect(isComposerVoiceButton(button("Voice"))).toBe(true);
    expect(isComposerVoiceButton(button("Pause"))).toBe(true);
    expect(isComposerVoiceButton(button("暂停"))).toBe(true);
    expect(isComposerVoiceButton(button("Stop"))).toBe(true);
    expect(isComposerVoiceButton(button("Cancel"))).toBe(false);
    expect(isComposerVoiceButton(button("Cancel recording"))).toBe(false);
    expect(isComposerVoiceButton(button("Send"))).toBe(false);
    expect(isComposerVoiceButton(button("Attach files"))).toBe(false);
    expect(isComposerVoiceButton(button("Model: Grok 4.6 High Effort"))).toBe(false);
  });

  it("uses the voice button as the trailing action when it shares the send toolbar", () => {
    const voice = {
      type: "button",
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Dictation" : null),
      contains: () => false,
    };
    const send = {
      type: "submit",
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Send" : null),
      contains: () => false,
      compareDocumentPosition: () => 2,
    };
    const toolbar = {
      children: [voice, send],
      querySelectorAll: () => [voice, send],
    };
    Object.assign(voice, { parentElement: toolbar });
    Object.assign(send, { parentElement: toolbar });

    expect(trailingActionAnchor(send as unknown as HTMLButtonElement)).toBe(voice);
  });

  it("keeps send as the trailing action when voice is absent", () => {
    const send = {
      type: "submit",
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Send" : null),
      contains: () => false,
    };
    const toolbar = {
      children: [send],
      querySelectorAll: () => [send],
    };
    Object.assign(send, { parentElement: toolbar });

    expect(trailingActionAnchor(send as unknown as HTMLButtonElement)).toBe(send);
  });

  it("uses the leftmost voice control when dictation and empty-state voice share the toolbar", () => {
    const dictation = {
      type: "button",
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Dictation" : null),
      contains: () => false,
    };
    const waveform = {
      type: "button",
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Voice" : null),
      contains: () => false,
    };
    const toolbar = {
      children: [dictation, waveform],
    };
    Object.assign(dictation, { parentElement: toolbar });
    Object.assign(waveform, { parentElement: toolbar });

    expect(trailingActionAnchor(waveform as unknown as HTMLButtonElement)).toBe(dictation);
  });

  it("uses the pause button as the trailing action while recording", () => {
    const pause = {
      type: "button",
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Pause" : null),
      contains: () => false,
    };
    const send = {
      type: "submit",
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Send" : null),
      contains: () => false,
    };
    const toolbar = {
      children: [pause, send],
    };
    Object.assign(pause, { parentElement: toolbar });
    Object.assign(send, { parentElement: toolbar });

    expect(trailingActionAnchor(send as unknown as HTMLButtonElement)).toBe(pause);
  });

  it("does not treat a recording cancel control as the trailing action", () => {
    const cancel = {
      type: "button",
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Cancel recording" : null),
      contains: () => false,
    };
    const pause = {
      type: "button",
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Pause" : null),
      contains: () => false,
    };
    const send = {
      type: "submit",
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Send" : null),
      contains: () => false,
    };
    const toolbar = {
      children: [cancel, pause, send],
    };
    Object.assign(cancel, { parentElement: toolbar });
    Object.assign(pause, { parentElement: toolbar });
    Object.assign(send, { parentElement: toolbar });

    expect(trailingActionAnchor(send as unknown as HTMLButtonElement)).toBe(pause);
  });

  it("walks up to a cousin dictation control outside the send cluster", () => {
    const dictation = {
      type: "button",
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Dictation" : null),
      contains: () => false,
    };
    const send = {
      type: "submit",
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Send" : null),
      contains: () => false,
    };
    const cluster = {
      hasAttribute: () => false,
      children: [send],
      matches: () => false,
    };
    const footer = {
      hasAttribute: () => false,
      children: [dictation, cluster],
      matches: () => false,
    };
    Object.assign(dictation, { parentElement: footer });
    Object.assign(send, { parentElement: cluster });
    Object.assign(cluster, { parentElement: footer });

    expect(trailingActionAnchor(send as unknown as HTMLButtonElement)).toBe(dictation);
  });

  it("re-places model and agent pickers before the voice button", () => {
    const voice = {
      type: "button",
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Dictation" : null),
      contains: () => false,
    };
    const send = {
      type: "submit",
      isConnected: true,
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Send" : null),
      contains: () => false,
      compareDocumentPosition: () => 2,
    };
    const insertBefore = vi.fn();
    const toolbar = {
      children: [voice, send],
      querySelectorAll: () => [voice, send],
      insertBefore,
      isConnected: true,
    };
    Object.assign(voice, { parentElement: toolbar });
    Object.assign(send, { parentElement: toolbar });
    const modelRoot = { parentElement: toolbar, nextElementSibling: send };
    const agentRoot = { parentElement: toolbar, nextElementSibling: send };
    const control = {
      composer: { querySelectorAll: () => [], contains: () => true },
      sendButton: send,
      root: agentRoot,
      picker: { root: agentRoot },
      modelPicker: { root: modelRoot, trigger: {} },
      nativeModelControl: null,
      nativePermissionModeControl: null,
      credits: {
        anchor: null,
        place: vi.fn(),
        root: { remove: vi.fn() },
      },
      usage: {
        anchor: null,
        place: vi.fn(),
        root: { remove: vi.fn() },
      },
    } as unknown as ComposerAgentControl;

    Object.assign(control.composer, noNativeRequest);
    reconcileComposerNativeControls(control, true, false);

    expect(insertBefore).toHaveBeenCalledWith(modelRoot, voice);
    expect(insertBefore).toHaveBeenCalledWith(agentRoot, voice);
  });

  it("re-places model and agent pickers before the pause button", () => {
    const pause = {
      type: "button",
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Pause" : null),
      contains: () => false,
    };
    const send = {
      type: "submit",
      isConnected: true,
      hasAttribute: () => false,
      getAttribute: (name: string) => (name === "aria-label" ? "Send" : null),
      contains: () => false,
    };
    const insertBefore = vi.fn();
    const toolbar = {
      children: [pause, send],
      insertBefore,
      isConnected: true,
    };
    Object.assign(pause, { parentElement: toolbar });
    Object.assign(send, { parentElement: toolbar });
    const modelRoot = { parentElement: toolbar, nextElementSibling: send };
    const agentRoot = { parentElement: toolbar, nextElementSibling: send };
    const control = {
      composer: { querySelectorAll: () => [], contains: () => true },
      sendButton: send,
      root: agentRoot,
      picker: { root: agentRoot },
      modelPicker: { root: modelRoot, trigger: {} },
      nativeModelControl: null,
      nativePermissionModeControl: null,
      credits: {
        anchor: null,
        place: vi.fn(),
        root: { remove: vi.fn() },
      },
      usage: {
        anchor: null,
        place: vi.fn(),
        root: { remove: vi.fn() },
      },
    } as unknown as ComposerAgentControl;

    Object.assign(control.composer, noNativeRequest);
    reconcileComposerNativeControls(control, true, false);

    expect(insertBefore).toHaveBeenCalledWith(modelRoot, pause);
    expect(insertBefore).toHaveBeenCalledWith(agentRoot, pause);
  });

  it("freezes only on a non-composing Enter without Shift", () => {
    const event = (overrides: Partial<KeyboardEvent> = {}) =>
      ({ key: "Enter", shiftKey: false, isComposing: false, ...overrides }) as KeyboardEvent;

    expect(isComposerSubmissionKey(event())).toBe(true);
    expect(isComposerSubmissionKey(event({ shiftKey: true }))).toBe(false);
    expect(isComposerSubmissionKey(event({ isComposing: true }))).toBe(false);
    expect(isComposerSubmissionKey(event({ key: "Process" }))).toBe(false);
  });

  it("restores validated Host ownership and blocks unresolved submission", () => {
    const model = harnessModelRefSchema.parse({ id: "pi-model-v1.restored" });
    const thinkingOptionId = harnessThinkingOptionIdSchema.parse("high");
    expect(
      restoredThreadOwnership({
        owner: "external",
        harnessId: "pi",
        transportModelId: "codexhost/pi-native",
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: false },
        effectiveModel: model,
        effectiveThinkingOptionId: thinkingOptionId,
        availableThinkingOptions: [
          { id: harnessThinkingOptionIdSchema.parse("off"), label: "Off" },
          { id: thinkingOptionId, label: "High" },
        ],
        locked: true,
      }),
    ).toEqual({ agent: "pi", model, thinkingOptionId });
    expect(
      restoredThreadOwnership({
        owner: "external",
        harnessId: "pi",
        transportModelId: `codexhost/pi-native@${model.id}@${thinkingOptionId}`,
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: false },
        locked: true,
      }),
    ).toEqual({ agent: "pi", model, thinkingOptionId });
    expect(restoredThreadOwnership({ owner: "codex", locked: true })).toEqual({
      agent: "codex",
    });
    expect(
      restoredThreadOwnership({
        owner: "external",
        harnessId: "claude-code",
        transportModelId: "codexhost/claude-code-native@claude-model-v1.c29ubmV0@acceptEdits@high",
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: false },
        effectiveModel: harnessModelRefSchema.parse({ id: "claude-model-v1.c29ubmV0" }),
        effectiveThinkingOptionId: thinkingOptionId,
        availableThinkingOptions: [{ id: thinkingOptionId, label: "High" }],
        effectivePermissionModeId: harnessPermissionModeIdSchema.parse("acceptEdits"),
        resolvedModelLabel: "runtime-custom",
        locked: true,
      }),
    ).toEqual({
      agent: "claude-code",
      model: { id: "claude-model-v1.c29ubmV0" },
      thinkingOptionId: "high",
      permissionModeId: "acceptEdits",
    });
    expect(
      restoredThreadOwnership({
        owner: "external",
        harnessId: "opencode",
        transportModelId:
          "codexhost/opencode-native@opencode-model-v1.WyJwcm92aWRlci0xIiwibW9kZWwtMSJd@ask@ocv.aGlnaA",
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
        effectiveModel: harnessModelRefSchema.parse({
          id: "opencode-model-v1.WyJwcm92aWRlci0xIiwibW9kZWwtMSJd",
        }),
        effectiveThinkingOptionId: harnessThinkingOptionIdSchema.parse("ocv.aGlnaA"),
        effectivePermissionModeId: harnessPermissionModeIdSchema.parse("allow"),
        availableThinkingOptions: [
          { id: harnessThinkingOptionIdSchema.parse("ocv.aGlnaA"), label: "high" },
        ],
        locked: true,
      }),
    ).toEqual({
      agent: "opencode",
      model: { id: "opencode-model-v1.WyJwcm92aWRlci0xIiwibW9kZWwtMSJd" },
      thinkingOptionId: "ocv.aGlnaA",
      permissionModeId: "allow",
    });
    expect(
      restoredThreadOwnership({
        owner: "external",
        harnessId: "omp",
        transportModelId: "codexhost/omp-native@omp-model-v1.synthetic@write@high",
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: true },
        effectiveModel: harnessModelRefSchema.parse({ id: "omp-model-v1.synthetic" }),
        effectiveThinkingOptionId: thinkingOptionId,
        availableThinkingOptions: [{ id: thinkingOptionId, label: "High" }],
        effectivePermissionModeId: harnessPermissionModeIdSchema.parse("write"),
        locked: true,
      }),
    ).toEqual({
      agent: "omp",
      model: { id: "omp-model-v1.synthetic" },
      thinkingOptionId: "high",
      permissionModeId: "write",
    });
    expect(
      restoredThreadOwnership({
        owner: "external",
        harnessId: "grok",
        transportModelId: "codexhost/grok-native@grok-4.6@auto@high",
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: true },
        effectiveModel: harnessModelRefSchema.parse({ id: "grok-4.6" }),
        effectiveThinkingOptionId: thinkingOptionId,
        availableThinkingOptions: [{ id: thinkingOptionId, label: "High" }],
        effectivePermissionModeId: harnessPermissionModeIdSchema.parse("auto"),
        locked: true,
      }),
    ).toEqual({
      agent: "grok",
      model: { id: "grok-4.6" },
      thinkingOptionId: "high",
      permissionModeId: "auto",
    });
    expect(
      restoredThreadOwnership({
        owner: "external",
        harnessId: "grok",
        transportModelId: "codexhost/grok-native@grok-4.6@always-approve",
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: true },
        locked: true,
      }),
    ).toEqual({
      agent: "grok",
      model: { id: "grok-4.6" },
      permissionModeId: "always-approve",
    });
    expect(
      restoredThreadOwnership({
        owner: "external",
        harnessId: "claude-code",
        transportModelId: "codexhost/claude-code-native@claude-model-v1.c29ubmV0@acceptEdits",
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: false },
        locked: true,
      }),
    ).toEqual({
      agent: "claude-code",
      model: { id: "claude-model-v1.c29ubmV0" },
      permissionModeId: "acceptEdits",
    });
    expect(
      restoredThreadOwnership({
        owner: "external",
        harnessId: "deepseek-harness",
        transportModelId:
          "codexhost/deepseek-harness-native@deepseek-harness-model-v1.Zmxhc2g@team-safe",
        history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        effectiveModel: harnessModelRefSchema.parse({
          id: "deepseek-harness-model-v1.Zmxhc2g",
        }),
        effectivePermissionModeId: harnessPermissionModeIdSchema.parse("trusted-run"),
        locked: true,
      }),
    ).toEqual({
      agent: "deepseek-harness",
      model: { id: "deepseek-harness-model-v1.Zmxhc2g" },
      permissionModeId: "trusted-run",
    });
    expect(
      restoredThreadOwnership({
        owner: "external",
        harnessId: "antigravity",
        transportModelId: "codexhost/antigravity-native@gpt-5.6-sol@configured@high",
        history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        locked: true,
      }),
    ).toEqual({
      agent: "antigravity",
      model: { id: "gpt-5.6-sol" },
      thinkingOptionId: "high",
      permissionModeId: "configured",
    });
    expect(
      restoredThreadOwnership({
        owner: "external",
        harnessId: "hermes",
        transportModelId: encodeHarnessPluginRoute({ harnessId: harnessIdSchema.parse("hermes") }),
        history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        effectiveModel: harnessModelRefSchema.parse({
          id: "hermes-model-v1.emFpOmdsbS01LXR1cmJv",
        }),
        effectivePermissionModeId: harnessPermissionModeIdSchema.parse("accept_edits"),
        locked: true,
      }),
    ).toEqual({
      agent: "hermes",
      model: { id: "hermes-model-v1.emFpOmdsbS01LXR1cmJv" },
      permissionModeId: "accept_edits",
    });
    expect(() =>
      restoredThreadOwnership({
        owner: "external",
        harnessId: "pi",
        transportModelId: "official/model",
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: false },
        locked: true,
      }),
    ).toThrow("incompatible transport Model");
    expect(isOwnershipSubmissionBlocked("loading")).toBe(true);
    expect(isOwnershipSubmissionBlocked("error")).toBe(true);
    expect(isOwnershipSubmissionBlocked("ready")).toBe(false);
    expect(isOwnershipSubmissionBlocked("not-required")).toBe(false);
  });

  it("resolves Draft Thinking from the selected Model's in-memory Catalog entry", () => {
    const reasoningModel = harnessModelRefSchema.parse({ id: "pi-model-v1.reasoning" });
    const plainModel = harnessModelRefSchema.parse({ id: "pi-model-v1.plain" });
    const catalog = harnessModelCatalogSchema.parse({
      models: [
        {
          ref: reasoningModel,
          label: "Reasoning",
          supportedThinkingOptionIds: ["off", "high", "max"],
        },
        {
          ref: plainModel,
          label: "Plain",
          supportedThinkingOptionIds: ["off"],
        },
      ],
      defaultModel: reasoningModel,
      thinkingOptions: [
        { id: "off", label: "Off" },
        { id: "high", label: "High" },
        { id: "max", label: "Max" },
      ],
      defaultThinkingOptionId: "high",
    });

    expect(
      draftThinkingOptionForModel(
        catalog,
        reasoningModel,
        harnessThinkingOptionIdSchema.parse("max"),
      ),
    ).toBe("max");
    expect(
      draftThinkingOptionForModel(catalog, plainModel, harnessThinkingOptionIdSchema.parse("max")),
    ).toBe("off");
    expect(draftThinkingOptionForModel(catalog, reasoningModel, undefined)).toBe("high");
    const preferred = harnessModelCatalogSchema.parse({
      ...catalog,
      defaultThinkingOptionId: undefined,
      models: [
        {
          ref: reasoningModel,
          label: "Reasoning",
          supportedThinkingOptionIds: ["max", "off", "high"],
        },
        ...catalog.models.slice(1),
      ],
    });
    expect(draftThinkingOptionForModel(preferred, reasoningModel, undefined)).toBe("max");
  });

  it("retains the previous Thinking option only for Models without thinking selection", () => {
    const reasoningModel = harnessModelRefSchema.parse({ id: "pi-model-v1.reasoning" });
    const plainModel = harnessModelRefSchema.parse({ id: "pi-model-v1.plain" });
    const orchestratorModel = harnessModelRefSchema.parse({
      id: "pi-model-v1.orchestrator",
    });
    const catalog = harnessModelCatalogSchema.parse({
      models: [
        {
          ref: reasoningModel,
          label: "Reasoning",
          supportedThinkingOptionIds: ["off", "high", "max"],
        },
        {
          ref: plainModel,
          label: "Plain",
          supportedThinkingOptionIds: ["off"],
        },
        { ref: orchestratorModel, label: "Orchestrator" },
      ],
      defaultModel: reasoningModel,
      thinkingOptions: [
        { id: "off", label: "Off" },
        { id: "high", label: "High" },
        { id: "max", label: "Max" },
      ],
      defaultThinkingOptionId: "max",
    });
    const high = harnessThinkingOptionIdSchema.parse("high");

    expect(retainedThinkingOptionIdForModel(catalog, orchestratorModel, undefined, high)).toBe(
      high,
    );
    expect(retainedThinkingOptionIdForModel(catalog, plainModel, undefined, high)).toBeUndefined();
    expect(
      retainedThinkingOptionIdForModel(catalog, reasoningModel, undefined, high),
    ).toBeUndefined();
    expect(
      retainedThinkingOptionIdForModel(catalog, orchestratorModel, undefined, undefined),
    ).toBeUndefined();
    expect(
      retainedThinkingOptionIdForModel(
        catalog,
        plainModel,
        harnessThinkingOptionIdSchema.parse("off"),
        high,
      ),
    ).toBe("off");
  });

  it("falls back draft Permission Mode but fails closed for a stale locked carrier", () => {
    const catalog = harnessPermissionModeCatalogSchema.parse({
      modes: [
        { id: "plan", label: "Plan" },
        { id: "default", label: "Default" },
      ],
      defaultModeId: "default",
    });

    expect(draftPermissionMode(catalog, harnessPermissionModeIdSchema.parse("plan"))).toBe("plan");
    expect(draftPermissionMode(catalog, harnessPermissionModeIdSchema.parse("foreign"))).toBe(
      "default",
    );
    expect(draftPermissionMode(catalog, undefined)).toBe("default");
    const plan = harnessPermissionModeIdSchema.parse("plan");
    const foreign = harnessPermissionModeIdSchema.parse("foreign");
    expect(lockedPermissionMode(catalog, undefined, plan)).toBe(plan);
    expect(lockedPermissionMode(catalog, plan, foreign)).toBe(plan);
    expect(() => lockedPermissionMode(catalog, undefined, foreign)).toThrow(
      "absent from the current Catalog",
    );
  });

  it("locks Permission Mode selection only for an existing atCreate Session", () => {
    expect(permissionModeSelectionLocked({ phase: "draft", permissionModeScope: "atCreate" })).toBe(
      false,
    );
    expect(permissionModeSelectionLocked({ phase: "locked", permissionModeScope: "live" })).toBe(
      false,
    );
    expect(permissionModeSelectionLocked({ phase: "locked" })).toBe(false);
    expect(
      permissionModeSelectionLocked({ phase: "locked", permissionModeScope: "atCreate" }),
    ).toBe(true);
  });

  it("persists explicit configuration selections only for a new-Thread draft", () => {
    expect(shouldPersistNewThreadConfigurationSelection("draft")).toBe(true);
    expect(shouldPersistNewThreadConfigurationSelection("locked")).toBe(false);
  });

  it("does not bind readable Thinking when current options are unavailable", () => {
    const model = harnessModelRefSchema.parse({ id: "pi-model-v1.legacy" });
    expect(
      restoredThreadOwnership({
        owner: "external",
        harnessId: "pi",
        transportModelId: `codexhost/pi-native@${model.id}`,
        history: { fork: true, forkAcrossCwd: true, rollbackLastTurn: false },
        effectiveModel: model,
        effectiveThinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
        locked: true,
      }),
    ).toEqual({ agent: "pi", model });
  });

  it("inspects an in-place conversation transition unless the source was submitted", () => {
    const defaultTarget = ["default"];
    const conversationTarget = ["conversation", "opaque-1"];

    expect(isLateConversationTarget(defaultTarget, conversationTarget)).toBe(true);
    expect(lateConversationTargetResolution(defaultTarget, conversationTarget, "draft")).toBe(
      "inspect",
    );
    expect(lateConversationTargetResolution(defaultTarget, conversationTarget, "draft", true)).toBe(
      "transfer",
    );
    expect(lateConversationTargetResolution(defaultTarget, conversationTarget, "locked")).toBe(
      "transfer",
    );
    expect(shouldRetryExternalThreadUsage(false, null)).toBe(true);
    expect(lateConversationTargetResolution(defaultTarget, defaultTarget, "draft")).toBe("none");
    expect(isLateConversationTarget(conversationTarget, conversationTarget)).toBe(false);
    expect(isLateConversationTarget(conversationTarget, ["conversation", "opaque-2"])).toBe(true);
    expect(
      lateConversationTargetResolution(conversationTarget, ["conversation", "opaque-2"], "locked"),
    ).toBe("inspect");
    expect(isLateConversationTarget(null, conversationTarget)).toBe(true);
    expect(lateConversationTargetResolution(null, conversationTarget, "draft")).toBe("inspect");
  });

  it("does not transfer an unsubmitted default draft when an existing conversation opens", () => {
    const defaultTarget = ["default"];
    const firstConversationTarget = ["conversation", "opaque-1"];
    const otherConversationTarget = ["conversation", "opaque-2"];

    expect(shouldTransferComposerState(defaultTarget, defaultTarget, "draft")).toBe(true);
    expect(
      shouldTransferComposerState(["default", "draft-a"], ["default", "draft-a"], "draft"),
    ).toBe(true);
    expect(
      shouldTransferComposerState(["default", "draft-a"], ["default", "draft-b"], "draft"),
    ).toBe(false);
    expect(
      shouldTransferComposerState(
        ["conversation", "opaque-1"],
        ["conversation", "opaque-1"],
        "locked",
      ),
    ).toBe(true);
    expect(shouldTransferComposerState(defaultTarget, firstConversationTarget, "draft")).toBe(
      false,
    );
    expect(shouldTransferComposerState(defaultTarget, firstConversationTarget, "draft", true)).toBe(
      true,
    );
    expect(shouldTransferComposerState(defaultTarget, firstConversationTarget, "locked")).toBe(
      true,
    );
    expect(shouldTransferComposerState(firstConversationTarget, ["default"], "locked")).toBe(false);
    expect(
      shouldTransferComposerState(firstConversationTarget, otherConversationTarget, "locked"),
    ).toBe(false);
    expect(shouldTransferComposerState(null, firstConversationTarget, "locked")).toBe(false);
  });

  it("allows native Model writes only for a new-Thread draft target", () => {
    expect(isComposerModelWriteAllowed(["default", "draft"])).toBe(true);
    expect(isComposerModelWriteAllowed(["conversation", "pi-thread"])).toBe(false);
    expect(isComposerModelWriteAllowed(["conversation", "codex-thread"])).toBe(false);
    expect(isComposerModelWriteAllowed(null)).toBe(false);
  });

  it("never writes the native Model while repeatedly switching existing conversations", () => {
    const write = vi.fn(() => true);

    for (let index = 0; index < 100; index += 1) {
      const agent = index % 2 === 0 ? "pi" : "codex";
      expect(applyComposerModelWrite(["conversation", `${agent}-${index}`], write)).toBe(true);
    }

    expect(write).not.toHaveBeenCalled();
  });

  it("opens local Desktop Threads via native route first and falls back to sidebar click only when navigation fails", async () => {
    const threadId = hostThreadIdSchema.parse("role-thread-1");
    const controller = new AbortController();
    const opened: string[] = [];

    await openLocalDesktopThread(
      threadId,
      controller.signal,
      async (id) => {
        opened.push(`native:${id}`);
      },
      async (id) => {
        opened.push(`fallback:${id}`);
      },
    );
    expect(opened).toEqual(["native:role-thread-1"]);

    opened.length = 0;
    await openLocalDesktopThread(
      threadId,
      controller.signal,
      async () => {
        throw new Error("Codex navigation is unavailable");
      },
      async (id, options) => {
        opened.push(`fallback:${options.hostId}:${id}`);
      },
    );
    expect(opened).toEqual(["fallback:local:role-thread-1"]);

    opened.length = 0;
    const abortController = new AbortController();
    await expect(
      openLocalDesktopThread(
        threadId,
        abortController.signal,
        async () => {
          abortController.abort(new DOMException("aborted", "AbortError"));
          throw abortController.signal.reason;
        },
        async (id) => {
          opened.push(`fallback:${id}`);
        },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(opened).toEqual([]);
  });

  it("encodes draft Role carriers for both official Codex and external Harnesses and switches Role state cleanly", async () => {
    const reviewer = roleSlugSchema.parse("reviewer");
    const builder = roleSlugSchema.parse("builder");
    const model = harnessModelRefSchema.parse({ id: "pi-model-v1.fast", serviceTier: "priority" });
    const high = harnessThinkingOptionIdSchema.parse("high");
    const permission = harnessPermissionModeIdSchema.parse("auto");

    expect(modelSelectionForAgent(null, "medium", "codex")).toBeNull();
    const codexRoleSelection = modelSelectionForAgent(
      null,
      "medium",
      "codex",
      undefined,
      undefined,
      undefined,
      reviewer,
    );
    expect(decodeHarnessPluginRoute(codexRoleSelection?.model)).toEqual({
      harnessId: "codex",
      roleSlug: reviewer,
    });
    const externalRoleSelection = modelSelectionForAgent(
      null,
      "medium",
      "pi",
      model,
      high,
      permission,
      builder,
    );
    expect(decodeHarnessPluginRoute(externalRoleSelection?.model)).toEqual({
      harnessId: "pi",
      model,
      thinkingOptionId: high,
      permissionModeId: permission,
      roleSlug: builder,
    });

    const controller = new DraftAgentController({ enabledAgents: ["codex", "pi"] });
    const composer = {};
    const applied: Array<[string, string | undefined]> = [];
    const clearPrewarm = vi.fn(async () => undefined);
    const ops = {
      applyAgent: (agent: string, roleSlug?: string) => {
        applied.push([agent, roleSlug]);
        return true;
      },
      clearPrewarm,
    };

    // Plain Codex -> Codex Role
    expect(await controller.switchAgent(composer, "codex", ops, reviewer)).toBe(true);
    expect(controller.get(composer)).toMatchObject({ agent: "codex", roleSlug: reviewer });
    expect(applied.at(-1)).toEqual(["codex", reviewer]);

    // Codex Role -> Pi Role
    expect(await controller.switchAgent(composer, "pi", ops, builder)).toBe(true);
    expect(controller.get(composer)).toMatchObject({ agent: "pi", roleSlug: builder });

    // Pi Role -> another Pi Role (same harnessId, different roleSlug)
    expect(await controller.switchAgent(composer, "pi", ops, reviewer)).toBe(true);
    expect(controller.get(composer)).toMatchObject({ agent: "pi", roleSlug: reviewer });

    // Pi Role -> plain Pi clears roleSlug
    expect(await controller.switchAgent(composer, "pi", ops, undefined)).toBe(true);
    expect(controller.get(composer).agent).toBe("pi");
    expect(controller.roleSlug(composer)).toBeUndefined();

    // Failed prewarm clear rolls back both agent and roleSlug
    await controller.switchAgent(composer, "codex", ops, reviewer);
    expect(
      await controller.switchAgent(
        composer,
        "pi",
        {
          applyAgent: ops.applyAgent,
          clearPrewarm: async () => {
            throw new Error("prewarm failed");
          },
        },
        builder,
      ),
    ).toBe(false);
    expect(controller.get(composer)).toMatchObject({ agent: "codex", roleSlug: reviewer });
    expect(applied.at(-1)).toEqual(["codex", reviewer]);

    // Restoring a locked conversation clears draft roleSlug
    controller.restore(composer, "codex");
    expect(controller.roleSlug(composer)).toBeUndefined();
    expect(controller.get(composer).phase).toBe("locked");
  });
});
