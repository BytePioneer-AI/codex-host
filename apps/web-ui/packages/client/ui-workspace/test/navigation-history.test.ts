import type { Context } from "@deepseek-ai/cordis";
import { describe, expect, it, vi } from "vitest";
import type { SessionTarget } from "@deepseek-ai/dsh-api-session-controller/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { MainPanelId, PanelInfo } from "@deepseek-ai/dsh-client-ui-layout/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  NavigationHistory,
  navigationLocationKey,
  type NavigationLocation,
} from "../src/client/navigation-history.ts";
import {
  NavigationHistoryController,
  type PanelSubView,
} from "../src/client/navigation-history-controller.ts";
import { registerNavigationHistoryInput } from "../src/client/navigation-history-input.ts";
import { ShortcutRegistry } from "../../shortcuts/src/client/registry.ts";

const session = (id: string): NavigationLocation => ({ kind: "session", target: SessionId(id) });
const panel = (id: string, subView: string | null = null): NavigationLocation => ({
  kind: "panel",
  panelId: id as MainPanelId,
  subView,
});
const keys = (history: NavigationHistory) => history.list.map(navigationLocationKey);
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("NavigationHistory", () => {
  it("pushes, ignores repeats, drops Forward entries on a new push, and caps its length", () => {
    const history = new NavigationHistory(session("a"), 3);
    history.commit(panel("plugins"), "push");
    history.commit(panel("plugins"), "push");
    history.commit(session("b"), "push");
    expect(keys(history)).toEqual(["session:a", "panel:plugins", "session:b"]);

    expect(navigationLocationKey(history.traverse(-1, () => true)!)).toBe("panel:plugins");
    history.commit(panel("plugins"), "push");
    history.commit(session("c"), "push");
    expect(keys(history)).toEqual(["session:a", "panel:plugins", "session:c"]);

    history.commit(session("d"), "push");
    expect(keys(history)).toEqual(["panel:plugins", "session:c", "session:d"]);
    expect(history.state).toEqual({ canGoBack: true, canGoForward: false });
  });

  it("replaces the shown entry and merges the duplicate a replacement creates", () => {
    const history = new NavigationHistory(session("a"));
    history.commit(panel("roles"), "push");
    history.commit(session("a"), "replace");
    expect(keys(history)).toEqual(["session:a"]);
    expect(history.state.canGoBack).toBe(false);
  });

  it("skips and removes invalid entries, merging the neighbours left adjacent", () => {
    const history = new NavigationHistory(session("a"));
    for (const next of [panel("x"), session("a"), panel("y"), session("b")])
      history.commit(next, "push");
    const target = history.traverse(-1, (location) => location.kind !== "panel");
    expect(navigationLocationKey(target!)).toBe("session:a");
    expect(keys(history)).toEqual(["session:a", "panel:x", "session:a", "session:b"]);

    history.commit(session("a"), "push");
    expect(history.prune((location) => location.kind !== "panel")).toBe(true);
    expect(keys(history)).toEqual(["session:a", "session:b"]);
    expect(history.index).toBe(0);
  });

  it("keeps searching when removing invalid entries merges the target into the shown entry", () => {
    const history = new NavigationHistory(session("a"));
    for (const next of [session("b"), panel("x"), session("b")]) history.commit(next, "push");
    const target = history.traverse(-1, (location) => location.kind !== "panel");
    expect(navigationLocationKey(target!)).toBe("session:a");
    expect(keys(history)).toEqual(["session:a", "session:b"]);
  });

  it("keeps an unfinished traversal when the shown entry is replaced", () => {
    const history = new NavigationHistory(session("a"));
    history.commit(panel("p"), "push");
    history.commit(session("b"), "push");
    history.commit(
      history.traverse(-1, () => true)!,
      "push",
    );
    expect(navigationLocationKey(history.traverse(-1, () => true)!)).toBe("session:a");
    history.commit(panel("p", "reconciled"), "replace");
    history.commit(session("a"), "push");
    expect(keys(history)).toEqual(["session:a", "panel:p:reconciled", "session:b"]);
    expect(history.index).toBe(0);
  });

  it("never prunes the shown entry", () => {
    const history = new NavigationHistory(session("a"));
    history.commit(panel("gone"), "push");
    history.prune((location) => location.kind !== "panel");
    expect(keys(history)).toEqual(["session:a", "panel:gone"]);
  });

  it("resumes an abandoned target after adjacent duplicates merge into an earlier entry", () => {
    const history = new NavigationHistory(session("x"));
    for (const next of [
      panel("q"),
      session("x"),
      panel("p"),
      session("x"),
      session("cur"),
      session("fwd"),
    ])
      history.commit(next, "push");
    history.commit(
      history.traverse(-1, () => true)!,
      "push",
    );
    expect(navigationLocationKey(history.current)).toBe("session:cur");
    expect(navigationLocationKey(history.traverse(-1, () => true)!)).toBe("session:x");
    const target = history.cancelPending()!;

    // Dropping both separating panels collapses all three X entries into the first.
    expect(history.prune((location) => location.kind !== "panel" || location.panelId !== "p")).toBe(
      true,
    );
    expect(history.prune((location) => location.kind !== "panel" || location.panelId !== "q")).toBe(
      true,
    );
    expect(keys(history)).toEqual(["session:x", "session:cur", "session:fwd"]);
    expect(history.resume(target)).toBe(true);
    history.commit(session("x"), "push");
    expect(history.index).toBe(0);
    expect(keys(history)).toEqual(["session:x", "session:cur", "session:fwd"]);

    // Once the surviving merged entry itself is pruned, resume returns false.
    history.commit(
      history.traverse(1, () => true)!,
      "push",
    );
    expect(history.prune((location) => navigationLocationKey(location) !== "session:x")).toBe(true);
    expect(history.resume(target)).toBe(false);
  });
});

function createHarness(options: { reconciling?: () => boolean } = {}) {
  const panelInfo = createSnapshotStore<PanelInfo>({ activePanelId: null });
  const selection = createSnapshotStore<{ sessionId?: SessionId }>({ sessionId: SessionId("a") });
  const opening = createSnapshotStore<{ state: string; sessionId?: SessionId }>({ state: "idle" });
  const creating = createSnapshotStore<{ state: string }>({ state: "idle" });
  const panels = new Set(["plugins", "roles", "group"]);
  const archived = new Set<string>();
  // Sessions in `slow` open only when the test resolves them, like a cold ID lookup.
  const slow = new Set<string>();
  const pendingOpens: Array<{ id: string; land: () => void }> = [];
  let openAbort: AbortController | undefined;
  // A newer navigation supersedes an unfinished open, as layout.beginNavigation does.
  const beginNavigation = (): AbortSignal => {
    openAbort?.abort();
    openAbort = new AbortController();
    pendingOpens.length = 0;
    if (creating.getSnapshot().state === "creating") creating.set({ state: "idle" });
    return openAbort.signal;
  };
  // Ends an unfinished open without new navigation, like a failed lookup's lifetime abort.
  const abortOpen = (): void => {
    openAbort?.abort();
  };
  const show = (id: string): void => {
    selection.set({ sessionId: SessionId(id) });
    panelInfo.set({ activePanelId: null });
  };
  const controller = new NavigationHistoryController({
    panelInfo,
    selection,
    opening,
    creating,
    isReconciling: options.reconciling ?? (() => false),
    hasMainPanel: (id) => panels.has(id),
    isSessionAvailable: (id) => !archived.has(id),
    selectPanel: (id) => {
      panelInfo.set({ activePanelId: id });
    },
    openSession: (target: SessionTarget, cancelSignal?: AbortSignal) => {
      const id = target as string;
      const signal = beginNavigation();
      const combined =
        cancelSignal === undefined ? signal : AbortSignal.any([signal, cancelSignal]);
      if (slow.has(id)) {
        pendingOpens.push({
          id,
          land: () => {
            if (!combined.aborted) show(id);
          },
        });
      } else show(id);
      return combined;
    },
    showHome: () => {
      beginNavigation();
      selection.set({});
      panelInfo.set({ activePanelId: null });
    },
  });
  const stop = controller.start();
  const userOpen = (id: string): void => {
    beginNavigation();
    show(id);
  };
  const userPanel = (id: string): void => {
    beginNavigation();
    panelInfo.set({ activePanelId: id as MainPanelId });
  };
  return {
    controller,
    panelInfo,
    selection,
    opening,
    creating,
    panels,
    archived,
    slow,
    pendingOpens,
    userOpen,
    userPanel,
    abortOpen,
    stop,
    shown: () => panelInfo.getSnapshot().activePanelId ?? selection.getSnapshot().sessionId,
  };
}

describe("NavigationHistoryController", () => {
  it("records one entry per task and walks Back and Forward across panels and Threads", async () => {
    const h = createHarness();
    h.userPanel("plugins");
    await flush();
    // Opening a Thread from a panel changes selection and panel in one task.
    h.userOpen("b");
    await flush();
    h.userPanel("roles");
    await flush();

    h.controller.goBack();
    expect(h.shown()).toBe("b");
    h.controller.goBack();
    expect(h.shown()).toBe("plugins");
    h.controller.goBack();
    expect(h.shown()).toBe("a");
    expect(h.controller.state.getSnapshot()).toEqual({ canGoBack: false, canGoForward: true });
    h.controller.goForward();
    h.controller.goForward();
    h.controller.goForward();
    expect(h.shown()).toBe("roles");
    expect(h.controller.state.getSnapshot()).toEqual({ canGoBack: true, canGoForward: false });
  });

  it("keeps Forward entries while an asynchronous Back is still opening its Thread", async () => {
    const h = createHarness();
    h.userOpen("b");
    await flush();
    h.userPanel("plugins");
    await flush();
    h.slow.add("b");

    h.controller.goBack();
    expect(h.shown()).toBe("plugins");
    // Unrelated layout notifications while waiting must not end the traversal.
    h.panelInfo.set({ activePanelId: "plugins" as MainPanelId });
    await flush();
    h.pendingOpens[0]!.land();
    await flush();
    expect(h.shown()).toBe("b");
    expect(h.controller.state.getSnapshot()).toEqual({ canGoBack: true, canGoForward: true });
    h.controller.goForward();
    expect(h.shown()).toBe("plugins");
  });

  it("lands two quick Backs two entries back and ignores the superseded open", async () => {
    const h = createHarness();
    for (const id of ["b", "c", "d"]) {
      h.userOpen(id);
      await flush();
    }
    h.slow.add("c");
    h.slow.add("b");

    h.controller.goBack();
    h.controller.goBack();
    expect(h.pendingOpens.map(({ id }) => id)).toEqual(["b"]);
    h.pendingOpens[0]!.land();
    await flush();
    expect(h.shown()).toBe("b");
    h.slow.clear();
    h.controller.goForward();
    expect(h.shown()).toBe("c");
    h.controller.goForward();
    expect(h.shown()).toBe("d");
  });

  it("treats navigation during an unfinished Back as new navigation from the shown entry", async () => {
    const h = createHarness();
    h.userOpen("b");
    await flush();
    h.slow.add("a");
    h.controller.goBack();
    h.userPanel("roles");
    await flush();
    expect(h.pendingOpens).toEqual([]);

    h.slow.clear();
    h.controller.goBack();
    expect(h.shown()).toBe("b");
    h.controller.goBack();
    expect(h.shown()).toBe("a");
  });

  it("ends a traversal whose Thread fails to open", async () => {
    const h = createHarness();
    h.userOpen("b");
    await flush();
    h.slow.add("a");
    h.controller.goBack();
    expect(h.controller.state.getSnapshot().canGoBack).toBe(false);
    h.opening.set({ state: "error" });
    expect(h.controller.state.getSnapshot()).toEqual({ canGoBack: true, canGoForward: false });
  });

  it("retries a failed Back as that traversal, keeping Forward entries", async () => {
    const h = createHarness();
    for (const id of ["b", "c"]) {
      h.userOpen(id);
      await flush();
    }
    h.controller.goBack();
    expect(h.shown()).toBe("b");
    h.slow.add("a");
    h.controller.goBack();
    h.opening.set({ state: "error", sessionId: SessionId("a") });
    expect(h.controller.state.getSnapshot()).toEqual({ canGoBack: true, canGoForward: true });

    expect(h.controller.retryFailedTraversal()).toBe(true);
    h.pendingOpens[0]!.land();
    await flush();
    expect(h.shown()).toBe("a");
    h.slow.clear();
    h.controller.goForward();
    expect(h.shown()).toBe("b");
    h.controller.goForward();
    expect(h.shown()).toBe("c");
  });

  it("retries a failed Back after pruning merges the target with an adjacent duplicate", async () => {
    const h = createHarness();
    h.userPanel("plugins");
    await flush();
    h.userOpen("a");
    await flush();
    h.userOpen("cur");
    await flush();
    h.userOpen("fwd");
    await flush();
    h.controller.goBack();
    expect(h.shown()).toBe("cur");

    // Back from cur to the second `a` fails; unloading `plugins` merges both `a` entries.
    h.slow.add("a");
    h.controller.goBack();
    h.opening.set({ state: "error", sessionId: SessionId("a") });
    h.panels.delete("plugins");
    h.controller.prune();

    expect(h.controller.retryFailedTraversal()).toBe(true);
    h.pendingOpens[0]!.land();
    await flush();
    expect(h.shown()).toBe("a");
    h.slow.clear();
    h.controller.goForward();
    expect(h.shown()).toBe("cur");
    h.controller.goForward();
    expect(h.shown()).toBe("fwd");
  });

  it("keeps a failed Forward retryable after a no-op Back at the oldest entry", async () => {
    const h = createHarness();
    for (const id of ["b", "c"]) {
      h.userOpen(id);
      await flush();
    }
    h.controller.goBack();
    h.controller.goBack();
    expect(h.shown()).toBe("a");

    h.slow.add("b");
    h.controller.goForward();
    h.opening.set({ state: "error", sessionId: SessionId("b") });
    // No earlier entry exists; pressing Back must not drop the failed Forward's retry ownership.
    h.controller.goBack();
    expect(h.shown()).toBe("a");

    expect(h.controller.retryFailedTraversal()).toBe(true);
    h.pendingOpens[0]!.land();
    await flush();
    expect(h.shown()).toBe("b");
    h.slow.clear();
    h.controller.goForward();
    expect(h.shown()).toBe("c");
  });

  it("clears failed retry ownership once a traversal navigates elsewhere", async () => {
    const h = createHarness();
    for (const id of ["b", "c"]) {
      h.userOpen(id);
      await flush();
    }
    h.controller.goBack();
    expect(h.shown()).toBe("b");
    h.slow.add("c");
    h.controller.goForward();
    h.opening.set({ state: "error", sessionId: SessionId("c") });

    h.controller.goBack();
    expect(h.shown()).toBe("a");
    expect(h.controller.retryFailedTraversal()).toBe(false);
  });

  it("leaves a plain open's retry to the caller", async () => {
    const h = createHarness();
    h.userOpen("b");
    await flush();
    h.opening.set({ state: "error", sessionId: SessionId("z") });
    expect(h.controller.retryFailedTraversal()).toBe(false);
  });

  it("ends a traversal when its own open is aborted, but not when a superseded one is", async () => {
    const h = createHarness();
    for (const id of ["b", "c"]) {
      h.userOpen(id);
      await flush();
    }
    h.slow.add("a");
    h.slow.add("b");
    h.controller.goBack();
    // The second Back aborts the first open; that stale abort must not end the new traversal.
    h.controller.goBack();
    expect(h.controller.state.getSnapshot().canGoBack).toBe(false);
    h.abortOpen();
    expect(h.shown()).toBe("c");
    expect(h.controller.state.getSnapshot()).toEqual({ canGoBack: true, canGoForward: false });
  });

  it("replaces an entry the view leaves because it became unavailable, and skips it on Back", async () => {
    const h = createHarness();
    h.userOpen("b");
    await flush();
    h.userPanel("plugins");
    await flush();
    h.userOpen("c");
    await flush();

    h.archived.add("c");
    h.controller.prune();
    // The owner falls back from the archived Thread to the empty view.
    h.selection.set({});
    await flush();
    h.panels.delete("plugins");
    h.controller.prune();

    h.controller.goBack();
    expect(h.shown()).toBe("b");
    h.controller.goForward();
    expect(h.shown()).toBeUndefined();
    expect(h.controller.state.getSnapshot().canGoForward).toBe(false);
  });

  it("replaces the seed while startup or the layout reconciles", async () => {
    let reconciling = true;
    const h = createHarness({ reconciling: () => reconciling });
    h.selection.set({ sessionId: SessionId("restored") });
    h.panelInfo.set({ activePanelId: "plugins" as MainPanelId });
    await flush();
    reconciling = false;
    expect(h.controller.state.getSnapshot().canGoBack).toBe(false);
    h.userOpen("b");
    await flush();
    h.controller.goBack();
    expect(h.shown()).toBe("plugins");
  });

  it("does not record the empty view shown while a New Session is created", async () => {
    const h = createHarness();
    h.creating.set({ state: "creating" });
    h.selection.set({});
    await flush();
    h.selection.set({ sessionId: SessionId("draft") });
    h.creating.set({ state: "idle" });
    await flush();
    h.controller.goBack();
    expect(h.shown()).toBe("a");
  });

  it("does not record the empty view left by a creation that navigation cancels", async () => {
    const h = createHarness();
    h.userOpen("b");
    await flush();
    h.creating.set({ state: "creating" });
    h.selection.set({});
    await flush();
    h.slow.add("a");
    // Opening a Thread cancels the creation; the empty view must not become new navigation.
    h.controller.goBack();
    await flush();
    h.pendingOpens[0]!.land();
    await flush();
    expect(h.shown()).toBe("a");
    h.slow.clear();
    h.controller.goForward();
    expect(h.shown()).toBe("b");
  });

  it("records and restores a panel's sub view and skips keys that became invalid", async () => {
    const h = createHarness();
    const page = createSnapshotStore<string | null>(null);
    const pages = new Set(["skill-duck", "mcp-hub"]);
    const view: PanelSubView = {
      getKey: () => page.getSnapshot(),
      subscribe: (listener) => page.subscribe(listener),
      restore: (key) => {
        page.set(key);
      },
      isValid: (key) => pages.has(key),
    };
    h.controller.registerSubView("plugins" as MainPanelId, view);
    h.userPanel("plugins");
    await flush();
    page.set("skill-duck");
    await flush();
    page.set("mcp-hub");
    await flush();
    h.userOpen("b");
    await flush();

    h.controller.goBack();
    expect([h.shown(), page.getSnapshot()]).toEqual(["plugins", "mcp-hub"]);
    h.controller.goBack();
    expect(page.getSnapshot()).toBe("skill-duck");
    h.controller.goForward();
    pages.delete("mcp-hub");
    page.set("skill-duck");
    await flush();
    h.controller.goForward();
    expect(h.shown()).toBe("b");
    h.controller.goBack();
    expect([h.shown(), page.getSnapshot()]).toEqual(["plugins", "skill-duck"]);
    h.controller.goBack();
    expect([h.shown(), page.getSnapshot()]).toEqual(["plugins", null]);
  });

  it("replaces the entry when the sub view's owner reconciles its key", async () => {
    const h = createHarness();
    const page = createSnapshotStore<string | null>(null);
    let reconciling = false;
    h.controller.registerSubView("plugins" as MainPanelId, {
      getKey: () => page.getSnapshot(),
      subscribe: (listener) => page.subscribe(listener),
      restore: (key) => {
        page.set(key);
      },
      isReconciling: () => reconciling,
    });
    // Reloaded on a plugin page: the page list arrives after startup settles.
    h.userPanel("plugins");
    await flush();
    reconciling = true;
    page.set("skill-duck");
    reconciling = false;
    await flush();
    h.controller.goBack();
    expect(h.shown()).toBe("a");
    h.controller.goForward();
    expect([h.shown(), page.getSnapshot()]).toEqual(["plugins", "skill-duck"]);
    expect(h.controller.state.getSnapshot().canGoForward).toBe(false);
  });

  it("skips a panel entry that applying cannot show", async () => {
    const h = createHarness();
    const room = createSnapshotStore<string | null>(null);
    h.controller.registerSubView("group" as MainPanelId, {
      getKey: () => room.getSnapshot(),
      subscribe: (listener) => room.subscribe(listener),
      // Like the Group Chat page: the landing view has no key to restore.
      restore: (key) => {
        if (key !== null) room.set(key);
      },
    });
    h.userPanel("group");
    await flush();
    room.set("r1");
    await flush();
    h.controller.goBack();
    expect(h.shown()).toBe("a");
  });

  it("shows the current entry while a Back past a skipped sub view is still opening", async () => {
    const h = createHarness();
    const room = createSnapshotStore<string | null>(null);
    h.controller.registerSubView("group" as MainPanelId, {
      getKey: () => room.getSnapshot(),
      subscribe: (listener) => room.subscribe(listener),
      restore: (key) => {
        if (key !== null) room.set(key);
      },
    });
    h.userPanel("group");
    await flush();
    h.userOpen("b");
    await flush();
    // The room list loads while the page is hidden; the landing entry can no longer be shown.
    room.set("r1");
    await flush();
    h.slow.add("a");

    h.controller.goBack();
    await flush();
    expect(h.shown()).toBe("b");
    h.pendingOpens[0]!.land();
    await flush();
    expect(h.shown()).toBe("a");
    h.slow.clear();
    h.controller.goForward();
    expect(h.shown()).toBe("b");
  });

  it("shows the current entry again when no candidate can be shown", async () => {
    const h = createHarness();
    const room = createSnapshotStore<string | null>(null);
    const rooms = new Set(["r1"]);
    h.controller.registerSubView("group" as MainPanelId, {
      getKey: () => room.getSnapshot(),
      subscribe: (listener) => room.subscribe(listener),
      restore: (key) => {
        if (key !== null) room.set(key);
      },
      isValid: (key) => rooms.has(key),
    });
    h.userPanel("group");
    await flush();
    room.set("r1");
    await flush();
    h.userOpen("b");
    await flush();
    h.archived.add("a");
    rooms.delete("r1");

    h.controller.goBack();
    await flush();
    expect(h.shown()).toBe("b");
    expect(h.controller.state.getSnapshot()).toEqual({ canGoBack: false, canGoForward: false });
  });

  it("continues past an un-restorable sub view during a double Back instead of re-opening the passed Session", async () => {
    const h = createHarness();
    const room = createSnapshotStore<string | null>(null);
    h.controller.registerSubView("group" as MainPanelId, {
      getKey: () => room.getSnapshot(),
      subscribe: (listener) => room.subscribe(listener),
      restore: (key) => {
        if (key !== null) room.set(key);
      },
    });
    h.userPanel("group");
    await flush();
    h.userOpen("b");
    await flush();
    h.userOpen("c");
    await flush();
    // Hide the landing sub view behind a room, and make `b` open slowly.
    room.set("r1");
    await flush();
    h.slow.add("b");

    h.controller.goBack();
    expect(h.pendingOpens.map(({ id }) => id)).toEqual(["b"]);
    // The second Back hits the un-restorable group landing view and should continue to `a`.
    h.controller.goBack();
    await flush();
    expect(h.shown()).toBe("a");
    expect(h.controller.state.getSnapshot()).toEqual({ canGoBack: false, canGoForward: true });
    h.slow.clear();
    h.controller.goForward();
    expect(h.shown()).toBe("b");
    h.controller.goForward();
    expect(h.shown()).toBe("c");
  });

  it("aborts a pending traversal open when pruning removes its target", async () => {
    const h = createHarness();
    for (const id of ["b", "c", "d"]) {
      h.userOpen(id);
      await flush();
    }
    h.controller.goBack();
    expect(h.shown()).toBe("c");
    h.slow.add("b");

    h.controller.goBack();
    const staleOpen = h.pendingOpens[0]!;
    expect(staleOpen.id).toBe("b");
    h.archived.add("b");
    h.controller.prune();

    // A late completion of the pruned open must neither land nor drop Forward (`d`).
    staleOpen.land();
    await flush();
    expect(h.shown()).toBe("c");
    expect(h.controller.state.getSnapshot()).toEqual({ canGoBack: true, canGoForward: true });
    h.controller.goForward();
    expect(h.shown()).toBe("d");
  });

  it("drops a panel's sub view entries once the sub view is unregistered", async () => {
    const h = createHarness();
    const page = createSnapshotStore<string | null>(null);
    const unregister = h.controller.registerSubView("plugins" as MainPanelId, {
      getKey: () => page.getSnapshot(),
      subscribe: (listener) => page.subscribe(listener),
      restore: (key) => {
        page.set(key);
      },
    });
    h.userPanel("plugins");
    await flush();
    page.set("skill-duck");
    await flush();
    h.userOpen("b");
    await flush();
    unregister();

    h.controller.goBack();
    expect([h.shown(), page.getSnapshot()]).toEqual(["plugins", "skill-duck"]);
    expect(h.controller.state.getSnapshot()).toEqual({ canGoBack: true, canGoForward: true });
    h.controller.goForward();
    expect(h.shown()).toBe("b");
    h.controller.goBack();
    h.controller.goBack();
    expect(h.shown()).toBe("a");
  });
});

describe("registerNavigationHistoryInput", () => {
  it("registers defaults the shortcut registry accepts on every runtime and platform", () => {
    // register() validates every runtime and platform, so one registry covers all of them.
    const registry = new ShortcutRegistry("web", "macos");
    vi.stubGlobal("window", new EventTarget());
    try {
      const ctx = { shortcuts: registry, effect: (run: () => unknown) => run() };
      expect(() => {
        registerNavigationHistoryInput(
          ctx as unknown as Context,
          { goBack: () => {}, goForward: () => {} },
          (direction) => direction,
          () => true,
        );
      }).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("blocks the desktop shortcut while a modal is open", () => {
    const registry = new ShortcutRegistry("desktop", "macos");
    const goBack = vi.fn();
    vi.stubGlobal("window", new EventTarget());
    try {
      const ctx = { shortcuts: registry, effect: (run: () => unknown) => run() };
      registerNavigationHistoryInput(
        ctx as unknown as Context,
        { goBack, goForward: () => {} },
        (direction) => direction,
        () => true,
      );
      const press = (modal: string | null) =>
        registry.dispatch(
          {
            code: "BracketLeft",
            control: false,
            alt: false,
            shift: false,
            meta: true,
            repeat: false,
            composing: false,
            defaultPrevented: false,
          },
          { region: "page", modal, target: null },
          () => {},
        ).status;
      expect(press("dialog")).toBe("blocked");
      expect(goBack).not.toHaveBeenCalled();
      expect(press(null)).toBe("handled");
      expect(goBack).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("passes custom Web Back and Forward bindings through when disabled, even under a modal", () => {
    const registry = new ShortcutRegistry("web", "macos");
    const goBack = vi.fn();
    const goForward = vi.fn();
    let enabled = false;
    vi.stubGlobal("window", new EventTarget());
    try {
      const ctx = { shortcuts: registry, effect: (run: () => unknown) => run() };
      registerNavigationHistoryInput(
        ctx as unknown as Context,
        { goBack, goForward },
        (direction) => direction,
        () => enabled,
      );
      registry.configure({
        status: "ready",
        revision: 1,
        document: {
          schemaVersion: 2,
          profiles: {
            "web:macos": {
              "navigation.back": { code: "BracketLeft", modifiers: ["primary", "shift"] },
              "navigation.forward": { code: "BracketRight", modifiers: ["primary", "shift"] },
            },
          },
        },
      });
      const press = (code: "BracketLeft" | "BracketRight", modal: string | null) => {
        const consume = vi.fn();
        const result = registry.dispatch(
          {
            code,
            control: false,
            alt: false,
            shift: true,
            meta: true,
            repeat: false,
            composing: false,
            defaultPrevented: false,
          },
          { region: "page", modal, target: null },
          consume,
        );
        return { status: result.status, consumed: consume.mock.calls.length };
      };

      // Disabled (mobile Web): pass through without consuming, whether or not a modal is open.
      expect(press("BracketLeft", "dialog")).toEqual({ status: "pass", consumed: 0 });
      expect(press("BracketRight", "dialog")).toEqual({ status: "pass", consumed: 0 });
      expect(press("BracketLeft", null)).toEqual({ status: "pass", consumed: 0 });
      expect(press("BracketRight", null)).toEqual({ status: "pass", consumed: 0 });
      expect(goBack).not.toHaveBeenCalled();
      expect(goForward).not.toHaveBeenCalled();

      // Enabled: under a modal both keys are consumed and blocked; outside a modal both navigate.
      enabled = true;
      expect(press("BracketLeft", "dialog")).toEqual({ status: "blocked", consumed: 1 });
      expect(press("BracketRight", "dialog")).toEqual({ status: "blocked", consumed: 1 });
      expect(goBack).not.toHaveBeenCalled();
      expect(goForward).not.toHaveBeenCalled();
      expect(press("BracketLeft", null)).toEqual({ status: "handled", consumed: 1 });
      expect(press("BracketRight", null)).toEqual({ status: "handled", consumed: 1 });
      expect(goBack).toHaveBeenCalledOnce();
      expect(goForward).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
