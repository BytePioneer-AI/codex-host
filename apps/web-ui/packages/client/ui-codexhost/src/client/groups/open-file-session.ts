/** Lightweight helper to resolve the backing workspace Session for a Group Room. */
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { GroupRoom } from "@codexhost/shared-contracts";

/**
 * Pick the backing Session for a Group Room's right workspace sidebar.
 * Prefers an explicitly requested member thread (when still in the room), then a non-removed
 * member whose cwd matches `room.defaultCwd`, then the first non-removed member.
 */
export function resolveGroupWorkspaceSessionId(
  room: GroupRoom | undefined,
  getSessionCwd: (sessionId: SessionId) => string | undefined,
  preferredThreadId?: string | undefined,
): SessionId | undefined {
  if (room === undefined) return undefined;
  if (room.remote !== undefined && room.remote.filePreview !== true) return undefined;
  if (preferredThreadId !== undefined) {
    const preferredActive = room.members.find(
      (m) => m.status !== "removed" && m.threadId === preferredThreadId,
    );
    if (preferredActive !== undefined) return preferredActive.threadId as SessionId;
    const preferredAny = room.members.find((m) => m.threadId === preferredThreadId);
    if (preferredAny !== undefined) return preferredAny.threadId as SessionId;
  }
  const activeMembers = room.members.filter((m) => m.status !== "removed");
  const matchingDefaultCwd = activeMembers.find(
    (m) => getSessionCwd(m.threadId as SessionId) === room.defaultCwd,
  );
  const chosen = matchingDefaultCwd ?? activeMembers[0] ?? room.members[0];
  return chosen === undefined ? undefined : (chosen.threadId as SessionId);
}

export function openGroupExternalLink(
  options: {
    readonly linkOpening: "sidebar" | "new-tab";
    readonly browserAvailable: boolean;
    readonly openInSidebar: (url: string) => Promise<boolean>;
    readonly openExternal: (url: string) => void;
  },
  url: string,
): void {
  if (options.linkOpening !== "sidebar" || !options.browserAvailable) {
    options.openExternal(url);
    return;
  }
  openGroupLinkInSidebarWithFallback(options.openInSidebar, options.openExternal, url);
}

export function openGroupLinkInSidebarWithFallback(
  openInSidebar: (url: string) => Promise<boolean>,
  openExternal: (url: string) => void,
  url: string,
): void {
  void openInSidebar(url)
    .then((handled) => {
      if (!handled) openExternal(url);
    })
    .catch(() => openExternal(url));
}
