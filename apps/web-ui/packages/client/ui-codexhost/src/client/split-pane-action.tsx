/** Sidebar context-menu and hover quick-action entries to open a session side-by-side in a split pane. */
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
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import css from "./split-pane-action.module.css";

const ABSENT_SPLIT_MAX_PANES: HostObservable<number> = {
  getSnapshot: () => 1,
  subscribe: () => () => {},
};

interface SplitSessionActionInjected {
  readonly hooks: {
    readonly splitMaxPanes: HostObservable<number>;
  };
  readonly openInSplit: (sessionId: SessionId) => void;
}

type SplitSessionMenuItemProps = PropsRuntime<"sidebar.workspaces.session.menu.item"> &
  InjectFace<SplitSessionActionInjected> &
  PropsLocale<"conversation">;

type SplitSessionRowButtonProps = PropsRuntime<"sidebar.workspaces.session.row.action"> &
  InjectFace<SplitSessionActionInjected> &
  PropsLocale<"conversation">;

/** Shared eligibility rule for both sidebar menu and hover quick-action split entries. */
export function canOpenSessionInSplit(params: {
  readonly maxPanes: number;
  readonly archived: boolean;
  readonly session:
    | {
        readonly blank?: boolean;
        readonly retainedBy: {
          readonly mainView?: number;
          readonly splitPane?: number;
        };
      }
    | undefined;
}): boolean {
  const { maxPanes, archived, session } = params;
  if (maxPanes < 2 || archived || session === undefined || session.blank) {
    return false;
  }
  if ((session.retainedBy.mainView ?? 0) > 0 || (session.retainedBy.splitPane ?? 0) > 0) {
    return false;
  }
  return true;
}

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
  if (!canOpenSessionInSplit({ maxPanes, archived, session })) {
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

function OpenInSplitRowButton({
  sessionId,
  useSessions,
  useWorkspaces,
  useSplitMaxPanes,
  openInSplit,
  t,
}: SplitSessionRowButtonProps) {
  const session = useSessions((snapshot) => snapshot.byId[sessionId]);
  const archived = useWorkspaces((snapshot) => snapshot.archivedSessionIds.includes(sessionId));
  const maxPanes = useSplitMaxPanes((value) => value);
  if (!canOpenSessionInSplit({ maxPanes, archived, session })) {
    return null;
  }
  return (
    <Tooltip label={t("split.openInSplit")} side="bottom" align="end" delayMs={500}>
      <button
        type="button"
        className={css.iconButton}
        aria-label={t("split.openInSplit")}
        data-split-row-action=""
        onClick={() => {
          openInSplit(sessionId);
        }}
      >
        <IconCompareSplitOutlineRegular size={16} />
      </button>
    </Tooltip>
  );
}

export function registerSplitPaneSidebarAction(ctx: Context): void {
  const inject = (): SplitSessionActionInjected => ({
    hooks: {
      splitMaxPanes: ctx.conversation.splitMaxPanes ?? ABSENT_SPLIT_MAX_PANES,
    },
    openInSplit: (sessionId) => {
      ctx.layout.selectPanel(null);
      ctx.conversation.openSessionInSplit?.(sessionId, "split-right");
    },
  });

  ctx.slots.inject("sidebar.workspaces.session.menu.item", () =>
    ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "codexhost.open-in-split-pane",
        order: 355,
        locale: "conversation",
        inject,
      },
      OpenInSplitMenuItem,
    ),
  );

  ctx.slots.inject("sidebar.workspaces.session.row.action", () =>
    ctx.slots.register(
      {
        name: "sidebar.workspaces.session.row.action",
        id: "codexhost.open-in-split-pane",
        order: 50,
        locale: "conversation",
        inject,
      },
      OpenInSplitRowButton,
    ),
  );
}
