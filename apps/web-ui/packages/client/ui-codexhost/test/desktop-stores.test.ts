// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessIconSources } from "@deepseek-ai/dsh-client-ui-primitives";
import { createDesktopStores } from "../src/client/desktop-surfaces/stores.ts";
import type {
  DesktopHarnessCatalogListener,
  DesktopHarnessOption,
  DesktopSurfacesAdapter,
} from "../src/client/desktop-surfaces/types.ts";

describe("createDesktopStores harnessCatalog lifecycle", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function makeAdapter(overrides: Partial<DesktopSurfacesAdapter> = {}) {
    const listeners = new Set<DesktopHarnessCatalogListener>();
    const subscribeHarnessCatalog = vi.fn((listener: DesktopHarnessCatalogListener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    });
    const onOpenGroupModal = vi.fn();
    const adapter: DesktopSurfacesAdapter = {
      locale: "en-US",
      colorScheme: "light",
      subscribeLocale: () => () => {},
      subscribeColorScheme: () => () => {},
      rpc: vi.fn(async () => ({ roles: [] })) as DesktopSurfacesAdapter["rpc"],
      subscribeGroupsChanged: () => () => {},
      listThreads: vi.fn(async () => []),
      subscribeHarnessCatalog,
      getWorkspaceRoots: () => [],
      openNativeThread: vi.fn(async () => {}),
      startRoleThread: vi.fn(async () => {}),
      onOpenGroupModal,
      ...overrides,
    };
    return { adapter, listeners, subscribeHarnessCatalog, onOpenGroupModal };
  }

  it("defers catalog subscription until retained, streams updates, resets on client loss, and retries on modal reopen", async () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "data:image/svg+xml,<svg/>");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});

    const { adapter, listeners, subscribeHarnessCatalog } = makeAdapter();
    const stores = createDesktopStores(adapter, { enablePolling: false });
    try {
      // Creating stores for the sidebar must not subscribe to Harness catalog discovery.
      expect(subscribeHarnessCatalog).not.toHaveBeenCalled();

      const release = stores.retainHarnessCatalog();
      expect(subscribeHarnessCatalog).toHaveBeenCalledTimes(1);
      const listener = [...listeners][0]!;

      const firstRequest = Promise.withResolvers<readonly DesktopHarnessOption[]>();
      listener.onRequest(firstRequest.promise);
      listener.onProgress(firstRequest.promise, [
        { id: "codex", name: "Codex", installed: true },
        {
          id: "claude-code",
          name: "Claude Code",
          installed: true,
          iconDataUrl: "data:image/png;base64,AAA",
          models: [{ id: "claude-opus", label: "Claude Opus" }],
        },
      ]);

      expect(stores.harnessCatalog.getSnapshot()).toMatchObject({
        status: "loading",
        value: {
          groups: [{ id: "codex" }, { id: "claude-code", models: [{ id: "claude-opus" }] }],
        },
      });
      expect(harnessIconSources("claude-code")).toEqual({
        src: "data:image/png;base64,AAA",
        presentationUrl: "",
      });

      // Reset clears options and Harness icons immediately (e.g. Host disconnect).
      listener.onReset();
      expect(stores.harnessCatalog.getSnapshot()).toMatchObject({
        status: "loading",
        value: { groups: [{ id: "codex" }] },
      });
      expect(harnessIconSources("claude-code").src).toBe("/harness-icons/claude-code");

      // Late completion of a pre-reset request must be ignored.
      firstRequest.resolve([
        { id: "codex", name: "Codex", installed: true },
        { id: "stale", name: "Stale", installed: true },
      ]);
      await Promise.resolve();
      expect(stores.harnessCatalog.getSnapshot().value?.groups.map(({ id }) => id)).toEqual([
        "codex",
      ]);

      // Opening the Create Group modal while already retained refreshes the subscription once.
      stores.groupStore.openCreateModal();
      expect(subscribeHarnessCatalog).toHaveBeenCalledTimes(2);
      expect(listeners.size).toBe(1);

      const secondRequest = Promise.resolve<readonly DesktopHarnessOption[]>([
        { id: "codex", name: "Codex", installed: true },
        { id: "zcode", name: "ZCode", installed: true },
      ]);
      [...listeners][0]!.onRequest(secondRequest);
      await vi.waitFor(() => {
        expect(stores.harnessCatalog.getSnapshot()).toMatchObject({
          status: "ready",
          value: { groups: [{ id: "codex" }, { id: "zcode" }] },
        });
      });

      release();
      expect(listeners.size).toBe(0);
    } finally {
      stores.dispose();
    }
  });

  it("does not double-subscribe when opening Create Group modal from an unretained sidebar", () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});

    let releaseModal: (() => void) | undefined;
    const { adapter, subscribeHarnessCatalog } = makeAdapter({
      onOpenGroupModal: () => {
        releaseModal = stores.retainHarnessCatalog();
      },
    });
    const stores = createDesktopStores(adapter, { enablePolling: false });
    try {
      stores.groupStore.openCreateModal();
      expect(subscribeHarnessCatalog).toHaveBeenCalledTimes(1);
    } finally {
      releaseModal?.();
      stores.dispose();
    }
  });
});
