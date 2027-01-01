/**
 * Load document preview download / Open With controls together with
 * `WorkspaceDownloadManager` only when a right-sidebar document tab renders.
 */
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { DocumentDownloadActionFace } from "./DocumentDownload.tsx";
import type { DocumentOpenWithFace } from "./DocumentOpenWith.tsx";
import type { WorkspaceDownloadManager } from "./workspace-downloads.ts";
import {
  isLazyWorkspaceDownloadManager,
  type WorkspaceDownloadHandle,
} from "./workspace-downloads-loader.ts";

const loadDocumentOpenWith = () => import("./DocumentOpenWith.tsx");
const LoadedDocumentOpenWith = lazy(async () => ({
  default: (await loadDocumentOpenWith()).DocumentOpenWith,
}));

const loadDocumentDownload = () => import("./DocumentDownload.tsx");
const LoadedDocumentDownloadAction = lazy(async () => ({
  default: (await loadDocumentDownload()).DocumentDownloadAction,
}));

export type LazyDocumentOpenWithFace = Omit<DocumentOpenWithFace, "downloads"> & {
  readonly downloads: WorkspaceDownloadHandle;
};

export type LazyDocumentDownloadActionFace = Omit<DocumentDownloadActionFace, "downloads"> & {
  readonly downloads: WorkspaceDownloadHandle;
};

// Undefined while loading, null when the preview cannot offer downloads.
function useResolvedDownloads(
  handle: WorkspaceDownloadHandle,
  prefetchComponent: () => Promise<unknown>,
): WorkspaceDownloadManager | null | undefined {
  const [resolved, setResolved] = useState<WorkspaceDownloadManager | null | undefined>(() =>
    isLazyWorkspaceDownloadManager(handle) ? handle.peek() : handle,
  );

  useEffect(() => {
    if (!isLazyWorkspaceDownloadManager(handle)) {
      setResolved(handle);
      return;
    }
    const existing = handle.peek();
    if (existing !== undefined) {
      setResolved(existing);
      return;
    }
    let alive = true;
    void Promise.all([handle.load(), prefetchComponent()]).then(
      ([loaded]) => {
        if (alive && loaded !== null) setResolved(loaded);
      },
      () => {
        if (alive) setResolved(null);
      },
    );
    return () => {
      alive = false;
    };
  }, [handle, prefetchComponent]);

  return resolved;
}

export function LazyDocumentOpenWith({
  downloads,
  ...rest
}: PropsRuntime<"sidebar.right.tab.document.actions"> &
  PropsLocale<"codexhostImport"> &
  LazyDocumentOpenWithFace): ReactNode {
  const resolved = useResolvedDownloads(downloads, loadDocumentOpenWith);
  if (resolved === null) return <span role="status">{rest.t("file.download.loadFailed")}</span>;
  if (resolved === undefined) return null;
  return (
    <Suspense fallback={null}>
      <LoadedDocumentOpenWith {...rest} downloads={resolved} />
    </Suspense>
  );
}

export function LazyDocumentDownloadAction({
  downloads,
  ...rest
}: PropsRuntime<"sidebar.right.tab.document.unpreviewable"> &
  PropsLocale<"codexhostImport"> &
  LazyDocumentDownloadActionFace): ReactNode {
  const resolved = useResolvedDownloads(downloads, loadDocumentDownload);
  // The preview header reports load failures for both slots.
  if (!resolved) return null;
  return (
    <Suspense fallback={null}>
      <LoadedDocumentDownloadAction {...rest} downloads={resolved} />
    </Suspense>
  );
}
