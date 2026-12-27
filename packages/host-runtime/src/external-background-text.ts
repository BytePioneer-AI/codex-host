import {
  reasoningPreviewItemId,
  reasoningSummaryParts,
  type JsonObject,
} from "@codexhost/protocol-core";
import { REASONING_TRANSCRIPT_COMMAND, type HostItemId } from "@codexhost/shared-contracts";

/**
 * Reasoning summary parts the last read published for an Item. The cached Turn
 * keeps the native history, and a live overlay is not written back to it, so a
 * later read has to know what the Web view already rendered.
 */
export type PublishedSummaryStore = Map<string, readonly string[]>;

function isReasoningTranscript(
  preview: JsonObject,
  transcript: JsonObject | undefined,
): transcript is JsonObject & { aggregatedOutput: string } {
  return (
    transcript?.type === "commandExecution" &&
    transcript.command === REASONING_TRANSCRIPT_COMMAND &&
    typeof transcript.id === "string" &&
    preview.id === reasoningPreviewItemId(transcript.id as HostItemId) &&
    typeof transcript.aggregatedOutput === "string"
  );
}

export function backgroundItemText(item: JsonObject, transcript?: JsonObject): string | null {
  if (item.type === "agentMessage" && typeof item.text === "string") return item.text;
  // Generated preview titles are not Harness text and cannot prove replay overlap.
  if (item.type === "reasoning" && isReasoningTranscript(item, transcript)) {
    return transcript.aggregatedOutput;
  }
  return null;
}

function longestSuffixPrefixOverlap(historical: string, live: string): number {
  for (let size = Math.min(historical.length, live.length); size > 0; size -= 1) {
    if (historical.endsWith(live.slice(0, size))) return size;
  }
  return 0;
}

interface BackgroundTextRunItem {
  index: number;
  text: string;
  start: number;
}

/**
 * Keeps a published Reasoning preview append-only. A part published from history
 * can carry a title derived from text that later grows, so recomputing that text
 * retitles the part, or drops it while its paragraph is still undecided. Reads
 * that shrink or retitle what the Web view already rendered fail with
 * `host/history-changed`, so keep the published parts and append the new text.
 */
function extendPublishedSummary(
  published: readonly string[],
  merged: string,
  appended: string,
  complete: boolean,
  previouslyPublished?: readonly string[],
): string[] {
  const next = reasoningSummaryParts(merged, complete);
  const baseline = previouslyPublished?.length ? previouslyPublished : published;
  let summary: string[];
  if (published.length === 0) summary = next;
  else if (next.join("\n\n").startsWith(baseline.join("\n\n"))) summary = next;
  else if (!appended) summary = [...published];
  else summary = [...published.slice(0, -1), `${published.at(-1)}\n\n${appended}`];
  // A read may have published parts the cached Turn does not carry (a live
  // overlay is not written back to it). Keep those parts rather than drop or
  // retitle what the Web view already rendered.
  if (
    previouslyPublished?.length &&
    !summary.join("\n\n").startsWith(previouslyPublished.join("\n\n"))
  ) {
    return [...previouslyPublished];
  }
  return summary;
}

function appendBackgroundText(
  items: JsonObject[],
  { index, text }: BackgroundTextRunItem,
  suffix: string,
  complete: boolean,
  publishedSummaries?: PublishedSummaryStore,
): void {
  const item = items[index];
  if (!item) return;
  const merged = text + suffix;
  if (item.type !== "reasoning") {
    items[index] = { ...item, text: merged };
    return;
  }
  const transcript = items[index + 1];
  if (!isReasoningTranscript(item, transcript)) return;
  const cached = Array.isArray(item.summary)
    ? item.summary.filter((part): part is string => typeof part === "string")
    : [];
  const published = typeof item.id === "string" ? publishedSummaries?.get(item.id) : undefined;
  const summary = extendPublishedSummary(
    cached.length > 0 ? cached : (published ?? []),
    merged,
    suffix,
    complete,
    published,
  );
  if (typeof item.id === "string") publishedSummaries?.set(item.id, summary);
  items[index] = { ...item, summary };
  items[index + 1] = { ...transcript, aggregatedOutput: merged };
}

interface BackgroundTextRun {
  items: BackgroundTextRunItem[];
  text: string;
}

function backgroundTextCandidates(
  items: readonly JsonObject[],
  count: number,
  type: string,
): BackgroundTextRun | null {
  const run: BackgroundTextRunItem[] = [];
  for (let index = 0; index < count; index += 1) {
    const item = items[index];
    if (item?.type === "commandExecution" && item.command === REASONING_TRANSCRIPT_COMMAND)
      continue;
    const itemText = item && item.type === type ? backgroundItemText(item, items[index + 1]) : null;
    if (itemText !== null) run.push({ index, text: itemText, start: 0 });
  }
  if (run.length === 0) return null;
  let start = 0;
  for (const item of run) {
    item.start = start;
    start += item.text.length;
  }
  return { items: run, text: backgroundTextRun(run) };
}

function backgroundTextRun(items: readonly BackgroundTextRunItem[]): string {
  return items.map((item) => item.text).join("");
}

export function alignBackgroundTextRun(
  items: JsonObject[],
  historicalCount: number,
  type: string,
  liveText: string,
  consumedEnd: number,
  foregroundText: string,
  {
    allowPartialTail,
    complete,
    publishedSummaries,
  }: {
    allowPartialTail: boolean;
    complete: boolean;
    publishedSummaries?: PublishedSummaryStore;
  },
): number | null {
  const run = backgroundTextCandidates(items, historicalCount, type);
  if (!run) return null;
  if (!run.text.startsWith(foregroundText)) return null;
  const searchStart = Math.max(consumedEnd, foregroundText.length);
  const exactStart = run.text.indexOf(liveText, searchStart);
  if (exactStart >= 0) return exactStart + liveText.length;

  // A short prefix is unambiguous only at the next unread position in the
  // final replay Item, with no earlier live Item left unmatched.
  const tail = run.items.at(-1);
  if (allowPartialTail && tail && searchStart >= tail.start) {
    const lastIndex = items.findLastIndex(
      (item) => item.type !== "commandExecution" || item.command !== REASONING_TRANSCRIPT_COMMAND,
    );
    const prefix = run.text.slice(searchStart);
    if (tail.index === lastIndex && prefix && liveText.startsWith(prefix)) {
      appendBackgroundText(
        items,
        tail,
        liveText.slice(prefix.length),
        complete,
        publishedSummaries,
      );
      return searchStart + liveText.length;
    }
  }

  for (const item of run.items) {
    const itemEnd = item.start + item.text.length;
    if (itemEnd <= searchStart) continue;
    const unread = item.text.slice(Math.max(0, searchStart - item.start));
    const overlap = longestSuffixPrefixOverlap(unread, liveText);
    if (overlap < 2) continue;
    appendBackgroundText(items, item, liveText.slice(overlap), complete, publishedSummaries);
    return itemEnd + liveText.length - overlap;
  }
  return null;
}
