/** Load Group Chat overlay modals/toasts only when a create/rename/delete modal or toast activates. */
import { lazy, Suspense, useCallback, useSyncExternalStore, type ReactNode } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { GroupOverlaysFace } from "./GroupOverlays.tsx";

const LoadedGroupOverlays = lazy(async () => ({
  default: (await import("./GroupOverlays.tsx")).GroupOverlays,
}));

export type LazyGroupOverlaysProps = GroupOverlaysFace & PropsLocale<"codexhostGroups">;

/**
 * Watch `groupStore` modal/toast flags eagerly and defer `GroupOverlays` (plus `GroupEditorModal`)
 * until the user actually triggers a group modal or toast.
 */
export function LazyGroupOverlays(props: LazyGroupOverlaysProps): ReactNode {
  const { groupStore } = props;
  const subscribe = useCallback(
    (listener: () => void) => groupStore.store.subscribe(listener),
    [groupStore],
  );
  const getHasOverlay = useCallback((): boolean => {
    const snap = groupStore.store.getSnapshot();
    return (
      snap.createModalOpen ||
      snap.startConversationRoomId !== null ||
      snap.addMemberRoomId !== null ||
      snap.addSessionToGroupId !== null ||
      snap.renameRoomId !== null ||
      snap.deleteRoomId !== null ||
      snap.hideToastSeq !== null ||
      snap.noticeToast !== null
    );
  }, [groupStore]);

  const active = useSyncExternalStore(subscribe, getHasOverlay, getHasOverlay);
  if (!active) return null;

  return (
    <Suspense fallback={null}>
      <LoadedGroupOverlays {...props} />
    </Suspense>
  );
}
