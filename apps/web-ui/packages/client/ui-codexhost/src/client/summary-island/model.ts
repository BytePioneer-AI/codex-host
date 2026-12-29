/**
 * Pure derivations & preference persistence for the Codex-style top-right Floating Summary Island,
 * shared by Group Chat and 1-on-1 Conversations.
 */
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { workspaceTitleOf } from "@deepseek-ai/dsh-util-workspace-path";
import type { RelatedThreadSummary, ThreadRoleSnapshot } from "@codexhost/shared-contracts";
import type { GitSessionState } from "../git/git-store.ts";
import type {} from "../SessionHarnessIcon.tsx";

/** Full desktop width (px) of the floating island matching Codex Desktop's SummaryPanel (`300px`). */
export const SUMMARY_ISLAND_MAX_WIDTH = 300;

/** Minimum adaptive island width (px) used in tight-slack `shift` mode before falling back to `overlay`. */
export const SUMMARY_ISLAND_SHIFT_MIN_WIDTH = 232;

/** Standard inset (px) from the right edge of the conversation/group pane. */
export const SUMMARY_ISLAND_RIGHT_INSET = 14;

/**
 * Horizontal padding + scrollbar gutter overhead (px) around the centered chat column
 * (64px scroll padding + ~16px scrollbar/margin) that must remain untouched so `shift`
 * mode never narrows text by even 1px.
 */
const SUMMARY_ISLAND_SHIFT_CHROME_OVERHEAD = 80;

/**
 * Right-edge padding reserve (px) applied to the centered chat column in full-width `shift` mode.
 * Shifting the content box by 296px moves the centered column left by 148px — clearing
 * the 300px floating island without narrowing the text column by even 1px.
 */
export const SUMMARY_ISLAND_SHIFT_RESERVE = 296;

/**
 * Minimum horizontal slack (`hostWidth - chatContentWidth`) required for adaptive zero-squeeze
 * `shift` mode (`232px` island + `80px` chrome overhead - `4px` inner clearance = `308px`).
 */
export const SUMMARY_ISLAND_SHIFT_MIN_FREE_SPACE =
  SUMMARY_ISLAND_SHIFT_MIN_WIDTH - 4 + SUMMARY_ISLAND_SHIFT_CHROME_OVERHEAD;

/** Horizontal slack (`hostWidth - chatContentWidth`) at which `shift` mode reaches full `300px` island width. */
export const SUMMARY_ISLAND_SHIFT_FULL_FREE_SPACE =
  SUMMARY_ISLAND_SHIFT_RESERVE + SUMMARY_ISLAND_SHIFT_CHROME_OVERHEAD;

/**
 * Minimum single-side gutter (px) where the 300px island fits quietly in the right gutter
 * with generous breathing room and zero chat shift (matches Codex Desktop's `300 + 8 + 92 = 400px`).
 */
export const SUMMARY_ISLAND_GUTTER_THRESHOLD = 400;

/** Island width threshold (px) below which compact horizontal padding and typography activate. */
export const SUMMARY_ISLAND_COMPACT_THRESHOLD = 240;

/**
 * Codex-aligned 3-tier responsive presentation mode:
 * - `gutter`: ultra-wide pane; pinned island sits quietly in the right gutter with zero shift.
 * - `shift`: medium-wide pane; pinned island opens full-width while chat smoothly shifts left.
 * - `overlay`: tight pane / narrow window; degrades to a dismissible Popover (closed by default,
 *   independent from the persisted wide-screen pinned preference).
 */
export type SummaryIslandDisplayMode = "gutter" | "shift" | "overlay";

export interface SummaryIslandLayout {
  readonly visible: boolean;
  readonly mode: SummaryIslandDisplayMode;
  readonly width: number;
  readonly right: number;
  readonly shiftReserve: number;
  readonly compact: boolean;
}

export interface SummaryIslandResolvedState {
  readonly open: boolean;
  readonly activeShiftReserve: number;
  readonly isOverlay: boolean;
}

const CSS_WIDTH_VALUE_PATTERN = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)$/i;

/**
 * Parse an explicit CSS length (`<number>px`) or percentage (`<number>%`) width into pixels.
 * Unresolved expressions (`calc(...)`, `min(...)`, `auto`, unitless numbers, empty strings)
 * return `undefined` so `computeSummaryIslandLayout` uses its safe fallback width.
 */
export function parseSummaryIslandChatWidthPx(raw: string, hostWidth: number): number | undefined {
  const match = CSS_WIDTH_VALUE_PATTERN.exec(raw.trim());
  if (match === null) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  if (match[2] === "%") {
    if (!Number.isFinite(hostWidth) || hostWidth <= 0) return undefined;
    const px = (value / 100) * hostWidth;
    return Number.isFinite(px) && px > 0 ? px : undefined;
  }
  return value;
}

/**
 * Compute Codex-aligned floating-island geometry & display mode (`gutter` / `shift` / `overlay`)
 * from the main column width and centered chat column width.
 */
export function computeSummaryIslandLayout(
  hostWidth: number,
  chatContentWidth?: number | undefined,
): SummaryIslandLayout {
  if (!Number.isFinite(hostWidth) || hostWidth <= 0) {
    return {
      visible: false,
      mode: "overlay",
      width: 0,
      right: SUMMARY_ISLAND_RIGHT_INSET,
      shiftReserve: 0,
      compact: false,
    };
  }
  const effectiveChatWidth =
    chatContentWidth !== undefined && Number.isFinite(chatContentWidth) && chatContentWidth > 0
      ? chatContentWidth
      : Math.min(920, Math.max(680, hostWidth * 0.64));
  const freeSpace = hostWidth - effectiveChatWidth;
  const rightGutter = freeSpace / 2;

  if (rightGutter >= SUMMARY_ISLAND_GUTTER_THRESHOLD) {
    return {
      visible: true,
      mode: "gutter",
      width: SUMMARY_ISLAND_MAX_WIDTH,
      right: SUMMARY_ISLAND_RIGHT_INSET,
      shiftReserve: 0,
      compact: false,
    };
  }

  if (freeSpace >= SUMMARY_ISLAND_SHIFT_MIN_FREE_SPACE) {
    const shiftReserve =
      freeSpace >= SUMMARY_ISLAND_SHIFT_FULL_FREE_SPACE
        ? SUMMARY_ISLAND_SHIFT_RESERVE
        : Math.floor(freeSpace - SUMMARY_ISLAND_SHIFT_CHROME_OVERHEAD);
    const width = Math.min(
      SUMMARY_ISLAND_MAX_WIDTH,
      Math.max(SUMMARY_ISLAND_SHIFT_MIN_WIDTH, shiftReserve + 4),
    );
    return {
      visible: true,
      mode: "shift",
      width,
      right: SUMMARY_ISLAND_RIGHT_INSET,
      shiftReserve,
      compact: width < SUMMARY_ISLAND_COMPACT_THRESHOLD,
    };
  }

  const right = hostWidth < 480 ? 10 : SUMMARY_ISLAND_RIGHT_INSET;
  const maxFitting = Math.max(180, Math.floor(hostWidth - right * 2));
  const width = Math.min(SUMMARY_ISLAND_MAX_WIDTH, maxFitting);
  return {
    visible: true,
    mode: "overlay",
    width,
    right,
    shiftReserve: 0,
    compact: width < SUMMARY_ISLAND_COMPACT_THRESHOLD,
  };
}

/**
 * Resolve effective open state and active chat-column shift reserve from layout mode,
 * persisted wide-screen pinned preference, ephemeral overlay popover state, and right-sidebar suppression.
 */
export function resolveSummaryIslandState(
  layout: SummaryIslandLayout,
  pinnedOpen: boolean,
  overlayOpen: boolean,
  suppressed: boolean,
): SummaryIslandResolvedState {
  const isOverlay = layout.mode === "overlay";
  if (!layout.visible || suppressed) {
    return { open: false, activeShiftReserve: 0, isOverlay };
  }
  if (isOverlay) {
    return { open: overlayOpen, activeShiftReserve: 0, isOverlay: true };
  }
  const open = pinnedOpen;
  return {
    open,
    activeShiftReserve: open && layout.mode === "shift" ? layout.shiftReserve : 0,
    isOverlay: false,
  };
}

/** Shared localStorage key persisting the user's open/closed island preference. */
export const SUMMARY_ISLAND_STORAGE_KEY = "codexhost.summaryIsland.open.v1";

/** Maximum active subsession rows shown before folding extra items into `+N`. */
export const MAX_VISIBLE_ACTIVE_SUBSESSIONS = 3;

export type SummaryIslandSubsessionStatus = "running" | "needsYou";

export type SummaryIslandPendingKind = "approval" | "plan-review" | "question";

declare module "@deepseek-ai/dsh-api-session-controller/client" {
  interface SessionProjectionMap {
    /** Host-projected active-state flags for a running Thread (`waitingOnApproval`, `waitingOnUserInput`). */
    activeFlags?: readonly string[];
  }
}

function normalizeActiveFlags(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const flags = value.filter((flag): flag is string => typeof flag === "string");
  return flags.length > 0 ? flags : undefined;
}

/** Host active-state flags carried by a Session list summary. */
export function summaryActiveFlags(summary: SessionSummary): readonly string[] | undefined {
  return normalizeActiveFlags(
    (summary.projectionValues as { readonly activeFlags?: unknown } | undefined)?.activeFlags,
  );
}

/** A pending approval, question, or plan review represented by Host active-state flags. */
export function pendingKindFromActiveFlags(
  flags: readonly string[] | undefined,
): SummaryIslandPendingKind | undefined {
  if (flags === undefined) return undefined;
  if (flags.includes("waitingOnApproval")) return "approval";
  if (flags.includes("waitingOnUserInput")) return "question";
  return undefined;
}

/** Reference-stable equality for Host active-state flags in list selectors. */
export function sameActiveFlags(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return left.length === right.length && left.every((flag, index) => flag === right[index]);
}

export interface SummaryIslandSubsessionIdentity {
  readonly delegated?: boolean | undefined;
  readonly harnessId?: string | undefined;
  readonly harnessName?: string | undefined;
  readonly roleSnapshot?: ThreadRoleSnapshot | undefined;
  readonly draftRoleSlug?: string | undefined;
  readonly hostId?: string | undefined;
  readonly hostOnline?: boolean | undefined;
}

export interface SummaryIslandSubsessionItem extends SummaryIslandSubsessionIdentity {
  readonly threadId: SessionId;
  readonly title: string;
  readonly status: SummaryIslandSubsessionStatus;
  readonly updatedAt: number;
}

export interface SummaryIslandSubsessionInput extends SummaryIslandSubsessionIdentity {
  readonly threadId: SessionId;
  readonly title: string;
  readonly status: string;
  readonly updatedAt: number;
}

export interface SummaryIslandSubsessionsSelection {
  readonly visible: readonly SummaryIslandSubsessionItem[];
  /** Items folded behind the `+N` toggle; rendered on demand by the island. */
  readonly overflow: readonly SummaryIslandSubsessionItem[];
  readonly overflowCount: number;
  readonly totalActive: number;
}

export interface SummaryIslandMemorySectionData {
  readonly kind: "memory";
  readonly version: number;
  readonly title: string;
  readonly summary: string;
  readonly hasContent: boolean;
}

export interface SummaryIslandSubsessionsSectionData {
  readonly kind: "subsessions";
  readonly visible: readonly SummaryIslandSubsessionItem[];
  readonly overflow: readonly SummaryIslandSubsessionItem[];
  readonly overflowCount: number;
  readonly totalActive: number;
}

export interface SummaryIslandSubagentAvatarItem {
  readonly id: string;
  readonly title: string;
  readonly kind: "subagent" | "sidechat";
  readonly active: boolean;
}

export interface SummaryIslandSubagentsSectionData {
  readonly kind: "subagents";
  readonly avatars: readonly SummaryIslandSubagentAvatarItem[];
  readonly activeCount: number;
  readonly doneCount: number;
  readonly sidechatCount: number;
  readonly totalCount: number;
}

export interface SummaryIslandUiCardItem {
  readonly cardId: string;
  readonly title: string;
  readonly cardKind: "decide" | "spec" | "html";
  readonly status: "pending" | "submitted" | "dismissed" | "expired";
  readonly passive: boolean;
  readonly summary?: string | undefined;
  readonly updatedAt: number;
}

export interface SummaryIslandUiCardsSectionData {
  readonly kind: "ui-cards";
  readonly items: readonly SummaryIslandUiCardItem[];
  readonly pendingCount: number;
  readonly totalCount: number;
}

export interface SummaryIslandChangesSectionData {
  readonly kind: "changes";
  readonly repoName: string;
  readonly branch?: string | undefined;
  readonly label: string;
  readonly changeCount: number;
  readonly additions: number;
  readonly deletions: number;
}

export type SummaryIslandSection =
  | SummaryIslandMemorySectionData
  | SummaryIslandSubagentsSectionData
  | SummaryIslandUiCardsSectionData
  | SummaryIslandSubsessionsSectionData
  | SummaryIslandChangesSectionData;

export type SummaryIslandStorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): SummaryIslandStorageLike | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readSummaryIslandOpenPreference(
  storage: SummaryIslandStorageLike | null = defaultStorage(),
): boolean {
  try {
    const raw = storage?.getItem(SUMMARY_ISLAND_STORAGE_KEY);
    if (raw === "false" || raw === "0") return false;
    return true;
  } catch {
    return true;
  }
}

export function writeSummaryIslandOpenPreference(
  open: boolean,
  storage: SummaryIslandStorageLike | null = defaultStorage(),
): void {
  try {
    storage?.setItem(SUMMARY_ISLAND_STORAGE_KEY, open ? "true" : "false");
  } catch {
    /* ignore storage quota / privacy mode restrictions */
  }
}

export interface SummaryIslandPreferenceStore {
  getSnapshot(): boolean;
  subscribe(listener: () => void): () => void;
  setOpen(open: boolean): void;
  toggle(): void;
}

export function createSummaryIslandPreferenceStore(
  storage: SummaryIslandStorageLike | null = defaultStorage(),
): SummaryIslandPreferenceStore {
  let open = readSummaryIslandOpenPreference(storage);
  const listeners = new Set<() => void>();
  const emit = (): void => {
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => open,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setOpen: (next) => {
      if (open === next) return;
      open = next;
      writeSummaryIslandOpenPreference(next, storage);
      emit();
    },
    toggle: () => {
      const next = !open;
      open = next;
      writeSummaryIslandOpenPreference(next, storage);
      emit();
    },
  };
}

/** Shared singleton preference store used by both Group Chat and 1-on-1 sessions. */
export const summaryIslandPreferenceStore = createSummaryIslandPreferenceStore();

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/\*\*([^*]+)\*\*/gu, "$1")
    .replace(/__([^_]+)__/gu, "$1")
    .replace(/\*([^*]+)\*/gu, "$1")
    .replace(/~~([^~]+)~~/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
}

const PRIORITY_HEADING_PATTERN =
  /(?:进行中|当前|下一步|待办|焦点|目标|in[\s-]*progress|active|current|next(?:\s+steps?)?|focus|working\s+on|todo)/iu;

const PRIORITY_LINE_PATTERN = /(?:进行中|当前|下一步|待确认|阻塞|wip|in[\s-]*progress|todo)/iu;

function truncateSummaryText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, Math.max(1, maxChars - 1)).trimEnd();
  return `${slice}…`;
}

/**
 * Extract a crisp single-line display title for Shared Room Memory:
 * prefers the leading `# H1` document title, then the first section heading,
 * and finally falls back to a concise brief when the document has no headings.
 */
export function extractMemoryDisplayTitle(markdown: string, maxChars = 48): string {
  if (markdown.trim().length === 0) return "";
  let inFence = false;
  let firstH1 = "";
  let firstHeading = "";

  for (const rawLine of markdown.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || trimmed.length === 0) continue;

    const headingMatch = /^(#{1,6})\s+(.+)$/u.exec(trimmed);
    if (headingMatch !== null) {
      const level = headingMatch[1]?.length ?? 6;
      const text = stripInlineMarkdown(headingMatch[2] ?? "");
      if (text.length === 0) continue;
      if (level === 1 && firstH1.length === 0) {
        firstH1 = text;
        break;
      }
      if (firstHeading.length === 0) {
        firstHeading = text;
      }
    }
  }

  const chosen = firstH1 || firstHeading || extractMemoryBriefSummary(markdown, maxChars);
  return truncateSummaryText(chosen, maxChars);
}

/**
 * Distill Shared Room Memory markdown into a crisp 1–2 line glanceable brief.
 * Prioritizes bullets/lines under an "in progress / current / next" heading or
 * explicitly marked in-progress, then falls back to the first meaningful bullet,
 * paragraph, or heading. Never returns a multi-paragraph wall of text.
 */
export function extractMemoryBriefSummary(markdown: string, maxChars = 96): string {
  if (markdown.trim().length === 0) return "";
  let inFence = false;
  let inPrioritySection = false;
  let firstHeading = "";
  const priorityItems: string[] = [];
  const generalItems: string[] = [];

  for (const rawLine of markdown.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || trimmed.length === 0) continue;
    if (/^[-*_]{3,}$/u.test(trimmed) || trimmed.startsWith("|")) continue;

    const headingMatch = /^#{1,6}\s+(.+)$/u.exec(trimmed);
    if (headingMatch !== null) {
      const headingText = stripInlineMarkdown(headingMatch[1] ?? "");
      if (headingText.length > 0 && firstHeading.length === 0) {
        firstHeading = headingText;
      }
      inPrioritySection = PRIORITY_HEADING_PATTERN.test(headingText);
      continue;
    }

    const uncheckedTaskMatch = /^[-*+]\s+\[\s\]\s+(.+)$/u.exec(trimmed);
    const checkedTaskMatch = /^[-*+]\s+\[[xX]\]\s+(.+)$/u.exec(trimmed);
    if (checkedTaskMatch !== null) {
      // Completed checklist items are deprioritized behind active bullets.
      const cleaned = stripInlineMarkdown(checkedTaskMatch[1] ?? "");
      if (cleaned.length > 0) generalItems.push(cleaned);
      continue;
    }
    if (uncheckedTaskMatch !== null) {
      const cleaned = stripInlineMarkdown(uncheckedTaskMatch[1] ?? "");
      if (cleaned.length > 0) priorityItems.push(cleaned);
      continue;
    }

    const bulletMatch = /^(?:[-*+]|\d+[.)])\s+(.+)$/u.exec(trimmed);
    const rawCandidate = bulletMatch !== null ? (bulletMatch[1] ?? "") : trimmed;
    const cleaned = stripInlineMarkdown(rawCandidate.replace(/^>\s*/u, ""));
    if (cleaned.length === 0) continue;

    if (inPrioritySection || PRIORITY_LINE_PATTERN.test(cleaned)) {
      priorityItems.push(cleaned);
    } else {
      generalItems.push(cleaned);
    }
  }

  const chosen = priorityItems.length > 0 ? priorityItems : generalItems;
  if (chosen.length === 0) {
    return truncateSummaryText(firstHeading, maxChars);
  }
  const primary = chosen[0]!;
  if (primary.length >= 34 || chosen.length === 1) {
    return truncateSummaryText(primary, maxChars);
  }
  const combined = `${primary}；${chosen[1]!}`;
  return truncateSummaryText(combined, maxChars);
}

const ACTIVE_STATUS_RANK: Record<SummaryIslandSubsessionStatus, number> = {
  needsYou: 0,
  running: 1,
};

function compareActiveSubsessions(
  left: SummaryIslandSubsessionItem,
  right: SummaryIslandSubsessionItem,
): number {
  const rankDiff = ACTIVE_STATUS_RANK[left.status] - ACTIVE_STATUS_RANK[right.status];
  if (rankDiff !== 0) return rankDiff;
  if (left.updatedAt !== right.updatedAt) return right.updatedAt - left.updatedAt;
  return String(left.threadId).localeCompare(String(right.threadId));
}

export function sameSubsessionIdentity(
  left: SummaryIslandSubsessionIdentity,
  right: SummaryIslandSubsessionIdentity,
): boolean {
  return (
    left.delegated === right.delegated &&
    left.harnessId === right.harnessId &&
    left.harnessName === right.harnessName &&
    left.draftRoleSlug === right.draftRoleSlug &&
    left.hostId === right.hostId &&
    left.hostOnline === right.hostOnline &&
    left.roleSnapshot?.slug === right.roleSnapshot?.slug &&
    left.roleSnapshot?.name === right.roleSnapshot?.name &&
    left.roleSnapshot?.avatar === right.roleSnapshot?.avatar &&
    left.roleSnapshot?.accentColor === right.roleSnapshot?.accentColor
  );
}

/**
 * Extract Harness and Role identity metadata from a delegated subsession summary.
 * Returns an empty object for non-delegated sessions (such as native `subagent` rows).
 */
export function extractDelegatedSubsessionIdentity(
  summary: SessionSummary,
): SummaryIslandSubsessionIdentity {
  const rawParent = summary.projectionValues?.threadTreeParent ?? null;
  const delegated =
    summary.origin !== "subagent" && typeof rawParent === "string" && rawParent.length > 0;
  if (!delegated) return {};

  const harness = summary.projectionValues?.harnessIdentity ?? null;
  const harnessId = harness?.id?.trim() || undefined;
  const harnessName = harness?.name?.trim() || undefined;
  const roleSnapshot = summary.projectionValues?.roleSnapshot ?? undefined;
  const draftRoleSlug = summary.projectionValues?.draftRoleSlug?.trim() || undefined;
  const remoteHost = summary.projectionValues?.remoteHost;
  const rawHostId =
    remoteHost?.hostId ?? summary.projectionValues?.threadReference?.hostId ?? undefined;
  const hostId = rawHostId && rawHostId !== "local" ? rawHostId : undefined;
  const hostOnline = remoteHost !== undefined ? remoteHost.state !== "disconnected" : undefined;

  return {
    delegated: true,
    ...(harnessId !== undefined ? { harnessId } : {}),
    ...(harnessName !== undefined ? { harnessName } : {}),
    ...(roleSnapshot !== undefined ? { roleSnapshot } : {}),
    ...(draftRoleSlug !== undefined ? { draftRoleSlug } : {}),
    ...(hostId !== undefined ? { hostId } : {}),
    ...(hostOnline !== undefined ? { hostOnline } : {}),
  };
}

function pickSubsessionIdentity(
  item: SummaryIslandSubsessionIdentity,
): SummaryIslandSubsessionIdentity {
  return {
    ...(item.delegated !== undefined ? { delegated: item.delegated } : {}),
    ...(item.harnessId !== undefined ? { harnessId: item.harnessId } : {}),
    ...(item.harnessName !== undefined ? { harnessName: item.harnessName } : {}),
    ...(item.roleSnapshot !== undefined ? { roleSnapshot: item.roleSnapshot } : {}),
    ...(item.draftRoleSlug !== undefined ? { draftRoleSlug: item.draftRoleSlug } : {}),
    ...(item.hostId !== undefined ? { hostId: item.hostId } : {}),
    ...(item.hostOnline !== undefined ? { hostOnline: item.hostOnline } : {}),
  };
}

/**
 * Filter to strictly active (`needsYou` / `running`) subsessions, sort active-first
 * (`needsYou` > `running`, then newest `updatedAt`), and cap visible items with `+N` overflow.
 */
export function selectActiveSubsessionsForIsland(
  items: readonly SummaryIslandSubsessionInput[],
  maxVisible = MAX_VISIBLE_ACTIVE_SUBSESSIONS,
): SummaryIslandSubsessionsSelection {
  const active: SummaryIslandSubsessionItem[] = [];
  for (const item of items) {
    if (item.status === "needsYou" || item.status === "running") {
      active.push({
        threadId: item.threadId,
        title: item.title,
        status: item.status,
        updatedAt: item.updatedAt,
        ...pickSubsessionIdentity(item),
      });
    }
  }
  active.sort(compareActiveSubsessions);
  const limit = Math.max(0, maxVisible);
  const visible = active.slice(0, limit);
  const overflow = active.slice(visible.length);
  return {
    visible,
    overflow,
    overflowCount: overflow.length,
    totalActive: active.length,
  };
}

function sessionHostId(summary: SessionSummary): string {
  return (
    summary.projectionValues?.threadReference?.hostId ??
    summary.projectionValues?.remoteHost?.hostId ??
    "local"
  );
}

function sessionTitleOf(summary: SessionSummary): string {
  const displayTitle = summary.displayTitle?.trim();
  if (displayTitle) return displayTitle;
  const title = summary.title?.trim();
  if (title) return title;
  return String(summary.id);
}

function activeStatusOfSession(
  summary: SessionSummary,
  sessionStatuses: SessionStatusSnapshot,
): SummaryIslandSubsessionStatus | null {
  const live = sessionStatuses.get(summary.id);
  const kind =
    live?.pendingInteraction?.kind ?? pendingKindFromActiveFlags(summaryActiveFlags(summary));
  if (kind === "approval" || kind === "plan-review" || kind === "question") {
    return "needsYou";
  }
  const running = live?.running ?? summary.running ?? false;
  return running ? "running" : null;
}

function isDescendantOfSession(
  candidate: SessionSummary,
  rootSessionId: SessionId,
  rootHostId: string,
  sessionList: SessionListState,
): boolean {
  if (candidate.id === rootSessionId) return false;
  if (sessionHostId(candidate) !== rootHostId) return false;

  const visited = new Set<string>([candidate.id]);
  let cursor: SessionSummary | undefined = candidate;
  while (cursor !== undefined) {
    let parentId: string | null = null;
    if (cursor.origin === "subagent") {
      parentId = cursor.parentId ?? null;
    } else {
      const raw = cursor.projectionValues?.threadTreeParent ?? null;
      parentId = typeof raw === "string" && raw.length > 0 ? raw : null;
    }
    if (parentId === null || visited.has(parentId)) return false;
    if (parentId === rootSessionId) return true;
    visited.add(parentId);
    const parentSummary = sessionList.byId[parentId as SessionId];
    if (parentSummary === undefined) return false;
    if (sessionHostId(parentSummary) !== rootHostId) return false;
    cursor = parentSummary;
  }
  return false;
}

/**
 * Derive strictly active (`needsYou` / `running`) delegated or native-subagent descendants
 * of a 1-on-1 conversation session.
 */
export function deriveSessionActiveSubsessions(
  rootSessionId: SessionId,
  sessionList: SessionListState,
  sessionStatuses: SessionStatusSnapshot,
): readonly SummaryIslandSubsessionItem[] {
  const rootSummary = sessionList.byId[rootSessionId];
  const rootHostId = rootSummary === undefined ? "local" : sessionHostId(rootSummary);
  const active: SummaryIslandSubsessionItem[] = [];

  for (const summary of Object.values(sessionList.byId)) {
    if (summary === undefined || summary.id === rootSessionId) continue;
    const status = activeStatusOfSession(summary, sessionStatuses);
    if (status === null) continue;
    if (!isDescendantOfSession(summary, rootSessionId, rootHostId, sessionList)) continue;
    active.push({
      threadId: summary.id,
      title: sessionTitleOf(summary),
      status,
      updatedAt: summary.updatedAt,
      ...extractDelegatedSubsessionIdentity(summary),
    });
  }

  active.sort(compareActiveSubsessions);
  return active;
}

/**
 * Derive the quiet Git changes summary row for the island.
 * Returns `null` when the session has no Git repository (so the Changes section stays hidden).
 */
export function deriveGitChangesSummary(
  gitState: GitSessionState | undefined,
  changeCount: number,
  fallbackCwd?: string | undefined,
): SummaryIslandChangesSectionData | null {
  if (gitState === undefined) return null;
  const activeRepo =
    gitState.repos.find((repo) => repo.repoRoot === gitState.activeRepoRoot) ?? gitState.repos[0];
  const hasGitRepo = gitState.status?.isGitRepo === true || activeRepo !== undefined;
  if (!hasGitRepo) return null;

  const repoPath = activeRepo?.repoRoot ?? gitState.status?.repoRoot ?? fallbackCwd ?? "";
  const repoName =
    activeRepo?.name?.trim() || (repoPath ? workspaceTitleOf(repoPath) : "") || repoPath;
  if (!repoName) return null;

  const rawBranch = gitState.status?.branch?.trim() || activeRepo?.branch?.trim() || "";
  const detachedSha =
    (gitState.status?.detached || activeRepo?.detached) &&
    (gitState.status?.headSha || activeRepo?.headSha)
      ? (gitState.status?.headSha ?? activeRepo?.headSha ?? "").slice(0, 7)
      : "";
  const branch = rawBranch || detachedSha || undefined;
  const label = branch !== undefined ? `${repoName} · ${branch}` : repoName;

  const additions = Math.max(
    0,
    (gitState.status?.stagedTotals?.additions ?? 0) +
      (gitState.status?.unstagedTotals?.additions ?? 0),
  );
  const deletions = Math.max(
    0,
    (gitState.status?.stagedTotals?.deletions ?? 0) +
      (gitState.status?.unstagedTotals?.deletions ?? 0),
  );

  return {
    kind: "changes",
    repoName,
    ...(branch !== undefined ? { branch } : {}),
    label,
    changeCount: Math.max(0, changeCount),
    additions,
    deletions,
  };
}

const MAX_SUBAGENT_ISLAND_AVATARS = 4;

/**
 * Derive the Codex-style `Subagents` summary row from verified related subagents & side chats.
 * Returns `null` when both catalogs are empty.
 */
export function deriveRelatedSubagentsSummary(
  subagents: readonly RelatedThreadSummary[],
  sidechats: readonly RelatedThreadSummary[],
): SummaryIslandSubagentsSectionData | null {
  const totalCount = subagents.length + sidechats.length;
  if (totalCount === 0) return null;

  let activeCount = 0;
  let doneCount = 0;
  const activeItems: RelatedThreadSummary[] = [];
  const doneItems: RelatedThreadSummary[] = [];

  for (const item of subagents) {
    if (item.status === "running") {
      activeCount += 1;
      activeItems.push(item);
    } else {
      if (item.status === "completed") doneCount += 1;
      doneItems.push(item);
    }
  }

  const orderedForAvatars = [...activeItems, ...doneItems];
  const avatars: SummaryIslandSubagentAvatarItem[] = [];
  const seen = new Set<string>();
  for (const item of orderedForAvatars) {
    if (avatars.length >= MAX_SUBAGENT_ISLAND_AVATARS) break;
    if (seen.has(item.childId)) continue;
    seen.add(item.childId);
    avatars.push({
      id: item.childId,
      title: item.title,
      kind: "subagent",
      active: item.status === "running",
    });
  }

  return {
    kind: "subagents",
    avatars,
    activeCount,
    doneCount,
    sidechatCount: sidechats.length,
    totalCount,
  };
}

export interface BuildSummaryIslandSectionsInput {
  readonly order: readonly ("memory" | "subagents" | "ui-cards" | "subsessions" | "changes")[];
  readonly memory?:
    | {
        readonly version: number;
        readonly markdown: string;
      }
    | null
    | undefined;
  readonly subagents?: SummaryIslandSubagentsSectionData | null | undefined;
  readonly uiCards?: SummaryIslandUiCardsSectionData | null | undefined;
  readonly subsessions?: readonly SummaryIslandSubsessionInput[] | undefined;
  readonly changes?: SummaryIslandChangesSectionData | null | undefined;
  readonly maxVisibleSubsessions?: number | undefined;
}

/**
 * Assemble ordered non-empty sections for `FloatingSummaryIsland`.
 * Empty sections (no active subsessions, no Git repo, or omitted memory) are excluded so
 * returning `[]` lets the caller suppress the island shell completely.
 */
export function buildSummaryIslandSections(
  input: BuildSummaryIslandSectionsInput,
): readonly SummaryIslandSection[] {
  const sections: SummaryIslandSection[] = [];
  for (const kind of input.order) {
    if (kind === "memory" && input.memory != null) {
      const title = extractMemoryDisplayTitle(input.memory.markdown);
      const summary = extractMemoryBriefSummary(input.memory.markdown);
      sections.push({
        kind: "memory",
        version: input.memory.version,
        title,
        summary,
        hasContent: title.length > 0 || summary.length > 0,
      });
    } else if (kind === "subagents" && input.subagents != null && input.subagents.totalCount > 0) {
      sections.push(input.subagents);
    } else if (kind === "ui-cards" && input.uiCards != null && input.uiCards.totalCount > 0) {
      sections.push(input.uiCards);
    } else if (kind === "subsessions" && input.subsessions !== undefined) {
      const selection = selectActiveSubsessionsForIsland(
        input.subsessions,
        input.maxVisibleSubsessions ?? MAX_VISIBLE_ACTIVE_SUBSESSIONS,
      );
      if (selection.totalActive > 0) {
        sections.push({
          kind: "subsessions",
          visible: selection.visible,
          overflow: selection.overflow,
          overflowCount: selection.overflowCount,
          totalActive: selection.totalActive,
        });
      }
    } else if (kind === "changes" && input.changes != null) {
      sections.push(input.changes);
    }
  }
  return sections;
}
