/** Dock menu of the macOS application icon: the sessions behind the badge number. */

import type { MenuItemConstructorOptions } from "electron";

import type { BadgeSession } from "../../shared/contracts.js";

const MAX_LABEL_CHARS = 32;
/** Sets the sessions below their heading, which lines up with the window names. */
const SESSION_INDENT = "\u2003";

function sessionLabel(title: string): string {
  const chars = Array.from(title);
  const text =
    chars.length > MAX_LABEL_CHARS ? `${chars.slice(0, MAX_LABEL_CHARS - 1).join("")}…` : title;
  // Menus read a single `&` as a mnemonic marker and drop it.
  return SESSION_INDENT + text.replaceAll("&", "&&");
}

export interface DockMenuOptions {
  label: (zh: string, en: string) => string;
  /** The badge number; the menu states how many of its sessions are not listed. */
  count: number;
  sessions: readonly BadgeSession[];
  openSession: (sessionId: string) => void;
  openRoom: (roomId: string) => void;
  showMain: () => void;
}

/**
 * Lists the sessions that wait for the user, then the finished ones. Without sessions the menu
 * keeps only the items macOS adds.
 */
export function buildDockMenuTemplate(options: DockMenuOptions): MenuItemConstructorOptions[] {
  const { label, count, sessions, openSession, showMain } = options;
  if (sessions.length === 0) return [];
  const group = (heading: string, waiting: boolean): MenuItemConstructorOptions[] => {
    const items = sessions
      .filter((session) => session.waiting === waiting)
      .map(({ sessionId, roomId, title }) => ({
        label: sessionLabel(title),
        click: () => (roomId === undefined ? openSession(sessionId) : options.openRoom(roomId)),
      }));
    if (items.length === 0) return [];
    // The Dock draws disabled items in faint gray, so a heading stays enabled.
    return [{ label: heading, click: () => showMain() }, ...items];
  };
  const waiting = group(label("等待处理", "Waiting for You"), true);
  const finished = group(label("已完成", "Completed"), false);
  const hidden = count - sessions.length;
  return [
    ...waiting,
    ...(waiting.length > 0 && finished.length > 0 ? [{ type: "separator" as const }] : []),
    ...finished,
    ...(hidden > 0
      ? [{ label: label(`另有 ${hidden} 个会话`, `${hidden} More`), enabled: false }]
      : []),
  ];
}
