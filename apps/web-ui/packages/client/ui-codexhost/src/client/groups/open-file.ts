import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-api-remotes/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-files/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  fileAddressFor,
  isAbsoluteWorkspacePath,
  resolveWorkspacePath,
} from "@deepseek-ai/dsh-util-workspace-path";
import type { GroupRoom } from "@codexhost/shared-contracts";
import { isSafeGroupFilePath, type GroupOpenFileOptions } from "./GroupMessageMarkdown.tsx";

export type GroupSidebarRightFace = Pick<
  ClientContext["sidebarRight"],
  "mounted" | "openTabIn" | "openResourceIn"
>;

export type SidebarMountWaitResult = "mounted" | "cancelled" | "timeout";

export class GroupFileOpenTimeoutError extends Error {
  readonly code = "group/sidebar-mount-timeout";

  constructor(message = "Timed out waiting for the right sidebar to load.") {
    super(message);
    this.name = "GroupFileOpenTimeoutError";
  }
}

export interface OpenGroupWorkspaceFileDeps {
  readonly getActiveRoom: () => GroupRoom | undefined;
  readonly getSessionCwd: (sessionId: SessionId) => string | undefined;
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
 * Open a Markdown file link or attachment from a Group Chat message:
 * - `external` / `reveal`: resolves the workspace path and calls `session/openWorkspacePath`.
 * - default (in-app): jumps to the member's native thread (preserving the return-to-group banner),
 *   waits for the right sidebar to mount that session, and opens either the Files tab (directories)
 *   or Document Preview (files, optionally scrolled to `line`).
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
  const rawThreadId =
    options?.threadId ??
    room?.members.find((m) => m.status !== "removed")?.threadId ??
    room?.members[0]?.threadId;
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
    throw new Error("Right sidebar is unavailable.");
  }

  const statPromise = deps.workspaceFiles.stat(sessionId, path);
  if (sidebar.mounted.getSnapshot() !== sessionId || deps.isNavigationCancelled?.()) {
    if (room !== undefined) {
      deps.jumpToMemberThread(room.roomId, rawThreadId);
    } else {
      deps.openNativeThread(rawThreadId);
    }
  }

  const [meta, mountResult] = await Promise.all([
    statPromise,
    waitForSidebarMounted(sidebar.mounted, sessionId, deps.mountTimeoutMs ?? 2000, {
      isCancelled: deps.isNavigationCancelled,
      subscribeCancel: deps.subscribeNavigation,
    }),
  ]);
  if (mountResult === "cancelled") return;
  if (mountResult === "timeout") {
    throw new GroupFileOpenTimeoutError();
  }
  if (sidebar.mounted.getSnapshot() !== sessionId || deps.isNavigationCancelled?.()) return;

  if (
    !meta.ok &&
    meta.error.code === "workspace-file/not-regular-file" &&
    meta.error.details.kind === "directory"
  ) {
    sidebar.openTabIn(sessionId, "files", {
      params: { directory: meta.error.details.path },
    });
    return;
  }

  sidebar.openResourceIn(
    sessionId,
    fileAddressFor(sessionId, cwd, path),
    options?.line === undefined ? undefined : { params: { line: options.line } },
  );
}
