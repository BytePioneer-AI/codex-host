/** Unobtrusive sidebar context-menu entry to open a session side-by-side in a split pane. */
import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  HostObservable,
  InjectFace,
  PropsLocale,
  PropsRuntime,
} from "@deepseek-ai/dsh-client-ui-slots";
import {
  IconCompareSplitOutlineRegular,
  MenuItemButton,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";

const ABSENT_SPLIT_MAX_PANES: HostObservable<number> = {
  getSnapshot: () => 1,
  subscribe: () => () => {},
};

interface SplitSessionMenuInjected {
  readonly hooks: {
    readonly splitMaxPanes: HostObservable<number>;
  };
  readonly openInSplit: (sessionId: SessionId) => void;
}

type SplitSessionMenuItemProps = PropsRuntime<"sidebar.workspaces.session.menu.item"> &
  InjectFace<SplitSessionMenuInjected> &
  PropsLocale<"conversation">;

function OpenInSplitMenuItem({
  sessionId,
  useMenuOpenState,
  useSessions,
  useWorkspaces,
  useSplitMaxPanes,
  openInSplit,
  t,
}: SplitSessionMenuItemProps) {
  const [, setMenuOpen] = useMenuOpenState();
  const session = useSessions((snapshot) => snapshot.byId[sessionId]);
  const archived = useWorkspaces((snapshot) => snapshot.archivedSessionIds.includes(sessionId));
  const maxPanes = useSplitMaxPanes((value) => value);
  if (
    maxPanes < 2 ||
    archived ||
    session === undefined ||
    session.blank ||
    (session.retainedBy.mainView ?? 0) > 0
  ) {
    return null;
  }
  return (
    <MenuItemButton
      icon={<IconCompareSplitOutlineRegular />}
      onSelect={() => {
        setMenuOpen(false);
        openInSplit(sessionId);
      }}
    >
      {t("split.openInSplit")}
    </MenuItemButton>
  );
}

export function registerSplitPaneSidebarAction(ctx: Context): void {
  ctx.slots.inject("sidebar.workspaces.session.menu.item", () =>
    ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "codexhost.open-in-split-pane",
        order: 355,
        locale: "conversation",
        inject: (): SplitSessionMenuInjected => ({
          hooks: {
            splitMaxPanes: ctx.conversation.splitMaxPanes ?? ABSENT_SPLIT_MAX_PANES,
          },
          openInSplit: (sessionId) => {
            ctx.layout.selectPanel(null);
            ctx.conversation.openSessionInSplit?.(sessionId, "split-right");
          },
        }),
      },
      OpenInSplitMenuItem,
    ),
  );
}
