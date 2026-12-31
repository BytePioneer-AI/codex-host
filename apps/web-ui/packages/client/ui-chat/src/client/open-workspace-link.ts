import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-files/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar-right/client";
import type { WorkspaceFileChangeEvidence } from "@deepseek-ai/dsh-api-workspace-files/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { fileAddressFor, resolveWorkspacePath } from "@deepseek-ai/dsh-util-workspace-path";

/** Expand only authored chat paths. Workspace file names can contain a literal "~" directory. */
export function resolveChatFilePath(path: string, home: string | undefined): string {
  if (!home || !/^~[/\\]/u.test(path)) {
    return path;
  }
  return resolveWorkspacePath(home, path.replace(/^~[/\\]+/u, ""));
}

function isExplicitDirectoryPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  if (normalized === ".") return true;
  return normalized.endsWith("/") && normalized.replace(/\/+$/u, "") !== "";
}

export function openWorkspaceLink(
  sidebar: Pick<Context["sidebarRight"], "mounted" | "openTabIn" | "openResourceIn">,
  sessionId: SessionId,
  cwd: string | undefined,
  path: string,
  line?: number,
  change?: WorkspaceFileChangeEvidence,
): void {
  if (sidebar.mounted.getSnapshot() !== sessionId) return;
  if (line === undefined && change === undefined && isExplicitDirectoryPath(path)) {
    sidebar.openTabIn(sessionId, "files", { params: { directory: path } });
    return;
  }
  sidebar.openResourceIn(
    sessionId,
    fileAddressFor(sessionId, cwd, path),
    line === undefined && change === undefined
      ? undefined
      : {
          params: {
            ...(line === undefined ? {} : { line }),
            ...(change === undefined ? {} : { change }),
          },
        },
  );
}
