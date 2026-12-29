// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSnapshotStore,
  defineStore,
  getRelayV2HostId,
  isCodexHomeScopeUnconfirmed,
  isRelayV2Active,
  isRelayV2NoSw,
  scopeRelayV2StorageKey,
  scopeRelayV2StoragePrefix,
  type CodexhostRelayV2Global,
} from "@deepseek-ai/dsh-client-store";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  SessionTailCache,
  TAIL_CACHE_DB_NAME,
} from "@deepseek-ai/dsh-api-session-controller/src/client/sessions/tail-cache.ts";
import { TerminalBindings } from "@deepseek-ai/dsh-api-terminal-controller/src/client/bindings.ts";
import { TerminalCloseRequests } from "@deepseek-ai/dsh-api-terminal-controller/src/client/close-requests.ts";
import type { WebTerminalId } from "@deepseek-ai/dsh-api-terminal-controller/src/types.ts";
import {
  readConversationDraft,
  writeConversationDraft,
} from "@deepseek-ai/dsh-client-ui-conversation/src/client/stores.ts";
import { RecentVisitCache } from "@deepseek-ai/dsh-client-ui-workspace/src/client/recent-visit-cache.ts";
import { createWorkspaceViewStore } from "@deepseek-ai/dsh-client-ui-workspace/src/client/stores.ts";
import {
  readSidebarLayout,
  writeSidebarLayout,
} from "@deepseek-ai/dsh-client-ui-sidebar-right/src/client/persistence.ts";
import { createSurface } from "@deepseek-ai/dsh-client-ui-sidebar-right/src/client/stores.ts";
import { SidebarTabInventory } from "@deepseek-ai/dsh-client-ui-sidebar-right/src/client/tab-inventory.ts";
import { ClientModuleSystem } from "@deepseek-ai/dsh-client-modules/src/client/system.ts";
import { accessTokenApi } from "../src/client/api.ts";
import { signOut } from "../src/client/auth-watch.ts";
import { GroupComposerDraftStore } from "../src/client/groups/composer-drafts.ts";
import {
  findRelativeEsmSpecifiers,
  importHostExtensionModule,
  mountHostExtensionStyle,
} from "../src/client/native-extensions/nosw-loader.ts";

function setRelayV2(value: CodexhostRelayV2Global | undefined): void {
  if (value === undefined) {
    delete (globalThis as { __CODEXHOST_RELAY_V2__?: CodexhostRelayV2Global })
      .__CODEXHOST_RELAY_V2__;
  } else {
    (globalThis as { __CODEXHOST_RELAY_V2__?: CodexhostRelayV2Global }).__CODEXHOST_RELAY_V2__ =
      value;
  }
}

function setCodexHomeScope(value: string | undefined): void {
  if (value === undefined) {
    delete (globalThis as { __CODEXHOST_CODEX_HOME_SCOPE__?: unknown })
      .__CODEXHOST_CODEX_HOME_SCOPE__;
  } else {
    (globalThis as { __CODEXHOST_CODEX_HOME_SCOPE__?: unknown }).__CODEXHOST_CODEX_HOME_SCOPE__ =
      value;
  }
}

afterEach(() => {
  setRelayV2(undefined);
  setCodexHomeScope(undefined);
  localStorage.clear();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

describe("Relay v2 runtime helpers and fixed-origin storage isolation", () => {
  it("keeps keys 100% unchanged when Relay v2 is inactive and scopes them per hostId when active", () => {
    expect(getRelayV2HostId()).toBe("");
    expect(isRelayV2Active()).toBe(false);
    expect(isRelayV2NoSw()).toBe(false);
    expect(scopeRelayV2StorageKey("codexhost.web.session-tabs.v2:local")).toBe(
      "codexhost.web.session-tabs.v2:local",
    );
    expect(scopeRelayV2StoragePrefix("dsh.terminal.close.v1.")).toBe("dsh.terminal.close.v1.");

    setRelayV2({
      getState: () => ({ hostId: "host-alpha", assetSource: "cdn-nosw" }),
    });
    expect(getRelayV2HostId()).toBe("host-alpha");
    expect(isRelayV2Active()).toBe(true);
    expect(isRelayV2NoSw()).toBe(true);
    expect(scopeRelayV2StorageKey("codexhost.web.session-tabs.v2:local")).toBe(
      "codexhost.web.session-tabs.v2:local:host-alpha",
    );
    expect(scopeRelayV2StoragePrefix("dsh.terminal.close.v1.")).toBe(
      "dsh.terminal.close.v1:host-alpha.",
    );
  });

  it("isolates SessionTailCache IndexedDB name, RecentVisitCache, drafts, sidebar layouts, and terminals per hostId", () => {
    const openedDbs: string[] = [];
    const fakeIdb = {
      open: vi.fn((name: string) => {
        openedDbs.push(name);
        const req = {} as IDBOpenDBRequest;
        queueMicrotask(() => {
          req.onerror?.(new Event("error"));
        });
        return req;
      }),
    } as unknown as IDBFactory;

    // A static shell must not open shared history before the first ready frame.
    const localTail = new SessionTailCache({ indexedDB: fakeIdb });
    void localTail.preload();
    expect(openedDbs).toEqual([]);
    setCodexHomeScope("shared");
    const listeners = (globalThis as Record<PropertyKey, unknown>)[
      Symbol.for("codexhost.codex-home-scope.listeners.v1")
    ] as Set<(scope: string) => void>;
    for (const listener of listeners) listener("shared");
    expect(openedDbs[0]).toBe(TAIL_CACHE_DB_NAME);
    localTail.close();

    // Host A -> scoped DB name & isolated storage keys (after $events.ready confirms shared scope).
    setRelayV2({ hostId: "host-a" });
    setCodexHomeScope("shared");
    const hostATail = new SessionTailCache({ indexedDB: fakeIdb });
    void hostATail.preload();
    expect(openedDbs[1]).toBe(`${TAIL_CACHE_DB_NAME}:host-a`);
    hostATail.close();

    const s1 = SessionId("s-shared-id");
    const visitsA = new RecentVisitCache(() => {});
    visitsA.update([{ sessionId: s1, target: s1, lastVisitedAt: Date.now() }]);
    writeConversationDraft(s1, { text: "draft on host A", references: [] });

    const groupDraftsA = new GroupComposerDraftStore({ persist: true });
    groupDraftsA.updateDraft("room-1", { text: "group draft A", spans: [] });
    groupDraftsA.flushPersistence();
    groupDraftsA.dispose();

    const surfaceA = createSurface();
    writeSidebarLayout(s1, surfaceA);

    const bindingsA = new TerminalBindings();
    bindingsA.set(s1, "term-content-1", "term-a" as WebTerminalId);

    const closeReqsA = new TerminalCloseRequests();
    closeReqsA.save({ sessionId: s1, id: "term-a" as WebTerminalId, title: "zsh" });

    const defined = defineStore({
      init: () => ({ count: 0 }),
      persist: "dsh.test.host-bound",
      actions: {
        inc: (d) => {
          d.count += 1;
        },
      },
    });
    const instA = defined.create("scope-1");
    instA.actions.inc();
    expect(instA.getSnapshot().count).toBe(1);

    // Switch to Host B -> none of Host A's state leaks!
    setRelayV2({ hostId: "host-b" });
    const visitsB = new RecentVisitCache(() => {});
    expect(visitsB.read()).toEqual([]);
    expect(readConversationDraft(s1)).toEqual({ text: "", references: [] });

    const groupDraftsB = new GroupComposerDraftStore({ persist: true });
    expect(groupDraftsB.getSnapshot("room-1").draft.text).toBe("");
    groupDraftsB.dispose();

    expect(readSidebarLayout(s1)).toBeUndefined();
    expect(new SidebarTabInventory().source.getSnapshot()).toEqual([]);

    const bindingsB = new TerminalBindings();
    expect(bindingsB.get(s1, "term-content-1")).toBeUndefined();
    expect(new TerminalCloseRequests().pending()).toEqual([]);

    const instB = defined.create("scope-1");
    expect(instB.getSnapshot().count).toBe(0);

    // Switch back to Host A -> all of Host A's state is still intact!
    setRelayV2({ hostId: "host-a" });
    expect(new RecentVisitCache(() => {}).read()).toHaveLength(1);
    expect(readConversationDraft(s1).text).toBe("draft on host A");
    expect(readSidebarLayout(s1)).toBeDefined();
    expect(new TerminalBindings().get(s1, "term-content-1")).toBe("term-a");
    expect(new TerminalCloseRequests().pending().map((r) => r.id)).toEqual(["term-a"]);
  });

  it("retains per-profile Workspace order and folds while sharing view preferences", () => {
    const handle = createWorkspaceViewStore();
    setRelayV2({ hostId: "desktop" });
    setCodexHomeScope("shared");
    const a = handle.create();
    a.actions.setGroupExpanded("A", true);
    a.actions.setThreadsExpanded(["a1"], true);
    a.actions.setOrderBy(
      "manual",
      { A: ["a2", "a1"] },
      {
        members: { A: [SessionId("a1"), SessionId("a2")] },
        summaries: {},
        rowState: { pinnedSessionIds: [], archivedSessionIds: [] },
      },
    );
    a.actions.setProjectOrderBy("activity");
    // Older clients stored even the Host-wide preferences in the shared profile snapshot.
    const preferencesKey = scopeRelayV2StorageKey("dsh.workspace.view.v5:preferences");
    localStorage.removeItem(preferencesKey);
    setCodexHomeScope("b".repeat(32));
    const b = handle.create();
    expect(b.getSnapshot().groupExpansion).toEqual({});
    expect(b.getSnapshot().threadExpansion).toEqual({});
    expect(b.getSnapshot().sessionOrderByAccount).toEqual({});
    expect(b.getSnapshot().projectOrderBy).toBe("activity");
    b.actions.retainAccountKeys(["B"]);
    b.actions.setGroupExpanded("B", true);
    b.clearPersisted();
    expect(handle.create().getSnapshot().groupExpansion).toEqual({});
    expect(JSON.parse(localStorage.getItem(preferencesKey) ?? "null")).toEqual({
      projectOrderBy: "activity",
      unassignedRecentsOnly: false,
      sectionExpansion: {},
      sectionOrder: [],
    });
    a.clearPersisted();
    const keys = [scopeRelayV2StorageKey("dsh.workspace.view.v5"), preferencesKey];
    for (const key of keys) {
      const legacy = JSON.parse(localStorage.getItem(key) ?? "{}");
      localStorage.setItem(key, JSON.stringify({ ...legacy, archivedFilter: "only" }));
    }
    setCodexHomeScope(undefined);
    const untouched = handle.create();
    const pending = handle.create();
    pending.actions.setArchivedFilter("show");
    const observedFilters = new Set<string>();
    pending.subscribe(() => observedFilters.add(pending.getSnapshot().archivedFilter ?? "default"));
    pending.actions.setGroupExpanded("new", true);
    pending.actions.setUnassignedRecentsOnly(true);
    expect(pending.getSnapshot().groupExpansion).toEqual({ new: true });
    setCodexHomeScope("shared");
    const listeners = (globalThis as Record<PropertyKey, unknown>)[
      Symbol.for("codexhost.codex-home-scope.listeners.v1")
    ] as Set<(scope: string) => void>;
    for (const listener of listeners) listener("shared");
    const restored = handle.create().getSnapshot();
    expect(untouched.getSnapshot().archivedFilter).toBe("default");
    expect(restored.archivedFilter).toBe("default");
    expect(pending.getSnapshot()).toEqual({ ...restored, archivedFilter: "show" });
    expect(observedFilters).toEqual(new Set(["show"]));
    for (const key of keys) {
      expect(JSON.parse(localStorage.getItem(key) ?? "null")).not.toHaveProperty("archivedFilter");
    }
    expect(restored.groupExpansion).toEqual({ A: true, new: true });
    expect(restored.threadExpansion).toEqual({ a1: true });
    expect(restored.projectOrderBy).toBe("activity");
    expect(restored.unassignedRecentsOnly).toBe(true);
    expect(restored.orderBy).toBe("manual");
    expect(restored.sessionOrderByAccount).toEqual({ A: ["a2", "a1"] });
  });

  it("defers profile-scoped reads and writes on Relay v2 static shell until $events.ready confirms codexHomeScope", () => {
    const sharedSession = SessionId("s-shared");
    const savedIsolatedSession = SessionId("s-saved-isolated");
    const userPickedSession = SessionId("s-user-picked");
    const isoScope = "0123456789abcdef0123456789abcdef";
    const sharedTabsKey = "codexhost.web.session-tabs.v2:local:host-iso";
    const sharedSelectionKey = "dsh.sessions.current:host-iso";
    const isoTabsKey = `${sharedTabsKey}:codex-profile:${isoScope}`;
    const isoSelectionKey = `${sharedSelectionKey}:codex-profile:${isoScope}`;

    // Pre-populate both shared and isolated Relay v2 host storage.
    setRelayV2({ hostId: "host-iso" });
    setCodexHomeScope("shared");
    new RecentVisitCache(() => {}).update([
      { sessionId: sharedSession, target: sharedSession, lastVisitedAt: Date.now() },
    ]);
    localStorage.setItem(sharedSelectionKey, JSON.stringify({ sessionId: sharedSession }));
    localStorage.setItem(isoSelectionKey, JSON.stringify({ sessionId: savedIsolatedSession }));
    const sharedTabsBefore = localStorage.getItem(sharedTabsKey);
    const sharedSelectionBefore = localStorage.getItem(sharedSelectionKey);
    expect(sharedTabsBefore).toContain("s-shared");

    // Simulate Relay v2 static shell boot before $events.ready arrives (scope === undefined).
    setCodexHomeScope(undefined);
    expect(isCodexHomeScopeUnconfirmed()).toBe(true);
    const unconfirmedCache = new RecentVisitCache(() => {});
    expect(unconfirmedCache.read()).toEqual([]);
    unconfirmedCache.update([
      { sessionId: userPickedSession, target: userPickedSession, lastVisitedAt: Date.now() },
    ]);
    // Store A: untouched before confirmation -> must rehydrate saved isolated selection upon confirmation.
    const untouchedSelection = createSnapshotStore<{ sessionId?: SessionId }>(
      {},
      { persist: { name: "dsh.sessions.current", codexProfile: true } },
    );
    expect(untouchedSelection.getSnapshot()).toEqual({});

    // Store B: user actively picked a session before confirmation -> must NOT be overwritten by old stored data.
    const mutatedSelection = createSnapshotStore<{ sessionId?: SessionId }>(
      {},
      { persist: { name: "dsh.sessions.current", codexProfile: true } },
    );
    mutatedSelection.set({ sessionId: userPickedSession });

    // Shared Relay v2 storage must remain 100% untouched while scope is unconfirmed.
    expect(localStorage.getItem(sharedTabsKey)).toBe(sharedTabsBefore);
    expect(localStorage.getItem(sharedSelectionKey)).toBe(sharedSelectionBefore);

    // Confirm isolated scope (as stream-client.ts does on $events.ready) and notify listeners.
    setCodexHomeScope(isoScope);
    const listeners = (globalThis as Record<PropertyKey, unknown>)[
      Symbol.for("codexhost.codex-home-scope.listeners.v1")
    ] as Set<(scope: string) => void> | undefined;
    for (const listener of listeners ?? []) listener(isoScope);

    expect(isCodexHomeScopeUnconfirmed()).toBe(false);
    // Store A rehydrated the pre-existing isolated selection.
    expect(untouchedSelection.getSnapshot()).toEqual({ sessionId: savedIsolatedSession });
    // Store B preserved the user's pre-confirmation choice rather than overwriting it.
    expect(mutatedSelection.getSnapshot()).toEqual({ sessionId: userPickedSession });
    expect(localStorage.getItem(isoSelectionKey)).toBe(
      JSON.stringify({ sessionId: userPickedSession }),
    );

    unconfirmedCache.update([
      { sessionId: userPickedSession, target: userPickedSession, lastVisitedAt: Date.now() },
    ]);
    mutatedSelection.set({ sessionId: savedIsolatedSession });

    expect(localStorage.getItem(isoTabsKey)).toContain("s-user-picked");
    expect(localStorage.getItem(isoSelectionKey)).toBe(
      JSON.stringify({ sessionId: savedIsolatedSession }),
    );
    expect(localStorage.getItem(sharedTabsKey)).toBe(sharedTabsBefore);
    expect(localStorage.getItem(sharedSelectionKey)).toBe(sharedSelectionBefore);

    // A new Host can reject the ready handshake while the old document is unloading.
    setCodexHomeScope("unknown");
    mutatedSelection.set({ sessionId: userPickedSession });
    expect(localStorage.getItem(isoSelectionKey)).toBe(
      JSON.stringify({ sessionId: savedIsolatedSession }),
    );
  });
});

describe("Relay v2 sign-out and access token rotation hooks", () => {
  it("delegates signOut() to __CODEXHOST_RELAY_V2__.signOut() without reloading", async () => {
    const relaySignOut = vi.fn(async () => undefined);
    setRelayV2({ hostId: "host-a", signOut: relaySignOut });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204 }));
    const signOutEvent = vi.fn();
    window.addEventListener("codexhost:sign-out", signOutEvent, { once: true });

    await signOut();

    expect(fetchSpy).toHaveBeenCalledWith("api/auth/logout", {
      method: "POST",
      credentials: "same-origin",
    });
    expect(signOutEvent).toHaveBeenCalledTimes(1);
    expect(relaySignOut).toHaveBeenCalledTimes(1);
  });

  it("persists rotated access token via updateCurrentHostKey() on regenerate", async () => {
    const updateCurrentHostKey = vi.fn(async () => true);
    setRelayV2({ hostId: "host-a", updateCurrentHostKey });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          result: {
            ok: true,
            value: {
              secret: "rotated-secret-value",
              lastUsedAt: null,
              networkUrls: [],
              tailscale: { status: "not-installed" },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const state = await accessTokenApi.regenerate();
    expect(state.secret).toBe("rotated-secret-value");
    expect(updateCurrentHostKey).toHaveBeenCalledWith("rotated-secret-value");
  });
});

describe("Relay v2 No-SW extension & DSH plugin loaders", () => {
  it("rewrites static relative ESM imports while ignoring strings, comments, and dynamic imports", () => {
    const source = `
      // import fake from "./commented.js";
      /* export { x } from "../block.js"; */
      const literal = 'import foo from "./string.js"';
      import a from "./helper.js";
      import "./side-effect.js";
      export { b } from "../shared/util.mjs";
      const lazy = () => import("./lazy.js");
      import externalPkg from "react";
    `;
    const matches = findRelativeEsmSpecifiers(source);
    expect(matches.map((m) => m.specifier)).toEqual([
      "./helper.js",
      "./side-effect.js",
      "../shared/util.mjs",
    ]);
  });

  it("imports Host extension modules via fetch + Blob URLs in No-SW mode and revokes URLs in finally", async () => {
    const blobs = new Map<string, Blob>();
    let seq = 0;
    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockImplementation((blob: Blob | MediaSource) => {
        const id = `blob:test/${String(++seq)}`;
        blobs.set(id, blob as Blob);
        return id;
      });
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    const files: Record<string, string> = {
      "https://app.example/api/extensions/assets/demo/act/dig/entry.js":
        'import { greet } from "./util.js"; export const value = greet();',
      "https://app.example/api/extensions/assets/demo/act/dig/util.js":
        'export function greet() { return "ok"; }',
    };
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const text = files[String(input)];
      if (text === undefined) return new Response("not found", { status: 404 });
      return new Response(text, { status: 200, headers: { "content-type": "text/javascript" } });
    }) as unknown as typeof fetch;

    const importedSources: string[] = [];
    const importImpl = vi.fn(async (blobUrl: string) => {
      const blob = blobs.get(blobUrl);
      expect(blob).toBeDefined();
      importedSources.push(await blob!.text());
      return { mount: () => undefined };
    });

    const mod = await importHostExtensionModule(
      "https://app.example/api/extensions/assets/demo/act/dig/entry.js",
      { fetchImpl, importImpl, forceNoSw: true },
    );

    expect(mod).toHaveProperty("mount");
    expect(createObjectURL).toHaveBeenCalledTimes(2);
    // Entry module's relative `./util.js` was rewritten to the child's blob URL.
    expect(importedSources[0]).toContain('"blob:test/1"');
    expect(revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it("injects fetched CSS as <style> into both document.head and ShadowRoot in No-SW mode", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(".demo { color: red; }", { status: 200 }),
    ) as unknown as typeof fetch;

    const hostEl = document.createElement("div");
    document.body.append(hostEl);
    const shadow = hostEl.attachShadow({ mode: "open" });

    const mounted = mountHostExtensionStyle({
      doc: document,
      target: shadow,
      url: "https://app.example/api/extensions/assets/demo/act/dig/style.css",
      position: "prepend",
      fetchImpl,
      forceNoSw: true,
    });
    await mounted.ready;

    expect(mounted.element.tagName).toBe("STYLE");
    expect(mounted.element.textContent).toBe(".demo { color: red; }");
    expect(shadow.contains(mounted.element)).toBe(true);
    mounted.remove();
    expect(shadow.contains(mounted.element)).toBe(false);
    hostEl.remove();
  });

  it.each(["load", "error"])(
    "reports a linked extension stylesheet ready on its %s event",
    async (outcome) => {
      const mounted = mountHostExtensionStyle({
        doc: document,
        target: document.head,
        url: "https://app.example/api/extensions/assets/demo/act/dig/style.css",
        forceNoSw: false,
      });
      let ready = false;
      void mounted.ready.then(() => {
        ready = true;
      });
      await Promise.resolve();
      expect(ready).toBe(false);

      mounted.element.dispatchEvent(new Event(outcome));
      await mounted.ready;
      mounted.remove();
    },
  );

  it("loads DSH plugin bundles via fetch + Blob script in Relay v2 No-SW mode", async () => {
    setRelayV2({ hostId: "host-a", noSw: true });

    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:plugin/${String(createdUrls.length + 1)}`;
      createdUrls.push(url);
      return url;
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
      revokedUrls.push(url);
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("/* plugin bundle */", {
        status: 200,
        headers: { "content-type": "text/javascript" },
      }),
    );

    const target = {
      mode: "queue" as const,
      pendingQueue: [],
      load: () => {},
      create: () => {
        throw new Error("unused");
      },
    };
    const origAppend = document.head.append.bind(document.head);
    vi.spyOn(document.head, "append").mockImplementation((...nodes: (Node | string)[]) => {
      origAppend(...nodes);
      for (const node of nodes) {
        if (node instanceof HTMLScriptElement && node.src.startsWith("blob:plugin/")) {
          queueMicrotask(() => {
            target.load({
              id: "@test/plugin",
              factory: () => ({ ok: true }),
            });
            node.dispatchEvent(new Event("load"));
          });
        }
      }
    });

    const system = new ClientModuleSystem({
      manifest: {
        rev: "1",
        modules: [
          {
            id: "@test/plugin",
            rev: "1",
            url: "/plugins/??@test/plugin/client.js&rev=1",
            initialUrl: "/plugins/??@test/plugin/client.js&rev=1",
            external: [],
            inject: [],
          },
        ],
        plugins: [],
      },
      staticModules: {},
      bootstrapModule: { id: "@deepseek-ai/dsh-client-modules", exports: {} },
      registrationTarget: target,
    });

    const exports = await system.import("@test/plugin");
    expect(exports).toEqual({ ok: true });
    expect(createdUrls).toEqual(["blob:plugin/1"]);
    expect(revokedUrls).toEqual(["blob:plugin/1"]);
  });
});
