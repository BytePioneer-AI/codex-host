/** Conversation title menu: the Session actions beside the title itself. */
import { useMemo, useState } from "react";
import { IconEllipsisOutlineRegular, Menu } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsRenderSlots, PropsRuntime } from "@deepseek-ai/dsh-client-ui-slots";
import type { MenuOpenState } from "./contract/slots.ts";
import css from "./SessionTitleMenu.module.css";

/**
 * Props of the conversation title menu: the standard Session seat plus the
 * item list registered in parallel with the sidebar row menu.
 */
export type SessionTitleMenuProps = PropsRuntime<"conversation.session.header.titleMenu"> &
  PropsLocale<"workspace"> &
  PropsRenderSlots<"workspace.session.menu.item">;

/**
 * The "..." trigger left of the Session title. It opens one `Menu` housing
 * the same shipped actions as the sidebar row menu; the item entries read the
 * open state through their `useMenuOpenState` hook, so a selection dismisses
 * this menu the same way it dismisses the row menu. The menu stays a plain
 * anchored popover: the `phoneSidebar*` view only fits menus anchored inside
 * the phone drawer, and this trigger lives in the conversation header.
 * @param props - Session identity, the item list renderer, and the locale seat.
 * @returns the menu trigger, or the open menu beside it.
 */
export function SessionTitleMenu({ sessionId, useSessions, t, renderSlot }: SessionTitleMenuProps) {
  const [open, setOpen] = useState(false);
  // The menu's open state, bound into the item entries' `useMenuOpenState` hook.
  const menuOpenState = useMemo((): MenuOpenState => [open, setOpen], [open]);
  const title = useSessions((list) => list.byId[sessionId]?.displayTitle ?? "");
  const label = title === "" ? sessionId : title;
  return (
    <Menu
      open={open}
      onClose={() => {
        setOpen(false);
      }}
      portal
      autoFocus
      anchor={
        <button
          type="button"
          className={css.trigger}
          aria-label={t("actions.session.aria", { name: label })}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => {
            setOpen((v) => !v);
          }}
        >
          <IconEllipsisOutlineRegular />
        </button>
      }
    >
      {renderSlot(
        "workspace.session.menu.item",
        { sessionId, displayTitle: title },
        { hookContext: menuOpenState },
      )}
    </Menu>
  );
}
