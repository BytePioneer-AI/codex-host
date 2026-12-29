/**
 * Style-A layout of the sidebar Session context menu: built-in entries are
 * grouped into plain sections and submenus, while unknown plugin entries stay
 * top-level in ascending order between the secondary groups and archive/delete.
 */

/** Slot key carrying the Session context-menu entries. */
export const SESSION_MENU_SLOT = "sidebar.workspaces.session.menu.item" as const;

export interface SessionMenuGroupLayout {
  /** Stable layout position of the group inside the menu. */
  id: "core" | "openWith" | "moveTo" | "copyReference" | "lifecycle";
  /** Locale key of the submenu parent label; omitted for plain inline groups. */
  titleKey?: "menu.group.openWith" | "menu.group.moveTo" | "menu.group.copyReference";
  /**
   * Whether the group belongs to a hairline-separated segment. Plain inline
   * groups draw their own line; secondary submenu groups mark the segment
   * boundary, which the owner renders on the first visible secondary group.
   */
  separatorBefore?: boolean;
  /** Built-in entry ids in display order. */
  items: readonly string[];
}

/** Built-in Session menu groups in visible order. */
export const SESSION_MENU_GROUPS: readonly SessionMenuGroupLayout[] = [
  {
    id: "core",
    items: [
      "pin",
      "rename",
      "fork",
      "codexhost.handoff-session",
      "mark-as-unread",
      "mark-children-as-read",
    ],
  },
  {
    id: "openWith",
    titleKey: "menu.group.openWith",
    separatorBefore: true,
    items: ["codexhost.open-in-split-pane", "codexhost.open-in-new-window"],
  },
  {
    id: "moveTo",
    titleKey: "menu.group.moveTo",
    separatorBefore: true,
    items: [
      "codexhost.detach-thread-parent",
      "move-to-project",
      "move-to-section",
      "remove-from-section",
      "move-section-up",
      "move-section-down",
    ],
  },
  {
    id: "copyReference",
    titleKey: "menu.group.copyReference",
    separatorBefore: true,
    items: [
      "copy-session-link",
      "codexhost.copy-conversation-markdown",
      "copy-working-directory",
      "codexhost.reference-current-draft",
    ],
  },
  {
    id: "lifecycle",
    separatorBefore: true,
    items: ["archive", "delete"],
  },
];

/** Every built-in id owned by a group (excluded from the plugin-extras list). */
export const SESSION_MENU_GROUPED_IDS: readonly string[] = SESSION_MENU_GROUPS.flatMap(
  (group) => group.items,
);

const GROUPED_ID_SET = new Set(SESSION_MENU_GROUPED_IDS);

/** One registered entry as the layout resolver needs it. */
export interface SessionMenuEntryRef {
  readonly id: string | undefined;
  readonly order: number;
}

/** Resolved layout of one registration set: built-in groups plus plugin extras in order. */
export interface SessionMenuResolution {
  /** Built-in ids per group, keeping the group's declared display order. */
  groups: Readonly<Record<SessionMenuGroupLayout["id"], readonly string[]>>;
  /** Registered ids outside every built-in group, ascending by `order` (ties keep input order). */
  extras: readonly string[];
}

/**
 * Resolve a registration list into the style-A layout: built-in groups keep
 * their declared order, unknown entries become top-level extras sorted by
 * `order` (stable), and entries without an id are ignored.
 * @param entries - registered entries (registration or sorted order).
 * @returns built-in group ids and ordered plugin extras.
 */
export function resolveSessionMenuLayout(
  entries: readonly SessionMenuEntryRef[],
): SessionMenuResolution {
  const extras: { id: string; order: number; index: number }[] = [];
  entries.forEach((entry, index) => {
    if (entry.id === undefined || GROUPED_ID_SET.has(entry.id)) return;
    extras.push({ id: entry.id, order: entry.order, index });
  });
  extras.sort((a, b) => a.order - b.order || a.index - b.index);
  const groups = {
    core: [...SESSION_MENU_GROUPS[0]!.items],
    openWith: [...SESSION_MENU_GROUPS[1]!.items],
    moveTo: [...SESSION_MENU_GROUPS[2]!.items],
    copyReference: [...SESSION_MENU_GROUPS[3]!.items],
    lifecycle: [...SESSION_MENU_GROUPS[4]!.items],
  };
  return { groups, extras: extras.map((entry) => entry.id) };
}
