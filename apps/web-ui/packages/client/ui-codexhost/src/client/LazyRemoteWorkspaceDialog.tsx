/** Load the Create Workspace / Remote Workspace modal only when opened. */
import { lazy, Suspense, useSyncExternalStore, type ReactNode } from "react";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { RemoteWorkspaceDialogFace } from "./remote-workspace-dialog-controller.ts";

const LoadedRemoteWorkspaceDialog = lazy(async () => ({
  default: (await import("./RemoteWorkspaceDialog.tsx")).RemoteWorkspaceDialog,
}));

export type LazyRemoteWorkspaceDialogProps = PropsRuntime<"shell.overlay"> &
  PropsLocale<"codexhostImport"> &
  RemoteWorkspaceDialogFace;

/**
 * Subscribe to the dialog controller eagerly and defer `RemoteWorkspaceDialog`
 * (and `WorkspaceDirectoryBrowser`) until the user opens the modal.
 */
export function LazyRemoteWorkspaceDialog(props: LazyRemoteWorkspaceDialogProps): ReactNode {
  const { open } = useSyncExternalStore(
    props.controller.subscribe,
    props.controller.getSnapshot,
    props.controller.getSnapshot,
  );
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <LoadedRemoteWorkspaceDialog {...props} />
    </Suspense>
  );
}
