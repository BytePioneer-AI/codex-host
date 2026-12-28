import type { JsonObject, JsonValue } from "@codexhost/protocol-core";
import { composerSuggestionSchema, type ComposerSuggestion } from "@codexhost/shared-contracts";

export const SUGGESTION_PROMPT =
  'Suggest one short, concrete next message the user might naturally send in their language, up to 240 characters. Honor their scope and stopping instructions. Do not give approval, invent tasks or use tools. Return only JSON {"suggestion":"an editable message"} or {"suggestion":null} if there is no useful next step.';

export const SUGGESTION_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 64;

type Reply =
  | { readonly result: JsonValue }
  | { readonly error: { readonly code: number; readonly message: string } };

export type ComposerSuggestionRequest = (
  method: string,
  params: JsonObject,
  onRequestId?: (id: string | number) => void,
) => Promise<Reply>;

interface Attempt {
  readonly sourceTurnId: string;
  readonly text: string | null;
}

interface Pending {
  readonly token: number;
  kind: "resolving" | "prediction" | "sample";
  readonly sourceTurnId: string;
  requestId?: string | number;
  cancelSent?: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function replyObject(reply: Reply): Record<string, unknown> | undefined {
  if ("error" in reply || !isRecord(reply.result)) return undefined;
  return reply.result;
}

function replyThread(reply: Reply): Record<string, unknown> | undefined {
  const result = replyObject(reply);
  return result && isRecord(result.thread) ? result.thread : undefined;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  timer.unref?.();
}

function validText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const parsed = composerSuggestionSchema.shape.text.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Reads the answer format of {@link SUGGESTION_PROMPT}; null means no usable suggestion. */
export function decodeSuggestionSample(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string" || raw.length > 4096) return null;
  try {
    const decoded: unknown = JSON.parse(
      raw.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/u, "$1"),
    );
    if (!isRecord(decoded) || !("suggestion" in decoded)) return null;
    if (decoded.suggestion === null) return null;
    return validText(decoded.suggestion);
  } catch {
    return null;
  }
}

/**
 * Per-Thread native composer suggestions: subscribed Threads trigger generation on
 * successful Turn completion, using native prediction when supported and sampling otherwise.
 */
export class ComposerSuggestions {
  readonly #publish: (suggestion: ComposerSuggestion) => void;
  readonly #request: ComposerSuggestionRequest;
  readonly #isBusy: (threadId: string) => boolean;
  readonly #timeoutMs: number;
  readonly #subscriptions = new Map<string, Set<string>>();
  readonly #consumerThreads = new Map<string, Set<string>>();
  readonly #attempts = new Map<string, Attempt>();
  readonly #pending = new Map<string, Pending>();
  #token = 0;

  constructor(options: {
    readonly publish: (suggestion: ComposerSuggestion) => void;
    readonly request: ComposerSuggestionRequest;
    readonly isBusy?: (threadId: string) => boolean;
    readonly timeoutMs?: number;
  }) {
    this.#publish = options.publish;
    this.#request = options.request;
    this.#isBusy = options.isBusy ?? (() => false);
    this.#timeoutMs = options.timeoutMs ?? SUGGESTION_TIMEOUT_MS;
  }

  /** Subscribes a consumer to a Thread; never backfills an old Turn. */
  subscribe(threadId: string, consumerId: string): void {
    let consumers = this.#subscriptions.get(threadId);
    if (consumers === undefined) {
      consumers = new Set();
      this.#subscriptions.set(threadId, consumers);
    }
    consumers.add(consumerId);
    let threads = this.#consumerThreads.get(consumerId);
    if (threads === undefined) {
      threads = new Set();
      this.#consumerThreads.set(consumerId, threads);
    }
    threads.add(threadId);
  }

  unsubscribe(threadId: string, consumerId: string): void {
    const consumers = this.#subscriptions.get(threadId);
    if (consumers === undefined || !consumers.delete(consumerId)) return;
    const threads = this.#consumerThreads.get(consumerId);
    threads?.delete(threadId);
    if (threads?.size === 0) this.#consumerThreads.delete(consumerId);
    if (consumers.size === 0) {
      this.#subscriptions.delete(threadId);
      this.#invalidate(threadId);
    }
  }

  /** Releases everything owned by one live stream consumer (connection closed). */
  releaseConsumer(consumerId: string): void {
    const threads = this.#consumerThreads.get(consumerId);
    if (threads === undefined) return;
    this.#consumerThreads.delete(consumerId);
    for (const threadId of threads) {
      const consumers = this.#subscriptions.get(threadId);
      if (consumers === undefined || !consumers.delete(consumerId)) continue;
      if (consumers.size === 0) {
        this.#subscriptions.delete(threadId);
        this.#invalidate(threadId);
      }
    }
  }

  invalidateThread(threadId: string): void {
    this.#invalidate(threadId);
  }

  forget(threadId: string): void {
    const consumers = this.#subscriptions.get(threadId);
    if (consumers !== undefined) {
      for (const consumerId of consumers) {
        const threads = this.#consumerThreads.get(consumerId);
        threads?.delete(threadId);
        if (threads?.size === 0) this.#consumerThreads.delete(consumerId);
      }
      this.#subscriptions.delete(threadId);
    }
    this.#invalidate(threadId);
  }

  reset(): void {
    for (const threadId of [...this.#pending.keys()]) this.#cancelPending(threadId);
    this.#attempts.clear();
  }

  observeMessage(method: string, params: JsonObject): void {
    if (method === "thread/prediction/updated") {
      this.#predictionUpdated(params);
      return;
    }
    if (method === "thread/sample/textDelta") return;
    if (
      method === "account/updated" ||
      (method === "account/login/completed" && params.success === true)
    ) {
      this.reset();
      return;
    }
    const threadId = stringValue(params.threadId);
    if (!threadId) return;
    if (method === "thread/deleted" || method === "thread/archived" || method === "thread/closed") {
      this.forget(threadId);
      return;
    }
    if (method === "turn/completed") {
      this.#turnCompleted(threadId, params);
      return;
    }
    if (method === "turn/started" || method.startsWith("thread/queue/")) {
      this.invalidateThread(threadId);
      return;
    }
    if (
      method === "thread/status/changed" &&
      isRecord(params.status) &&
      params.status.type === "active"
    ) {
      this.invalidateThread(threadId);
    }
  }

  #turnCompleted(threadId: string, params: JsonObject): void {
    const turn = isRecord(params.turn) ? params.turn : undefined;
    const sourceTurnId = stringValue(turn?.id);
    const completed = turn?.status === "completed" && sourceTurnId !== undefined;
    const cached = this.#attempts.get(threadId);
    this.#cancelPending(threadId);
    if (!completed || (this.#subscriptions.get(threadId)?.size ?? 0) === 0) {
      this.#attempts.delete(threadId);
      return;
    }
    if (cached?.sourceTurnId === sourceTurnId) {
      if (cached.text !== null) this.#publishText(threadId, sourceTurnId, cached.text);
      return;
    }
    this.#attempts.delete(threadId);
    void this.#generate(threadId, sourceTurnId);
  }

  async #generate(threadId: string, sourceTurnId: string): Promise<void> {
    if (this.#pending.has(threadId)) return;
    const token = ++this.#token;
    const entry: Pending = { token, kind: "resolving", sourceTurnId };
    this.#pending.set(threadId, entry);
    const current = (): boolean => {
      const active = this.#pending.get(threadId);
      return active !== undefined && active === entry;
    };
    let openai: boolean | undefined;
    try {
      openai = await this.#resolveSource(threadId, sourceTurnId);
    } catch {
      openai = undefined;
    }
    if (!current()) return;
    if (openai === undefined) {
      this.#pending.delete(threadId);
      return;
    }
    entry.kind = "prediction";
    entry.timer = setTimeout(() => {
      if (current()) this.#pending.delete(threadId);
    }, this.#timeoutMs);
    unrefTimer(entry.timer);
    let prediction: Reply;
    try {
      prediction = await this.#request("thread/prediction/request", { threadId, sourceTurnId });
    } catch {
      prediction = { error: { code: -32603, message: "Native prediction request failed" } };
    }
    if (!current()) return;
    if (!("error" in prediction)) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    void this.#sample(threadId, sourceTurnId, openai, entry, current);
  }

  async #sample(
    threadId: string,
    sourceTurnId: string,
    openai: boolean,
    entry: Pending,
    current: () => boolean,
  ): Promise<void> {
    entry.kind = "sample";
    entry.timer = setTimeout(() => {
      if (current()) this.#cancelPending(threadId);
    }, this.#timeoutMs);
    unrefTimer(entry.timer);
    const params: JsonObject = {
      threadId,
      expectedTurnId: sourceTurnId,
      prompt: SUGGESTION_PROMPT,
      ...(openai ? { disableMcp: true } : {}),
      threadSource: "composer_predictions",
      turnTrigger: "composer_predictions",
      responsesapiClientMetadata: {
        prediction_source_thread_id: threadId,
        prediction_source_turn_id: sourceTurnId,
        prediction_trigger: "live",
      },
    };
    let reply: Reply;
    try {
      reply = await this.#request("thread/sample", params, (id) => {
        if (current()) entry.requestId = id;
        else this.#cancelSample(entry, id);
      });
    } catch {
      reply = { error: { code: -32603, message: "Native suggestion sample failed" } };
    }
    if (!current()) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    if ("error" in reply) {
      // The broker may reject before the coordinator deadline with an unknown
      // outcome; cancel the native sample so it cannot keep running untracked.
      if (entry.requestId !== undefined) this.#cancelSample(entry, entry.requestId);
      this.#pending.delete(threadId);
      return;
    }
    this.#pending.delete(threadId);
    const value = replyObject(reply);
    if (!value || value.sourceTurnId !== sourceTurnId) return;
    const text = decodeSuggestionSample(value.text);
    if (this.#isBusy(threadId)) return;
    this.#recordAttempt(threadId, sourceTurnId, text);
    if (text !== null) this.#publishText(threadId, sourceTurnId, text);
  }

  #predictionUpdated(params: JsonObject): void {
    const threadId = stringValue(params.threadId);
    const sourceTurnId = stringValue(params.sourceTurnId);
    if (!threadId || !sourceTurnId) return;
    const entry = this.#pending.get(threadId);
    if (!entry || entry.kind !== "prediction" || entry.sourceTurnId !== sourceTurnId) return;
    clearTimeout(entry.timer);
    this.#pending.delete(threadId);
    const result = isRecord(params.result) ? params.result : undefined;
    const text = result?.type === "completed" ? validText(result.text) : null;
    if (this.#isBusy(threadId)) return;
    this.#recordAttempt(threadId, sourceTurnId, text);
    if (text !== null) this.#publishText(threadId, sourceTurnId, text);
  }

  #publishText(threadId: string, sourceTurnId: string, text: string): void {
    const parsed = composerSuggestionSchema.safeParse({ threadId, sourceTurnId, text });
    if (parsed.success) this.#publish(parsed.data);
  }

  #recordAttempt(threadId: string, sourceTurnId: string, text: string | null): void {
    if (this.#attempts.size >= MAX_ATTEMPTS && !this.#attempts.has(threadId)) {
      const oldest = this.#attempts.keys().next().value;
      if (oldest !== undefined) this.#attempts.delete(oldest);
    }
    this.#attempts.set(threadId, { sourceTurnId, text });
  }

  #invalidate(threadId: string): void {
    this.#cancelPending(threadId);
    this.#attempts.delete(threadId);
  }

  #cancelPending(threadId: string): void {
    const entry = this.#pending.get(threadId);
    if (!entry) return;
    this.#pending.delete(threadId);
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    if (entry.kind === "sample" && entry.requestId !== undefined) {
      this.#cancelSample(entry, entry.requestId);
    }
  }

  #cancelSample(entry: Pending, requestId: string | number): void {
    if (entry.cancelSent) return;
    entry.cancelSent = true;
    try {
      void Promise.resolve(this.#request("thread/sample/cancel", { requestId })).catch(
        () => undefined,
      );
    } catch {
      // Best-effort cancellation; a retired native connection ignores it.
    }
  }

  async #resolveSource(threadId: string, sourceTurnId: string): Promise<boolean | undefined> {
    const read = await this.#request("thread/read", { threadId, includeTurns: false });
    if ("error" in read) return undefined;
    const thread = replyThread(read);
    if (!thread || thread.id !== threadId) return undefined;
    if (
      thread.modelProvider === "codexhost" ||
      thread.cliVersion === "codexhost" ||
      thread.parentThreadId ||
      thread.attachedToThreadId ||
      thread.ephemeral === true ||
      thread.archived === true ||
      (typeof thread.path === "string" &&
        /[\\/]archived_sessions[\\/][^\\/]+$/u.test(thread.path)) ||
      thread.canAcceptDirectInput === false
    )
      return undefined;
    if (Array.isArray(thread.turns) && thread.turns.length > 0) {
      const latest = thread.turns.at(-1);
      if (!isRecord(latest) || latest.id !== sourceTurnId || latest.status !== "completed")
        return undefined;
    }
    // turn/completed can arrive while the Thread still reports active; the
    // notification already confirmed this Turn completed successfully.
    const queue = await this.#request("thread/queue/list", { threadId, limit: 1 });
    if ("error" in queue) return undefined;
    const queued = replyObject(queue);
    if (!queued || !Array.isArray(queued.data) || queued.data.length > 0) return undefined;
    return thread.modelProvider === "openai";
  }
}
