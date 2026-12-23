/**
 * Thread watch notice: the message a watch sends into the notified Thread.
 *
 * The same text is read by the model, shown by Codex Desktop with each watched
 * Thread as its native `[title](thread://<id>)` session mention, and folded by
 * Web into a notice card. Text that does not parse stays an ordinary
 * user message.
 */
import { encodeThreadLinkComponent } from "./thread-link.js";

/**
 * Wakes the notified Thread's agent: each entry states its outcome, so the
 * header only asks it to judge the actual work and carry on with its task.
 */
export const THREAD_WATCH_NOTICE_HEADER =
  "[codexhost thread watch] Read each Thread's result, then continue your task:";

export const THREAD_WATCH_NOTICE_OUTCOMES = [
  "completed",
  "failed",
  "interrupted",
  "needsInput",
  "timedOut",
  "unreadable",
  "notFound",
] as const;

export type ThreadWatchNoticeOutcome = (typeof THREAD_WATCH_NOTICE_OUTCOMES)[number];

export const THREAD_WATCH_SET_MEMBER_OUTCOMES = [
  ...THREAD_WATCH_NOTICE_OUTCOMES,
  "pending",
  "running",
  "cancelled",
] as const;

export type ThreadWatchSetMemberOutcome = (typeof THREAD_WATCH_SET_MEMBER_OUTCOMES)[number];

export const THREAD_WATCH_SET_REASONS = [
  "allCompleted",
  "watchTimedOut",
  "memberFailed",
  "memberInterrupted",
  "memberNeedsInput",
  "memberTimedOut",
  "memberUnreadable",
  "memberNotFound",
  "memberCancelled",
] as const;

export type ThreadWatchSetReason = (typeof THREAD_WATCH_SET_REASONS)[number];

export interface ThreadWatchNoticeEntry<
  Outcome extends ThreadWatchSetMemberOutcome = ThreadWatchNoticeOutcome,
> {
  hostId?: string;
  threadId: string;
  /** Link label: the Thread title when known, otherwise the Thread id. */
  label: string;
  outcome: Outcome;
  /** One-line explanation, such as why the outcome is uncertain. */
  note?: string;
}

export type ThreadWatchSetNoticeEntry = ThreadWatchNoticeEntry<ThreadWatchSetMemberOutcome>;

export interface ThreadWatchSetSummary {
  watchSetId: string;
  reason: ThreadWatchSetReason;
  completedCount: number;
  totalCount: number;
}

export type ParsedThreadWatchNoticeSection =
  | {
      kind: "watches";
      entries: ThreadWatchNoticeEntry[];
    }
  | {
      kind: "watchSet";
      watchSet: ThreadWatchSetSummary;
      entries: ThreadWatchSetNoticeEntry[];
    };

function entryPattern(outcomes: readonly string[]): RegExp {
  return new RegExp(
    String.raw`^- \[([^\]\n]+)\]\(thread://([^\s()<>"?#/]+)(?:\?hostId=([^\s()<>"?#/&]+))?\): ` +
      `(${outcomes.join("|")})(?:\\. (.+))?$`,
    "u",
  );
}

const WATCH_ENTRY_PATTERN = entryPattern(THREAD_WATCH_NOTICE_OUTCOMES);
const WATCH_SET_ENTRY_PATTERN = entryPattern(THREAD_WATCH_SET_MEMBER_OUTCOMES);
const WATCH_SET_SUMMARY_PATTERN = new RegExp(
  String.raw`^Watch set ([a-zA-Z0-9_-]{1,64}): (${THREAD_WATCH_SET_REASONS.join("|")}) \((0|[1-9]\d*)/(0|[1-9]\d*) completed\)\.$`,
  "u",
);

function oneLine(value: string, forbidden: RegExp): string {
  return value.replace(forbidden, " ").replace(/\s+/gu, " ").trim();
}

type NoticeLine = {
  threadId: string;
  label: string;
  hostId?: string | undefined;
  note?: string | undefined;
  outcome: ThreadWatchSetMemberOutcome;
};
function formatEntry(entry: NoticeLine): string {
  const encodedId = encodeThreadLinkComponent(entry.threadId);
  const label = oneLine(entry.label, /[[\]]/gu) || oneLine(entry.threadId, /[[\]]/gu) || encodedId;
  const note = entry.note ? oneLine(entry.note, /\n/gu) : "";
  const query = entry.hostId ? `?hostId=${encodeThreadLinkComponent(entry.hostId)}` : "";
  return `- [${label}](thread://${encodedId}${query}): ${entry.outcome}${note ? `. ${note}` : ""}`;
}

export function formatThreadWatchNotice(entries: readonly NoticeLine[], summary = ""): string {
  return [THREAD_WATCH_NOTICE_HEADER, summary, ...entries.map(formatEntry)].join("\n");
}

function parseEntryLine<Outcome extends ThreadWatchSetMemberOutcome>(
  line: string,
  pattern: RegExp,
): ThreadWatchNoticeEntry<Outcome> | undefined {
  const match = pattern.exec(line);
  if (!match) return undefined;
  const [, label = "", rawThreadId = "", rawHostId, outcome, note] = match;
  let threadId: string;
  let hostId: string | undefined;
  try {
    threadId = decodeURIComponent(rawThreadId);
    hostId = rawHostId === undefined ? undefined : decodeURIComponent(rawHostId);
  } catch {
    return undefined;
  }
  if (!threadId.trim() || /[\u0000-\u001f\u007f]/u.test(threadId)) return undefined;
  if (hostId !== undefined && (!hostId.trim() || /[\u0000-\u001f\u007f]/u.test(hostId)))
    return undefined;
  return {
    ...(hostId ? { hostId } : {}),
    threadId,
    label,
    outcome: outcome as Outcome,
    ...(note ? { note } : {}),
  };
}

function parseWatchSetSummary(line: string): ThreadWatchSetSummary | undefined {
  const match = WATCH_SET_SUMMARY_PATTERN.exec(line);
  if (!match) return undefined;
  const [, watchSetId = "", reason, rawCompleted = "", rawTotal = ""] = match;
  const completedCount = Number.parseInt(rawCompleted, 10);
  const totalCount = Number.parseInt(rawTotal, 10);
  if (
    !Number.isSafeInteger(completedCount) ||
    !Number.isSafeInteger(totalCount) ||
    totalCount <= 0 ||
    completedCount > totalCount
  ) {
    return undefined;
  }
  return {
    watchSetId,
    reason: reason as ThreadWatchSetReason,
    completedCount,
    totalCount,
  };
}

function parseSection(lines: readonly string[]): ParsedThreadWatchNoticeSection | undefined {
  let watchSet: ThreadWatchSetSummary | undefined;
  const entries: ThreadWatchSetNoticeEntry[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    if (watchSet === undefined && entries.length === 0) {
      const summary = parseWatchSetSummary(line);
      if (summary !== undefined) {
        watchSet = summary;
        continue;
      }
    }
    const entry = watchSet
      ? parseEntryLine<ThreadWatchSetMemberOutcome>(line, WATCH_SET_ENTRY_PATTERN)
      : parseEntryLine<ThreadWatchNoticeOutcome>(line, WATCH_ENTRY_PATTERN);
    if (!entry) return undefined;
    entries.push(entry);
  }
  if (entries.length === 0) return undefined;
  if (watchSet !== undefined) {
    if (watchSet.totalCount !== entries.length) return undefined;
    return { kind: "watchSet", watchSet, entries };
  }
  return { kind: "watches", entries: entries as ThreadWatchNoticeEntry[] };
}

/** Structured sections of a well-formed watch or watch-set notice; undefined for any other text. */
export function parseThreadWatchNoticeSections(
  text: string,
): ParsedThreadWatchNoticeSection[] | undefined {
  const lines = text.trim().split(/\r?\n/u);
  if (lines[0] !== THREAD_WATCH_NOTICE_HEADER) return undefined;
  const sections: ParsedThreadWatchNoticeSection[] = [];
  let sectionLines: string[] = [];
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (line === THREAD_WATCH_NOTICE_HEADER) {
      const parsed = parseSection(sectionLines);
      if (!parsed) return undefined;
      sections.push(parsed);
      sectionLines = [];
      continue;
    }
    sectionLines.push(line);
  }
  const last = parseSection(sectionLines);
  if (!last) return undefined;
  sections.push(last);
  return sections;
}

/** Entries of a single well-formed thread watch notice; undefined for watch sets or any other text. */
export function parseThreadWatchNotice(text: string): ThreadWatchNoticeEntry[] | undefined {
  const sections = parseThreadWatchNoticeSections(text);
  if (sections?.length !== 1 || sections[0]?.kind !== "watches") return undefined;
  return sections[0].entries;
}
