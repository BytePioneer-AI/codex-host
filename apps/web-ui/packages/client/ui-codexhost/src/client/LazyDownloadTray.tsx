/** Load the floating workspace download progress tray only when downloads are present. */
import { lazy, Suspense, useSyncExternalStore, type ReactNode } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import {
  isLazyWorkspaceDownloadManager,
  type WorkspaceDownloadHandle,
} from "./workspace-downloads-loader.ts";

const LoadedDownloadTray = lazy(async () => ({
  default: (await import("./DownloadTray.tsx")).DownloadTray,
}));

export interface LazyDownloadTrayFace {
  readonly downloads: WorkspaceDownloadHandle;
}

export type LazyDownloadTrayProps = LazyDownloadTrayFace & PropsLocale<"codexhostImport">;

/**
 * Subscribe to the download handle eagerly and defer `DownloadTray` UI/styles
 * until at least one workspace download entry exists.
 */
export function LazyDownloadTray({ downloads, ...rest }: LazyDownloadTrayProps): ReactNode {
  const state = useSyncExternalStore(
    downloads.subscribe,
    downloads.getSnapshot,
    downloads.getSnapshot,
  );
  if (state.items.length === 0) return null;
  const resolved = isLazyWorkspaceDownloadManager(downloads) ? downloads.peek() : downloads;
  if (resolved === undefined) return null;
  return (
    <Suspense fallback={null}>
      <LoadedDownloadTray {...rest} downloads={resolved} />
    </Suspense>
  );
}
