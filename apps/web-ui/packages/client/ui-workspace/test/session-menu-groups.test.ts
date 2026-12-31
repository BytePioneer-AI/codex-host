// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MenuItemButton } from "@deepseek-ai/dsh-client-ui-primitives";
import { SessionMenuContent } from "../src/client/rows/SessionMenuContent.tsx";
import type { SessionMenuContentProps } from "../src/client/rows/SessionMenuContent.tsx";
import {
  SESSION_MENU_GROUPS,
  SESSION_MENU_GROUPED_IDS,
  resolveSessionMenuLayout,
} from "../src/client/session-actions/session-menu-groups.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("session menu grouping", () => {
  it("keeps built-in groups in style-A order and puts plugin extras between secondary groups and lifecycle", () => {
    expect(SESSION_MENU_GROUPS.map((group) => group.id)).toEqual([
      "core",
      "openWith",
      "moveTo",
      "copyReference",
      "lifecycle",
    ]);
    expect(SESSION_MENU_GROUPS[0]?.items).toEqual([
      "pin",
      "rename",
      "fork",
      "codexhost.handoff-session",
      "mark-as-unread",
      "mark-children-as-read",
    ]);
    expect(SESSION_MENU_GROUPS.at(-1)?.items).toEqual(["archive", "delete"]);
    expect(new Set(SESSION_MENU_GROUPED_IDS).size).toBe(SESSION_MENU_GROUPED_IDS.length);

    const resolved = resolveSessionMenuLayout([
      { id: "plugin.late", order: 450 },
      { id: "pin", order: 100 },
      { id: "plugin.early", order: 60 },
      { id: "delete", order: 500 },
      { id: undefined, order: 1 },
      { id: "plugin.early-2", order: 60 },
    ]);
    expect(resolved.extras).toEqual(["plugin.early", "plugin.early-2", "plugin.late"]);
    expect(resolved.groups.core).toEqual(SESSION_MENU_GROUPS[0]?.items);
  });
});

describe("SessionMenuContent", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  const row = (label: string, separatorBefore = false) =>
    createElement(MenuItemButton, { onSelect: () => {}, separatorBefore }, label);

  it("flattens a single-item group, hides empty rows, keeps extras top-level, and builds submenus", async () => {
    const visibleIds = new Set([
      "pin",
      "rename",
      "fork",
      "mark-as-unread",
      "codexhost.open-in-new-window",
      "codexhost.detach-thread-parent",
      "move-to-project",
      "copy-session-link",
      "codexhost.reference-current-draft",
      "archive",
      "delete",
    ]);
    const labels: Record<string, string> = {
      pin: "Pin",
      rename: "Rename",
      fork: "Fork",
      "mark-as-unread": "Unread",
      "codexhost.open-in-new-window": "New window",
      "codexhost.detach-thread-parent": "Detach",
      "move-to-project": "Move project",
      "copy-session-link": "Copy link",
      "codexhost.reference-current-draft": "Reference",
      archive: "Archive",
      delete: "Delete",
    };
    const renderSlot = ((
      _key: string,
      _owner: unknown,
      opts?: { only?: string; exclude?: readonly string[] },
    ) => {
      if (opts?.only !== undefined) {
        return visibleIds.has(opts.only) ? row(labels[opts.only] ?? opts.only) : null;
      }
      if (opts?.exclude !== undefined) return row("Plugin extra");
      return null;
    }) as unknown as SessionMenuContentProps["renderSlot"];
    const t = ((key: string) =>
      ({
        "menu.group.openWith": "Open with",
        "menu.group.moveTo": "Move to",
        "menu.group.copyReference": "Copy & reference",
      })[key] ?? key) as unknown as SessionMenuContentProps["t"];

    await act(async () => {
      root.render(
        createElement(SessionMenuContent, {
          sessionId: "s1" as never,
          displayTitle: "Session",
          threadTreeChild: false,
          renderSlot,
          menuOpenState: [true, () => {}] as const,
          t,
        }),
      );
    });

    const topLabels = Array.from(host.querySelectorAll('button[role="menuitem"]'))
      .filter((button) => button.closest("[data-menu-submenu-collapsed]") === null)
      .map((button) => button.textContent);
    // "Open with" has one visible row (new window) so it flattens to that row
    // with no submenu parent; the hidden split-pane row and mark-children-as-read
    // row leave no trace. Plugin extras and archive/delete stay top-level.
    expect(topLabels).toEqual([
      "Pin",
      "Rename",
      "Fork",
      "Unread",
      "New window",
      "Move to",
      "Copy & reference",
      "Plugin extra",
      "Archive",
      "Delete",
    ]);
    expect(host.querySelectorAll('button[aria-haspopup="menu"]').length).toBe(2);
  });

  const renderWithVisible = async (visibleIds: readonly string[]) => {
    const visible = new Set(visibleIds);
    const renderSlot = ((
      _key: string,
      _owner: unknown,
      opts?: { only?: string; exclude?: readonly string[] },
    ) =>
      opts?.only !== undefined && visible.has(opts.only)
        ? row(opts.only)
        : null) as unknown as SessionMenuContentProps["renderSlot"];
    const t = ((key: string) =>
      ({
        "menu.group.openWith": "Open with",
        "menu.group.moveTo": "Move to",
        "menu.group.copyReference": "Copy & reference",
      })[key] ?? key) as unknown as SessionMenuContentProps["t"];
    await act(async () => {
      root.render(
        createElement(SessionMenuContent, {
          sessionId: "s1" as never,
          displayTitle: "Session",
          threadTreeChild: false,
          renderSlot,
          menuOpenState: [true, () => {}] as const,
          t,
        }),
      );
    });
    const groupRoot = (label: string) => {
      const button = Array.from(
        host.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]'),
      ).find((candidate) => candidate.textContent === label);
      return button?.closest("[data-menu-submenu-id]") ?? null;
    };
    return { groupRoot };
  };

  it("moves the core/secondary hairline onto the first visible secondary group without duplicates", async () => {
    // ui-codexhost absent: "Open with" has no rows, "Move to" carries the hairline after core.
    const first = await renderWithVisible(["pin", "move-to-project", "move-to-section"]);
    const moveRoot = first.groupRoot("Move to");
    expect(moveRoot?.querySelector(':scope > [role="separator"]')).not.toBeNull();
    expect(host.querySelectorAll('[role="separator"]').length).toBe(1);

    act(() => {
      root.unmount();
    });
    root = createRoot(host);
    const second = await renderWithVisible([
      "pin",
      "codexhost.open-in-split-pane",
      "codexhost.open-in-new-window",
      "move-to-project",
      "move-to-section",
    ]);
    const openWithRoot = second.groupRoot("Open with");
    const moveToRoot = second.groupRoot("Move to");
    expect(openWithRoot?.querySelector(':scope > [role="separator"]')).not.toBeNull();
    expect(moveToRoot?.querySelector(':scope > [role="separator"]')).toBeNull();
    expect(host.querySelectorAll('[role="separator"]').length).toBe(1);
  });

  it("draws only one hairline when copyReference flattens to reference-current-draft alone", async () => {
    await renderWithVisible(["pin", "codexhost.reference-current-draft"]);
    expect(host.querySelectorAll('[role="separator"]').length).toBe(1);
  });
});
