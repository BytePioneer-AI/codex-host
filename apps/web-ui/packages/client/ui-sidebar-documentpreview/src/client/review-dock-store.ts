/** Session-scoped multi-file review comment store, selection range helpers, and prompt formatters. */

export const PREVIEW_QUOTE_ASK_EVENT = "codexhost:preview-quote-ask" as const;

export interface PreviewQuoteAskDetail {
  readonly text: string;
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly action: "ask";
}

export interface PreviewReviewComment {
  readonly id: string;
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly code: string;
  readonly comment: string;
  readonly createdAt: number;
}

export interface PreviewReviewCommentInput {
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly code: string;
  readonly comment: string;
}

export interface PreviewReviewFileGroup {
  readonly filePath: string;
  readonly comments: readonly PreviewReviewComment[];
}

const EMPTY_COMMENTS: readonly PreviewReviewComment[] = [];

/** Format a 1-based line range as `L12` or `L12-L18`. */
export function formatLineRangeLabel(startLine: number, endLine: number): string {
  const start = Math.max(1, Math.trunc(startLine));
  const end = Math.max(start, Math.trunc(endLine));
  return start === end ? `L${start}` : `L${start}-L${end}`;
}

/** Choose a Markdown code fence longer than any backtick run inside `code`. */
function safeBacktickFence(code: string): string {
  let maxRun = 2;
  for (const match of code.matchAll(/`+/gu)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(maxRun + 1);
}

/** Build concise quote prompt text for the "Quote & Ask Agent" fallback path. */
export function formatQuoteAskPrompt(input: {
  readonly text: string;
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
}): string {
  const range = formatLineRangeLabel(input.startLine, input.endLine);
  const body = input.text.replace(/\r\n?/gu, "\n").trimEnd();
  const fence = safeBacktickFence(body);
  return `\`${input.filePath}:${range}\`\n${fence}\n${body}\n${fence}\n`;
}

/** Group review comments by file path (first-seen file order; line-sorted within each file). */
export function groupReviewCommentsByFile(
  comments: readonly PreviewReviewComment[],
): PreviewReviewFileGroup[] {
  const buckets = new Map<string, PreviewReviewComment[]>();
  for (const item of comments) {
    const existing = buckets.get(item.filePath);
    if (existing === undefined) {
      buckets.set(item.filePath, [item]);
    } else {
      existing.push(item);
    }
  }
  const groups: PreviewReviewFileGroup[] = [];
  for (const [filePath, list] of buckets) {
    const sorted = [...list].sort(
      (left, right) =>
        left.startLine - right.startLine ||
        left.endLine - right.endLine ||
        left.createdAt - right.createdAt,
    );
    groups.push({ filePath, comments: sorted });
  }
  return groups;
}

/** Assemble a structured multi-file review payload ready to insert or send to the Agent. */
export function formatReviewDockPayload(comments: readonly PreviewReviewComment[]): string {
  const groups = groupReviewCommentsByFile(comments);
  if (groups.length === 0) return "";
  const sections: string[] = [];
  for (const group of groups) {
    const lines: string[] = [`### ${group.filePath}`];
    for (const item of group.comments) {
      const range = formatLineRangeLabel(item.startLine, item.endLine);
      const note = item.comment.trim();
      lines.push(note !== "" ? `- **${range}**: ${note}` : `- **${range}**`);
      const snippet = item.code.replace(/\r\n?/gu, "\n").trimEnd();
      if (snippet !== "") {
        const fence = safeBacktickFence(snippet);
        lines.push(`${fence}\n${snippet}\n${fence}`);
      }
    }
    sections.push(lines.join("\n"));
  }
  return sections.join("\n\n");
}

/** Resolve the 1-based line span of a DOM Range inside `TextBody`, `CodeBody`, or plain text. */
export function resolveSelectionLineRange(
  container: HTMLElement,
  range: Range,
  fullText?: string,
): { readonly startLine: number; readonly endLine: number } {
  const elementOf = (node: Node): Element | null =>
    node.nodeType === 1 ? (node as Element) : node.parentElement;

  const startEl = elementOf(range.startContainer);
  const endEl = elementOf(range.endContainer);

  // 1. Plain TextBody exposes `[data-textpreview-line="N"]`.
  const plainStart = startEl?.closest<HTMLElement>("[data-textpreview-line]");
  const plainEnd = endEl?.closest<HTMLElement>("[data-textpreview-line]");
  if (plainStart !== null && plainStart !== undefined) {
    const startNum = Number(plainStart.getAttribute("data-textpreview-line"));
    const endNum =
      plainEnd !== null && plainEnd !== undefined
        ? Number(plainEnd.getAttribute("data-textpreview-line"))
        : startNum;
    if (Number.isSafeInteger(startNum) && startNum >= 1) {
      const normalizedEnd = Number.isSafeInteger(endNum) && endNum >= startNum ? endNum : startNum;
      return { startLine: startNum, endLine: normalizedEnd };
    }
  }

  // 2. CodeBody (Shiki CodeBlock) renders one `<span class="line">` per source line.
  const pre = container.querySelector("pre");
  if (pre !== null) {
    const lineEls = Array.from(pre.querySelectorAll<HTMLElement>(".line"));
    if (lineEls.length > 0) {
      const startLineEl = startEl?.closest<HTMLElement>(".line") ?? null;
      const endLineEl = endEl?.closest<HTMLElement>(".line") ?? null;
      const startIdx = startLineEl === null ? -1 : lineEls.indexOf(startLineEl);
      const endIdx = endLineEl === null ? -1 : lineEls.indexOf(endLineEl);
      if (startIdx >= 0) {
        const s = startIdx + 1;
        const e = endIdx >= startIdx ? endIdx + 1 : s;
        return { startLine: s, endLine: e };
      }
      // Range spans across `.line` elements: find first and last intersecting `.line`.
      let first = -1;
      let last = -1;
      for (let i = 0; i < lineEls.length; i += 1) {
        const lineEl = lineEls[i];
        if (lineEl !== undefined && range.intersectsNode(lineEl)) {
          if (first < 0) first = i + 1;
          last = i + 1;
        }
      }
      if (first > 0) return { startLine: first, endLine: Math.max(first, last) };
    }
  }

  // 3. Fallback: locate selected text within `fullText`.
  const selected = range.toString();
  if (fullText !== undefined && selected.trim() !== "") {
    const idx = fullText.indexOf(selected);
    if (idx >= 0) {
      const prefix = fullText.slice(0, idx);
      const startLine = prefix.split("\n").length;
      const lineSpan = selected.replace(/\r\n?/gu, "\n").split("\n").length;
      return { startLine, endLine: startLine + Math.max(0, lineSpan - 1) };
    }
  }

  const lineCount = Math.max(1, selected.replace(/\r\n?/gu, "\n").split("\n").length);
  return { startLine: 1, endLine: lineCount };
}

/** Reactive per-session store shared across all open document preview tabs. */
export class ReviewDockStore {
  private readonly bySession = new Map<string, readonly PreviewReviewComment[]>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private seq = 0;

  getComments(sessionId: string): readonly PreviewReviewComment[] {
    return this.bySession.get(sessionId) ?? EMPTY_COMMENTS;
  }

  addComment(sessionId: string, input: PreviewReviewCommentInput): PreviewReviewComment {
    const startLine = Math.max(1, Math.trunc(input.startLine));
    const endLine = Math.max(startLine, Math.trunc(input.endLine));
    this.seq += 1;
    const item: PreviewReviewComment = {
      id: `review-${this.seq}`,
      filePath: input.filePath,
      startLine,
      endLine,
      code: input.code,
      comment: input.comment.trim(),
      createdAt: Date.now(),
    };
    const next = [...this.getComments(sessionId), item];
    this.bySession.set(sessionId, next);
    this.notify(sessionId);
    return item;
  }

  removeComment(sessionId: string, id: string): boolean {
    const current = this.getComments(sessionId);
    const next = current.filter((item) => item.id !== id);
    if (next.length === current.length) return false;
    if (next.length === 0) this.bySession.delete(sessionId);
    else this.bySession.set(sessionId, next);
    this.notify(sessionId);
    return true;
  }

  clearSession(sessionId: string): void {
    if (!this.bySession.has(sessionId)) return;
    this.bySession.delete(sessionId);
    this.notify(sessionId);
  }

  subscribe(sessionId: string, listener: () => void): () => void {
    let set = this.listeners.get(sessionId);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const active = this.listeners.get(sessionId);
      if (active === undefined) return;
      active.delete(listener);
      if (active.size === 0) this.listeners.delete(sessionId);
    };
  }

  private notify(sessionId: string): void {
    const set = this.listeners.get(sessionId);
    if (set === undefined) return;
    for (const listener of [...set]) listener();
  }
}

export const sharedReviewDockStore = new ReviewDockStore();
