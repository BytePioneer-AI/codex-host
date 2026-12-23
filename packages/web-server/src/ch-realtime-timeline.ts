import type { WebRealtimeTranscriptProjection } from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { nativeRealtimeInput } from "./native-realtime-input.ts";
import type { ChItem } from "./ch-thread-types.ts";
import { RpcError } from "./transport.ts";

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

/** The native mixed timeline retains true speech events, including legacy calls
 * without an observation timestamp. It is separate from the Turn snapshot. */
export class ChRealtimeTimeline {
  private pages: Page[] = [];
  private unavailable = false;
  private head: string | undefined;
  private pending = Promise.resolve();

  constructor(
    private readonly host: ChHostClient,
    private readonly threadId: string,
  ) {}

  refresh(oldestTurnId: string | undefined, force = false): Promise<void> {
    const next = this.pending.then(() => this.read(oldestTurnId, force));
    this.pending = next;
    return next;
  }

  private async read(oldestTurnId: string | undefined, force: boolean): Promise<void> {
    const heldHead = this.head;
    if (
      heldHead &&
      this.pages.some((page) =>
        page.data.some((entry) => entry.type === "turnStarted" && entry.turnId === oldestTurnId),
      )
    )
      oldestTurnId = heldHead;
    if (this.unavailable || (!force && this.pages.length && this.head === oldestTurnId)) return;
    const pages: Page[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    let foundWindow = oldestTurnId === undefined;
    try {
      do {
        const page: Page = await this.host.request<Page>("thread/timeline/list", {
          threadId: this.threadId,
          cursor,
          limit: 100,
        });
        pages.unshift(page);
        // Include speech immediately before the oldest loaded ordinary Turn.
        for (let index = page.data.length - 1; index >= 0; index--) {
          const entry = page.data[index];
          if (entry?.type === "turnStarted" && entry.turnId === oldestTurnId) foundWindow = true;
          else if (foundWindow && entry?.type === "turnCompleted") {
            this.pages = pages;
            this.head = oldestTurnId;
            return;
          }
        }
        cursor = page.nextCursor;
        if (cursor && seenCursors.has(cursor)) return;
        if (cursor) seenCursors.add(cursor);
      } while (cursor);
    } catch (error) {
      // A new Thread can report "not supported yet" before its rollout
      // materializes. Retry on the next refresh, including voice-only Threads.
      if (
        error instanceof RpcError &&
        (error.code === "host/method-unavailable" ||
          ((error.details as { hostCode?: number } | undefined)?.hostCode === -32601 &&
            error.message !== "thread/timeline/list is not supported yet"))
      ) {
        this.unavailable = true;
      }
      return;
    }
    this.pages = pages;
    this.head = oldestTurnId;
  }

  project(
    firstSeq: number,
    oldestTurnId: string | undefined,
    turnBoundary: (id: string, type: Boundary["type"]) => number | undefined,
    itemSequence: (turnId: string, itemId: string) => number | undefined,
  ): WebRealtimeTranscriptProjection {
    const result: WebRealtimeTranscriptProjection = { messages: [], supersededUserSeqs: [] };
    const entries = this.pages.flatMap((page) => page.data);
    const start = entries.findIndex(
      (entry) => entry.type === "turnStarted" && entry.turnId === oldestTurnId,
    );
    if (oldestTurnId !== undefined && start < 0) return result;
    let index = start;
    while (index > 0 && entries[index - 1]?.type !== "turnCompleted") index--;

    const spokenUsers = new Set<string>();
    const delegatedUsers: Array<{ callId: string; text: string; seq: number }> = [];
    const seen = new Set<string>();
    let afterSeq = firstSeq - 1;
    let callId: string | null | undefined = this.pages[0]?.activeRealtimeSessionAtPageStart;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      if (entry.type === "realtime") {
        const { item } = entry;
        if (item.type === "realtimeSessionStarted") callId = item.realtimeSessionId;
        if (item.type === "realtimeSessionClosed") callId = null;
        if (i < index || item.type !== "transcriptSegment") continue;
        const { id, role, realtimeSessionId } = item;
        const text = item.text?.trim();
        if (!id || !text || (role !== "user" && role !== "assistant")) continue;
        const key = `${realtimeSessionId}:${id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.messages.push({ id: key, role, text, afterSeq });
        if (role === "user") {
          spokenUsers.add(`${realtimeSessionId}:\0${text}`);
        }
      } else if (i >= index) {
        if (entry.type === "item") {
          const seq = itemSequence(entry.turnId, entry.item.id);
          if (seq === undefined) continue;
          afterSeq = Math.max(afterSeq, seq);
          if (!callId) continue;
          const text = nativeRealtimeInput(entry.item);
          if (text) delegatedUsers.push({ callId, text, seq });
        } else {
          const seq = turnBoundary(entry.turnId, entry.type);
          if (seq !== undefined) afterSeq = Math.max(afterSeq, seq);
        }
      }
    }
    // The native caller can hand off one spoken utterance multiple times.
    // Replace every copy of the internal user input, while true speech
    // segments (even identical utterances) are counted by native item ID.
    for (const { callId, text, seq } of delegatedUsers) {
      if (spokenUsers.has(`${callId}:\0${text}`)) result.supersededUserSeqs.push(seq);
    }
    return result;
  }
}
