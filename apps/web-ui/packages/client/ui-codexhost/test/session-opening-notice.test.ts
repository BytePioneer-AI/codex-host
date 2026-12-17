// @vitest-environment jsdom
import { act, createElement, useSyncExternalStore } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PortalContainerProvider } from "@deepseek-ai/dsh-client-ui-primitives";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { MainPanelId, PanelInfo } from "@deepseek-ai/dsh-client-ui-layout/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import type { UiWorkspace } from "@deepseek-ai/dsh-client-ui-workspace/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { en as importEn, type ImportLocaleKey } from "../src/client/locales.ts";
import {
  SessionOpeningNotice,
  SessionOpeningOverlayNotice,
  shouldShowOverlayOpeningNotice,
} from "../src/client/SessionOpeningNotice.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type OpeningState = ReturnType<UiWorkspace["opening"]["getSnapshot"]>;

function translator<K extends string>(dict: Readonly<Record<K, string>>) {
  return ((key: K, params?: Record<string, string>) => {
    const raw = dict[key] ?? String(key);
    if (!params) return raw;
    return raw.replace(/\{([a-zA-Z0-9_]+)\}/gu, (_m, name: string) => params[name] ?? `{${name}}`);
  }) as unknown;
}

const t = translator<ImportLocaleKey>(importEn) as TranslateNS<"codexhostImport">;

function makeHook<T>(source: { subscribe(fn: () => void): () => void; getSnapshot(): T }) {
  return <R>(selector: (snapshot: T) => R): R =>
    useSyncExternalStore(
      (fn) => source.subscribe(fn),
      () => selector(source.getSnapshot()),
    );
}

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

function mount(node: ReturnType<typeof createElement>): HTMLDivElement {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => {
    root.render(node);
  });
  activeHost = host;
  activeRoot = root;
  return host;
}

afterEach(() => {
  if (activeRoot !== null) {
    const root = activeRoot;
    activeRoot = null;
    act(() => {
      root.unmount();
    });
  }
  activeHost?.remove();
  activeHost = null;
  vi.restoreAllMocks();
});

function fixture(initial: OpeningState = { state: "idle" }) {
  const openingStore = createSnapshotStore<OpeningState>(initial);
  const panelInfoStore = createSnapshotStore<PanelInfo>({ activePanelId: null });
  const retryOpening = vi.fn();
  const navigation = {
    opening: openingStore,
    retryOpening,
  } as Pick<UiWorkspace, "opening" | "retryOpening">;
  return { openingStore, panelInfoStore, retryOpening, navigation };
}

describe("shouldShowOverlayOpeningNotice", () => {
  it("shows only while a panel covers the conversation and a session is opening", () => {
    expect(shouldShowOverlayOpeningNotice("codexhost-roles", "loading")).toBe(true);
    expect(shouldShowOverlayOpeningNotice("codexhost-roles", "error")).toBe(true);
    expect(shouldShowOverlayOpeningNotice("codexhost-roles", "idle")).toBe(false);
    expect(shouldShowOverlayOpeningNotice(null, "error")).toBe(false);
    expect(shouldShowOverlayOpeningNotice(null, "loading")).toBe(false);
  });
});

describe("SessionOpeningOverlayNotice", () => {
  it("portals the opening error and retry button outside the slot host over a covering panel", () => {
    const { panelInfoStore, retryOpening, navigation } = fixture({
      state: "error",
      sessionId: "session-b" as SessionId,
      message: "Host offline",
    });
    panelInfoStore.set({ activePanelId: "codexhost-roles" as MainPanelId });

    const host = mount(
      createElement(SessionOpeningOverlayNotice, {
        navigation,
        usePanelInfo: makeHook(panelInfoStore),
        t,
      }),
    );

    const alert = document.body.querySelector<HTMLElement>('[data-session-opening="error"]');
    expect(alert).not.toBeNull();
    expect(host.contains(alert)).toBe(false);
    expect(host.querySelector("[data-session-opening-overlay]")).toBeNull();
    expect(alert?.getAttribute("role")).toBe("alert");
    expect(alert?.textContent).toContain(importEn["opening.error"]);
    expect(alert?.textContent).toContain("session-b");
    expect(alert?.textContent).toContain("Host offline");
    const button = alert?.querySelector<HTMLButtonElement>("button");
    expect(button?.textContent).toBe(importEn["connection.retry"]);

    act(() => {
      button?.click();
    });
    expect(retryOpening).toHaveBeenCalledTimes(1);
  });

  it("shows loading without a retry button in the body portal", () => {
    const { panelInfoStore, navigation } = fixture({
      state: "loading",
      sessionId: "session-b" as SessionId,
    });
    panelInfoStore.set({ activePanelId: "codexhost-plugins" as MainPanelId });

    const host = mount(
      createElement(SessionOpeningOverlayNotice, {
        navigation,
        usePanelInfo: makeHook(panelInfoStore),
        t,
      }),
    );

    const status = document.body.querySelector<HTMLElement>('[data-session-opening="loading"]');
    expect(status).not.toBeNull();
    expect(host.contains(status)).toBe(false);
    expect(status?.getAttribute("role")).toBe("status");
    expect(status?.textContent).toContain(importEn["opening.loading"]);
    expect(status?.querySelector("button")).toBeNull();
  });

  it("stays hidden without a covering panel and reacts to panel and opening changes", () => {
    const { openingStore, panelInfoStore, navigation } = fixture({
      state: "error",
      sessionId: "session-b" as SessionId,
      message: "Host offline",
    });

    const host = mount(
      createElement(SessionOpeningOverlayNotice, {
        navigation,
        usePanelInfo: makeHook(panelInfoStore),
        t,
      }),
    );
    expect(document.body.querySelector("[data-session-opening-overlay]")).toBeNull();
    expect(host.textContent).not.toContain(importEn["opening.error"]);

    act(() => {
      panelInfoStore.set({ activePanelId: "codexhost-roles" as MainPanelId });
    });
    expect(document.body.querySelector('[data-session-opening="error"]')).not.toBeNull();

    act(() => {
      openingStore.set({ state: "idle" });
    });
    expect(document.body.querySelector("[data-session-opening-overlay]")).toBeNull();

    act(() => {
      openingStore.set({ state: "loading", sessionId: "session-b" as SessionId });
    });
    expect(document.body.querySelector('[data-session-opening="loading"]')).not.toBeNull();

    act(() => {
      panelInfoStore.set({ activePanelId: null });
    });
    expect(document.body.querySelector("[data-session-opening-overlay]")).toBeNull();
  });

  it("portals into the provided portal container", () => {
    const { panelInfoStore, navigation } = fixture({
      state: "loading",
      sessionId: "session-b" as SessionId,
    });
    panelInfoStore.set({ activePanelId: "codexhost-roles" as MainPanelId });
    const container = document.createElement("div");
    document.body.append(container);
    try {
      mount(
        createElement(
          PortalContainerProvider,
          { container },
          createElement(SessionOpeningOverlayNotice, {
            navigation,
            usePanelInfo: makeHook(panelInfoStore),
            t,
          }),
        ),
      );

      expect(container.querySelector('[data-session-opening="loading"]')).not.toBeNull();
      expect(document.body.querySelector("[data-session-opening-overlay]")?.parentElement).toBe(
        container,
      );
    } finally {
      container.remove();
    }
  });
});

describe("SessionOpeningNotice", () => {
  it("keeps rendering the header notice for the conversation", () => {
    const { navigation } = fixture({
      state: "error",
      sessionId: "session-b" as SessionId,
      message: "Host offline",
    });

    const host = mount(createElement(SessionOpeningNotice, { navigation, t }));

    const alert = host.querySelector<HTMLElement>('[data-session-opening="error"]');
    expect(alert?.getAttribute("role")).toBe("alert");
    expect(alert?.textContent).toContain(importEn["opening.error"]);
  });
});
