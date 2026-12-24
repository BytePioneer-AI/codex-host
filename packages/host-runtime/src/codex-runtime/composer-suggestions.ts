import type { JsonObject, JsonValue } from "@codexhost/protocol-core";
import { composerSuggestionSchema, type ComposerSuggestion } from "@codexhost/shared-contracts";

const SUGGESTION_PROMPT =
  'Suggest one short, concrete next message the user might naturally send in their language, up to 240 characters. Honor their scope and stopping instructions. Do not give approval, invent tasks or use tools. Return only JSON {"suggestion":"an editable message"} or {"suggestion":null} if there is no useful next step.';

const DEFAULT_TIMEOUT_MS = 60_000;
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
  request: ComposerSuggestionRequest;
  kind: "resolving" | "prediction" | "sample";
  sourceTurnId?: string;
  requestId?: string | number;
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

/** Per-Thread native composer suggestions: native prediction when supported, otherwise sampling. */
export class ComposerSuggestions {
  readonly #publish: (suggestion: ComposerSuggestion) => void;
  readonly #isBusy: (threadId: string) => boolean;
  readonly #timeoutMs: number;
  readonly #attempts = new Map<string, Attempt>();
  readonly #pending = new Map<string, Pending>();
  #token = 0;

  constructor(options: {
    readonly publish: (suggestion: ComposerSuggestion) => void;
    readonly isBusy?: (threadId: string) => boolean;
    readonly timeoutMs?: number;
  }) {
    this.#publish = options.publish;
    this.#isBusy = options.isBusy ?? (() => false);
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async requestSuggestion(threadId: string, request: ComposerSuggestionRequest): Promise<void> {
    if (this.#pending.has(threadId)) return;
    const token = ++this.#token;
    const entry: Pending = { token, request, kind: "resolving" };
    this.#pending.set(threadId, entry);
    const current = (): boolean => {
      const active = this.#pending.get(threadId);
      return active !== undefined && active === entry;
    };
    let source: { sourceTurnId: string; openai: boolean } | undefined;
    try {
      source = await this.#resolveSource(threadId, request);
    } catch {
      source = undefined;
    }
    if (!current()) return;
    if (!source) {
      this.#pending.delete(threadId);
      return;
    }
    const { sourceTurnId, openai } = source;
    const attempt = this.#attempts.get(threadId);
    if (attempt?.sourceTurnId === sourceTurnId) {
      this.#pending.delete(threadId);
      if (attempt.text !== null) this.#publishText(threadId, sourceTurnId, attempt.text);
      return;
    }
    entry.sourceTurnId = sourceTurnId;
    entry.kind = "prediction";
    entry.timer = setTimeout(() => {
      if (current()) this.#pending.delete(threadId);
    }, this.#timeoutMs);
    unrefTimer(entry.timer);
    let prediction: Reply;
    try {
      prediction = await request("thread/prediction/request", { threadId, sourceTurnId });
    } catch {
      prediction = { error: { code: -32603, message: "Native prediction request failed" } };
    }
    if (!current()) return;
    if (!("error" in prediction)) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    void this.#sample(threadId, sourceTurnId, openai, entry, current, request);
  }

  cancel(threadId: string): void {
    this.#invalidate(threadId);
  }

  invalidateThread(threadId: string): void {
    this.#invalidate(threadId);
  }

  forget(threadId: string): void {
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
    if (
      method === "turn/started" ||
      method === "turn/completed" ||
      method.startsWith("thread/queue/")
    ) {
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

  async #sample(
    threadId: string,
    sourceTurnId: string,
    openai: boolean,
    entry: Pending,
    current: () => boolean,
    request: ComposerSuggestionRequest,
  ): Promise<void> {
    entry.kind = "sample";
    entry.request = request;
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
      reply = await request("thread/sample", params, (id) => {
        if (current()) entry.requestId = id;
        else this.#sendCancel(request, id);
      });
    } catch {
      reply = { error: { code: -32603, message: "Native suggestion sample failed" } };
    }
    if (!current()) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    this.#pending.delete(threadId);
    if ("error" in reply) return;
    const value = replyObject(reply);
    if (!value || value.sourceTurnId !== sourceTurnId) return;
    const text = this.#decodeSampleText(value.text);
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
    const text = result?.type === "completed" ? this.#validText(result.text) : null;
    if (this.#isBusy(threadId)) return;
    this.#recordAttempt(threadId, sourceTurnId, text);
    if (text !== null) this.#publishText(threadId, sourceTurnId, text);
  }

  #decodeSampleText(raw: unknown): string | null {
    if (raw === null || raw === undefined) return null;
    if (typeof raw !== "string" || raw.length > 4096) return null;
    try {
      const decoded: unknown = JSON.parse(
        raw.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/u, "$1"),
      );
      if (!isRecord(decoded) || !("suggestion" in decoded)) return null;
      if (decoded.suggestion === null) return null;
      return this.#validText(decoded.suggestion);
    } catch {
      return null;
    }
  }

  #validText(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const parsed = composerSuggestionSchema.shape.text.safeParse(value);
    return parsed.success ? parsed.data : null;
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
      this.#sendCancel(entry.request, entry.requestId);
    }
  }

  #sendCancel(request: ComposerSuggestionRequest, requestId: string | number): void {
    try {
      void Promise.resolve(request("thread/sample/cancel", { requestId })).catch(() => undefined);
    } catch {
      // Best-effort cancellation; a retired native connection ignores it.
    }
  }

  async #resolveSource(
    threadId: string,
    request: ComposerSuggestionRequest,
  ): Promise<{ sourceTurnId: string; openai: boolean } | undefined> {
    const read = await request("thread/read", { threadId, includeTurns: false });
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
    const status = isRecord(thread.status) ? thread.status.type : undefined;
    if (status !== "idle" && status !== "notLoaded") return undefined;
    const last = await this.#latestTurn(threadId, thread, request);
    if (
      !isRecord(last) ||
      last.status !== "completed" ||
      typeof last.id !== "string" ||
      last.id.length === 0
    )
      return undefined;
    const queue = await request("thread/queue/list", { threadId, limit: 1 });
    if ("error" in queue) return undefined;
    const queued = replyObject(queue);
    if (!queued || !Array.isArray(queued.data) || queued.data.length > 0) return undefined;
    return { sourceTurnId: last.id, openai: thread.modelProvider === "openai" };
  }

  async #latestTurn(
    threadId: string,
    thread: Record<string, unknown>,
    request: ComposerSuggestionRequest,
  ): Promise<unknown> {
    if (Array.isArray(thread.turns) && thread.turns.length > 0) return thread.turns.at(-1);
    const page = await request("thread/turns/list", {
      threadId,
      cursor: null,
      limit: 1,
      sortDirection: "desc",
      itemsView: "notLoaded",
    });
    if ("error" in page) {
      const unsupported =
        page.error.code === -32601 ||
        page.error.code === -32602 ||
        (page.error.code === -32600 &&
          /unknown variant.*thread\/turns\/list/u.test(page.error.message));
      if (!unsupported) return undefined;
      const full = await request("thread/read", { threadId, includeTurns: true });
      if ("error" in full) return undefined;
      const fullThread = replyThread(full);
      if (!fullThread || fullThread.id !== threadId || !Array.isArray(fullThread.turns))
        return undefined;
      return fullThread.turns.at(-1);
    }
    const data = replyObject(page)?.data;
    if (!Array.isArray(data)) return undefined;
    return data[0];
  }
}
