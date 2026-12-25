// @vitest-environment jsdom
import { harnessIdSchema, hostThreadIdSchema } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RendererSessionImportUnavailableError } from "../../src/renderer-session-import-client.js";
import type { RendererConnectionDiagnostics } from "../../src/settings/connections-page.js";
import { createRendererSettingsPageRegistry } from "../../src/settings/core.js";
import { rendererSettingsMessages } from "../../src/settings/localization.js";
import {
  SessionImportSelectHostError,
  classifyDesktopSessionImportError,
  createDesktopSessionImportHostAdapter,
  createSessionImportSettingsPage,
  type DesktopSessionImportHostAdapter,
  type RendererSessionImportClient,
} from "../../src/settings/session-import-page.js";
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

describe("Desktop session import settings surface shell", () => {
  it("mounts the unified React surface into a child ShadowRoot, syncs color scheme, and unmounts cleanly", async () => {
    document.documentElement.setAttribute("data-theme", "light");
    const unmount = vi.fn();
    let capturedShadow: ShadowRoot | null = null;
    let capturedAdapter: {
      locale: string;
      colorScheme: "light" | "dark";
      subscribeColorScheme(listener: (scheme: "light" | "dark") => void): () => void;
      sessionImport: DesktopSessionImportHostAdapter;
    } | null = null;

    window.__codexhostDesktopSurfacesV1 = {
      mount: vi.fn(),
      mountSettingsSurface: vi.fn((kind, shadowRoot, adapter) => {
        expect(kind).toBe("session-import");
        capturedShadow = shadowRoot;
        capturedAdapter = adapter as typeof capturedAdapter;
        return {
          hasOpenOverlay: () => false,
          unmount,
        };
      }),
    };

    const messages = rendererSettingsMessages("zh-CN");
    const page = createSessionImportSettingsPage(messages, () => null, null);
    const shell = mountRendererSettingsShell(
      createRendererSettingsPageRegistry([page]),
      document,
      messages,
    );

    expect(shell.openSettings(undefined, "session-import")).toBe(true);
    expect(capturedShadow).not.toBeNull();
    const adapter = must(capturedAdapter);
    expect(adapter.locale).toBe("zh-CN");
    expect(adapter.colorScheme).toBe("light");
    expect(adapter.sessionImport.host).toBe("desktop");
    expect(adapter.sessionImport.useRemoteHarnessIcons).toBe(false);
    expect(adapter.sessionImport.showProjectRecoveryOnOpenFailure).toBe(true);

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
    const page = createSessionImportSettingsPage(messages, () => null, null);
    const shell = mountRendererSettingsShell(
      createRendererSettingsPageRegistry([page]),
      document,
      messages,
    );

    shell.openSettings(undefined, "session-import");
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
        const menu = document.createElement("div");
        menu.setAttribute("role", "menu");
        shadowRoot.append(menu);
        return {
          hasOpenOverlay: () => overlayOpen,
          unmount: vi.fn(),
        };
      }),
    };

    const messages = rendererSettingsMessages("en");
    const page = createSessionImportSettingsPage(messages, () => null, null);
    const shell = mountRendererSettingsShell(
      createRendererSettingsPageRegistry([page]),
      document,
      messages,
    );
    shell.openSettings(undefined, "session-import");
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
});

describe("createDesktopSessionImportHostAdapter", () => {
  it("excludes durable Host, falls back to local, and prompts host selection when ambiguous", async () => {
    const localClient: RendererSessionImportClient = {
      hostId: "local",
      listSessionImportSources: vi.fn(async () => ({
        harnesses: [{ harnessId: harnessIdSchema.parse("pi"), name: "Pi" }],
      })),
      listHarnessSessions: vi.fn(async () => ({ candidates: [], total: 0 })),
      importHarnessSession: vi.fn(),
    };
    const durableClient: RendererSessionImportClient = {
      ...localClient,
      hostId: "durable",
      listSessionImportSources: vi.fn(),
    };
    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        hosts: [
          {
            hostId: "local",
            active: false,
            agents: [{ agent: "pi", availability: "ready", error: null }],
          },
          {
            hostId: "durable",
            active: true,
            agents: [{ agent: "pi", availability: "ready", error: null }],
          },
          {
            hostId: "remote-1",
            active: false,
            agents: [{ agent: "pi", availability: "ready", error: null }],
          },
        ],
      }),
      subscribe: () => () => undefined,
      refresh: vi.fn(async () => undefined),
    };

    const adapter = createDesktopSessionImportHostAdapter({
      messages: rendererSettingsMessages("en"),
      getClient: (hostId) => {
        if (hostId === undefined) return durableClient;
        if (hostId === "local") return localClient;
        return null;
      },
      openImportedThread: null,
      getDiagnostics: () => diagnostics,
    });

    const snapshot = adapter.getHostSnapshot();
    expect(snapshot.hosts.map(({ id }) => id)).toEqual(["local", "remote-1"]);
    expect(snapshot.selectedHostId).toBe("local");

    const sources = await adapter.listSources({
      hostId: "durable",
      signal: new AbortController().signal,
    });
    expect(sources.harnesses).toHaveLength(1);
    expect(durableClient.listSessionImportSources).not.toHaveBeenCalled();

    const ambiguousAdapter = createDesktopSessionImportHostAdapter({
      messages: rendererSettingsMessages("en"),
      getClient: () => null,
      openImportedThread: null,
      getDiagnostics: () => diagnostics,
    });
    await expect(
      ambiguousAdapter.listSources({ signal: new AbortController().signal }),
    ).rejects.toBeInstanceOf(SessionImportSelectHostError);
  });

  it("filters installed Harnesses per Host diagnostics and pins the loaded client and committed Host", async () => {
    const primaryClient: RendererSessionImportClient = {
      hostId: "remote-1",
      listSessionImportSources: vi.fn(async () => ({
        harnesses: [
          { harnessId: harnessIdSchema.parse("pi"), name: "Pi" },
          { harnessId: harnessIdSchema.parse("grok"), name: "Grok" },
        ],
      })),
      listHarnessSessions: vi.fn(async () => ({
        total: 1,
        candidates: [
          {
            nativeSessionId: "s-1",
            title: "Remote work",
            cwd: "/work/repo",
            updatedAt: 1_700_000_000_000,
            running: false,
          },
        ],
      })),
      importHarnessSession: vi.fn(async () => ({
        threadId: hostThreadIdSchema.parse("imported-1"),
      })),
    };
    const otherClient: RendererSessionImportClient = {
      hostId: "remote-2",
      listSessionImportSources: vi.fn(),
      listHarnessSessions: vi.fn(),
      importHarnessSession: vi.fn(),
    };

    let currentClient = primaryClient;
    const diagnostics: RendererConnectionDiagnostics = {
      snapshot: () => ({
        adapter: { state: "ready", reason: "ready", modelUpdates: 0, hook: "request-bridge" },
        hosts: [
          {
            hostId: "remote-1",
            active: true,
            agents: [
              { agent: "pi", availability: "ready", error: null },
              { agent: "grok", availability: "notInstalled", error: null },
            ],
          },
        ],
      }),
      subscribe: () => () => undefined,
      refresh: vi.fn(async () => undefined),
    };
    const openImportedThread = vi.fn(async () => undefined);

    const adapter = createDesktopSessionImportHostAdapter({
      messages: rendererSettingsMessages("en"),
      getClient: () => currentClient,
      openImportedThread,
      getDiagnostics: () => diagnostics,
    });

    const signal = new AbortController().signal;
    const sources = await adapter.listSources({ hostId: "remote-1", signal });
    expect(sources.harnesses.map(({ harnessId }) => harnessId)).toEqual(["pi"]);

    const list = await adapter.listCandidates({
      hostId: "remote-1",
      harnessId: harnessIdSchema.parse("pi"),
      query: "",
      offset: 0,
      limit: 20,
      signal,
    });
    expect(list.candidates).toHaveLength(1);

    // Swap getClient() before importing; adapter must still import on primaryClient.
    currentClient = otherClient;
    const imported = await adapter.importSession({
      hostId: "remote-1",
      harnessId: harnessIdSchema.parse("pi"),
      nativeSessionId: "s-1",
      sourceKey: "antigravity-desktop",
      signal,
    });
    expect(primaryClient.importHarnessSession).toHaveBeenCalledOnce();
    expect(primaryClient.importHarnessSession).toHaveBeenCalledWith({
      harnessId: harnessIdSchema.parse("pi"),
      nativeSessionId: "s-1",
      sourceKey: "antigravity-desktop",
    });
    expect(otherClient.importHarnessSession).not.toHaveBeenCalled();

    // Open (and retry open) must target the original committed Host ("remote-1").
    await adapter.openSession?.(imported.threadId, signal, "remote-2");
    expect(openImportedThread).toHaveBeenCalledWith("imported-1", signal, "remote-1");
  });

  it("classifies unavailable, select-host, and generic errors cleanly", () => {
    expect(classifyDesktopSessionImportError(new SessionImportSelectHostError())).toBe(
      "select-host",
    );
    expect(classifyDesktopSessionImportError(new RendererSessionImportUnavailableError())).toBe(
      "unavailable",
    );
    expect(
      classifyDesktopSessionImportError(Object.assign(new Error("rpc missing"), { code: -32601 })),
    ).toBe("unavailable");
    expect(
      classifyDesktopSessionImportError(Object.assign(new Error("unsupported"), { code: -32076 })),
    ).toBe("unavailable");
    expect(classifyDesktopSessionImportError(new Error("disk error"))).toBe("other");
  });
});
