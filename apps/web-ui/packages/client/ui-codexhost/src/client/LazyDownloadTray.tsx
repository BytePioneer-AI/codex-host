import { useSyncExternalStore, type ReactNode } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { LazyWorkspaceDownloadManager } from "./workspace-downloads-loader.ts";

export interface LazyDownloadTrayFace {
  readonly downloads: LazyWorkspaceDownloadManager;
}

export type LazyDownloadTrayProps = LazyDownloadTrayFace & PropsLocale<"codexhostImport">;

export function LazyDownloadTray({ downloads, ...rest }: LazyDownloadTrayProps): ReactNode {
  const feature = useSyncExternalStore(
    downloads.subscribe,
    downloads.getTraySnapshot,
    downloads.getTraySnapshot,
  );
  if (!feature) return null;
  return <feature.Tray {...rest} downloads={feature.manager} />;
}
