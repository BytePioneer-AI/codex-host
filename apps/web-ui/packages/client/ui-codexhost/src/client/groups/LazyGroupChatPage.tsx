/** Load the Group Chat main panel bundle only when a group chat room is opened. */
import { lazy, Suspense, type ReactNode } from "react";
import { StateDot } from "@deepseek-ai/dsh-client-ui-primitives";
import type { GroupChatPageProps } from "./GroupChatPage.tsx";
import css from "./LazyGroupChatPage.module.css";

const LoadedGroupChatPage = lazy(async () => ({
  default: (await import("./GroupChatPage.tsx")).GroupChatPage,
}));

export type LazyGroupChatPageProps = GroupChatPageProps;

/**
 * Suspend while the lazy Group Chat chunk arrives.
 * Keeps Group Timeline, Composer, Header, Queue, Settings, and Memory modals off first paint.
 */
export function LazyGroupChatPage(props: LazyGroupChatPageProps): ReactNode {
  const fallback = (
    <div className={css.page} data-group-chat-page="">
      <div className={css.dragBar} data-window-drag aria-hidden="true" />
      <div className={css.centerState} role="status">
        <StateDot state="ongoing" />
        <span>{props.t("loading")}</span>
      </div>
    </div>
  );
  return (
    <Suspense fallback={fallback}>
      <LoadedGroupChatPage {...props} />
    </Suspense>
  );
}
