/** Sidebar context-menu entry to pop any session out into its own independent OS window. */
import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { ExternalLink } from "lucide-react";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { MenuItemButton } from "@deepseek-ai/dsh-client-ui-primitives";
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import { buildSessionWindowRoute, openRouteInNewWindow } from "./open-in-new-window.ts";

const LOCALE_NS = "codexhostImport" as const;

interface OpenInNewWindowActionInjected {
  readonly openInNewWindow: (sessionId: SessionId, title?: string) => void;
}

type OpenInNewWindowMenuItemProps = PropsRuntime<"sidebar.workspaces.session.menu.item"> &
  InjectFace<OpenInNewWindowActionInjected> &
  PropsLocale<typeof LOCALE_NS>;

/** Every persisted session (local, external harness, or remote) except blank drafts can pop out. */
export function canOpenSessionInNewWindow(
  session: { readonly blank?: boolean } | undefined,
): boolean {
  return session !== undefined && session.blank !== true;
}

function OpenInNewWindowMenuItem({
  sessionId,
  useMenuOpenState,
  useSessions,
  openInNewWindow,
  t,
}: OpenInNewWindowMenuItemProps) {
  const [, setMenuOpen] = useMenuOpenState();
  const session = useSessions((snapshot) => snapshot.byId[sessionId]);
  if (!canOpenSessionInNewWindow(session)) return null;
  return (
    <MenuItemButton
      icon={<ExternalLink size={14} strokeWidth={1.75} aria-hidden="true" />}
      onSelect={() => {
        setMenuOpen(false);
        openInNewWindow(sessionId, session?.title);
      }}
    >
      {t("session.openInNewWindow")}
    </MenuItemButton>
  );
}

export function registerOpenInNewWindowSidebarAction(ctx: Context): void {
  const openInNewWindow = (sessionId: SessionId, title?: string): void => {
    void openRouteInNewWindow(buildSessionWindowRoute(String(sessionId)), title);
  };

  ctx.slots.inject("sidebar.workspaces.session.menu.item", () =>
    ctx.slots.register(
      {
        name: "sidebar.workspaces.session.menu.item",
        id: "codexhost.open-in-new-window",
        order: 356,
        locale: LOCALE_NS,
        inject: (): OpenInNewWindowActionInjected => ({ openInNewWindow }),
      },
      OpenInNewWindowMenuItem,
    ),
  );
}
