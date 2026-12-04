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
import type { GroupOpenFileOptions } from "./GroupTimeline.tsx";

export type GroupSidebarRightFace = Pick<
  ClientContext["sidebarRight"],
  "mounted" | "openTabIn" | "openResourceIn"
>;

export interface OpenGroupWorkspaceFileDeps {
  readonly getActiveRoom: () => GroupRoom | undefined;
  readonly getSessionCwd: (sessionId: SessionId) => string | undefined;
  readonly jumpToMemberThread: (roomId: string, threadId: string) => void;
  readonly openNativeThread: (threadId: string) => void;
  readonly workspaceFiles: Pick<ClientContext["remote"]["workspaceFiles"], "stat">;
  readonly openWorkspacePath: ClientContext["remote"]["session"]["openWorkspacePath"];
  readonly getSidebarRight: () => GroupSidebarRightFace | undefined;
  readonly mountTimeoutMs?: number | undefined;
}

/**
 * Wait until `sidebarRight.mounted` equals `sessionId`, resolving `false` on timeout.
 * Leaving the Group Chat main panel unmounts the group view and mounts the target member
 * session's right sidebar asynchronously on the next render pass.
 */
export function waitForSidebarMounted(
  mounted: GroupSidebarRightFace["mounted"],
  sessionId: SessionId,
  timeoutMs = 2000,
): Promise<boolean> {
  if (mounted.getSnapshot() === sessionId) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe();
      resolve(ok);
    };
    const unsubscribe = mounted.subscribe(() => {
      if (mounted.getSnapshot() === sessionId) {
        finish(true);
      }
    });
    if (mounted.getSnapshot() === sessionId) {
      finish(true);
      return;
    }
    timer = setTimeout(() => finish(mounted.getSnapshot() === sessionId), timeoutMs);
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
  const room = deps.getActiveRoom();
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
    let absolutePath = resolveWorkspacePath(cwd, path);
    if (!options.reveal || !isAbsoluteWorkspacePath(absolutePath)) {
      const meta = await deps.workspaceFiles.stat(sessionId, path);
      if (!meta.ok) throw new Error(meta.error.message);
      absolutePath = meta.value.absolutePath;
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
  if (sidebar.mounted.getSnapshot() !== sessionId) {
    if (room !== undefined) {
      deps.jumpToMemberThread(room.roomId, rawThreadId);
    } else {
      deps.openNativeThread(rawThreadId);
    }
  }

  const [meta, mounted] = await Promise.all([
    statPromise,
    waitForSidebarMounted(sidebar.mounted, sessionId, deps.mountTimeoutMs ?? 2000),
  ]);
  if (!mounted || sidebar.mounted.getSnapshot() !== sessionId) return;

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
