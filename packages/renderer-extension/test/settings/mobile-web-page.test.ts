// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { RendererMethodUnavailableError } from "../../src/renderer-request-sender.js";
import { createRendererSettingsPageRegistry } from "../../src/settings/core.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";
import {
  createDesktopConnectDevicesBridge,
  createMobileWebPage,
  type DesktopMobileWebSurfaceAdapter,
  type RendererMobileWebClient,
} from "../../src/settings/mobile-web-page.js";
import { mountRendererSettingsShell } from "../../src/settings/shell.js";

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

afterEach(() => {
  delete window.__codexhostDesktopSurfacesV1;
  document.documentElement.removeAttribute("data-theme");
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("Desktop mobile-web settings surface", () => {
  it("mounts the unified ConnectDevices React surface into a nested ShadowRoot, syncs theme, and unmounts cleanly", async () => {
    document.documentElement.setAttribute("data-theme", "light");
    const unmount = vi.fn();
    let capturedShadow: ShadowRoot | null = null;
    let capturedAdapter: DesktopMobileWebSurfaceAdapter | null = null;

    window.__codexhostDesktopSurfacesV1 = {
      mount: vi.fn(),
      mountSettingsSurface: vi.fn((kind, shadowRoot, adapter) => {
        expect(kind).toBe("mobile-web");
        capturedShadow = shadowRoot;
        capturedAdapter = adapter as DesktopMobileWebSurfaceAdapter;
        return {
          hasOpenOverlay: () => false,
          unmount,
        };
      }),
    };

    const messages = rendererSettingsMessages("zh-CN");
    const requestWebConnectDevices = vi.fn(async () => ({
      status: "webNotRunning" as const,
      reason: "not-running",
    }));
    const openWeb = vi.fn(async () => ({}));
    const page = createMobileWebPage(messages, () => ({
      requestWebConnectDevices,
      openWeb,
    }));
    const shell = mountRendererSettingsShell(
      createRendererSettingsPageRegistry([page]),
      document,
      messages,
    );

    expect(shell.openSettings(undefined, "mobile-web")).toBe(true);
    expect(capturedShadow).not.toBeNull();
    const adapter = must(capturedAdapter);
    expect(adapter.locale).toBe("zh-CN");
    expect(adapter.colorScheme).toBe("light");

    const observedSchemes: Array<"light" | "dark"> = [];
    const unsubscribeScheme = adapter.subscribeColorScheme((scheme) =>
      observedSchemes.push(scheme),
    );
    document.documentElement.setAttribute("data-theme", "dark");
    await vi.waitFor(() => expect(observedSchemes).toEqual(["dark"]));
    expect(adapter.colorScheme).toBe("dark");
    unsubscribeScheme();

    expect(await adapter.connectDevices.request("codexhost/accessTokenGet", {})).toEqual({
      status: "webNotRunning",
      reason: "not-running",
    });
    expect(requestWebConnectDevices).toHaveBeenCalledWith({
      method: "codexhost/accessTokenGet",
      args: {},
    });

    await adapter.connectDevices.startWebService?.();
    expect(openWeb).toHaveBeenCalledWith({ backgroundOnly: true });

    await adapter.connectDevices.openInBrowser?.();
    expect(openWeb).toHaveBeenCalledWith({});

    shell.close();
    expect(unmount).toHaveBeenCalledOnce();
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
    const page = createMobileWebPage(messages, () => ({}));
    const shell = mountRendererSettingsShell(
      createRendererSettingsPageRegistry([page]),
      document,
      messages,
    );
    shell.openSettings(undefined, "mobile-web");
    expect(shell.open).toBe(true);

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(shell.open).toBe(true);

    overlayOpen = false;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(shell.open).toBe(true);

    must(nestedShadow).replaceChildren();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(shell.open).toBe(false);
    shell.dispose();
  });

  it("falls back to the direct browser launcher when mountSettingsSurface is absent", async () => {
    const openWeb = vi.fn(async () => ({}));
    const messages = rendererSettingsMessages("en");
    const page = createMobileWebPage(messages, () => ({ openWeb }));
    const shell = mountRendererSettingsShell(
      createRendererSettingsPageRegistry([page]),
      document,
      messages,
    );

    shell.openSettings(undefined, "mobile-web");
    const button = shell.root.shadowRoot?.querySelector<HTMLButtonElement>(
      "button.settings-command-button",
    );
    expect(button?.textContent).toBe("Open connection settings in browser");
    button?.click();
    await vi.waitFor(() => expect(openWeb).toHaveBeenCalledOnce());
    shell.dispose();
  });
});

describe("createDesktopConnectDevicesBridge", () => {
  it("throws RendererMethodUnavailableError when requestWebConnectDevices is missing and omits browser controls when openWeb is unavailable", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(window.navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const client: RendererMobileWebClient = {};
    const bridge = createDesktopConnectDevicesBridge({
      document,
      getClient: () => client,
    });

    expect(bridge.startWebService).toBeUndefined();
    expect(bridge.openInBrowser).toBeUndefined();
    await expect(bridge.request("codexhost/accessTokenGet", {})).rejects.toBeInstanceOf(
      RendererMethodUnavailableError,
    );
    await bridge.copyText?.("pair-secret");
    expect(writeText).toHaveBeenCalledWith("pair-secret");
  });
});
