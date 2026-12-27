/** Dock menu of the macOS application icon: the sessions behind the badge number. */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { MenuItemConstructorOptions } from "electron";

import type { BadgeSession } from "../../shared/contracts.js";

const execFileAsync = promisify(execFile);

/**
 * Drawn by {@link STATUS_MARKS_FONT}, see `scripts/build-status-marks.py`: dots without a width
 * of their own, in the check mark column left of the text. The zero width joiner keeps macOS
 * from adding the gap it puts between Chinese and other characters.
 */
const WAITING_MARK = "\u{FCD11}\u200D";
const FINISHED_MARK = "\u{FCD12}\u200D";
export const STATUS_MARKS_FONT = "status-marks.ttf";
const STATUS_MARKS_FONT_NAME = ".CodexHostStatusMarks-Regular";

const MAX_LABEL_CHARS = 32;
/** Sets the sessions below their heading, which lines up with the window names. */
const SESSION_INDENT = "\u2003";

const REGISTER_FONT_SCRIPT = `
ObjC.import("AppKit");
ObjC.import("CoreText");
function run([file]) {
  const url = $.NSURL.fileURLWithPath(file);
  $.CTFontManagerRegisterFontsForURL(url, $.kCTFontManagerScopeSession, null);
  const mark = $(String.fromCodePoint(${WAITING_MARK.codePointAt(0)}));
  const range = $.NSMakeRange(0, mark.length);
  const font = $.CTFontCreateForString($.NSFont.menuFontOfSize(0), mark, range);
  return ObjC.castRefToObject($.CTFontCopyPostScriptName(font)).js === "${STATUS_MARKS_FONT_NAME}";
}`;

/**
 * Lets the Dock draw the status marks; resolves to `false` when it cannot. The Dock receives a
 * menu as plain text, without images or colors, and draws it in its own process. A color font
 * registered for the login session is therefore the only way to show a small colored dot.
 */
export async function registerStatusMarks(fontFile: string): Promise<boolean> {
  const { stdout } = await execFileAsync(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", REGISTER_FONT_SCRIPT, fontFile],
    { timeout: 10_000 },
  );
  return stdout.trim() === "true";
}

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
  /** Whether {@link registerStatusMarks} succeeded; without the font a mark shows as a box. */
  statusMarks: boolean;
  openSession: (sessionId: string) => void;
  showMain: () => void;
}

/**
 * Lists the sessions that wait for the user, then the finished ones. Without sessions the menu
 * keeps only the items macOS adds.
 */
export function buildDockMenuTemplate(options: DockMenuOptions): MenuItemConstructorOptions[] {
  const { label, count, sessions, statusMarks, openSession, showMain } = options;
  if (sessions.length === 0) return [];
  const group = (mark: string, heading: string, waiting: boolean): MenuItemConstructorOptions[] => {
    const items = sessions
      .filter((session) => session.waiting === waiting)
      .map(({ sessionId, title }) => ({
        label: sessionLabel(title),
        click: () => openSession(sessionId),
      }));
    if (items.length === 0) return [];
    // The Dock draws disabled items in faint gray, so a heading stays enabled.
    return [{ label: statusMarks ? mark + heading : heading, click: () => showMain() }, ...items];
  };
  const waiting = group(WAITING_MARK, label("等待处理", "Waiting for You"), true);
  const finished = group(FINISHED_MARK, label("已完成", "Completed"), false);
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
