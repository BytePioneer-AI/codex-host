/** Load the floating workspace download progress tray only when downloads are present. */
import { lazy, Suspense, useSyncExternalStore, type ReactNode } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { DownloadTrayFace } from "./DownloadTray.tsx";

const LoadedDownloadTray = lazy(async () => ({
  default: (await import("./DownloadTray.tsx")).DownloadTray,
}));

export type LazyDownloadTrayProps = DownloadTrayFace & PropsLocale<"codexhostImport">;

/**
 * Subscribe to the download manager eagerly and defer `DownloadTray` UI/styles
 * until at least one workspace download entry exists.
 */
export function LazyDownloadTray(props: LazyDownloadTrayProps): ReactNode {
  const state = useSyncExternalStore(
    props.downloads.subscribe,
    props.downloads.getSnapshot,
    props.downloads.getSnapshot,
  );
  if (state.items.length === 0) return null;
  return (
    <Suspense fallback={null}>
      <LoadedDownloadTray {...props} />
    </Suspense>
  );
}
