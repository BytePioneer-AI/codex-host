// @vitest-environment jsdom
import {
  HOST_EXTENSIONS_RPC as rpc,
  type HostExtensionPageApi,
  type HostExtensionRuntimeEntry,
} from "@codexhost/shared-contracts";
import { afterEach, expect, it, vi } from "vitest";
import { installDesktopExtensionHost } from "../src/desktop-extension-host.js";
import { moduleEntry } from "./fixtures/desktop-extension-modules.js";
import { createDesktopExtensionWidgetHost } from "../src/desktop-extension-widget-host.js";
import { createRendererModelClient } from "../src/renderer-model-client.js";

const label = { en: "Timer", "zh-CN": "计时器" };
function widget(id: string): HostExtensionRuntimeEntry {
  return {
    id,
    activationId: "00000000-0000-4000-8000-000000000000",
    digest: "a".repeat(64),
    settingsRevision: 0,
    installedAt: "2026-01-01T00:00:00.000Z",
    manifest: {
      id,
      manifestVersion: 2,
      name: label,
      description: label,
      version: "1",
      widget: { apiVersion: 1, entry: "widget/index.mjs", style: "widget/style.css" },
      backend: { apiVersion: 1, entry: "backend/index.mjs" },
    },
  };
}

const container = (id: string) =>
  document.body.querySelector<HTMLElement>(`[data-cx-host-widget="${id}"]`);
const flush = async () => vi.advanceTimersByTimeAsync(0);
const css = ".capsule { color: var(--cx-page-accent); }";

afterEach(() => {
  delete window.__codexhostDesktopExtensionsV1;
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute("data-theme");
  document.body.replaceChildren();
});

it("mounts a widget from the local snapshot, delivers settings and UI context in place, and retires generations", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  document.documentElement.setAttribute("data-theme", "dark");
  const original = widget("timer");
  let entries = [original];
  let settings = { settingsRevision: 0, values: { minutes: 25 } };
  let pendingSettingsRead: Promise<typeof settings> | undefined;
  let locale = "en";
  const changes: string[] = [];
  const apis: HostExtensionPageApi[] = [];
  const cleanup = vi.fn();
  const create = vi.fn(async () => ({
    namespace: {
      mount(root: HTMLElement, api: HostExtensionPageApi) {
        apis.push(api);
        root.textContent = "Timer capsule";
        api.storage.onChange((values) => changes.push(`minutes:${String(values.minutes)}`));
        api.onColorSchemeChange((value) => changes.push(value));
        api.onLocaleChange((value) => changes.push(value));
        return cleanup;
      },
    },
  }));
  const runtime = installDesktopExtensionHost(window);
  const client = createRendererModelClient([
    {
      async sendRequest(method, params) {
        switch (method) {
          case rpc.snapshot:
            return { revision: settings.settingsRevision, extensions: entries };
          case rpc.asset:
            expect(params).toMatchObject({
              id: original.id,
              activationId: entries[0]?.activationId,
              digest: entries[0]?.digest,
              path: "widget/style.css",
            });
            return { mimeType: "text/css", base64: btoa(css), digest: entries[0]?.digest };
          case rpc.settingsGet:
            return pendingSettingsRead ?? settings;
          case rpc.settingsSet:
            expect(params).toMatchObject({
              id: "timer",
              activationId: original.activationId,
              expectedSettingsRevision: 0,
              values: { minutes: 15 },
            });
            settings = { settingsRevision: 1, values: { minutes: 15 } };
            entries = [{ ...original, settingsRevision: 1 }];
            return settings;
          case rpc.backendInvoke:
            expect(params).toMatchObject({ id: "timer", method: "ping" });
            return { result: "pong" };
          default:
            throw new Error(method);
        }
      },
    },
  ]);
  const host = createDesktopExtensionWidgetHost({
    document,
    getClient: () => client,
    getLocale: () => locale,
  });
  try {
    await flush();
    expect(container("timer")).toBeNull();
    await runtime.reconcile([], [moduleEntry("widget", original, create)]);
    await flush();
    const el = container("timer");
    const [api] = apis;
    if (!api) throw new Error("Timer widget did not mount");
    expect(create).toHaveBeenCalledOnce();
    expect(el?.parentNode).toBe(document.body);
    expect(el?.style.position).toBe("fixed");
    expect(el?.style.inset).toBe("0px");
    expect(el?.style.pointerEvents).toBe("none");
    expect(el?.style.zIndex).toBe("900");
    expect(el?.style.colorScheme).toBe("dark");
    expect(el?.shadowRoot?.textContent).toContain(css);
    expect(el?.shadowRoot?.textContent).toContain("Timer capsule");
    expect(api).toMatchObject({ hostTarget: "desktop", locale: "en", colorScheme: "dark" });
    await expect(api.backend.invoke("ping")).resolves.toBe("pong");

    await api.storage.set({ minutes: 15 });
    await flush();
    expect(changes).toEqual(["minutes:15"]);
    // External writes and generation changes are picked up only by visible polling.
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    settings = { settingsRevision: 2, values: { minutes: 10 } };
    entries = [{ ...original, settingsRevision: 2 }];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(changes).toEqual(["minutes:15"]);
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const firstRead = Promise.withResolvers<typeof settings>();
    const firstSettings = settings;
    pendingSettingsRead = firstRead.promise;
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    settings = { settingsRevision: 3, values: { minutes: 5 } };
    entries = [{ ...original, settingsRevision: 3 }];
    await vi.advanceTimersByTimeAsync(5_000);
    pendingSettingsRead = undefined;
    firstRead.resolve(firstSettings);
    await flush();
    expect(changes).toEqual(["minutes:15", "minutes:10", "minutes:5"]);

    locale = "zh-CN";
    host.syncLocale();
    document.documentElement.setAttribute("data-theme", "light");
    await flush();
    expect(changes).toEqual(["minutes:15", "minutes:10", "minutes:5", "zh-CN", "light"]);
    expect(container("timer")).toBe(el);
    expect(el?.lang).toBe("zh-CN");
    expect(el?.style.colorScheme).toBe("light");

    const updated = { ...original, settingsRevision: 3, digest: "b".repeat(64) };
    await runtime.reconcile([], [moduleEntry("widget", updated, create)]);
    expect(api.signal.aborted).toBe(true);
    expect(container("timer")).toBeNull();
    entries = [updated];
    await vi.advanceTimersByTimeAsync(4_999);
    expect(container("timer")).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(container("timer")).not.toBe(el);
    expect(container("timer")?.shadowRoot?.textContent).toContain("Timer capsule");
    host.dispose();
    expect(apis[1]?.signal.aborted).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(container("timer")).toBeNull();
  } finally {
    host.dispose();
  }
});

it("isolates failed widgets and aborts an unfinished mount when the extension is disabled", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const slow = widget("slow");
  const broken = widget("broken");
  let entries = [broken, slow];
  let api: HostExtensionPageApi | undefined;
  const { promise, resolve } = Promise.withResolvers<() => void>();
  const disposer = vi.fn();
  const client = createRendererModelClient([
    {
      async sendRequest(method) {
        if (method === rpc.snapshot) return { revision: 1, extensions: entries };
        if (method === rpc.asset)
          return { mimeType: "text/css", base64: btoa(css), digest: slow.digest };
        if (method === rpc.disable) {
          entries = entries.filter(({ id }) => id !== slow.id);
          return { state: "saved", configuration: { revision: 2, enabled: ["broken"] } };
        }
        throw new Error(method);
      },
    },
  ]);
  const runtime = installDesktopExtensionHost(window);
  const badFactory = vi.fn(async () => {
    throw new Error("failed module");
  });
  await runtime.reconcile(
    [],
    [
      moduleEntry("widget", broken, badFactory),
      moduleEntry("widget", slow, async () => ({
        namespace: {
          mount(root: HTMLElement, received: HostExtensionPageApi) {
            root.textContent = "mounting";
            api = received;
            return promise;
          },
        },
      })),
    ],
  );
  const host = createDesktopExtensionWidgetHost({
    document,
    getClient: () => client,
    getLocale: () => "en",
  });
  try {
    await flush();
    expect(container("broken")).toBeNull();
    expect(runtime.modules.status()["broken:widget"]).toMatchObject({
      state: "failed",
      error: "failed module",
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(badFactory).toHaveBeenCalledOnce();
    expect(container("slow")?.shadowRoot?.textContent).toContain("mounting");
    if (!client?.disableHostExtension) throw new Error("Extension client is unavailable");
    await client.disableHostExtension({ id: slow.id, expectedRevision: 1 });
    await flush();
    expect(api?.signal.aborted).toBe(true);
    expect(container("slow")).toBeNull();
    resolve(disposer);
    await flush();
    expect(disposer).toHaveBeenCalledOnce();
  } finally {
    host.dispose();
  }
});

it("polls every 5s with a local listener and skips unchanged widget reconciles", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  let entry = widget("timer");
  let revision = 1;
  let settings = { settingsRevision: 0, values: { minutes: 25 } };
  let changeListener: (() => void) | undefined;
  const unsubscribe = vi.fn(() => {
    changeListener = undefined;
  });
  const snapshotHostExtensions = vi.fn(async () => ({ revision, extensions: [entry] }));
  const getHostExtensionSettings = vi.fn(async () => settings);
  const client = {
    snapshotHostExtensions,
    subscribeHostExtensionsChanged: vi.fn((listener: () => void) => {
      changeListener = listener;
      return unsubscribe;
    }),
    readHostExtensionAsset: vi.fn(async () => ({
      mimeType: "text/css",
      base64: btoa(css),
      digest: entry.digest,
    })),
    getHostExtensionSettings,
    setHostExtensionSettings: vi.fn(async () => settings),
    invokeHostExtensionBackend: vi.fn(async () => ({ result: null })),
  };

  const runtime = installDesktopExtensionHost(window);
  const host = createDesktopExtensionWidgetHost({
    document,
    getClient: () => client,
    getLocale: () => "en",
  });
  try {
    await flush();
    expect(snapshotHostExtensions).toHaveBeenCalledTimes(1);

    // Module arrives after initial snapshot with unchanged revision: modules.subscribe still mounts it.
    await runtime.reconcile(
      [],
      [
        moduleEntry("widget", entry, async () => ({
          namespace: {
            mount(root: HTMLElement) {
              root.textContent = "Timer capsule";
              return () => {};
            },
          },
        })),
      ],
    );
    await flush();
    expect(container("timer")?.shadowRoot?.textContent).toContain("Timer capsule");
    const mountedEl = container("timer");
    expect(getHostExtensionSettings).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(snapshotHostExtensions).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(snapshotHostExtensions).toHaveBeenCalledTimes(2);
    expect(container("timer")).toBe(mountedEl);
    expect(getHostExtensionSettings).toHaveBeenCalledTimes(0);

    // A local change refreshes immediately, then polling retries stale and failed settings reads.
    revision = 2;
    settings = { settingsRevision: 1, values: { minutes: 10 } };
    entry = { ...entry, settingsRevision: 1 };
    getHostExtensionSettings
      .mockResolvedValueOnce({ settingsRevision: 0, values: { minutes: 25 } })
      .mockRejectedValueOnce(new Error("Transient settings error"));
    changeListener?.();
    await flush();
    expect(snapshotHostExtensions).toHaveBeenCalledTimes(3);
    expect(getHostExtensionSettings).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(getHostExtensionSettings).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getHostExtensionSettings).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getHostExtensionSettings).toHaveBeenCalledTimes(3);
  } finally {
    host.dispose();
  }
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("keeps 5s polling when subscribeHostExtensionsChanged is unavailable", async () => {
  vi.useFakeTimers();
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const entry = widget("timer");
  const snapshotHostExtensions = vi.fn(async () => ({ revision: 1, extensions: [entry] }));
  const client = {
    snapshotHostExtensions,
    readHostExtensionAsset: vi.fn(async () => ({
      mimeType: "text/css",
      base64: btoa(css),
      digest: entry.digest,
    })),
    getHostExtensionSettings: vi.fn(async () => ({ settingsRevision: 0, values: {} })),
    setHostExtensionSettings: vi.fn(async () => ({ settingsRevision: 0, values: {} })),
    invokeHostExtensionBackend: vi.fn(async () => ({ result: null })),
  };
  const host = createDesktopExtensionWidgetHost({
    document,
    getClient: () => client,
    getLocale: () => "en",
  });
  try {
    await flush();
    expect(snapshotHostExtensions).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(snapshotHostExtensions).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(snapshotHostExtensions).toHaveBeenCalledTimes(3);
  } finally {
    host.dispose();
  }
});

it("backs off with no widgets, then discovers a newly registered widget immediately", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const entry = widget("timer");
  let entries: HostExtensionRuntimeEntry[] = [];
  const reads: number[] = [];
  const client = createRendererModelClient([
    {
      async sendRequest(method) {
        if (method === rpc.snapshot) {
          reads.push(Date.now());
          return { revision: entries.length, extensions: entries };
        }
        if (method === rpc.asset)
          return { mimeType: "text/css", base64: btoa(css), digest: entry.digest };
        throw new Error(method);
      },
    },
  ]);
  const runtime = installDesktopExtensionHost(window);
  const host = createDesktopExtensionWidgetHost({
    document,
    getClient: () => client,
    getLocale: () => "en",
  });
  try {
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads.map((t) => t - reads[0]!)).toEqual([0, 30_000]);
    await runtime.reconcile(
      [],
      [
        moduleEntry("widget", entry, async () => ({
          namespace: {
            mount(root: HTMLElement) {
              root.textContent = "New timer";
            },
          },
        })),
      ],
    );
    await flush();
    expect(reads).toHaveLength(3);
    // Module registration can precede publication of the snapshot.
    entries = [entry];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(container("timer")?.shadowRoot?.textContent).toContain("New timer");
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(vi.getTimerCount()).toBe(0);
    entries = [];
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(container("timer")).toBeNull();
  } finally {
    host.dispose();
  }
});

it("does not replay a slow timer poll after the window hides", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const first = Promise.withResolvers<{
    revision: number;
    extensions: HostExtensionRuntimeEntry[];
  }>();
  const reads: boolean[] = [];
  const client = createRendererModelClient([
    {
      async sendRequest(method) {
        if (method !== rpc.snapshot) throw new Error(method);
        reads.push(document.hidden);
        return first.promise;
      },
    },
  ]);
  const host = createDesktopExtensionWidgetHost({
    document,
    getClient: () => client,
    getLocale: () => "en",
  });
  try {
    await vi.advanceTimersByTimeAsync(5_100);
    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    first.resolve({ revision: 0, extensions: [] });
    await flush();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(reads).toEqual([false, false]);
  } finally {
    host.dispose();
  }
});
