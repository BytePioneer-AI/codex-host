/** Sidebar context-menu entry to pop any session out into its own independent OS window. */
import { useEffect, useState } from "react";
import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { LinkSquare02Icon } from "@hugeicons/core-free-icons";
import type { InjectFace, PropsLocale, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import { MenuItemButton, Toast, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type {} from "@deepseek-ai/dsh-client-ui-workspace/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import { buildSessionWindowRoute, openRouteInNewWindow } from "./open-in-new-window.ts";

const LOCALE_NS = "codexhostImport" as const;

type ToastListener = (message: string) => void;

interface OpenInNewWindowActionInjected {
  readonly openInNewWindow: (
    sessionId: SessionId,
    title: string | undefined,
    formatError: (message: string) => string,
  ) => void;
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
      icon={<UiIcon icon={LinkSquare02Icon} size={14} />}
      onSelect={() => {
        setMenuOpen(false);
        openInNewWindow(sessionId, session?.title, (message) =>
          t("session.openInNewWindowFailed", { message }),
        );
      }}
    >
      {t("session.openInNewWindow")}
    </MenuItemButton>
  );
}

interface ToastHostInjected {
  readonly subscribeToast: (listener: ToastListener) => () => void;
}

function OpenInNewWindowToastHost({ subscribeToast }: InjectFace<ToastHostInjected>) {
  const [toast, setToast] = useState<{ seq: number; text: string } | null>(null);
  useEffect(
    () =>
      subscribeToast((text) => {
        setToast((prev) => ({ seq: (prev?.seq ?? 0) + 1, text }));
      }),
    [subscribeToast],
  );
  return toast ? <Toast key={toast.seq} text={toast.text} onDone={() => setToast(null)} /> : null;
}

export function registerOpenInNewWindowSidebarAction(ctx: Context): void {
  const listeners = new Set<ToastListener>();
  const subscribeToast = (listener: ToastListener): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const openInNewWindow = (
    sessionId: SessionId,
    title: string | undefined,
    formatError: (message: string) => string,
  ): void => {
    void openRouteInNewWindow(buildSessionWindowRoute(String(sessionId)), title).then((result) => {
      if (!result.ok) {
        const text = formatError(result.error);
        for (const listener of listeners) listener(text);
      }
    });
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

  ctx.slots.inject("sidebar.footer.action", () =>
    ctx.slots.register(
      {
        name: "sidebar.footer.action",
        id: "codexhost.open-in-new-window.toast",
        order: 999,
        inject: (): ToastHostInjected => ({ subscribeToast }),
      },
      OpenInNewWindowToastHost,
    ),
  );
}
