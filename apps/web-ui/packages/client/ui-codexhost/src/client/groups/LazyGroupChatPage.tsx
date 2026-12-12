/** Load the Group Chat main panel bundle only when a group chat room is opened. */
import { lazy, Suspense, type ReactNode } from "react";
import type { PropsLocale } from "@deepseek-ai/dsh-client-ui-slots";
import type { GroupChatPageFace } from "./GroupChatPage.tsx";

const LoadedGroupChatPage = lazy(async () => ({
  default: (await import("./GroupChatPage.tsx")).GroupChatPage,
}));

export type LazyGroupChatPageProps = GroupChatPageFace & PropsLocale<"codexhostGroups">;

/**
 * Suspend while the lazy Group Chat chunk arrives.
 * Keeps Group Timeline, Composer, Header, Queue, Settings, and Memory modals off first paint.
 */
export function LazyGroupChatPage(props: LazyGroupChatPageProps): ReactNode {
  return (
    <Suspense fallback={null}>
      <LoadedGroupChatPage {...props} />
    </Suspense>
  );
}
