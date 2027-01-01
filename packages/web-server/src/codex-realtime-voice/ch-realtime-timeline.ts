import type { WebRealtimeTranscriptProjection } from "@codexhost/shared-contracts";
import type { ChHostClient } from "../ch-host-client.ts";
import { nativeRealtimeInput } from "./native-realtime-input.ts";
import type { ChItem, ChTurn } from "../ch-thread-types.ts";
import { RpcError } from "../transport.ts";

type Boundary = { type: "turnStarted" | "turnCompleted"; turnId: string };
type ItemEntry = { type: "item"; turnId: string; item: ChItem };
type RealtimeEntry = {
  type: "realtime";
  item: {
    id: string;
    realtimeSessionId: string;
    type: string;
    role?: string;
    text?: string;
  };
};
type Entry = Boundary | ItemEntry | RealtimeEntry;
type Page = {
  data: Entry[];
  nextCursor: string | null;
  activeRealtimeSessionAtPageStart?: string | null;
};
type TimelineWindow = { oldestTurnId: string | undefined; pages: Page[] };

/** The native mixed timeline retains true speech events, including legacy calls
 * without an observation timestamp. It is separate from the Turn snapshot. */
export class ChRealtimeTimeline {
  private window?: TimelineWindow;
  private unavailable = false;
  private stale = false;
  private pending = Promise.resolve();

  constructor(
    private readonly host: ChHostClient,
    private readonly threadId: string,
    private readonly scheduleRetry?: () => void,
  ) {}

  refresh(
    oldestTurnId: string | undefined,
    force = false,
    background?: () => boolean,
  ): Promise<void> {
    const next = this.pending.then(() => this.read(oldestTurnId, force, background));
    this.pending = next;
    return next;
  }

  private async read(
    oldestTurnId: string | undefined,
    force: boolean,
    background?: () => boolean,
  ): Promise<void> {
    const window = this.window;
    if (
      window?.oldestTurnId &&
      window.pages.some((page) =>
        page.data.some((entry) => entry.type === "turnStarted" && entry.turnId === oldestTurnId),
      )
    )
      oldestTurnId = window.oldestTurnId;
    if (
      this.unavailable ||
      (!force && !this.stale && window && window.oldestTurnId === oldestTurnId)
    )
      return;
    try {
      const pages = await this.readWindow(oldestTurnId, background);
      if (background && !background()) return;
      if (pages) {
        this.window = { oldestTurnId, pages };
        this.stale = false;
      } else {
        this.markStale();
      }
    } catch (error) {
      if (background && !background()) return;
      // A new Thread can report "not supported yet" before its rollout
      // materializes. Retry on the next refresh, including voice-only Threads.
      if (
        error instanceof RpcError &&
        (error.code === "host/method-unavailable" ||
          ((error.details as { hostCode?: number } | undefined)?.hostCode === -32601 &&
            error.message !== "thread/timeline/list is not supported yet"))
      ) {
        this.unavailable = true;
      } else {
        this.markStale();
      }
    }
  }

  private async readWindow(
    oldestTurnId: string | undefined,
    background?: () => boolean,
  ): Promise<Page[] | undefined> {
    const pages: Page[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    let foundWindow = oldestTurnId === undefined;
    do {
      if (background && !background()) return;
      const page: Page = await this.host.request<Page>("thread/timeline/list", {
        threadId: this.threadId,
        cursor,
        ...(background ? { limit: 16, codexhostTranscriptOnly: true } : { limit: 100 }),
      });
      pages.unshift(page);
      // Include speech immediately before the oldest loaded ordinary Turn.
      for (let index = page.data.length - 1; index >= 0; index--) {
        const entry = page.data[index];
        if (entry?.type === "turnStarted" && entry.turnId === oldestTurnId) foundWindow = true;
        else if (foundWindow && entry?.type === "turnCompleted") return pages;
      }
      cursor = page.nextCursor;
      if (cursor && seenCursors.has(cursor)) return;
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    return foundWindow ? pages : undefined;
  }

  private markStale(): void {
    if (this.stale) return;
    this.stale = true;
    // One follow-up read per failure streak, through the followed Thread scheduler.
    this.scheduleRetry?.();
  }

  project(
    firstSeq: number,
    turns: readonly ChTurn[],
    turnBoundary: (id: string, type: Boundary["type"]) => number | undefined,
    itemSequence: (turnId: string, itemId: string) => number | undefined,
  ): WebRealtimeTranscriptProjection | undefined {
    type Message = WebRealtimeTranscriptProjection["messages"][number];
    const messages: Message[] = [];
    const fallback = (turnId: string, item: ChItem, afterSeq: number): Message | undefined => {
      const input = nativeRealtimeInput(item);
      if (input.kind === "transcript")
        return { id: `handoff:${turnId}:${item.id}`, role: "user", text: input.text, afterSeq };
      return undefined;
    };
    if (this.unavailable) {
      for (const turn of turns) {
        for (const item of turn.items) {
          const seq = itemSequence(turn.id, item.id);
          const message = seq === undefined ? undefined : fallback(turn.id, item, seq);
          if (message) messages.push(message);
        }
      }
      return { messages };
    }

    if (this.stale || !this.window) return undefined;
    const { pages } = this.window;
    const entries = pages.flatMap((page) => page.data);
    const oldestTurnId = turns[0]?.id;
    const start = entries.findIndex(
      (entry) => entry.type === "turnStarted" && entry.turnId === oldestTurnId,
    );
    if (oldestTurnId !== undefined && start < 0) return undefined;
    let index = start;
    while (index > 0 && entries[index - 1]?.type !== "turnCompleted") index--;

    const startedCalls = new Set<string>();
    const callsWithSpeech = new Set<string>();
    const closedCalls = new Set<string>();
    const handoffs = new Map<string, string | null>();
    const seen = new Set<string>();
    let afterSeq = firstSeq - 1;
    let callId = pages[0]?.activeRealtimeSessionAtPageStart ?? null;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      if (entry.type === "realtime") {
        const { item } = entry;
        if (item.type === "realtimeSessionStarted") startedCalls.add(item.realtimeSessionId);
        if (item.type === "realtimeSessionStarted" || item.type === "transcriptSegment")
          callId = item.realtimeSessionId;
        if (item.type === "realtimeSessionClosed") closedCalls.add(item.realtimeSessionId);
        if (item.type !== "transcriptSegment") continue;
        const { id, role, realtimeSessionId } = item;
        const text = item.text?.trim();
        if (!id || !text || (role !== "user" && role !== "assistant")) continue;
        if (role === "user") callsWithSpeech.add(realtimeSessionId);
        if (i < index) continue;
        const key = `${realtimeSessionId}:${id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        messages.push({ id: key, role, text, afterSeq });
      } else if (i >= index) {
        if (entry.type === "item") {
          const seq = itemSequence(entry.turnId, entry.item.id);
          if (seq === undefined) continue;
          afterSeq = Math.max(afterSeq, seq);
          const message = fallback(entry.turnId, entry.item, afterSeq);
          if (message) {
            handoffs.set(message.id, callId);
            messages.push(message);
          }
        } else {
          const seq = turnBoundary(entry.turnId, entry.type);
          if (seq !== undefined) afterSeq = Math.max(afterSeq, seq);
        }
      }
    }
    // The native journal and timeline can index speech at different times.
    // Only the canonical transcript supplies user speech in an active call.
    // Keep legacy input only when the whole call is visible and has no native
    // user segments. A page that starts mid-call cannot prove their absence.
    return {
      messages: messages.filter((message) => {
        const call = handoffs.get(message.id);
        return (
          call == null ||
          (startedCalls.has(call) && closedCalls.has(call) && !callsWithSpeech.has(call))
        );
      }),
    };
  }
}
