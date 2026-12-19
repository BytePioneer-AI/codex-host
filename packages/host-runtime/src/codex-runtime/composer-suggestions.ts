import { createHmac, randomBytes } from "node:crypto";
import type { JsonObject, JsonValue } from "@codexhost/protocol-core";
import {
  composerSuggestionSchema,
  type ComposerSuggestion,
  type ComposerSuggestionInput,
} from "@codexhost/shared-contracts";
import type { NativeClientReply } from "../native-client-channel.js";

const prompt =
  'Suggest one short, concrete next message the user might naturally send in their language, up to 240 characters. Honor their scope and stopping instructions. Do not give approval, invent tasks or use tools. Return only JSON {"suggestion":"an editable message"} or {"suggestion":null} if there is no useful next step.';
type Request = (method: string, params: JsonObject) => Promise<NativeClientReply>;
type Source = { scope: string; sourceTurnId: string };
type Eligibility =
  | Exclude<ComposerSuggestion, { status: "idle" }>
  | (Source & { status: "idle"; official: boolean });
type Entry = { value: ComposerSuggestion; expires: number };
const stale = { status: "stale" } as const;

function object(value: JsonValue | undefined): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid native response");
  return value;
}

function result(reply: NativeClientReply): JsonObject {
  if ("error" in reply) throw reply.error;
  return object(reply.result);
}

async function latestTurn(request: Request, threadId: string, thread: JsonObject) {
  if (Array.isArray(thread.turns) && thread.turns.length) return thread.turns.at(-1);
  const page = await request("thread/turns/list", {
    threadId,
    cursor: null,
    limit: 1,
    sortDirection: "desc",
    itemsView: "notLoaded",
  });
  if (
    "error" in page &&
    ([-32601, -32602].includes(page.error.code) ||
      (page.error.code === -32600 &&
        /unknown variant.*thread\/turns\/list/u.test(page.error.message)))
  ) {
    const full = object(
      result(await request("thread/read", { threadId, includeTurns: true })).thread,
    );
    if (full.id !== threadId || !Array.isArray(full.turns))
      throw new Error("Missing thread history");
    return full.turns.at(-1);
  }
  const data = result(page).data;
  if (!Array.isArray(data)) throw new Error("Missing latest turn");
  return data[0];
}

async function sample(
  request: Request,
  threadId: string,
  source: Source,
  revision: number,
  official: boolean,
  running: Set<string>,
): Promise<ComposerSuggestion> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A Web timeout does not cancel the native request. Keep its slot until Codex replies.
    running.add(source.scope);
    const response = await Promise.race([
      Promise.resolve()
        .then(() =>
          request("thread/sample", {
            threadId,
            expectedTurnId: source.sourceTurnId,
            prompt,
            // Inherit the parent model and reasoning effort. Desktop sets disableMcp
            // for its native prediction path. Other providers keep their tool settings.
            ...(official ? { disableMcp: true } : {}),
            threadSource: "composer_predictions",
            turnTrigger: "composer_predictions",
            responsesapiClientMetadata: {
              prediction_source_thread_id: threadId,
              prediction_source_turn_id: source.sourceTurnId,
              prediction_trigger: "live",
            },
          }),
        )
        .finally(() => running.delete(source.scope)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Suggestion timed out")), 60_000);
      }),
    ]);
    if (
      "error" in response &&
      (response.error.code === -32601 ||
        (response.error.code === -32600 &&
          /unknown variant.*thread\/sample|method not found/iu.test(response.error.message)))
    )
      return { status: "unsupported" };
    const value = result(response);
    if (value.sourceTurnId !== source.sourceTurnId) return stale;
    if (value.text == null) return { ...source, revision, status: "skipped" };
    if (typeof value.text !== "string" || value.text.length > 4096)
      throw new Error("Missing suggestion");
    const decoded: unknown = JSON.parse(
      value.text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/u, "$1"),
    );
    const text =
      decoded && typeof decoded === "object" && "suggestion" in decoded
        ? decoded.suggestion
        : undefined;
    if (text === null) return { ...source, revision, status: "skipped" };
    return composerSuggestionSchema.parse({ ...source, revision, status: "ready", text });
  } catch {
    return { ...source, revision, status: "failed" };
  } finally {
    clearTimeout(timer);
  }
}

/** One shared native generation. Only completed, editable Threads can be sampled. */
export class ComposerSuggestions {
  readonly #key = randomBytes(32);
  readonly #entries = new Map<string, Entry>();
  readonly #running = new Set<string>();
  #revision = 0;

  async #source(
    threadId: string,
    request: Request,
    accountId: string | null,
  ): Promise<Eligibility> {
    const thread = object(
      result(await request("thread/read", { threadId, includeTurns: false })).thread,
    );
    if (
      thread.id !== threadId ||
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
      return { status: "unsupported" };
    const state = object(thread.status).type;
    if (state !== "idle" && state !== "notLoaded") return { status: "busy" };
    const last = await latestTurn(request, threadId, thread);
    if (!last) return { status: "empty" };
    const turn = object(last);
    if (turn.status === "inProgress" || turn.status === "running") return { status: "busy" };
    if (turn.status !== "completed" || typeof turn.id !== "string") return { status: "stopped" };
    const queue = result(await request("thread/queue/list", { threadId, limit: 1 }));
    if (!Array.isArray(queue.data) || queue.data.length) return { status: "busy" };
    const auth = result(await request("account/read", { refreshToken: false }));
    const account =
      auth.account === null && auth.requiresOpenaiAuth === false ? null : object(auth.account);
    const scope = createHmac("sha256", this.#key)
      .update(
        JSON.stringify([
          accountId,
          account && [account.type, account.email, account.workspaceName],
          threadId,
          thread.modelProvider,
          thread.path,
          turn.id,
        ]),
      )
      .digest("base64url");
    return {
      status: "idle",
      scope,
      sourceTurnId: turn.id,
      official: thread.modelProvider === "openai" && auth.requiresOpenaiAuth !== false,
    };
  }

  async get(
    input: ComposerSuggestionInput,
    request: Request,
    accountId: string | null,
    resumed: () => boolean,
  ): Promise<ComposerSuggestion> {
    const { threadId, action } = input;
    try {
      const current = await this.#source(threadId, request, accountId);
      if (current.status !== "idle") return current;
      const { scope, sourceTurnId } = current;
      if (action !== "status" && (input.scope !== scope || input.sourceTurnId !== sourceTurnId))
        return stale;
      const now = Date.now();
      let pending = this.#running.size;
      for (const [id, row] of this.#entries) {
        if (row.value.status === "pending") {
          if (!this.#running.has(id)) pending++;
        } else if (row.expires <= now) this.#entries.delete(id);
      }
      const cached = this.#entries.get(scope)?.value;
      if (action === "status") return cached ?? { status: "idle", scope, sourceTurnId };
      if (action === "generate" && cached) return cached;
      if (
        action === "retry" &&
        (!(cached?.status === "failed" || cached?.status === "skipped") ||
          cached.revision !== input.revision)
      )
        return cached ?? stale;
      if (pending >= 2 || this.#running.has(scope)) return { status: "busy" };
      if (this.#entries.size >= 64 && !cached) {
        for (const [id, row] of this.#entries)
          if (row.value.status !== "pending") {
            this.#entries.delete(id);
            break;
          }
      }
      const source = { scope, sourceTurnId };
      const revision = ++this.#revision;
      this.#entries.set(scope, { value: { ...source, status: "pending", revision }, expires: 0 });
      try {
        if (!resumed()) {
          const reply = result(await request("thread/resume", { threadId, excludeTurns: true }));
          if (object(reply.thread).id !== threadId) return stale;
          const ready = await this.#source(threadId, request, accountId);
          if (ready.status !== "idle" || ready.scope !== scope) return stale;
        }
        const outcome = await sample(
          request,
          threadId,
          source,
          revision,
          current.official,
          this.#running,
        );
        const after = await this.#source(threadId, request, accountId);
        if (after.status !== "idle" || after.scope !== scope || outcome.status === "stale")
          return stale;
        this.#entries.set(scope, { value: outcome, expires: Date.now() + 15 * 60_000 });
        return outcome;
      } finally {
        if (this.#entries.get(scope)?.value.status === "pending") this.#entries.delete(scope);
      }
    } catch {
      return { status: "unavailable" };
    }
  }
}
