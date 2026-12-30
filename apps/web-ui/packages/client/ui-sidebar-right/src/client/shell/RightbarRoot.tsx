/** Root-scoped controller for the right Sidebar's Session content. */
import { useCallback, useLayoutEffect } from "react";
import type {
  HostObservable,
  InjectFace,
  PropsRenderSlots,
  PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionReference } from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SidebarSessionViewSnapshot } from "../session-views.ts";
import type {} from "../contract/slots.ts";
import css from "./SidebarRight.module.css";

/** Root-only retained Session targets and their committed mount lifetimes. */
export interface RightbarRootInjected {
  readonly hooks: {
    readonly views: HostObservable<readonly SidebarSessionViewSnapshot[]>;
    readonly mounted: HostObservable<SessionId | undefined>;
  };
  readonly mountView: (reference: SessionReference) => () => void;
  /** True while `reference` has not been disposed, guarding stale concurrent renders. */
  readonly isViewAlive?: (reference: SessionReference) => boolean;
  /** Change the current Session's panel visibility without closing its tabs or resources. */
  readonly setExpandedFromSwipe: (sessionId: SessionId, expanded: boolean) => void;
}

type RootProps = PropsRuntime<"rightbar"> &
  PropsRenderSlots<"rightbar.session"> &
  InjectFace<RightbarRootInjected>;

function SessionView({
  view,
  visible,
  SessionProvider,
  renderSlot,
  mountView,
  isViewAlive,
  width,
  viewportWidth,
  bindSwipeNavigation,
  setExpandedFromSwipe,
  canShow,
  trackedCenterWidth,
  phone,
}: Pick<
  RootProps,
  | "SessionProvider"
  | "renderSlot"
  | "mountView"
  | "isViewAlive"
  | "width"
  | "viewportWidth"
  | "bindSwipeNavigation"
  | "setExpandedFromSwipe"
  | "canShow"
  | "trackedCenterWidth"
  | "phone"
> & { readonly view: SidebarSessionViewSnapshot; readonly visible: boolean }) {
  useLayoutEffect(() => mountView(view.reference), [mountView, view.reference]);
  const active = visible && view.selected;
  const setExpanded = useCallback(
    (expanded: boolean) => setExpandedFromSwipe(view.sessionId, expanded),
    [setExpandedFromSwipe, view.sessionId],
  );
  if (isViewAlive !== undefined && !isViewAlive(view.reference)) {
    return null;
  }
  return (
    <div className={css.session} hidden={!active} data-sidebar-right-session={view.sessionId}>
      <SessionProvider session={view.reference}>
        {renderSlot("rightbar.session", {
          width,
          viewportWidth,
          bindSwipeNavigation,
          setExpandedFromSwipe: setExpanded,
          canShow,
          ...(trackedCenterWidth === undefined ? {} : { trackedCenterWidth }),
          ...(phone === undefined ? {} : { phone }),
          active,
          retainTab: view.retainTab,
        })}
      </SessionProvider>
    </div>
  );
}

/**
 * Keep independent Session subtrees and hide those outside the selected Conversation.
 * @param props - frame geometry, view targets and the authorized Session renderer.
 * @returns the foreground and retained background Sidebars.
 */
export function RightbarRoot({ useViews, useMounted, ...props }: RootProps) {
  const mounted = useMounted((value) => value);
  const views = useViews((value) => value);
  return (
    <>
      {views.map((view) => (
        <SessionView
          key={view.sessionId}
          {...props}
          view={view}
          visible={mounted === view.sessionId}
        />
      ))}
    </>
  );
}
