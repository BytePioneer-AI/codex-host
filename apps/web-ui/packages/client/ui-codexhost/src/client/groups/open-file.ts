import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-api-remotes/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-browser/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-files/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { allowNativeForegroundHandoff } from "@deepseek-ai/dsh-client-store";
import {
  fileAddressFor,
  isAbsoluteWorkspacePath,
  resolveWorkspacePath,
} from "@deepseek-ai/dsh-util-workspace-path";
import type { GroupRoom } from "@codexhost/shared-contracts";
import { isSafeGroupFilePath, type GroupOpenFileOptions } from "./GroupMessageMarkdown.tsx";
import { GIT_TAB_KIND } from "../git/register-git-sidebar.ts";
import { GROUP_MEMORY_TAB_KIND } from "./register-group-memory-sidebar.tsx";

export type GroupSidebarRightFace = Pick<
  ClientContext["sidebarRight"],
  "mounted" | "openTabIn" | "openResourceIn"
> &
  Partial<
    Pick<
      ClientContext["sidebarRight"],
      "ready" | "isExpanded" | "toggleExpanded" | "tabsIn" | "active"
    >
  >;

export type SidebarMountWaitResult = "mounted" | "cancelled" | "timeout";

export class GroupFileOpenTimeoutError extends Error {
  readonly code = "group/sidebar-mount-timeout";

  constructor(message = "Timed out waiting for the right sidebar to load.") {
    super(message);
    this.name = "GroupFileOpenTimeoutError";
  }
}

export class GroupSidebarUnavailableError extends Error {
  readonly code = "group/sidebar-unavailable";

  constructor(message = "Right sidebar is unavailable.") {
    super(message);
    this.name = "GroupSidebarUnavailableError";
  }
}

let latestGroupSidebarRequestSeq = 0;
const groupSidebarRequestListeners = new Set<() => void>();

function beginGroupSidebarRequest(): number {
  latestGroupSidebarRequestSeq += 1;
  for (const listener of groupSidebarRequestListeners) listener();
  return latestGroupSidebarRequestSeq;
}

function subscribeGroupSidebarRequest(listener: () => void): () => void {
  groupSidebarRequestListeners.add(listener);
  return () => {
    groupSidebarRequestListeners.delete(listener);
  };
}

import {
  openGroupExternalLink,
  openGroupLinkInSidebarWithFallback,
  resolveGroupWorkspaceSessionId,
} from "./open-file-session.ts";
export {
  openGroupExternalLink,
  openGroupLinkInSidebarWithFallback,
  resolveGroupWorkspaceSessionId,
};

export interface OpenGroupWorkspaceFileDeps {
  readonly getActiveRoom: () => GroupRoom | undefined;
  readonly getSessionCwd: (sessionId: SessionId) => string | undefined;
  readonly ensureSessionSummary?: ((sessionId: SessionId) => Promise<void>) | undefined;
  readonly selectGroupSidebarSession?:
    ((roomId: string | undefined, sessionId: SessionId) => void) | undefined;
  readonly getCurrentSidebarSessionId?: ((roomId: string) => SessionId | undefined) | undefined;
  readonly jumpToMemberThread: (roomId: string, threadId: string) => void;
  readonly openNativeThread: (threadId: string) => void;
  readonly workspaceFiles: Pick<ClientContext["remote"]["workspaceFiles"], "stat">;
  readonly openWorkspacePath: ClientContext["remote"]["session"]["openWorkspacePath"];
  readonly getSidebarRight: () => GroupSidebarRightFace | undefined;
  readonly isNavigationCancelled?: (() => boolean) | undefined;
  readonly subscribeNavigation?: ((listener: () => void) => () => void) | undefined;
  readonly mountTimeoutMs?: number | undefined;
}

/**
 * Wait until `sidebarRight.mounted` equals `sessionId`, distinguishing:
 * - `"mounted"`: the target session's right sidebar mounted in time.
 * - `"cancelled"`: the user navigated away (switched panels or mounted another session).
 * - `"timeout"`: the sidebar never mounted within `timeoutMs`.
 */
export function waitForSidebarMounted(
  mounted: GroupSidebarRightFace["mounted"],
  sessionId: SessionId,
  timeoutMs = 2000,
  options?: {
    readonly isCancelled?: (() => boolean) | undefined;
    readonly subscribeCancel?: ((listener: () => void) => () => void) | undefined;
  },
): Promise<SidebarMountWaitResult> {
  const initialMounted = mounted.getSnapshot();
  if (initialMounted === sessionId) return Promise.resolve("mounted");
  if (options?.isCancelled?.()) return Promise.resolve("cancelled");
  return new Promise<SidebarMountWaitResult>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubMounted: (() => void) | undefined;
    let unsubCancel: (() => void) | undefined;
    const finish = (result: SidebarMountWaitResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      unsubMounted?.();
      unsubCancel?.();
      resolve(result);
    };
    const evaluate = (): void => {
      const current = mounted.getSnapshot();
      if (current === sessionId) {
        finish("mounted");
        return;
      }
      if (
        options?.isCancelled?.() ||
        (current !== undefined && current !== initialMounted && current !== sessionId)
      ) {
        finish("cancelled");
      }
    };
    unsubMounted = mounted.subscribe(evaluate);
    unsubCancel = options?.subscribeCancel?.(evaluate);
    evaluate();
    if (settled) return;
    timer = setTimeout(() => {
      if (mounted.getSnapshot() === sessionId) {
        finish("mounted");
      } else if (options?.isCancelled?.()) {
        finish("cancelled");
      } else {
        finish("timeout");
      }
    }, timeoutMs);
  });
}

/**
 * Open or toggle the Group Chat's in-place right workspace sidebar without leaving the room.
 * - `mode: "toggle"` collapses when already expanded, restores existing content tabs when collapsed,
 *   or opens the Workspace Files tab on first expand.
 * - `mode: "files"` always opens/focuses the Workspace Files tab for the room's workspace.
 */
export async function openGroupWorkspaceSidebar(
  deps: Pick<
    OpenGroupWorkspaceFileDeps,
    | "getActiveRoom"
    | "getSessionCwd"
    | "ensureSessionSummary"
    | "selectGroupSidebarSession"
    | "getCurrentSidebarSessionId"
    | "getSidebarRight"
    | "isNavigationCancelled"
    | "subscribeNavigation"
    | "mountTimeoutMs"
  >,
  mode: "toggle" | "files" = "toggle",
): Promise<void> {
  const room = deps.getActiveRoom();
  if (room === undefined) return;
  if (room.remote !== undefined && room.remote.filePreview !== true) return;
  const sidebar = deps.getSidebarRight();
  if (sidebar === undefined) return;

  const preferred = mode === "files" ? undefined : deps.getCurrentSidebarSessionId?.(room.roomId);
  const sessionId = resolveGroupWorkspaceSessionId(room, deps.getSessionCwd, preferred);
  if (sessionId === undefined) return;

  const startRoomId = room.roomId;
  const requestSeq = beginGroupSidebarRequest();
  const isSuperseded = (): boolean => requestSeq !== latestGroupSidebarRequestSeq;
  const readySource = sidebar.ready ?? sidebar.mounted;
  const isCancelled = (): boolean =>
    isSuperseded() ||
    Boolean(deps.isNavigationCancelled?.()) ||
    deps.getActiveRoom()?.roomId !== startRoomId;
  const subscribeCancel = (listener: () => void): (() => void) => {
    const unsubNav = deps.subscribeNavigation?.(listener);
    const unsubReq = subscribeGroupSidebarRequest(listener);
    return () => {
      unsubNav?.();
      unsubReq();
    };
  };

  if (readySource.getSnapshot() !== sessionId) {
    if (deps.ensureSessionSummary !== undefined) {
      try {
        await deps.ensureSessionSummary(sessionId);
      } catch {
        return;
      }
      if (isCancelled()) return;
    }
    deps.selectGroupSidebarSession?.(startRoomId, sessionId);
    const mountResult = await waitForSidebarMounted(
      readySource,
      sessionId,
      deps.mountTimeoutMs ?? 2000,
      {
        isCancelled,
        subscribeCancel,
      },
    );
    if (mountResult !== "mounted" || readySource.getSnapshot() !== sessionId || isCancelled()) {
      return;
    }
  } else if (isCancelled()) {
    return;
  } else {
    // Persist the explicit room -> session choice even when already ready so a late
    // summary arrival for another member cannot hijack the sidebar via list subscriptions.
    deps.selectGroupSidebarSession?.(startRoomId, sessionId);
  }

  if (mode === "toggle" && sidebar.isExpanded?.() === true) {
    sidebar.toggleExpanded?.();
    return;
  }

  const existingTabs = sidebar.tabsIn?.(sessionId) ?? [];
  const hasContentTabs = existingTabs.some((tab) => tab.kind !== "guide");
  if (mode === "toggle" && hasContentTabs && sidebar.toggleExpanded !== undefined) {
    sidebar.toggleExpanded();
    return;
  }

  const soleGuideTab =
    existingTabs.length === 1 && existingTabs[0]?.kind === "guide" ? existingTabs[0] : undefined;
  const directory =
    room.remote !== undefined
      ? undefined
      : mode === "files"
        ? room.defaultCwd
        : (deps.getSessionCwd(sessionId) ?? room.defaultCwd);
  sidebar.openTabIn(sessionId, "files", {
    ...(directory !== undefined ? { params: { directory } } : {}),
    ...(soleGuideTab !== undefined ? { replaceTab: soleGuideTab.id } : {}),
  });
}

export async function openGroupLinkInSidebar(
  deps: Pick<
    OpenGroupWorkspaceFileDeps,
    | "getActiveRoom"
    | "getSessionCwd"
    | "ensureSessionSummary"
    | "selectGroupSidebarSession"
    | "getCurrentSidebarSessionId"
    | "getSidebarRight"
    | "isNavigationCancelled"
    | "subscribeNavigation"
    | "mountTimeoutMs"
  >,
  url: string,
): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;

  const room = deps.getActiveRoom();
  if (room === undefined) return false;
  const sidebar = deps.getSidebarRight();
  if (sidebar === undefined) return false;
  const preferred = deps.getCurrentSidebarSessionId?.(room.roomId);
  const sessionId = resolveGroupWorkspaceSessionId(room, deps.getSessionCwd, preferred);
  if (sessionId === undefined) return false;

  const startRoomId = room.roomId;
  const requestSeq = beginGroupSidebarRequest();
  const isCancelled = (): boolean =>
    requestSeq !== latestGroupSidebarRequestSeq ||
    Boolean(deps.isNavigationCancelled?.()) ||
    deps.getActiveRoom()?.roomId !== startRoomId;
  const readySource = sidebar.ready ?? sidebar.mounted;
  const subscribeCancel = (listener: () => void): (() => void) => {
    const unsubNav = deps.subscribeNavigation?.(listener);
    const unsubRequest = subscribeGroupSidebarRequest(listener);
    return () => {
      unsubNav?.();
      unsubRequest();
    };
  };

  if (readySource.getSnapshot() !== sessionId) {
    if (deps.ensureSessionSummary !== undefined) {
      try {
        await deps.ensureSessionSummary(sessionId);
      } catch {
        return false;
      }
      if (isCancelled()) return true;
    }
    deps.selectGroupSidebarSession?.(startRoomId, sessionId);
    const mountResult = await waitForSidebarMounted(
      readySource,
      sessionId,
      deps.mountTimeoutMs ?? 2000,
      { isCancelled, subscribeCancel },
    );
    if (mountResult === "cancelled" || isCancelled()) return true;
    if (mountResult !== "mounted" || readySource.getSnapshot() !== sessionId) return false;
  } else if (isCancelled()) {
    return true;
  } else {
    deps.selectGroupSidebarSession?.(startRoomId, sessionId);
  }

  const existingTabs = sidebar.tabsIn?.(sessionId) ?? [];
  const soleGuideTab =
    existingTabs.length === 1 && existingTabs[0]?.kind === "guide" ? existingTabs[0] : undefined;
  try {
    sidebar.openTabIn(sessionId, "browser", {
      params: { url },
      ...(soleGuideTab !== undefined ? { replaceTab: soleGuideTab.id } : {}),
    });
    return true;
  } catch {
    return false;
  }
}
/**
 * Open or activate the Group Shared Memory tab inside Web's native right sidebar.
 * Returns `true` when handled by the right sidebar (or cancelled mid-navigation),
 * and `false` when no right sidebar or backing session is available so the caller
 * can fall back to the standalone panel/modal.
 */
export async function openGroupMemorySidebar(
  deps: Pick<
    OpenGroupWorkspaceFileDeps,
    | "getActiveRoom"
    | "getSessionCwd"
    | "ensureSessionSummary"
    | "selectGroupSidebarSession"
    | "getCurrentSidebarSessionId"
    | "getSidebarRight"
    | "isNavigationCancelled"
    | "subscribeNavigation"
    | "mountTimeoutMs"
  >,
  targetRoomId?: string,
): Promise<boolean> {
  const room = deps.getActiveRoom();
  if (room === undefined) return false;
  if (targetRoomId !== undefined && room.roomId !== targetRoomId) return false;
  const sidebar = deps.getSidebarRight();
  if (sidebar === undefined) return false;

  const preferred = deps.getCurrentSidebarSessionId?.(room.roomId);
  const sessionId = resolveGroupWorkspaceSessionId(room, deps.getSessionCwd, preferred);
  if (sessionId === undefined) return false;

  const startRoomId = room.roomId;
  const requestSeq = beginGroupSidebarRequest();
  const isSuperseded = (): boolean => requestSeq !== latestGroupSidebarRequestSeq;
  const readySource = sidebar.ready ?? sidebar.mounted;
  const isCancelled = (): boolean =>
    isSuperseded() ||
    Boolean(deps.isNavigationCancelled?.()) ||
    deps.getActiveRoom()?.roomId !== startRoomId;
  const subscribeCancel = (listener: () => void): (() => void) => {
    const unsubNav = deps.subscribeNavigation?.(listener);
    const unsubReq = subscribeGroupSidebarRequest(listener);
    return () => {
      unsubNav?.();
      unsubReq();
    };
  };

  if (readySource.getSnapshot() !== sessionId) {
    if (deps.ensureSessionSummary !== undefined) {
      try {
        await deps.ensureSessionSummary(sessionId);
      } catch {
        return false;
      }
      if (isCancelled()) return true;
    }
    deps.selectGroupSidebarSession?.(startRoomId, sessionId);
    const mountResult = await waitForSidebarMounted(
      readySource,
      sessionId,
      deps.mountTimeoutMs ?? 2000,
      {
        isCancelled,
        subscribeCancel,
      },
    );
    if (mountResult === "cancelled" || isCancelled()) return true;
    if (mountResult !== "mounted" || readySource.getSnapshot() !== sessionId) return false;
  } else if (isCancelled()) {
    return true;
  } else {
    deps.selectGroupSidebarSession?.(startRoomId, sessionId);
  }

  const existingTabs = sidebar.tabsIn?.(sessionId) ?? [];
  const soleGuideTab =
    existingTabs.length === 1 && existingTabs[0]?.kind === "guide" ? existingTabs[0] : undefined;
  sidebar.openTabIn(sessionId, GROUP_MEMORY_TAB_KIND, {
    params: { roomId: startRoomId },
    ...(soleGuideTab !== undefined ? { replaceTab: soleGuideTab.id } : {}),
  });
  return true;
}

/**
 * Open or activate the Git changes tab inside Web's native right sidebar for the active Group Chat.
 */
export async function openGroupGitSidebar(
  deps: Pick<
    OpenGroupWorkspaceFileDeps,
    | "getActiveRoom"
    | "getSessionCwd"
    | "ensureSessionSummary"
    | "selectGroupSidebarSession"
    | "getCurrentSidebarSessionId"
    | "getSidebarRight"
    | "isNavigationCancelled"
    | "subscribeNavigation"
    | "mountTimeoutMs"
  >,
): Promise<boolean> {
  const room = deps.getActiveRoom();
  if (room === undefined || room.remote !== undefined) return false;
  const sidebar = deps.getSidebarRight();
  if (sidebar === undefined) return false;

  const preferred = deps.getCurrentSidebarSessionId?.(room.roomId);
  const sessionId = resolveGroupWorkspaceSessionId(room, deps.getSessionCwd, preferred);
  if (sessionId === undefined) return false;

  const startRoomId = room.roomId;
  const requestSeq = beginGroupSidebarRequest();
  const isSuperseded = (): boolean => requestSeq !== latestGroupSidebarRequestSeq;
  const readySource = sidebar.ready ?? sidebar.mounted;
  const isCancelled = (): boolean =>
    isSuperseded() ||
    Boolean(deps.isNavigationCancelled?.()) ||
    deps.getActiveRoom()?.roomId !== startRoomId;
  const subscribeCancel = (listener: () => void): (() => void) => {
    const unsubNav = deps.subscribeNavigation?.(listener);
    const unsubReq = subscribeGroupSidebarRequest(listener);
    return () => {
      unsubNav?.();
      unsubReq();
    };
  };

  if (readySource.getSnapshot() !== sessionId) {
    if (deps.ensureSessionSummary !== undefined) {
      try {
        await deps.ensureSessionSummary(sessionId);
      } catch {
        return false;
      }
      if (isCancelled()) return true;
    }
    deps.selectGroupSidebarSession?.(startRoomId, sessionId);
    const mountResult = await waitForSidebarMounted(
      readySource,
      sessionId,
      deps.mountTimeoutMs ?? 2000,
      {
        isCancelled,
        subscribeCancel,
      },
    );
    if (mountResult === "cancelled" || isCancelled()) return true;
    if (mountResult !== "mounted" || readySource.getSnapshot() !== sessionId) return false;
  } else if (isCancelled()) {
    return true;
  } else {
    deps.selectGroupSidebarSession?.(startRoomId, sessionId);
  }

  const existingTabs = sidebar.tabsIn?.(sessionId) ?? [];
  const soleGuideTab =
    existingTabs.length === 1 && existingTabs[0]?.kind === "guide" ? existingTabs[0] : undefined;
  sidebar.openTabIn(sessionId, GIT_TAB_KIND, {
    params: { section: "changes" },
    ...(soleGuideTab !== undefined ? { replaceTab: soleGuideTab.id } : {}),
  });
  return true;
}

function isExplicitDirectoryPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  if (normalized === ".") return true;
  return normalized.endsWith("/") && normalized.replace(/\/+$/u, "") !== "";
}

/**
 * Open a Markdown file, video, image, directory link, or attachment from a Group Chat message:
 * - `external` / `reveal`: resolves the workspace path and calls `session/openWorkspacePath`.
 * - default (in-app): when `selectGroupSidebarSession` is provided, stays inside Group Chat,
 *   binds the right workspace sidebar to the target member session, and opens either the Files
 *   tab (directories) or Document/Media/Image Preview (files, optionally scrolled to `line`).
 *   Falls back to jumping to the member's native thread only when in-place sidebar binding is
 *   unavailable.
 */
export async function openGroupWorkspaceFile(
  deps: OpenGroupWorkspaceFileDeps,
  path: string,
  options?: GroupOpenFileOptions,
): Promise<void> {
  if (!isSafeGroupFilePath(path)) {
    throw new Error("Unsupported file path.");
  }
  const room = deps.getActiveRoom();
  if (room?.remote !== undefined && room.remote.filePreview !== true) {
    throw new Error("File preview is unavailable for this remote room.");
  }
  const rawThreadId = options?.threadId ?? resolveGroupWorkspaceSessionId(room, deps.getSessionCwd);
  if (!rawThreadId) {
    throw new Error("No group member session available to open this file.");
  }
  const sessionId = rawThreadId as SessionId;
  const cwd = options?.cwd ?? deps.getSessionCwd(sessionId) ?? room?.defaultCwd;

  if (options?.external || options?.reveal) {
    if (room?.remote !== undefined) {
      throw new Error("Opening Host files requires a local session.");
    }
    let absolutePath = resolveWorkspacePath(cwd, path);
    if (!options.reveal || !isAbsoluteWorkspacePath(absolutePath)) {
      const meta = await deps.workspaceFiles.stat(sessionId, path);
      if (!meta.ok) throw new Error(meta.error.message);
      absolutePath = meta.value.absolutePath;
    }
    if (!isSafeGroupFilePath(absolutePath)) {
      throw new Error("Unsupported file path.");
    }
    await allowNativeForegroundHandoff();
    const result = await deps.openWorkspacePath({
      sessionId,
      path: absolutePath,
      ...(options.reveal ? { action: "reveal" } : {}),
    });
    if (!result.ok) throw new Error(result.error.message);
    return;
  }

  const sidebar = deps.getSidebarRight();
  if (sidebar === undefined) {
    throw new GroupSidebarUnavailableError();
  }

  const startRoomId = room?.roomId;
  const inPlace = deps.selectGroupSidebarSession !== undefined;
  const requestSeq = beginGroupSidebarRequest();
  const isSuperseded = (): boolean => requestSeq !== latestGroupSidebarRequestSeq;
  const readySource = sidebar.ready ?? sidebar.mounted;
  const isCancelled = (): boolean =>
    isSuperseded() ||
    Boolean(deps.isNavigationCancelled?.()) ||
    (inPlace && startRoomId !== undefined && deps.getActiveRoom()?.roomId !== startRoomId);
  const subscribeCancel = (listener: () => void): (() => void) => {
    const unsubNav = deps.subscribeNavigation?.(listener);
    const unsubReq = subscribeGroupSidebarRequest(listener);
    return () => {
      unsubNav?.();
      unsubReq();
    };
  };

  if (inPlace) {
    if (readySource.getSnapshot() !== sessionId) {
      if (deps.ensureSessionSummary !== undefined) {
        try {
          await deps.ensureSessionSummary(sessionId);
        } catch (error) {
          if (isCancelled()) return;
          throw error;
        }
        if (isCancelled()) return;
      }
      deps.selectGroupSidebarSession(startRoomId, sessionId);
    } else {
      // Always record the explicit target session even when already ready so late
      // session-list updates for another member cannot overwrite the active preview.
      deps.selectGroupSidebarSession(startRoomId, sessionId);
    }
  } else if (readySource.getSnapshot() !== sessionId || deps.isNavigationCancelled?.()) {
    if (room !== undefined) {
      deps.jumpToMemberThread(room.roomId, rawThreadId);
    } else {
      deps.openNativeThread(rawThreadId);
    }
  }

  const mountResult = await waitForSidebarMounted(
    readySource,
    sessionId,
    deps.mountTimeoutMs ?? 2000,
    {
      isCancelled,
      subscribeCancel,
    },
  );
  if (mountResult === "cancelled" || isCancelled()) return;
  if (mountResult === "timeout") {
    throw new GroupFileOpenTimeoutError();
  }
  if (readySource.getSnapshot() !== sessionId || isCancelled()) return;

  if (options?.line === undefined && isExplicitDirectoryPath(path)) {
    sidebar.openTabIn(sessionId, "files", {
      params: { directory: path },
    });
    return;
  }

  // Only strip an absolute path against the target session's own known cwd; never use a
  // pre-hydration room fallback cwd, which would mis-relativize nested worktree paths.
  sidebar.openResourceIn(
    sessionId,
    fileAddressFor(sessionId, deps.getSessionCwd(sessionId), path),
    options?.line === undefined ? undefined : { params: { line: options.line } },
  );
}
