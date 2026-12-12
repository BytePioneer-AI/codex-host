import { createContext, createElement, useContext, type MouseEvent } from "react";
import {
  IconAlarmClockOutlineRegular,
  IconClockOutlineRegular,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { WorkspaceBrowserProps } from "../contract/slots.ts";
import type { SessionPendingInteractionStatus } from "../tree.ts";
import type { WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/types";
import { EMPTY_SIDEBAR_ITEMS, type SidebarItemsSnapshot } from "../sidebar-items.ts";

export const NO_SIDEBAR_ACTIONS = {
  actions: EMPTY_SIDEBAR_ITEMS.actions,
  workspaces: [],
};
export const SidebarActionsContext = createContext<{
  actions: SidebarItemsSnapshot["actions"];
  workspaces: readonly WorkspaceView[];
  stash?: SidebarItemsSnapshot["stash"];
  pending?: ReadonlyMap<string, SessionPendingInteractionStatus> | undefined;
  t?: WorkspaceBrowserProps["t"];
}>(NO_SIDEBAR_ACTIONS);

let dateFormat: Intl.DateTimeFormat | undefined;

export function StashMark({
  kind,
  id,
}: {
  kind: keyof SidebarItemsSnapshot["hidden"];
  id: string | undefined;
}) {
  const { stash, pending, t } = useSidebarActions();
  if (!id || !t || !stash?.keys[kind].has(id)) return null;
  const key = `${kind}:${id}`;
  const entry = stash.entries.get(key);
  const label = t("row.stashed");
  const icon = createElement(
    entry && entry.item.dueAt !== null ? IconAlarmClockOutlineRegular : IconClockOutlineRegular,
    { size: 15 },
  );
  if (!entry) {
    return createElement(
      "span",
      { "data-sidebar-stashed": "", role: "img", title: label, "aria-label": label },
      icon,
    );
  }
  const { item } = entry;
  const reason = pending?.get(key);
  const state =
    reason &&
    t(
      (
        {
          approval: "status.compact.approval",
          "plan-review": "status.compact.planReview",
          question: "status.compact.answer",
        } as const
      )[reason],
    );
  const when =
    item.dueAt === null
      ? t("stash.manual")
      : (dateFormat ??= new Intl.DateTimeFormat(undefined, {
          dateStyle: "short",
          timeStyle: "short",
        })).format(item.dueAt);
  const title = [label, state, when, t("stash.change")].filter(Boolean).join(" · ");
  return createElement(
    "button",
    {
      type: "button",
      "data-sidebar-stashed": "",
      "data-pending": reason,
      title,
      "aria-label": `${item.title} · ${title}`,
      onClick(event: MouseEvent) {
        event.stopPropagation();
        entry.edit(item);
      },
    },
    icon,
    state,
  );
}

export function useSidebarActions() {
  return useContext(SidebarActionsContext);
}

/** Namespace contributed IDs away from the built-in commands of an items-based Menu. */
export function sidebarMenuEntries(actions: SidebarItemsSnapshot["actions"]) {
  return actions.map(({ key, title }) => ({ id: `sidebar-action:${key}`, label: title() }));
}

export function sidebarMenuAction(actions: SidebarItemsSnapshot["actions"], id: string) {
  return id.startsWith("sidebar-action:")
    ? actions.find((action) => action.key === id.slice("sidebar-action:".length))
    : undefined;
}
