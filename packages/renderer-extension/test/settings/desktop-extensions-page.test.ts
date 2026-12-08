// @vitest-environment jsdom
import type {
  HostExtensionCatalogEntry,
  HostExtensionListItem,
  HostExtensionsListResult,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RendererMethodUnavailableError } from "../../src/renderer-request-sender.js";
import { createRendererSettingsPageRegistry } from "../../src/settings/core.js";
import {
  classifyDesktopExtensionError,
  createDesktopExtensionsHostAdapter,
  createDesktopExtensionsSettingsPage,
  type DesktopExtensionsHostAdapter,
  type RendererDesktopExtensionsClient,
} from "../../src/settings/desktop-extensions-page.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";
import { mountRendererSettingsShell } from "../../src/settings/shell.js";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

function makeValidItem(
  overrides: Partial<Extract<HostExtensionListItem, { state: "valid" }>> = {},
): Extract<HostExtensionListItem, { state: "valid" }> {
  return {
    state: "valid",
    id: "aurora-theme",
    activationId: "act-1",
    digest: "a".repeat(64),
    installedAt: "2026-12-01T00:00:00.000Z",
    enabled: true,
    manifest: {
      manifestVersion: 2,
      id: "aurora-theme",
      name: { en: "Aurora Theme", "zh-CN": "极光主题" },
      description: { en: "Warm accent theme", "zh-CN": "暖色主题" },
      version: "1.0.0",
      desktop: { apiVersion: 1, style: "theme.css" },
      screenshots: ["screenshots/hero.png"],
    },
    ...overrides,
  };
}

function makeCatalogEntry(
  overrides: Partial<HostExtensionCatalogEntry> = {},
): HostExtensionCatalogEntry {
  return {
    id: "aurora-theme",
    format: "codexhost",
    name: { en: "Aurora Theme", "zh-CN": "极光主题" },
    description: { en: "Warm accent theme", "zh-CN": "暖色主题" },
    version: "1.2.0",
    targets: ["desktop", "web"],
    apis: { desktop: 1 },
    downloadUrl: "https://github.com/owner/aurora-theme/releases/download/v1.2.0/aurora.zip",
    icon: "https://github.com/owner/aurora-theme/raw/main/icon.png",
    screenshots: ["https://github.com/owner/aurora-theme/raw/main/shot-0.png"],
    ...overrides,
  };
}

afterEach(() => {
  delete window.__codexhostDesktopSurfacesV1;
  document.documentElement.removeAttribute("data-theme");
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Desktop extensions settings surface shell", () => {
  it("mounts the unified React surface into a child ShadowRoot, syncs color scheme, and unmounts cleanly", async () => {
    document.documentElement.setAttribute("data-theme", "light");
    const unmount = vi.fn();
    let capturedShadow: ShadowRoot | null = null;
    let capturedAdapter: {
      locale: string;
      colorScheme: "light" | "dark";
      subscribeColorScheme(listener: (scheme: "light" | "dark") => void): () => void;
      extensions: DesktopExtensionsHostAdapter;
    } | null = null;

    window.__codexhostDesktopSurfacesV1 = {
      mount: vi.fn(),
      mountSettingsSurface: vi.fn((kind, shadowRoot, adapter) => {
        expect(kind).toBe("extensions");
        capturedShadow = shadowRoot;
        capturedAdapter = adapter as typeof capturedAdapter;
        return {
          hasOpenOverlay: () => false,
          unmount,
        };
      }),
    };

    const messages = rendererSettingsMessages("zh-CN");
    const page = createDesktopExtensionsSettingsPage(messages, () => ({}));
    const shell = mountRendererSettingsShell(
      createRendererSettingsPageRegistry([page]),
      document,
      messages,
    );

    expect(shell.openSettings(undefined, "desktop-extensions")).toBe(true);
    expect(capturedShadow).not.toBeNull();
    const adapter = must(capturedAdapter);
    expect(adapter.locale).toBe("zh-CN");
    expect(adapter.colorScheme).toBe("light");
    expect(adapter.extensions.host).toBe("desktop");
    expect(adapter.extensions.defaultImportTab).toBe("github");

    const observedSchemes: Array<"light" | "dark"> = [];
    const unsubscribeScheme = adapter.subscribeColorScheme((scheme) =>
      observedSchemes.push(scheme),
    );
    document.documentElement.setAttribute("data-theme", "dark");
    await vi.waitFor(() => expect(observedSchemes).toEqual(["dark"]));
    expect(adapter.colorScheme).toBe("dark");
    unsubscribeScheme();

    shell.close();
    expect(unmount).toHaveBeenCalledOnce();
    shell.dispose();
  });

  it("falls back to pageUnavailable when desktop-surfaces mountSettingsSurface is absent", () => {
    const messages = rendererSettingsMessages("en");
    const page = createDesktopExtensionsSettingsPage(messages, () => ({}));
    const shell = mountRendererSettingsShell(
      createRendererSettingsPageRegistry([page]),
      document,
      messages,
    );

    shell.openSettings(undefined, "desktop-extensions");
    const errorEl = shell.root.shadowRoot?.querySelector(".settings-page-error");
    expect(errorEl?.textContent).toBe(messages.pageUnavailable);
    shell.dispose();
  });

  it("defers Escape to open overlays inside the nested ShadowRoot before closing the settings shell", () => {
    let overlayOpen = true;
    let nestedShadow: ShadowRoot | null = null;
    window.__codexhostDesktopSurfacesV1 = {
      mount: vi.fn(),
      mountSettingsSurface: vi.fn((_kind, shadowRoot) => {
        nestedShadow = shadowRoot;
        const dialog = document.createElement("div");
        dialog.setAttribute("role", "dialog");
        dialog.setAttribute("aria-modal", "true");
        shadowRoot.append(dialog);
        return {
          hasOpenOverlay: () => overlayOpen,
          unmount: vi.fn(),
        };
      }),
    };

    const messages = rendererSettingsMessages("en");
    const page = createDesktopExtensionsSettingsPage(messages, () => ({}));
    const shell = mountRendererSettingsShell(
      createRendererSettingsPageRegistry([page]),
      document,
      messages,
    );
    shell.openSettings(undefined, "desktop-extensions");
    expect(shell.open).toBe(true);

    // While hasOpenOverlay() is true, Escape must NOT close the outer settings shell.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(shell.open).toBe(true);

    // Even if detector returns false, a live React [role="dialog"][aria-modal="true"] in the child ShadowRoot still protects the shell.
    overlayOpen = false;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(shell.open).toBe(true);

    // Once the nested modal is dismissed, Escape closes the settings shell.
    must(nestedShadow).replaceChildren();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(shell.open).toBe(false);
    shell.dispose();
  });
});

describe("createDesktopExtensionsHostAdapter", () => {
  it("delegates RPC calls, encodes ZIP uploads as base64, and classifies Desktop errors", async () => {
    const installed = makeValidItem();
    const listResult: HostExtensionsListResult = {
      revision: 3,
      configuration: { revision: 3, enabled: [installed.id] },
      diagnostics: [],
      extensions: [installed],
    };
    const installHostExtension = vi.fn(async () => ({ ...installed, replaced: false }));
    const likeHostExtension = vi.fn(async () => ({
      id: installed.id,
      likes: 19,
      myLikes: 2,
      maxLikes: 5 as const,
    }));
    const client: RendererDesktopExtensionsClient = {
      listHostExtensions: vi.fn(async () => listResult),
      likeHostExtension,
      installHostExtension,
      uninstallHostExtension: vi.fn(async () => ({ id: installed.id, removed: true })),
    };

    const onSynced = vi.fn();
    const adapter = createDesktopExtensionsHostAdapter({
      document,
      messages: rendererSettingsMessages("en"),
      getClient: () => client,
      openInlinePage: vi.fn(),
      syncInlinePage: onSynced,
      notifyInlinePageSettings: vi.fn(),
      syncInlinePageLocale: vi.fn(),
    });

    expect(adapter.transport.getCapabilities()).toEqual({
      canInstall: true,
      canUninstall: true,
      canCatalog: false,
      canLike: true,
    });
    expect(await adapter.transport.list()).toBe(listResult);
    expect(await adapter.transport.like({ id: installed.id })).toEqual({
      id: installed.id,
      likes: 19,
      myLikes: 2,
      maxLikes: 5,
    });
    expect(likeHostExtension).toHaveBeenCalledWith({ id: installed.id });

    const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    const zipBlob = {
      arrayBuffer: async () => bytes.buffer,
    } as Blob;
    await adapter.transport.uploadZip(zipBlob);
    expect(installHostExtension).toHaveBeenCalledWith({
      source: { type: "zip", base64: "UEsDBA==" },
    });

    await expect(adapter.transport.catalog()).rejects.toBeInstanceOf(
      RendererMethodUnavailableError,
    );
    const unavailableAdapter = createDesktopExtensionsHostAdapter({
      document,
      messages: rendererSettingsMessages("en"),
      getClient: () => ({}),
      openInlinePage: vi.fn(),
      syncInlinePage: vi.fn(),
      notifyInlinePageSettings: vi.fn(),
      syncInlinePageLocale: vi.fn(),
    });
    expect(unavailableAdapter.transport.getCapabilities().canLike).toBe(false);
    await expect(unavailableAdapter.transport.like({ id: installed.id })).rejects.toBeInstanceOf(
      RendererMethodUnavailableError,
    );
    expect(
      classifyDesktopExtensionError(new RendererMethodUnavailableError("test", "missing")),
    ).toBe("unavailable");
    expect(classifyDesktopExtensionError(new Error("settings revision conflict"))).toBe(
      "revision-conflict",
    );
    expect(classifyDesktopExtensionError(new Error("network timeout"))).toBe("other");
  });

  it("loads catalog icons and local/catalog screenshots via Host RPCs with caching", async () => {
    const iconBase64 = "iVBORw0KGgo=";
    const readHostExtensionCatalogIcon = vi.fn(async () => ({
      mimeType: "image/png",
      base64: iconBase64,
    }));
    const readHostExtensionCatalogScreenshot = vi.fn(async () => ({
      mimeType: "image/png",
      base64: iconBase64,
    }));
    const readHostExtensionAsset = vi.fn(async () => ({
      mimeType: "image/png",
      base64: iconBase64,
      digest: "a".repeat(64),
    }));

    const adapter = createDesktopExtensionsHostAdapter({
      document,
      messages: rendererSettingsMessages("en"),
      getClient: () => ({
        readHostExtensionCatalogIcon,
        readHostExtensionCatalogScreenshot,
        readHostExtensionAsset,
      }),
      openInlinePage: vi.fn(),
      syncInlinePage: vi.fn(),
      notifyInlinePageSettings: vi.fn(),
      syncInlinePageLocale: vi.fn(),
    });

    const entry = makeCatalogEntry();
    expect(adapter.media.resolveIconSync(undefined, entry)).toBeUndefined();
    const loadedIcon = await adapter.media.loadCatalogIcon(entry);
    expect(loadedIcon).toBe(`data:image/png;base64,${iconBase64}`);
    // Cached synchronously on subsequent renders without extra RPC calls.
    expect(adapter.media.resolveIconSync(undefined, entry)).toBe(
      `data:image/png;base64,${iconBase64}`,
    );
    expect(readHostExtensionCatalogIcon).toHaveBeenCalledOnce();

    // Local manifest screenshot loads lazily via readHostExtensionAsset and caches.
    const item = makeValidItem();
    const localShots = adapter.media.resolveScreenshots(item, entry);
    expect(localShots).toHaveLength(1);
    expect(localShots[0]?.src).toBeUndefined();
    expect(await localShots[0]?.load?.()).toBe(`data:image/png;base64,${iconBase64}`);
    expect(adapter.media.resolveScreenshots(item, entry)[0]?.src).toBe(
      `data:image/png;base64,${iconBase64}`,
    );
    expect(readHostExtensionAsset).toHaveBeenCalledOnce();

    // Uninstalled catalog screenshot loads via catalogScreenshot RPC with HTTP fallback.
    const catalogShots = adapter.media.resolveScreenshots(undefined, entry);
    expect(catalogShots).toHaveLength(1);
    expect(catalogShots[0]?.fallbackSrc).toBe(entry.screenshots?.[0]);
    expect(await catalogShots[0]?.load?.()).toBe(`data:image/png;base64,${iconBase64}`);
    expect(readHostExtensionCatalogScreenshot).toHaveBeenCalledOnce();
  });

  it("copies the plugins directory path via extraMenuActions and reports localized feedback", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const messages = rendererSettingsMessages("zh-CN");
    const adapter = createDesktopExtensionsHostAdapter({
      document,
      messages,
      getClient: () => ({}),
      openInlinePage: vi.fn(),
      syncInlinePage: vi.fn(),
      notifyInlinePageSettings: vi.fn(),
      syncInlinePageLocale: vi.fn(),
    });

    const copyAction = must(
      adapter.extraMenuActions.find((action) => action.id === "copy-directory-path"),
    );
    const result = await copyAction.onSelect();
    expect(writeText).toHaveBeenCalledWith("$CODEXHOST_DATA_DIR/host-extensions/");
    expect(result).toEqual({
      tone: "success",
      text: messages.desktopExtensions.copiedDirectoryPath,
    });
  });

  it("rebinds subscribeHostExtensionsChanged on poll ticks when getClient() reconnects or swaps", () => {
    vi.useFakeTimers();
    let currentClient: RendererDesktopExtensionsClient | null = null;
    const adapter = createDesktopExtensionsHostAdapter({
      document,
      messages: rendererSettingsMessages("en"),
      getClient: () => currentClient,
      openInlinePage: vi.fn(),
      syncInlinePage: vi.fn(),
      notifyInlinePageSettings: vi.fn(),
      syncInlinePageLocale: vi.fn(),
    });

    const listener = vi.fn();
    const stop = adapter.subscribeChanged(listener);

    let pushA: (() => void) | null = null;
    const unsubA = vi.fn();
    const subscribeA = vi.fn((cb: () => void) => {
      pushA = cb;
      return unsubA;
    });
    currentClient = { subscribeHostExtensionsChanged: subscribeA };

    vi.advanceTimersByTime(5_000);
    expect(subscribeA).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledTimes(1);

    must(pushA)();
    expect(listener).toHaveBeenCalledTimes(2);

    let pushB: (() => void) | null = null;
    const unsubB = vi.fn();
    const subscribeB = vi.fn((cb: () => void) => {
      pushB = cb;
      return unsubB;
    });
    currentClient = { subscribeHostExtensionsChanged: subscribeB };

    vi.advanceTimersByTime(5_000);
    expect(unsubA).toHaveBeenCalledOnce();
    expect(subscribeB).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledTimes(3);

    must(pushB)();
    expect(listener).toHaveBeenCalledTimes(4);

    stop();
    expect(unsubB).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(10_000);
    expect(listener).toHaveBeenCalledTimes(4);
  });
});
