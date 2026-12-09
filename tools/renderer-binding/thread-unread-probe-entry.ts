import { readRendererAppScope } from "@codexhost/desktop-control/renderer-bindings";
import {
  THREAD_TREE_MAX_NODES,
  type DesktopThreadUnreadSnapshot,
} from "@codexhost/shared-contracts";
import {
  createDesktopThreadUnreadWatcher,
  isNativeSidebarUnread,
  isNativeThreadReadState,
} from "../../packages/renderer-extension/src/codex-thread-unread.js";
import { inspectDesktopBadgeBindings } from "../../packages/renderer-extension/src/codex-app-badge.js";
import { loadCodexNativeServices } from "../../packages/renderer-extension/src/codex-native-services.js";

/** Observe existing native state without changing markers, navigation, policies or UI.
 * Only aggregate counts leave the Renderer; Thread ids and native metadata stay here. */
export async function inspect() {
  const scope = readRendererAppScope(document);
  const reader = await loadCodexNativeServices(window, isNativeSidebarUnread);
  const state = await loadCodexNativeServices(window, isNativeThreadReadState);
  if (!scope || !reader || !state)
    return { state: "unverified", reason: "native-binding-unavailable" };

  const mounted = new Set(
    [...document.querySelectorAll("[data-app-action-sidebar-thread-row]")]
      .filter((row) => row.getAttribute("data-app-action-sidebar-thread-host-id") === "local")
      .map((row) => row.getAttribute("data-app-action-sidebar-thread-id")?.replace(/^local:/u, ""))
      .filter((id): id is string => !!id),
  );
  const saved = state.read();
  const local =
    typeof saved === "object" && saved !== null && "local" in saved ? saved.local : null;
  const ids = [
    ...new Set([
      ...mounted,
      ...(Array.isArray(local) ? local.filter((id): id is string => typeof id === "string") : []),
    ]),
  ].slice(0, THREAD_TREE_MAX_NODES);
  if (!ids.length) return { state: "unverified", reason: "no-local-threads" };

  let latest: DesktopThreadUnreadSnapshot = {};
  let resolveReady = () => {};
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const stop = createDesktopThreadUnreadWatcher(window)(ids, (snapshot) => {
    latest = snapshot;
    if (ids.every((id) => typeof snapshot[id] === "boolean")) resolveReady();
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ready,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 5_000);
      }),
    ]);
    const unknown = ids.filter((id) => typeof latest[id] !== "boolean").length;
    if (unknown)
      return {
        state: "unverified",
        reason: "native-state-not-ready",
        requested: ids.length,
        unknown,
      };
    const mismatches = ids.filter((id) => latest[id] !== reader(scope.get, `local:${id}`)).length;
    const badge = await inspectDesktopBadgeBindings(window);
    const activeProductMode = badge.productModeSelector
      ? scope.get(badge.productModeSelector)
      : null;
    const badgeBindings = {
      messageBus: badge.messageBus !== null,
      sidebarKeys: badge.sidebarKeysSelector !== null,
      automationUnread: badge.automationUnreadSelector !== null,
      productMode: badge.productModeSelector !== null,
      workVisibility: badge.workVisibilityFamily !== null,
      mountedBadgeCount: badge.mountedBadgeCount,
    };
    const badgeReady =
      badgeBindings.messageBus &&
      badgeBindings.sidebarKeys &&
      badgeBindings.automationUnread &&
      badgeBindings.productMode &&
      (activeProductMode !== "work" || badgeBindings.workVisibility) &&
      badgeBindings.mountedBadgeCount !== null;
    return {
      state: mismatches ? "mismatch" : badgeReady ? "pass" : "unverified",
      ...(badgeReady ? {} : { reason: "app-badge-binding-unavailable" }),
      requested: ids.length,
      unmounted: ids.filter((id) => !mounted.has(id)).length,
      unread: ids.filter((id) => latest[id] === true).length,
      mismatches,
      badgeBindings,
    };
  } finally {
    clearTimeout(timer);
    stop();
  }
}
