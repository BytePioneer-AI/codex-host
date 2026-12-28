/**
 * Pure search, ranking, highlight segmentation, and keyboard navigation model
 * for Global Search. Free of DOM and React dependencies.
 */

export type CommandPaletteScope = "all" | "threads" | "messages" | "projects" | "settings";

export type CommandPaletteCategory = Exclude<CommandPaletteScope, "all">;

export const COMMAND_PALETTE_SCOPES: readonly CommandPaletteScope[] = [
  "all",
  "threads",
  "messages",
  "projects",
  "settings",
];

/** Wire contract cap shared with `session/search` RPC (UTF-16 code units). */
export const PALETTE_QUERY_MAX_CODE_UNITS = 500;

/** Debounce interval before issuing async message-body and workspace-file search RPCs. */
export const PALETTE_MESSAGE_SEARCH_DEBOUNCE_MS = 220;

export interface PaletteThreadSource {
  readonly id: string;
  readonly title: string;
  readonly workspaceName: string;
  readonly updatedAt: number;
  readonly archived: boolean;
  readonly current: boolean;
  readonly harnessId?: string;
  readonly harnessName?: string;
  readonly hostId?: string;
  readonly cwd?: string;
}

export interface PaletteMessageSource {
  readonly sessionId: string;
  readonly sessionTitle: string;
  readonly workspaceName: string;
  readonly snippet: string;
  readonly archived: boolean;
  readonly role?: "user" | "assistant";
  readonly messageId?: string;
  readonly seq?: number;
  readonly updatedAt?: number;
  readonly harnessId?: string;
  readonly harnessName?: string;
}

export interface PaletteProjectSource {
  readonly id: string;
  readonly title: string;
  readonly path: string;
  readonly sessionCount: number;
  readonly latestSessionId?: string;
  readonly remote: boolean;
  readonly hostLabel?: string;
}

export interface PaletteFileSource {
  readonly path: string;
  readonly name: string;
  readonly directory: string;
  readonly kind: "file" | "directory";
  readonly sessionId: string;
}

export type PaletteSettingKind = "settings" | "panel" | "sidebar-tab";

export interface PaletteSettingSource {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly category: PaletteSettingKind;
  readonly keywords?: readonly string[];
  readonly iconKind?: string;
  readonly tabKind?: string;
  readonly panelId?: string;
  readonly sectionId?: string;
}

/**
 * Assemble deduplicated search keywords for a settings section entry in Global Search,
 * combining slot metadata with the English `"settings"` fallback and active-locale label.
 */
export function buildPaletteSettingKeywords(
  row: {
    readonly id: string;
    readonly group?: string;
    readonly keywords: readonly string[];
  },
  localizedSettingsLabel: string,
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (value: string | undefined) => {
    const trimmed = value?.trim() ?? "";
    if (trimmed === "") return;
    const folded = trimmed.toLowerCase();
    if (seen.has(folded)) return;
    seen.add(folded);
    out.push(trimmed);
  };
  push(row.id);
  push(row.group);
  for (const keyword of row.keywords) push(keyword);
  push("settings");
  if (localizedSettingsLabel && localizedSettingsLabel !== "scope.settings") {
    push(localizedSettingsLabel);
  }
  return out;
}

export interface CommandPaletteSources {
  readonly threads: readonly PaletteThreadSource[];
  readonly messages: readonly PaletteMessageSource[];
  readonly projects: readonly PaletteProjectSource[];
  readonly files?: readonly PaletteFileSource[];
  readonly settings: readonly PaletteSettingSource[];
}

export type CommandPaletteItem =
  | {
      readonly kind: "thread";
      readonly key: string;
      readonly scope: "threads";
      readonly score: number;
      readonly source: PaletteThreadSource;
    }
  | {
      readonly kind: "message";
      readonly key: string;
      readonly scope: "messages";
      readonly score: number;
      readonly source: PaletteMessageSource;
    }
  | {
      readonly kind: "project";
      readonly key: string;
      readonly scope: "projects";
      readonly score: number;
      readonly source: PaletteProjectSource;
    }
  | {
      readonly kind: "file";
      readonly key: string;
      readonly scope: "projects";
      readonly score: number;
      readonly source: PaletteFileSource;
    }
  | {
      readonly kind: "setting";
      readonly key: string;
      readonly scope: "settings";
      readonly score: number;
      readonly source: PaletteSettingSource;
    };

export interface CommandPaletteGroup {
  readonly scope: CommandPaletteCategory;
  readonly items: readonly CommandPaletteItem[];
  readonly total: number;
}

export interface CommandPaletteResult {
  readonly groups: readonly CommandPaletteGroup[];
  readonly flatItems: readonly CommandPaletteItem[];
  readonly counts: Readonly<Record<CommandPaletteScope, number>>;
}

export interface HighlightSegment {
  readonly text: string;
  readonly highlighted: boolean;
}

const ALL_LIMITS_EMPTY: Readonly<Record<CommandPaletteCategory, number>> = {
  threads: 6,
  messages: 0,
  projects: 4,
  settings: 5,
};

const ALL_LIMITS_QUERY: Readonly<Record<CommandPaletteCategory, number>> = {
  threads: 6,
  messages: 5,
  projects: 6,
  settings: 5,
};

const SINGLE_SCOPE_LIMIT = 50;

/** Split a workspace-relative or absolute file path into display basename and parent directory. */
export function splitWorkspaceFilePath(rawPath: string): {
  readonly name: string;
  readonly directory: string;
} {
  const trimmed = rawPath.replace(/[/\\]+$/u, "");
  const slashIndex = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (slashIndex < 0) {
    return { name: trimmed || rawPath, directory: "" };
  }
  return {
    name: trimmed.slice(slashIndex + 1) || rawPath,
    directory: trimmed.slice(0, slashIndex),
  };
}

/**
 * Strip NUL bytes and clamp a search query without splitting UTF-16 surrogate pairs.
 */
export function sanitizePaletteQuery(raw: string): string {
  const withoutNul = raw.replaceAll("\0", "");
  if (withoutNul.length <= PALETTE_QUERY_MAX_CODE_UNITS) return withoutNul;
  let end = PALETTE_QUERY_MAX_CODE_UNITS;
  const last = withoutNul.charCodeAt(end - 1);
  const next = withoutNul.charCodeAt(end);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
  return withoutNul.slice(0, end);
}

/** Lowercase, with `İ` and `i` plus a combining dot, its lowercase form, both read as a plain `i`. */
export function foldCase(text: string): string {
  return text.replace(/İ\u0307?|[iI]\u0307/gu, "i").toLowerCase();
}

/** Where each code unit of the folded text starts in `text`, followed by the length of `text`. */
function foldedOffsets(text: string): readonly number[] | null {
  if (!text.includes("\u0307")) return null;
  const offsets: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (index > 0 && text[index] === "\u0307" && /[iIİ]/u.test(text.charAt(index - 1))) continue;
    offsets.push(index);
  }
  return [...offsets, text.length];
}

/** Split a raw search string into lowercase non-empty search tokens. */
export function tokenizeQuery(query: string): readonly string[] {
  const trimmed = foldCase(query.trim());
  if (trimmed === "") return [];
  return trimmed.split(/\s+/u).filter((part) => part.length > 0);
}

function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text.charAt(index - 1);
  return /[\s/_.:-]/u.test(prev);
}

/**
 * Compute subsequence fuzzy score when contiguous substring match is absent.
 * Returns 0 when not all characters of `token` appear in order within `haystack`.
 */
function subsequenceScore(haystack: string, token: string): number {
  if (token.length < 2 || haystack.length < token.length) return 0;
  let hi = 0;
  let consecutive = 0;
  let bestConsecutive = 0;
  let boundaryHits = 0;
  for (let ti = 0; ti < token.length; ti += 1) {
    const ch = token.charAt(ti);
    const found = haystack.indexOf(ch, hi);
    if (found < 0) return 0;
    if (found === hi) {
      consecutive += 1;
      if (consecutive > bestConsecutive) bestConsecutive = consecutive;
    } else {
      consecutive = 1;
    }
    if (isWordBoundary(haystack, found)) boundaryHits += 1;
    hi = found + 1;
  }
  const density = token.length / Math.max(haystack.length, 1);
  return 18 + Math.min(20, bestConsecutive * 4) + Math.min(12, boundaryHits * 3) + density * 10;
}

function scoreTokenAgainstField(field: string, token: string, primaryWeight: number): number {
  if (field === "") return 0;
  if (field === token) return 120 * primaryWeight;
  if (field.startsWith(token)) return 96 * primaryWeight;
  const index = field.indexOf(token);
  if (index >= 0) {
    const boundaryBonus = isWordBoundary(field, index) ? 18 : 0;
    const positionPenalty = Math.min(20, index * 0.4);
    return (72 + boundaryBonus - positionPenalty) * primaryWeight;
  }
  const fuzzy = subsequenceScore(field, token);
  return fuzzy > 0 ? fuzzy * primaryWeight : 0;
}

/**
 * Rank a candidate against a query. Every query token must match either the primary
 * label or one of the secondary searchable fields. Returns 0 when unmatched.
 */
export function scoreSearchMatch(
  query: string,
  primary: string,
  secondary: readonly (string | undefined)[] = [],
): number {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return 1;
  const normalizedPrimary = foldCase(primary.trim());
  const normalizedSecondary = secondary
    .map((entry) => foldCase(entry?.trim() ?? ""))
    .filter((entry) => entry.length > 0);
  const fullQuery = tokens.join(" ");

  let total = 0;
  for (const token of tokens) {
    let best = scoreTokenAgainstField(normalizedPrimary, token, 1.0);
    for (const field of normalizedSecondary) {
      const candidate = scoreTokenAgainstField(field, token, 0.72);
      if (candidate > best) best = candidate;
    }
    if (best <= 0) return 0;
    total += best;
  }

  // Reward full-phrase match on the primary title when multiple tokens are present.
  if (tokens.length > 1) {
    if (normalizedPrimary === fullQuery) total += 80;
    else if (normalizedPrimary.startsWith(fullQuery)) total += 48;
    else if (normalizedPrimary.includes(fullQuery)) total += 28;
  }

  return total;
}

/**
 * Split text into plain and highlighted segments for every query token,
 * merging adjacent or overlapping match intervals safely.
 */
export function splitHighlightSegments(text: string, query: string): readonly HighlightSegment[] {
  if (text === "") return [];
  const tokens = [...new Set(tokenizeQuery(query))].sort((a, b) => b.length - a.length);
  if (tokens.length === 0) return [{ text, highlighted: false }];

  const lower = foldCase(text);
  const offsets = foldedOffsets(text);
  const ranges: [number, number][] = [];
  for (const token of tokens) {
    let offset = 0;
    while (offset < lower.length) {
      const idx = lower.indexOf(token, offset);
      if (idx < 0) break;
      offset = idx + token.length;
      ranges.push([offsets?.[idx] ?? idx, offsets?.[offset] ?? offset]);
    }
  }
  if (ranges.length === 0) return [{ text, highlighted: false }];

  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const [start, end] of ranges) {
    const prev = merged.at(-1);
    if (prev !== undefined && start <= prev[1]) {
      if (end > prev[1]) prev[1] = end;
    } else {
      merged.push([start, end]);
    }
  }

  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), highlighted: false });
    }
    segments.push({ text: text.slice(start, end), highlighted: true });
    cursor = end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), highlighted: false });
  }
  return segments;
}

/**
 * Filter, score, rank, and group cross-resource Global Search entries for a query and scope.
 */
export function buildCommandPaletteResults(
  sources: CommandPaletteSources,
  query: string,
  scope: CommandPaletteScope,
): CommandPaletteResult {
  const hasQuery = tokenizeQuery(query).length > 0;

  const rankedThreads: CommandPaletteItem[] = [];
  for (const thread of sources.threads) {
    const base = hasQuery
      ? scoreSearchMatch(query, thread.title, [
          thread.workspaceName,
          thread.harnessName,
          thread.harnessId,
          thread.cwd,
          thread.archived ? "archived 已归档" : undefined,
        ])
      : 100;
    if (base <= 0) continue;
    // Slight preference for active threads over archived threads on equal text match.
    const archivedPenalty = thread.archived ? -8 : 0;
    const currentBoost = !hasQuery && thread.current ? 4 : 0;
    rankedThreads.push({
      kind: "thread",
      key: `thread:${thread.id}`,
      scope: "threads",
      score: base + archivedPenalty + currentBoost,
      source: thread,
    });
  }
  rankedThreads.sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (Math.abs(scoreDiff) > 0.001) return scoreDiff;
    const aTime = a.kind === "thread" ? a.source.updatedAt : 0;
    const bTime = b.kind === "thread" ? b.source.updatedAt : 0;
    return bTime - aTime;
  });

  const rankedMessages: CommandPaletteItem[] = [];
  if (hasQuery) {
    sources.messages.forEach((msg, index) => {
      // Preserve backend FTS5 relevance ordering while giving a mild boost for title/snippet token hits.
      const matchBonus = scoreSearchMatch(query, msg.snippet, [
        msg.sessionTitle,
        msg.workspaceName,
      ]);
      const base = Math.max(50, matchBonus) + Math.max(0, 30 - index * 0.5);
      rankedMessages.push({
        kind: "message",
        key: `message:${msg.sessionId}:${msg.messageId ?? index}`,
        scope: "messages",
        score: base + (msg.archived ? -4 : 0),
        source: msg,
      });
    });
    rankedMessages.sort((a, b) => b.score - a.score);
  }

  const rankedProjects: CommandPaletteItem[] = [];
  for (const project of sources.projects) {
    const base = hasQuery
      ? scoreSearchMatch(query, project.title, [
          project.path,
          project.hostLabel,
          project.remote ? "remote 远程" : undefined,
        ])
      : 100 + Math.min(20, project.sessionCount);
    if (base <= 0) continue;
    rankedProjects.push({
      kind: "project",
      key: `project:${project.id}`,
      scope: "projects",
      score: base,
      source: project,
    });
  }
  rankedProjects.sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (Math.abs(scoreDiff) > 0.001) return scoreDiff;
    const aCount = a.kind === "project" ? a.source.sessionCount : 0;
    const bCount = b.kind === "project" ? b.source.sessionCount : 0;
    return bCount - aCount;
  });

  const rankedFiles: CommandPaletteItem[] = [];
  if (hasQuery && sources.files !== undefined) {
    sources.files.forEach((file, index) => {
      const matchBonus = scoreSearchMatch(query, file.name, [file.path, file.directory]);
      const base = Math.max(48, matchBonus) + Math.max(0, 24 - index * 0.5);
      rankedFiles.push({
        kind: "file",
        key: `file:${file.sessionId}:${file.path}`,
        scope: "projects",
        score: base + (file.kind === "file" ? 2 : 0),
        source: file,
      });
    });
    rankedFiles.sort((a, b) => b.score - a.score);
  }

  const mergedProjectsAndFiles: CommandPaletteItem[] = hasQuery
    ? [...rankedProjects, ...rankedFiles].sort((a, b) => b.score - a.score)
    : rankedProjects;

  const rankedSettings: CommandPaletteItem[] = [];
  for (const setting of sources.settings) {
    const base = hasQuery
      ? scoreSearchMatch(query, setting.title, [
          setting.subtitle,
          setting.id,
          ...(setting.keywords ?? []),
        ])
      : 100;
    if (base <= 0) continue;
    rankedSettings.push({
      kind: "setting",
      key: `setting:${setting.category}:${setting.id}`,
      scope: "settings",
      score: base,
      source: setting,
    });
  }
  if (hasQuery) {
    rankedSettings.sort((a, b) => b.score - a.score);
  }

  const buckets: Readonly<Record<CommandPaletteCategory, readonly CommandPaletteItem[]>> = {
    threads: rankedThreads,
    messages: rankedMessages,
    projects: mergedProjectsAndFiles,
    settings: rankedSettings,
  };

  const counts: Record<CommandPaletteScope, number> = {
    all:
      rankedThreads.length +
      rankedMessages.length +
      mergedProjectsAndFiles.length +
      rankedSettings.length,
    threads: rankedThreads.length,
    messages: rankedMessages.length,
    projects: mergedProjectsAndFiles.length,
    settings: rankedSettings.length,
  };

  const categoriesToShow: readonly CommandPaletteCategory[] =
    scope === "all" ? ["threads", "messages", "projects", "settings"] : [scope];

  const groups: CommandPaletteGroup[] = [];
  const flatItems: CommandPaletteItem[] = [];
  for (const category of categoriesToShow) {
    const list = buckets[category];
    const limit =
      scope === "all"
        ? hasQuery
          ? ALL_LIMITS_QUERY[category]
          : ALL_LIMITS_EMPTY[category]
        : SINGLE_SCOPE_LIMIT;
    const sliced = limit > 0 ? list.slice(0, limit) : [];
    if (sliced.length === 0) continue;
    groups.push({ scope: category, items: sliced, total: list.length });
    flatItems.push(...sliced);
  }

  return { groups, flatItems, counts };
}

/** Wrap-around vertical selection movement across flattened grouped items. */
export function stepSelectionIndex(
  currentIndex: number,
  delta: number,
  totalCount: number,
): number {
  if (totalCount <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= totalCount) {
    return delta >= 0 ? 0 : totalCount - 1;
  }
  return (((currentIndex + delta) % totalCount) + totalCount) % totalCount;
}

/** Cyclic scope switching via Tab (+1) and Shift+Tab (-1). */
export function stepScope(current: CommandPaletteScope, direction: 1 | -1): CommandPaletteScope {
  const index = COMMAND_PALETTE_SCOPES.indexOf(current);
  const next =
    ((((index < 0 ? 0 : index) + direction) % COMMAND_PALETTE_SCOPES.length) +
      COMMAND_PALETTE_SCOPES.length) %
    COMMAND_PALETTE_SCOPES.length;
  return COMMAND_PALETTE_SCOPES[next] ?? "all";
}

export interface PaletteKeyEventLike {
  readonly key: string;
  readonly code?: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly nativeEvent?: {
    readonly isComposing?: boolean;
    readonly keyCode?: number;
  };
}

export type PaletteKeyAction =
  | { readonly type: "move"; readonly delta: 1 | -1 }
  | { readonly type: "scope"; readonly direction: 1 | -1 }
  | { readonly type: "confirm" }
  | { readonly type: "close" }
  | { readonly type: "none" };

/**
 * Translate a keydown event inside Global Search into a high-level action,
 * completely suppressing navigation/confirmation during CJK IME composition.
 */
export function resolvePaletteKeyAction(
  event: PaletteKeyEventLike,
  isImeActive: boolean,
): PaletteKeyAction {
  const native = event.nativeEvent ?? event;
  if (isImeActive || native.isComposing === true || native.keyCode === 229) {
    return { type: "none" };
  }
  const ctrl = event.ctrlKey === true;
  const meta = event.metaKey === true;
  const alt = event.altKey === true;
  const shift = event.shiftKey === true;

  if (event.key === "Escape" && !ctrl && !meta && !alt) {
    return { type: "close" };
  }
  if (event.key === "ArrowDown" && !ctrl && !meta && !alt && !shift) {
    return { type: "move", delta: 1 };
  }
  if (event.key === "ArrowUp" && !ctrl && !meta && !alt && !shift) {
    return { type: "move", delta: -1 };
  }
  if (ctrl && !meta && !alt && !shift && (event.key === "n" || event.key === "N")) {
    return { type: "move", delta: 1 };
  }
  if (ctrl && !meta && !alt && !shift && (event.key === "p" || event.key === "P")) {
    return { type: "move", delta: -1 };
  }
  if (event.key === "Tab" && !ctrl && !meta && !alt) {
    return { type: "scope", direction: shift ? -1 : 1 };
  }
  if (event.key === "Enter" && !ctrl && !meta && !alt && !shift) {
    return { type: "confirm" };
  }
  return { type: "none" };
}

export interface GlobalPaletteHotkeyInput {
  readonly code: string;
  readonly control: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly meta: boolean;
  readonly repeat: boolean;
  readonly composing: boolean;
  readonly defaultPrevented: boolean;
}

export interface GlobalPaletteHotkeyContext {
  readonly region: "page" | "editable" | "terminal";
  readonly modal: string | null;
}

export const COMMAND_PALETTE_MODAL_ID = "command-palette";

/**
 * Determine whether a Web-side `Mod+K` gesture should toggle Global Search.
 * Desktop uses the registered `shortcuts` binding directly, while Web supports both
 * the registered `Mod+Alt+K` default and native `Mod+K` without hijacking terminal input
 * or unrelated foreground modals.
 */
export function shouldTriggerWebModK(
  gesture: GlobalPaletteHotkeyInput,
  context: GlobalPaletteHotkeyContext,
  platform: "macos" | "windows" | "linux",
): boolean {
  if (gesture.defaultPrevented || gesture.composing || gesture.repeat) return false;
  if (gesture.code !== "KeyK") return false;
  if (gesture.alt || gesture.shift) return false;
  const matchesPrimary =
    platform === "macos" ? gesture.meta && !gesture.control : gesture.control && !gesture.meta;
  if (!matchesPrimary) return false;
  if (context.region === "terminal") return false;
  if (context.modal !== null && context.modal !== COMMAND_PALETTE_MODAL_ID) return false;
  return true;
}
