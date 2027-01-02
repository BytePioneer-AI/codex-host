/** Register workspace download slots and unified URL/Blob download hooks. */
import {
  SIDEBAR_BROWSER_DOWNLOAD_BRIDGE_SYMBOL,
  type SidebarBrowserDownloadEventHandler,
} from "@codexhost/shared-contracts/sidebar-browser";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import { allowNativeForegroundHandoff } from "@deepseek-ai/dsh-client-store";
import {
  registerUnifiedBlobDownloadHandler,
  type SaveExportedBlobOutcome,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { DownloadItem } from "./workspace-download-model.ts";
import { setActiveWorkspaceDownloads } from "./download-dispatch.ts";
import {
  LazyDocumentDownloadAction,
  LazyDocumentOpenWith,
  type LazyDocumentDownloadActionFace,
  type LazyDocumentOpenWithFace,
} from "./LazyDocumentActions.tsx";
import { OpenFolderButton, type OpenFolderFace } from "./OpenFolderButton.tsx";
import { LazyDownloadTray, type LazyDownloadTrayFace } from "./LazyDownloadTray.tsx";
import { LazyWorkspaceDownloadManager } from "./workspace-downloads-loader.ts";

/** Translate a settled `WorkspaceDownloadManager.saveBlob` item into a Blob save outcome. */
export function resolveWorkspaceBlobSaveOutcome(
  item: Pick<DownloadItem, "phase" | "errorDetail" | "transport" | "destination"> | undefined,
): SaveExportedBlobOutcome {
  if (item?.phase === "cancelled") return "cancelled";
  if (item?.phase === "ready_action") return "pending_user_action";
  if (item?.phase === "failed") {
    throw new Error(item.errorDetail || "Download failed");
  }
  // Native iOS shell `finish()` returns immediately after presenting the share sheet without awaiting
  // user save/dismissal, whereas browser Web Share awaits `navigator.share()` before completing.
  if (item?.transport === "mobile-shell" && item.destination === "share_sheet") {
    return "pending_user_action";
  }
  return "saved";
}

export function registerWorkspaceDownloads(
  ctx: ClientContext,
  ns: "codexhostImport",
): LazyWorkspaceDownloadManager {
  const downloads = new LazyWorkspaceDownloadManager();
  ctx.effect(() => () => downloads.dispose(), "ui-codexhost: workspace downloads");
  ctx.effect(
    () => setActiveWorkspaceDownloads(downloads),
    "ui-codexhost: active workspace downloads",
  );
  ctx.effect(
    () =>
      registerUnifiedBlobDownloadHandler(async ({ blob, fileName, mimeType, signal }) => {
        if (signal?.aborted) return "cancelled";
        const manager = await downloads.load();
        if (signal?.aborted) return "cancelled";
        if (manager === null) throw new Error("Download manager unavailable");
        const id = await manager.saveBlob({
          blob,
          fileName,
          ...(mimeType !== undefined ? { mimeType } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
        return resolveWorkspaceBlobSaveOutcome(
          manager.getSnapshot().items.find((entry) => entry.id === id),
        );
      }),
    "ui-codexhost: unified blob downloads",
  );
  ctx.effect(() => {
    type BridgeGlobal = typeof globalThis & {
      [SIDEBAR_BROWSER_DOWNLOAD_BRIDGE_SYMBOL]?: SidebarBrowserDownloadEventHandler;
    };
    const host = globalThis as BridgeGlobal;
    // Serialize events per downloadId while lazy-loading so `started` always lands before `completed`/`failed`.
    let pendingQueue: Promise<void> = Promise.resolve();
    const handler: SidebarBrowserDownloadEventHandler = (event) => {
      const peeked = downloads.peek();
      if (peeked !== undefined) {
        peeked.handleSidebarBrowserDownloadEvent(event);
        return;
      }
      pendingQueue = pendingQueue
        .then(async () => {
          const manager = await downloads.load();
          manager?.handleSidebarBrowserDownloadEvent(event);
        })
        .catch(() => undefined);
    };
    host[SIDEBAR_BROWSER_DOWNLOAD_BRIDGE_SYMBOL] = handler;
    return () => {
      if (host[SIDEBAR_BROWSER_DOWNLOAD_BRIDGE_SYMBOL] === handler) {
        delete host[SIDEBAR_BROWSER_DOWNLOAD_BRIDGE_SYMBOL];
      }
    };
  }, "ui-codexhost: sidebar browser downloads");
  ctx.slots.inject("shell.overlay", () =>
    ctx.slots.register(
      {
        name: "shell.overlay",
        id: "codexhost.download-tray",
        locale: ns,
        inject: (): LazyDownloadTrayFace => ({ downloads }),
      },
      LazyDownloadTray,
    ),
  );
  const openPath: LazyDocumentOpenWithFace["openPath"] = async ({ sessionId, ...request }) => {
    await allowNativeForegroundHandoff();
    return ctx.remote.session.openWorkspacePath({ sessionId: sessionId as SessionId, ...request });
  };
  ctx.slots.inject("sidebar.right.tab.files.actions", () =>
    ctx.slots.register(
      {
        name: "sidebar.right.tab.files.actions",
        id: "codexhost-open-folder",
        locale: ns,
        inject: (sessionId): OpenFolderFace => ({
          revealFolder: (path) => openPath({ sessionId, path, action: "reveal" }),
        }),
      },
      OpenFolderButton,
    ),
  );
  ctx.slots.inject("sidebar.right.tab.document.actions", () =>
    ctx.slots.register(
      {
        name: "sidebar.right.tab.document.actions",
        id: "codexhost-open-with",
        locale: ns,
        inject: (): LazyDocumentOpenWithFace => ({
          downloads,
          listApplications: (path, signal) =>
            ctx.remote.session.workspacePathApplications({ path }, signal),
          openPath,
        }),
      },
      LazyDocumentOpenWith,
    ),
  );
  ctx.slots.inject("sidebar.right.tab.document.unpreviewable", () =>
    ctx.slots.register(
      {
        name: "sidebar.right.tab.document.unpreviewable",
        id: "codexhost-download-action",
        locale: ns,
        inject: (): LazyDocumentDownloadActionFace => ({ downloads }),
      },
      LazyDocumentDownloadAction,
    ),
  );
  return downloads;
}
