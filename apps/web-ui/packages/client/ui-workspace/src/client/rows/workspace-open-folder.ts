/** Platform label and eligibility helpers for opening a local workspace folder. */

export type OpenLocalFolderLabelKey =
  "menu.openInFinder" | "menu.openInExplorer" | "menu.openLocalFolder";

export interface PlatformEnvironment {
  readonly documentPlatform?: string | null;
  readonly documentOs?: string | null;
  readonly hasWindowsTitlebar?: boolean;
  readonly navigatorPlatform?: string;
  readonly userAgent?: string;
}

/** Pick the OS-native file manager menu label key for the current desktop environment. */
export function resolveOpenLocalFolderLabelKey(env?: PlatformEnvironment): OpenLocalFolderLabelKey {
  const docPlatform =
    env !== undefined
      ? env.documentPlatform
      : typeof document !== "undefined"
        ? document.documentElement.getAttribute("data-platform")
        : null;
  const docOs =
    env !== undefined
      ? env.documentOs
      : typeof document !== "undefined"
        ? document.documentElement.getAttribute("data-dsh-os")
        : null;
  const hasWinTitlebar =
    env !== undefined
      ? env.hasWindowsTitlebar === true
      : typeof document !== "undefined" &&
        document.documentElement.hasAttribute("data-windows-titlebar");

  if (docPlatform === "darwin" || docOs === "darwin") return "menu.openInFinder";
  if (docPlatform === "win32" || docOs === "win32" || hasWinTitlebar) return "menu.openInExplorer";

  const navPlatform =
    env !== undefined
      ? (env.navigatorPlatform ?? "")
      : typeof navigator !== "undefined"
        ? navigator.platform
        : "";
  const ua =
    env !== undefined
      ? (env.userAgent ?? "")
      : typeof navigator !== "undefined"
        ? navigator.userAgent
        : "";

  if (/Mac|Darwin/iu.test(navPlatform) || /Mac OS X/iu.test(ua)) return "menu.openInFinder";
  if (/Win/iu.test(navPlatform) || /Windows/iu.test(ua)) return "menu.openInExplorer";
  return "menu.openLocalFolder";
}

export interface WorkspaceOpenFolderEligibility {
  readonly isRemoteWorkspace: boolean;
  readonly hasWorkspaceId: boolean;
  readonly folderPaths: readonly string[];
  readonly isLoopbackHost: boolean;
  readonly isRelayV2: boolean;
  readonly hasHandler: boolean;
}

/**
 * Show the local folder entry only for a real local workspace with at least one folder
 * when connected directly to the local Host (never for remote workspaces or remote/relay clients).
 */
export function canOpenWorkspaceLocalFolder(input: WorkspaceOpenFolderEligibility): boolean {
  return (
    !input.isRemoteWorkspace &&
    input.hasWorkspaceId &&
    input.folderPaths.length > 0 &&
    input.isLoopbackHost &&
    !input.isRelayV2 &&
    input.hasHandler
  );
}

/** Return the ordered folder paths of a workspace group, falling back to `cwd`. */
export function resolveWorkspaceFolderPaths(group: {
  readonly rootPaths?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
}): readonly string[] {
  if (group.rootPaths && group.rootPaths.length > 0) return group.rootPaths;
  return group.cwd !== undefined && group.cwd.trim() !== "" ? [group.cwd] : [];
}

/** Build the per-row folder opener callback when eligible, or `undefined` to hide the menu item. */
export function buildWorkspaceOpenDirectoryHandler<W extends string>(
  group: {
    readonly remote?: unknown;
    readonly workspaceId?: W | undefined;
    readonly rootPaths?: readonly string[] | undefined;
    readonly cwd?: string | undefined;
  },
  canOpenLocalFolder: boolean,
  openWorkspaceDirectory?: (workspaceId: W, path?: string) => void,
): ((folderPath: string) => void) | undefined {
  if (
    !canOpenWorkspaceLocalFolder({
      isRemoteWorkspace: Boolean(group.remote),
      hasWorkspaceId: group.workspaceId !== undefined,
      folderPaths: resolveWorkspaceFolderPaths(group),
      isLoopbackHost: canOpenLocalFolder,
      isRelayV2: false,
      hasHandler: openWorkspaceDirectory !== undefined,
    })
  ) {
    return undefined;
  }
  const workspaceId = group.workspaceId!;
  return (folderPath) => openWorkspaceDirectory!(workspaceId, folderPath);
}

export type OpenLocalFolderFailureReason = "missing" | "unavailable" | "failed";

/** Map a directory-open failure to a localized reason key without exposing raw server text. */
export function resolveOpenLocalFolderFailureReason(error: unknown): OpenLocalFolderFailureReason {
  const code =
    typeof error === "object" && error !== null
      ? "rpcError" in error &&
        typeof error.rpcError === "object" &&
        error.rpcError !== null &&
        "code" in error.rpcError
        ? error.rpcError.code
        : "code" in error
          ? error.code
          : undefined
      : undefined;
  if (code === "workspace/invalid-path") return "missing";
  if (code === "workspace/open-unavailable" || code === "session/open-unavailable") {
    return "unavailable";
  }
  if (error instanceof Error && /does not exist or is not a directory/iu.test(error.message)) {
    return "missing";
  }
  return "failed";
}

/** Extract the root index from an `open-root:<index>` menu item id. */
export function parseOpenRootMenuIndex(id: string): number | undefined {
  if (!id.startsWith("open-root:")) return undefined;
  const idx = Number.parseInt(id.slice("open-root:".length), 10);
  return Number.isInteger(idx) && idx >= 0 ? idx : undefined;
}
