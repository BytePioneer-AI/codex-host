// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyBrowserFrame } from "../src/client/browser/BrowserFrame.ts";
import type { BrowserState } from "../src/client/browser/store.ts";
import type {
  SidebarBrowserCookieImportBridge,
  SidebarBrowserImportSourcesResult,
  SidebarBrowserImportedSiteRecord,
  SidebarCookieBrowserSource,
  TauriSidebarBrowserBridge,
} from "../src/client/tauri/bridge.ts";
import { BrowserBody, type BrowserBodyProps } from "../src/client/view/BrowserBody.tsx";
import { CookieImportModal } from "../src/client/view/CookieImportModal.tsx";
import type { CookieImportTranslator } from "../src/client/view/CookieImportParts.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WINDOWS_CHROME_LOCKED: SidebarCookieBrowserSource = {
  browserId: "chrome",
  label: "Google Chrome",
  available: false,
  requiresKeychain: false,
  unavailableReason: "windows_locked",
  profiles: [],
};

const WINDOWS_EDGE_LOCKED: SidebarCookieBrowserSource = {
  browserId: "edge",
  label: "Microsoft Edge",
  available: false,
  requiresKeychain: false,
  unavailableReason: "windows_locked",
  profiles: [],
};

const FIREFOX_AVAILABLE: SidebarCookieBrowserSource = {
  browserId: "firefox",
  label: "Firefox",
  available: true,
  requiresKeychain: false,
  profiles: [{ id: "default-release", name: "Default", isDefault: true, siteCount: 12 }],
};

const MACOS_CHROME_AVAILABLE: SidebarCookieBrowserSource = {
  browserId: "chrome",
  label: "Google Chrome",
  available: true,
  requiresKeychain: true,
  profiles: [{ id: "Default", name: "Default", isDefault: true, siteCount: 18 }],
};

const MACOS_SAFARI_FDA: SidebarCookieBrowserSource = {
  browserId: "safari",
  label: "Safari",
  available: false,
  requiresKeychain: false,
  unavailableReason: "safari_fda",
  profiles: [],
};

const IMPORTED_GITHUB: SidebarBrowserImportedSiteRecord = {
  site: "github.com",
  browserId: "firefox",
  browserLabel: "Firefox",
  profileId: "default-release",
  profileName: "Default",
  importedAt: 1_700_000_000_000,
  cookieCount: 6,
};

const mockT: CookieImportTranslator = ((key: string, params?: Record<string, string>) => {
  if (key === "cookieImport.step1.listSeparator") return ", ";
  if (params === undefined) return key;
  const serialized = Object.entries(params)
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  return `${key}[${serialized}]`;
}) as CookieImportTranslator;

function installShellBridge(cookieImport: SidebarBrowserCookieImportBridge | undefined): void {
  const sidebarBrowser: Partial<TauriSidebarBrowserBridge> = {
    version: 1,
    ensure: vi.fn(async () => {}),
    navigate: vi.fn(async () => {}),
    setBounds: vi.fn(async () => {}),
    navAction: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
    ...(cookieImport === undefined ? {} : { cookieImport }),
  };
  (globalThis as unknown as { __codexhostShell?: unknown }).__codexhostShell = {
    sidebarBrowser,
  };
}

function makeCookieBridge(options: {
  readonly listSources: () => Promise<SidebarBrowserImportSourcesResult>;
  readonly listImported?: () => Promise<readonly SidebarBrowserImportedSiteRecord[]>;
  readonly removeImportedSite?: (
    site: string,
  ) => Promise<readonly SidebarBrowserImportedSiteRecord[]>;
}): SidebarBrowserCookieImportBridge {
  return {
    listSources: vi.fn(options.listSources),
    listSites: vi.fn(async () => ({
      browserId: "firefox" as const,
      profileId: "default-release",
      sites: [],
      skippedGoogleCount: 0,
    })),
    importSites: vi.fn(async () => ({
      status: "imported" as const,
      importedSites: [],
      importedCookieCount: 0,
      skippedCookieCount: 0,
      failedSites: [],
    })),
    cancel: vi.fn(async () => {}),
    listImported: vi.fn(options.listImported ?? (async () => [])),
    removeImportedSite: vi.fn(options.removeImportedSite ?? (async () => [])),
  };
}

function makeBodyProps(): BrowserBodyProps {
  const state: BrowserState = { byTab: {} };
  const frame = emptyBrowserFrame();
  const tabInfo = {
    sidebar: { fullscreen: false },
    panel: { host: "dock" },
    tab: {
      id: "tab-1",
      signal: new AbortController().signal,
      navigation: { params: undefined },
      actions: {
        bindCommands: () => () => {},
        openTab: vi.fn(),
        close: vi.fn(),
      },
    },
  };
  const browserState = {
    frame,
    restoreTarget: undefined,
    addressDraft: undefined,
    addressFailure: undefined,
    addressRevision: 0,
  };
  return {
    sessionId: "session-1" as BrowserBodyProps["sessionId"],
    useStore: ((selector: (value: BrowserState) => unknown) =>
      selector(state)) as BrowserBodyProps["useStore"],
    useTabInfo: () => tabInfo,
    useBrowserState: () => browserState,
    mount: () => () => {},
    setAddressDraft: vi.fn(),
    submitAddress: vi.fn(),
    restore: vi.fn(),
    goBack: vi.fn(),
    goForward: vi.fn(),
    reload: vi.fn(),
    setSandbox: vi.fn(),
    switchToStream: vi.fn(),
    setAnnotate: vi.fn(),
    takeover: vi.fn(),
    handback: vi.fn(),
    dismiss: vi.fn(),
    selectOption: vi.fn(),
    dismissSelectPopup: vi.fn(),
    t: mockT,
  } as unknown as BrowserBodyProps;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("sidebar browser cookie import visibility and step-1 filtering", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  afterEach(() => {
    if (root !== undefined) {
      act(() => {
        root?.unmount();
      });
      root = undefined;
    }
    container?.remove();
    container = undefined;
    delete (globalThis as unknown as { __codexhostShell?: unknown }).__codexhostShell;
  });

  function renderNode(node: ReactNode): HTMLDivElement {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(node);
    });
    return container;
  }

  it("hides toolbar key button and empty-tab offer while loading and when no usable sources or imported sites exist", async () => {
    let resolveSources!: (value: SidebarBrowserImportSourcesResult) => void;
    let resolveImported!: (value: readonly SidebarBrowserImportedSiteRecord[]) => void;

    const bridge = makeCookieBridge({
      listSources: () =>
        new Promise<SidebarBrowserImportSourcesResult>((resolve) => {
          resolveSources = resolve;
        }),
      listImported: () =>
        new Promise<readonly SidebarBrowserImportedSiteRecord[]>((resolve) => {
          resolveImported = resolve;
        }),
    });
    installShellBridge(bridge);

    const host = renderNode(createElement(BrowserBody, makeBodyProps()));

    // Loading state: neither toolbar key icon nor empty-tab CTA flashes.
    expect(host.querySelector('button[aria-label="cookieImport.action"]')).toBeNull();
    expect(host.querySelector('button[aria-label="cookieImport.title.imported"]')).toBeNull();
    expect(host.textContent).not.toContain("cookieImport.emptyOffer");

    await act(async () => {
      resolveSources({
        platform: "win32",
        sources: [WINDOWS_CHROME_LOCKED, WINDOWS_EDGE_LOCKED],
      });
      resolveImported([]);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Resolved with only windows_locked sources and 0 imported sites: both entries stay hidden.
    expect(host.querySelector('button[aria-label="cookieImport.action"]')).toBeNull();
    expect(host.querySelector('button[aria-label="cookieImport.title.imported"]')).toBeNull();
    expect(host.textContent).not.toContain("cookieImport.emptyOffer");
    // Shared cache prevents duplicate requests across BrowserBody and BrowserEmptySignInOffer.
    expect(bridge.listSources).toHaveBeenCalledTimes(1);
    expect(bridge.listImported).toHaveBeenCalledTimes(1);
  });

  it("keeps management entry when no usable sources exist but imported records exist, and hides entry after last site removal", async () => {
    let imported: readonly SidebarBrowserImportedSiteRecord[] = [IMPORTED_GITHUB];
    const bridge = makeCookieBridge({
      listSources: async () => ({
        platform: "win32",
        sources: [WINDOWS_CHROME_LOCKED, WINDOWS_EDGE_LOCKED],
      }),
      listImported: async () => imported,
      removeImportedSite: async () => {
        imported = [];
        return imported;
      },
    });
    installShellBridge(bridge);

    const host = renderNode(createElement(BrowserBody, makeBodyProps()));
    await flushMicrotasks();

    const toolbarBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="cookieImport.title.imported"]',
    );
    expect(toolbarBtn).not.toBeNull();
    expect(host.textContent).toContain("cookieImport.emptyOffer.manage[count=1]");

    // Clicking toolbar button opens the imported management view directly without "Import more".
    act(() => {
      toolbarBtn?.click();
    });
    await flushMicrotasks();

    expect(document.body.textContent).toContain("github.com");
    expect(document.body.textContent).not.toContain("cookieImport.imported.importMore");

    // Removing the last imported site hides both toolbar button and empty-tab manage entry.
    const removeBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent === "cookieImport.imported.remove",
    );
    expect(removeBtn).toBeDefined();
    act(() => {
      removeBtn?.click();
    });
    await flushMicrotasks();

    expect(host.querySelector('button[aria-label="cookieImport.title.imported"]')).toBeNull();
    expect(host.textContent).not.toContain("cookieImport.emptyOffer.manage");
  });

  it("shows Firefox offer and filters out windows_locked Chrome/Edge disabled cards in Step 1 with a bottom note", async () => {
    const bridge = makeCookieBridge({
      listSources: async () => ({
        platform: "win32",
        sources: [WINDOWS_CHROME_LOCKED, WINDOWS_EDGE_LOCKED, FIREFOX_AVAILABLE],
      }),
      listImported: async () => [],
    });
    installShellBridge(bridge);

    const host = renderNode(createElement(BrowserBody, makeBodyProps()));
    await flushMicrotasks();

    const toolbarBtn = host.querySelector<HTMLButtonElement>(
      'button[aria-label="cookieImport.action"]',
    );
    expect(toolbarBtn).not.toBeNull();
    expect(host.textContent).toContain("cookieImport.emptyOffer.title[browser=Firefox]");

    act(() => {
      toolbarBtn?.click();
    });
    await flushMicrotasks();

    const radioGroup = document.body.querySelector('[role="radiogroup"]');
    expect(radioGroup).not.toBeNull();
    expect(radioGroup?.querySelector('[data-browser-id="firefox"]')).not.toBeNull();
    expect(radioGroup?.textContent).not.toContain("Google Chrome");
    expect(radioGroup?.textContent).not.toContain("Microsoft Edge");
    expect(document.body.textContent).toContain(
      "cookieImport.step1.lockedBrowsersNote[browsers=Chrome, Edge]",
    );

    const nextBtn = Array.from(document.body.querySelectorAll("button")).find(
      (btn) => btn.textContent === "cookieImport.step1.next",
    );
    expect(nextBtn?.disabled).toBe(false);
  });

  it("avoids 3-step wizard chrome and disabled Continue button when wizard opens with no usable sources", async () => {
    const bridge = makeCookieBridge({
      listSources: async () => ({
        platform: "win32",
        sources: [WINDOWS_CHROME_LOCKED, WINDOWS_EDGE_LOCKED],
      }),
      listImported: async () => [],
    });

    renderNode(
      createElement(CookieImportModal, {
        open: true,
        onClose: () => {},
        bridge,
        initialView: "wizard",
        t: mockT,
      }),
    );
    await flushMicrotasks();

    expect(document.body.querySelector('[aria-label="cookieImport.steps.label"]')).toBeNull();
    expect(document.body.querySelector('[role="radiogroup"]')).toBeNull();
    expect(document.body.textContent).not.toContain("cookieImport.step1.privacyNote");
    expect(document.body.textContent).not.toContain("cookieImport.step1.next");
    expect(document.body.textContent).toContain(
      "cookieImport.step1.lockedBrowsersNote[browsers=Chrome, Edge]",
    );
    expect(document.body.textContent).toContain("cookieImport.close");
  });

  it("preserves macOS safari_fda row alongside usable Chrome without showing platform-locked note", async () => {
    const bridge = makeCookieBridge({
      listSources: async () => ({
        platform: "darwin",
        sources: [MACOS_CHROME_AVAILABLE, MACOS_SAFARI_FDA],
      }),
      listImported: async () => [],
    });

    renderNode(
      createElement(CookieImportModal, {
        open: true,
        onClose: () => {},
        bridge,
        initialView: "wizard",
        t: mockT,
      }),
    );
    await flushMicrotasks();

    const radioGroup = document.body.querySelector('[role="radiogroup"]');
    expect(radioGroup?.querySelector('[data-browser-id="chrome"]')).not.toBeNull();
    expect(radioGroup?.textContent).toContain("Safari");
    expect(radioGroup?.textContent).toContain("cookieImport.unavailable.safariFda");
    expect(document.body.textContent).not.toContain("cookieImport.step1.lockedBrowsersNote");
  });
});
