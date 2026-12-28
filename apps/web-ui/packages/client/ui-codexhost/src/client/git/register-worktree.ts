/** Register single-chat Git worktree badges and the blank-draft Local/Worktree dock. */
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { SessionListState } from "@deepseek-ai/dsh-api-session-controller/client";
import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { DraftWorktreeDock } from "./DraftWorktreeDock.tsx";
import {
  SessionHeaderWorktreeBadge,
  SessionSidebarWorktreeBadge,
} from "./SessionWorktreeBadge.tsx";
import { GIT_LOCALE_NS } from "./git-locales.ts";

export function registerWorktreeSlots(
  scope: ClientContext,
  list: HostObservable<SessionListState>,
  openGitChanges: (sessionId: SessionId) => void,
): void {
  scope.slots.inject("conversation.session.header.actions", () =>
    scope.slots.register(
      {
        name: "conversation.session.header.actions",
        id: "codexhost.worktree-badge",
        order: 15,
        locale: GIT_LOCALE_NS,
        inject: () => ({ openGitChanges }),
      },
      SessionHeaderWorktreeBadge,
    ),
  );
  scope.slots.inject("sidebar.session.row.titlePrefix", () =>
    scope.slots.register(
      {
        name: "sidebar.session.row.titlePrefix",
        id: "codexhost.worktreeBadge",
        order: 25,
        locale: GIT_LOCALE_NS,
        inject: () => ({ list }),
      },
      SessionSidebarWorktreeBadge,
    ),
  );
  scope.slots.inject("conversation.hero.dock", () =>
    scope.slots.register(
      {
        name: "conversation.hero.dock",
        id: "codexhost.draft-worktree",
        order: 10,
        locale: GIT_LOCALE_NS,
      },
      DraftWorktreeDock,
    ),
  );
}
