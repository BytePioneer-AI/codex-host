/** Load the interactive SSH auth prompt modal only when a prompt is queued. */
import { lazy, Suspense, useSyncExternalStore, type ReactNode } from "react";
import type { PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { RemotePeerSshAuthModalFace } from "./remote-peer-ssh-auth-controller.ts";

const LoadedRemotePeerSshAuthModal = lazy(async () => ({
  default: (await import("./RemotePeerSshAuthModal.tsx")).RemotePeerSshAuthModal,
}));

export type LazyRemotePeerSshAuthModalProps = PropsRuntime<"shell.overlay"> &
  PropsLocale<"codexhostImport"> &
  RemotePeerSshAuthModalFace;

/**
 * Watch the SSH auth queue eagerly and defer `RemotePeerSshAuthModal`
 * (and its Remote Peers styling/helpers) until an SSH prompt arrives.
 */
export function LazyRemotePeerSshAuthModal(props: LazyRemotePeerSshAuthModalProps): ReactNode {
  const { queue } = useSyncExternalStore(
    props.controller.subscribe,
    props.controller.getSnapshot,
    props.controller.getSnapshot,
  );
  if (queue.length === 0) return null;
  return (
    <Suspense fallback={null}>
      <LoadedRemotePeerSshAuthModal {...props} />
    </Suspense>
  );
}
