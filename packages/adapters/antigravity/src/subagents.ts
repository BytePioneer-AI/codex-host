import type { DatabaseSync } from "node:sqlite";
import type {
  HostEvent,
  HostItemSnapshot,
  HostSubagentState,
  HostSubagentStatus,
  HostThreadSnapshot,
} from "@codexhost/harness-adapter";
import { nativeConversationSummariesDbPath } from "./fork.js";
import type { AntigravityAppDataDir } from "./native-app-data.js";
import { nativeSubagentIdSchema, readTranscriptIfChanged } from "./subagent-transcript.js";
import { compactToolName, unwrapJsonString } from "./tool-projection.js";

function extractPostMessageText(args: unknown): string | undefined {
  let record: Record<string, unknown> | null = null;
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        record = parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  } else if (args !== null && typeof args === "object" && !Array.isArray(args)) {
    record = args as Record<string, unknown>;
  }
  const rawText = record?.text ?? record?.Text;
  if (typeof rawText !== "string") return undefined;
  const text = unwrapJsonString(rawText).trim();
  return text.length > 0 ? text : undefined;
}

function extractSubagentResultSummary(snapshot: HostThreadSnapshot): string | undefined {
  const items = snapshot.turns.at(-1)?.items;
  if (!items) return undefined;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]?.item;
    if (!item) continue;
    if (item.type === "agentMessage" && item.text.trim().length > 0) {
      return item.text.slice(0, 2000);
    }
    if (item.type === "toolExecution" && compactToolName(item.toolName) === "postmessage") {
      const text = extractPostMessageText(item.arguments);
      if (text) return text.slice(0, 2000);
    }
  }
  return undefined;
}

function summarizeTranscript(snapshot: HostThreadSnapshot, fingerprint: string) {
  const summary = extractSubagentResultSummary(snapshot);
  return {
    fingerprint,
    hasTurns: snapshot.turns.length > 0,
    lastTurnFailed: snapshot.turns.at(-1)?.outcome.status === "failed",
    // Detach sliced strings from potentially multi-megabyte source text.
    resultSummary: summary && Buffer.from(summary, "utf16le").toString("utf16le"),
  };
}

type NativeSubagentState =
  | { ownership: "matched"; status: HostSubagentStatus | null }
  | { ownership: "foreign" | "unavailable" };

async function withReadOnlySummariesDb<T>(
  home: string,
  appDataDir: AntigravityAppDataDir | undefined,
  fallback: T,
  read: (db: DatabaseSync) => T,
): Promise<T> {
  const { DatabaseSync } = await import("node:sqlite");
  let db;
  try {
    db = new DatabaseSync(nativeConversationSummariesDbPath(home, appDataDir), { readOnly: true });
    return read(db);
  } catch {
    return fallback;
  } finally {
    db?.close();
  }
}

/** Native ownership must be confirmed before reading a child's transcript. */
async function readNativeSubagentStates(
  home: string,
  parentId: string,
  childIds: Iterable<string>,
  appDataDir?: AntigravityAppDataDir,
) {
  const states = new Map<string, NativeSubagentState>();
  return withReadOnlySummariesDb(home, appDataDir, states, (db) => {
    const query = db.prepare(
      "SELECT status, parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?",
    );
    for (const id of childIds) {
      const row = query.get(id);
      if (!row) continue;
      if (row.parent_conversation_id !== parentId) {
        states.set(id, { ownership: "foreign" });
        continue;
      }
      states.set(id, {
        ownership: "matched",
        status:
          row.status === "CASCADE_RUN_STATUS_RUNNING"
            ? "running"
            : row.status === "CASCADE_RUN_STATUS_IDLE"
              ? "completed"
              : null,
      });
    }
    return states;
  });
}

export async function readNativeSubagentStatus(
  home: string,
  parentId: string,
  childId: string,
  appDataDir?: AntigravityAppDataDir,
): Promise<HostSubagentStatus | null> {
  const state = (await readNativeSubagentStates(home, parentId, [childId], appDataDir)).get(
    childId,
  );
  return state?.ownership === "matched" ? state.status : null;
}

export async function readRunningNativeSubagentIds(
  home: string,
  parentId: string,
  appDataDir?: AntigravityAppDataDir,
): Promise<string[]> {
  return withReadOnlySummariesDb(home, appDataDir, [] as string[], (db) => {
    const rows = db
      .prepare(
        "SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = ? AND status = 'CASCADE_RUN_STATUS_RUNNING'",
      )
      .all(parentId);
    const ids: string[] = [];
    for (const row of rows) {
      if (
        typeof row.conversation_id === "string" &&
        nativeSubagentIdSchema.safeParse(row.conversation_id).success
      ) {
        ids.push(row.conversation_id);
      }
    }
    return ids;
  });
}

export interface AntigravitySubagentOptions {
  parentId(): string | undefined;
  home: string;
  appDataDir?: AntigravityAppDataDir;
  cwd: string;
  outputLimit: number;
  pollIntervalMs?: number;
  observationTimeoutMs?: number;
  emit(event: HostEvent): void;
}

export class AntigravitySubagents {
  readonly #states = new Map<string, HostSubagentState>();
  readonly #publishedStatus = new Map<string, HostSubagentStatus>();
  readonly #transcripts = new Map<string, ReturnType<typeof summarizeTranscript>>();
  readonly #unavailableSince = new Map<string, number>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #refreshing: Promise<void> | undefined;
  #stopped = false;
  constructor(readonly options: AntigravitySubagentOptions) {}
  get running(): boolean {
    return [...this.#states.values()].some(
      (state) => state.status === "running" || state.status === "pending",
    );
  }
  runningIds(): string[] {
    const ids: string[] = [];
    for (const [id, state] of this.#states) {
      if (state.status === "running" || state.status === "pending") ids.push(id);
    }
    return ids;
  }
  state(id: string): HostSubagentState | undefined {
    return this.#states.get(id);
  }

  track(id: string, snapshot: HostItemSnapshot): void {
    if (this.#stopped || !nativeSubagentIdSchema.safeParse(id).success) return;
    const item = snapshot.item;
    const child =
      item.type === "subagentDelegation"
        ? item.subagents.find((state) => state.nativeSubagentId === id)
        : undefined;
    if (child?.status) this.#publishedStatus.set(id, child.status);
    this.#states.set(id, {
      subagentId: id,
      nativeSubagentId: id,
      description: "Antigravity Subagent",
      background: true,
      ...this.#states.get(id),
      ...child,
      status: "running",
    });
    this.#unavailableSince.delete(id);
    if (!this.#timer) {
      this.#timer = setInterval(() => {
        void this.refresh();
      }, this.options.pollIntervalMs ?? 750);
      this.#timer.unref();
    }
    void this.refresh();
  }
  refresh(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    return (this.#refreshing ??= this.#read().finally(() => {
      this.#refreshing = undefined;
      if (!this.running) {
        clearInterval(this.#timer);
        this.#timer = undefined;
      }
    }));
  }
  #publish(id: string, state: HostSubagentState): void {
    this.#states.set(id, state);
    if (state.status === "running" || state.status === "pending") {
      this.#publishedStatus.set(id, state.status);
    } else {
      this.#transcripts.delete(id);
      this.#unavailableSince.delete(id);
      this.#publishedStatus.delete(id);
    }
    this.options.emit({
      type: "subagent.state.changed",
      nativeSubagentId: id,
      status: state.status,
      ...(state.resultSummary ? { resultSummary: state.resultSummary } : {}),
    });
  }
  #expireUnavailable(id: string, previous: HostSubagentState): boolean {
    const since = this.#unavailableSince.get(id) ?? Date.now();
    this.#unavailableSince.set(id, since);
    if (Date.now() - since < (this.options.observationTimeoutMs ?? 30_000)) return false;
    this.#publish(id, {
      ...previous,
      status: "interrupted",
      resultSummary: "Native Subagent status could not be confirmed",
    });
    return true;
  }
  async #read(): Promise<void> {
    // Collect synchronous track() calls from the same spawn before opening SQLite.
    await Promise.resolve();
    if (this.#stopped) return;
    const active = new Map<string, HostSubagentState>();
    for (const [id, state] of this.#states) {
      if (state.status === "running" || state.status === "pending") active.set(id, state);
    }
    if (!active.size) return;
    const parentId = this.options.parentId();
    const states = parentId
      ? await readNativeSubagentStates(
          this.options.home,
          parentId,
          active.keys(),
          this.options.appDataDir,
        )
      : undefined;
    for (const [id, previous] of active) {
      const observed = states?.get(id) ?? { ownership: "unavailable" as const };
      if (this.#stopped) return;
      if (this.#states.get(id) !== previous) continue;
      if (observed.ownership === "foreign") {
        const state = { ...previous, status: "interrupted" as const };
        delete state.resultSummary;
        this.#publish(id, state);
        continue;
      }
      if (observed.ownership !== "matched" || observed.status === null) {
        const expired = this.#expireUnavailable(id, previous);
        if (observed.ownership !== "matched" || expired) continue;
      }
      if (!parentId) continue;
      const cached = this.#transcripts.get(id);
      const transcript = await readTranscriptIfChanged(
        {
          parentId,
          childId: id,
          // Determine the eventual outcome even if SQLite still reports RUNNING.
          status: "completed",
          cwd: this.options.cwd,
          outputLimit: this.options.outputLimit,
          home: this.options.home,
          ...(this.options.appDataDir ? { appDataDir: this.options.appDataDir } : {}),
        },
        cached,
        summarizeTranscript,
      );
      if (this.#stopped) return;
      if (this.#states.get(id) !== previous) continue;
      if (observed.status === "running") this.#unavailableSince.delete(id);
      else if (!transcript.ok && this.#expireUnavailable(id, previous)) continue;
      if (transcript.ok && observed.status !== null) this.#unavailableSince.delete(id);
      // A terminal status is settled only after its final transcript is readable.
      let status = transcript.ok ? (observed.status ?? previous.status) : previous.status;
      const summary = transcript.ok ? transcript.value : undefined;
      if (status === "completed" && summary?.lastTurnFailed) status = "failed";
      const resultSummary = summary?.resultSummary ?? previous.resultSummary;
      if (summary && summary !== cached) this.#transcripts.set(id, summary);
      const publishedStatus = this.#publishedStatus.get(id);
      if (
        status !== previous.status ||
        (observed.status === status && status !== publishedStatus) ||
        resultSummary !== previous.resultSummary
      )
        this.#publish(id, { ...previous, status, ...(resultSummary ? { resultSummary } : {}) });
      // Settling a nonempty transcript changes its last Turn outcome even without a write.
      if (
        !this.#stopped &&
        summary &&
        (summary !== cached || (summary.hasTurns && status !== previous.status))
      ) {
        this.options.emit({ type: "subagent.transcript.changed", nativeSubagentId: id });
      }
    }
  }
  stop(): void {
    this.#stopped = true;
    this.#transcripts.clear();
    this.#states.clear();
    this.#publishedStatus.clear();
    this.#unavailableSince.clear();
    clearInterval(this.#timer);
    this.#timer = undefined;
  }
  async close(): Promise<void> {
    this.stop();
    await this.#refreshing;
  }
}
