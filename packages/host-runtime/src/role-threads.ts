import { createHash } from "node:crypto";
import type { InjectedTurnPrefix } from "@codexhost/mapping-store";
import {
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  hostTurnIdSchema,
  parseRoleModelRef,
  roleSlugSchema,
  threadRoleSnapshotSchema,
  type AgentRole,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";
import {
  decodeCreateRoute,
  encodeExternalTransportSelection,
  type JsonObject,
  type JsonRpcRequest,
  type JsonValue,
} from "@codexhost/protocol-core";

export class RoleCompactionTracker {
  readonly #tokens = new Map<string, number>();
  readonly #maxEntries: number;
  #nextToken = 0;

  constructor(maxEntries = 1024) {
    this.#maxEntries = maxEntries;
  }

  mark(threadId: string): void {
    if (!threadId) return;
    this.#tokens.delete(threadId);
    this.#tokens.set(threadId, ++this.#nextToken);
    while (this.#tokens.size > this.#maxEntries) {
      const oldest = this.#tokens.keys().next().value;
      if (oldest === undefined) break;
      this.#tokens.delete(oldest);
    }
  }

  token(threadId: string): number {
    return this.#tokens.get(threadId) ?? 0;
  }

  clear(threadId: string, expectedToken?: number): void {
    if (expectedToken === undefined || this.#tokens.get(threadId) === expectedToken) {
      this.#tokens.delete(threadId);
    }
  }

  delete(threadId: string): void {
    this.#tokens.delete(threadId);
  }
}

export function roleSnapshot(role: AgentRole) {
  return threadRoleSnapshotSchema.parse(role);
}

export function attachOfficialRoleSnapshots(
  rows: readonly JsonObject[],
  snapshots: ReadonlyMap<string, ThreadRoleSnapshot>,
  isHiddenFromSidebar: (threadId: string) => boolean,
): JsonObject[] {
  return rows.map((row) => {
    if (typeof row.id !== "string") return row;
    const snapshot = snapshots.get(row.id);
    const hidden = isHiddenFromSidebar(row.id);
    if (!snapshot && !hidden) return row;
    return {
      ...row,
      ...(snapshot ? { roleSnapshot: snapshot } : {}),
      ...(hidden ? { showInSidebar: false } : {}),
    };
  });
}

export interface ThreadListSidebarContext {
  readonly isHiddenFromSidebar: (threadId: string) => boolean;
  readonly attachOfficial: (rows: readonly JsonObject[]) => JsonObject[];
  readonly markHidden: (row: JsonObject) => JsonObject;
}

export async function readThreadListSidebarContext(input: {
  readOfficialRoleSnapshots(): Promise<ReadonlyMap<string, ThreadRoleSnapshot>>;
  ensureGroupVisibility(): Promise<void>;
  isHiddenFromSidebar(threadId: string): boolean;
  overlayOfficialRows(rows: readonly JsonObject[]): JsonObject[];
}): Promise<ThreadListSidebarContext> {
  const [snapshots] = await Promise.all([
    input.readOfficialRoleSnapshots(),
    input.ensureGroupVisibility(),
  ]);
  return {
    isHiddenFromSidebar: input.isHiddenFromSidebar,
    attachOfficial: (rows) =>
      input.overlayOfficialRows(
        attachOfficialRoleSnapshots(rows, snapshots, input.isHiddenFromSidebar),
      ),
    markHidden: (row) =>
      typeof row.id === "string" && row.showInSidebar !== false && input.isHiddenFromSidebar(row.id)
        ? { ...row, showInSidebar: false }
        : row,
  };
}

export function hasRoleInstructionsEntry(text: string): boolean {
  return text.trimStart().startsWith("<codexhost_role ");
}

const ATTACHMENT_REQUEST_HEADING = /(?:^|\n)## My request:[ \t]*(?:\r?\n|$)/u;

export type OfficialRoleTurnPrefix = Omit<InjectedTurnPrefix, "hostTurnId">;

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isPlainRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function computeRoleTurnInsertion(
  text: string,
  envelope: string,
): { readonly offset: number; readonly text: string } | null {
  if (hasRoleInstructionsEntry(text)) return null;
  if (/^\s*# Files mentioned by the user:/u.test(text)) {
    const heading = ATTACHMENT_REQUEST_HEADING.exec(text);
    if (heading) {
      const end = heading.index + heading[0].length;
      const context = text.slice(0, end);
      const rest = text.slice(end);
      const sep = rest.length === 0 && !context.endsWith("\n") ? "\n" : "";
      if (hasRoleInstructionsEntry(rest)) return null;
      return { offset: end, text: `${sep}${envelope}\n\n` };
    }
  }
  return { offset: 0, text: `${envelope}\n\n` };
}

/**
 * Prepend a `<codexhost_role>` envelope to a Turn input text, preserving Desktop's leading
 * attachment context block (`# Files mentioned by the user: ... ## My request:`) when present.
 */
export function prependRoleToTurnText(text: string, envelope: string): string {
  const inserted = computeRoleTurnInsertion(text, envelope);
  if (!inserted) return text;
  return text.slice(0, inserted.offset) + inserted.text + text.slice(inserted.offset);
}

export function prependRoleToTurnStartParamsWithMeta(
  params: JsonObject,
  envelope: string,
): { readonly params: JsonObject; readonly prefix: OfficialRoleTurnPrefix } | null {
  if (!Array.isArray(params.input)) return null;
  const input = [...params.input];
  const textIndex = input.findIndex(
    (part) => isPlainRecord(part) && part.type === "text" && typeof part.text === "string",
  );
  if (textIndex === -1) {
    return {
      params: { ...params, input: [{ type: "text", text: envelope }, ...input] },
      prefix: { length: envelope.length, sha256: sha256Hex(envelope), offset: 0 },
    };
  }
  const part = input[textIndex] as JsonObject;
  const original = part.text as string;
  const inserted = computeRoleTurnInsertion(original, envelope);
  if (!inserted) return null;
  const updatedText =
    original.slice(0, inserted.offset) + inserted.text + original.slice(inserted.offset);
  input[textIndex] = { ...part, text: updatedText };
  return {
    params: { ...params, input },
    prefix: {
      length: inserted.text.length,
      sha256: sha256Hex(inserted.text),
      offset: inserted.offset,
    },
  };
}

export function prependRoleToTurnStartParams(
  params: JsonObject,
  envelope: string,
): JsonObject | null {
  return prependRoleToTurnStartParamsWithMeta(params, envelope)?.params ?? null;
}

export interface OfficialPrefixLookup {
  has(threadId?: string): boolean;
  get(threadId: string, turnId: string): InjectedTurnPrefix | undefined;
  getByTurnId(turnId: string): { threadId: string; prefix: InjectedTurnPrefix } | undefined;
}

interface InFlightOfficialRolePrefix {
  readonly threadId: string;
  readonly prefix: OfficialRoleTurnPrefix;
  turnId?: string;
}

interface PendingOfficialRead {
  readonly method: "thread/turns/list" | "thread/items/list";
  readonly threadId?: string;
  readonly turnId?: string;
}

function stripOfficialUserMessageItem(
  item: JsonObject,
  prefix: Pick<InjectedTurnPrefix, "length" | "sha256" | "offset">,
): JsonObject {
  if (item.type !== "userMessage" || !Array.isArray(item.content)) return item;
  const textIndex = item.content.findIndex(
    (part) => isPlainRecord(part) && part.type === "text" && typeof part.text === "string",
  );
  if (textIndex === -1) return item;
  const part = item.content[textIndex] as JsonObject;
  const text = part.text as string;
  const offset = prefix.offset ?? 0;
  if (
    offset < 0 ||
    offset > text.length - prefix.length ||
    sha256Hex(text.slice(offset, offset + prefix.length)) !== prefix.sha256
  ) {
    return item;
  }
  const remaining = text.slice(0, offset) + text.slice(offset + prefix.length);
  const content = [...item.content];
  if (remaining.length > 0) {
    content[textIndex] = { ...part, text: remaining };
  } else {
    content.splice(textIndex, 1);
  }
  return { ...item, content };
}

/**
 * Tracks in-flight official Codex Role re-injections (for live notifications emitted before the
 * `turn/start` response returns) and Desktop read request metadata (`thread/turns/list` and
 * `thread/items/list`), stripping only exact `{ offset, length, sha256 }` matches so user-typed
 * `<codexhost_role>` text is never touched.
 */
export class OfficialRolePrefixTracker {
  readonly #inFlight = new Map<unknown, InFlightOfficialRolePrefix>();
  readonly #inFlightByThread = new Map<string, Set<unknown>>();
  readonly #pendingReads = new Map<unknown, PendingOfficialRead>();

  hasInFlight(threadId?: string): boolean {
    if (threadId === undefined) return this.#inFlight.size > 0;
    const keys = this.#inFlightByThread.get(threadId);
    return keys !== undefined && keys.size > 0;
  }

  registerTurnStart(requestKey: unknown, threadId: string, prefix: OfficialRoleTurnPrefix): void {
    this.settleTurnStart(requestKey, undefined);
    this.#inFlight.set(requestKey, { threadId, prefix });
    let keys = this.#inFlightByThread.get(threadId);
    if (!keys) {
      keys = new Set();
      this.#inFlightByThread.set(threadId, keys);
    }
    keys.add(requestKey);
  }

  settleTurnStart(
    requestKey: unknown,
    turnId: string | undefined,
  ): { readonly threadId: string; readonly prefix: InjectedTurnPrefix } | undefined {
    const entry = this.#inFlight.get(requestKey);
    if (!entry) return undefined;
    this.#inFlight.delete(requestKey);
    const keys = this.#inFlightByThread.get(entry.threadId);
    if (keys) {
      keys.delete(requestKey);
      if (keys.size === 0) this.#inFlightByThread.delete(entry.threadId);
    }
    if (!turnId || turnId.trim().length === 0) return undefined;
    return {
      threadId: entry.threadId,
      prefix: { hostTurnId: hostTurnIdSchema.parse(turnId), ...entry.prefix },
    };
  }

  registerPendingRead(requestId: unknown, method: string, params: unknown): void {
    if (method !== "thread/turns/list" && method !== "thread/items/list") return;
    if (!isPlainRecord(params)) return;
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
    this.#pendingReads.set(requestId, {
      method,
      ...(threadId !== undefined ? { threadId } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
    });
  }

  takePendingRead(requestId: unknown): PendingOfficialRead | undefined {
    const pending = this.#pendingReads.get(requestId);
    if (pending) this.#pendingReads.delete(requestId);
    return pending;
  }

  forgetThread(threadId: string): void {
    const keys = this.#inFlightByThread.get(threadId);
    if (keys) {
      for (const key of keys) this.#inFlight.delete(key);
      this.#inFlightByThread.delete(threadId);
    }
    for (const [requestId, read] of this.#pendingReads) {
      if (read.threadId === threadId) this.#pendingReads.delete(requestId);
    }
  }

  clear(): void {
    this.#inFlight.clear();
    this.#inFlightByThread.clear();
    this.#pendingReads.clear();
  }

  #stripItem(
    item: JsonValue,
    lookup: OfficialPrefixLookup,
    threadId: string | undefined,
    turnId: string | undefined,
    directPrefix?: OfficialRoleTurnPrefix,
  ): JsonValue {
    if (!isPlainRecord(item) || item.type !== "userMessage") return item;
    if (directPrefix) return stripOfficialUserMessageItem(item, directPrefix);
    const resolvedTurnId = turnId ?? (typeof item.turnId === "string" ? item.turnId : undefined);
    if (threadId && resolvedTurnId) {
      const recorded = lookup.get(threadId, resolvedTurnId);
      if (recorded) return stripOfficialUserMessageItem(item, recorded);
    } else if (resolvedTurnId) {
      const recorded = lookup.getByTurnId(resolvedTurnId);
      if (recorded && (!threadId || recorded.threadId === threadId)) {
        return stripOfficialUserMessageItem(item, recorded.prefix);
      }
    }
    if (threadId) {
      const keys = this.#inFlightByThread.get(threadId);
      if (keys) {
        for (const key of keys) {
          const entry = this.#inFlight.get(key);
          if (!entry) continue;
          if (entry.turnId !== undefined && resolvedTurnId && entry.turnId !== resolvedTurnId) {
            continue;
          }
          const stripped = stripOfficialUserMessageItem(item, entry.prefix);
          if (stripped !== item) {
            if (resolvedTurnId && entry.turnId === undefined) entry.turnId = resolvedTurnId;
            return stripped;
          }
        }
      }
    }
    return item;
  }

  #stripTurn(
    turn: JsonValue,
    lookup: OfficialPrefixLookup,
    threadId: string | undefined,
    directPrefix?: OfficialRoleTurnPrefix,
  ): JsonValue {
    if (!isPlainRecord(turn) || !Array.isArray(turn.items)) return turn;
    const turnId = typeof turn.id === "string" ? turn.id : undefined;
    if (!directPrefix && !lookup.has(threadId) && !this.hasInFlight(threadId)) return turn;
    let changed = false;
    const items = turn.items.map((item) => {
      const next = this.#stripItem(item, lookup, threadId, turnId, directPrefix);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? { ...turn, items } : turn;
  }

  stripMessage(
    value: JsonValue,
    lookup: OfficialPrefixLookup,
    pendingRead?: PendingOfficialRead,
  ): JsonValue {
    if (!isPlainRecord(value)) return value;
    if (typeof value.method === "string") {
      if (!isPlainRecord(value.params)) return value;
      const params = value.params;
      const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
      if (!lookup.has(threadId) && !this.hasInFlight(threadId)) return value;
      if (
        (value.method === "item/started" || value.method === "item/completed") &&
        isPlainRecord(params.item)
      ) {
        const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
        const item = this.#stripItem(params.item, lookup, threadId, turnId);
        return item === params.item ? value : { ...value, params: { ...params, item } };
      }
      if (
        (value.method === "turn/started" || value.method === "turn/completed") &&
        isPlainRecord(params.turn)
      ) {
        const turn = this.#stripTurn(params.turn, lookup, threadId);
        return turn === params.turn ? value : { ...value, params: { ...params, turn } };
      }
      return value;
    }
    if (!("result" in value) || !isPlainRecord(value.result)) return value;
    const result = value.result;
    const inFlightTurn = "id" in value ? this.#inFlight.get(value.id) : undefined;
    if (inFlightTurn && isPlainRecord(result.turn)) {
      const turn = this.#stripTurn(result.turn, lookup, inFlightTurn.threadId, inFlightTurn.prefix);
      return turn === result.turn ? value : { ...value, result: { ...result, turn } };
    }
    if (isPlainRecord(result.thread) && Array.isArray(result.thread.turns)) {
      const threadId = typeof result.thread.id === "string" ? result.thread.id : undefined;
      if (!lookup.has(threadId) && !this.hasInFlight(threadId)) return value;
      let changed = false;
      const turns = result.thread.turns.map((turn) => {
        const next = this.#stripTurn(turn, lookup, threadId);
        if (next !== turn) changed = true;
        return next;
      });
      return changed
        ? { ...value, result: { ...result, thread: { ...result.thread, turns } } }
        : value;
    }
    if (pendingRead && Array.isArray(result.data)) {
      if (pendingRead.method === "thread/turns/list") {
        if (!lookup.has(pendingRead.threadId) && !this.hasInFlight(pendingRead.threadId)) {
          return value;
        }
        let changed = false;
        const data = result.data.map((turn) => {
          const next = this.#stripTurn(turn, lookup, pendingRead.threadId);
          if (next !== turn) changed = true;
          return next;
        });
        return changed ? { ...value, result: { ...result, data } } : value;
      }
      if (pendingRead.method === "thread/items/list") {
        if (!lookup.has(pendingRead.threadId) && !this.hasInFlight(pendingRead.threadId)) {
          return value;
        }
        let changed = false;
        const data = result.data.map((item) => {
          const next = this.#stripItem(item, lookup, pendingRead.threadId, pendingRead.turnId);
          if (next !== item) changed = true;
          return next;
        });
        return changed ? { ...value, result: { ...result, data } } : value;
      }
    }
    return value;
  }

  stripResponse(
    method: string,
    params: JsonObject,
    response: JsonObject,
    lookup: OfficialPrefixLookup,
    requestKey?: unknown,
  ): JsonObject {
    if (!("result" in response) || !isPlainRecord(response.result)) return response;
    if (requestKey !== undefined && method === "turn/start") {
      const inFlightTurn = this.#inFlight.get(requestKey);
      if (inFlightTurn && isPlainRecord(response.result.turn)) {
        const turn = this.#stripTurn(
          response.result.turn,
          lookup,
          inFlightTurn.threadId,
          inFlightTurn.prefix,
        );
        return turn === response.result.turn
          ? response
          : { ...response, result: { ...response.result, turn } };
      }
      return response;
    }
    const pendingRead: PendingOfficialRead | undefined =
      method === "thread/turns/list" || method === "thread/items/list"
        ? {
            method,
            ...(typeof params.threadId === "string" ? { threadId: params.threadId } : {}),
            ...(typeof params.turnId === "string" ? { turnId: params.turnId } : {}),
          }
        : undefined;
    const stripped = this.stripMessage({ result: response.result }, lookup, pendingRead);
    if (
      isPlainRecord(stripped) &&
      stripped.result !== undefined &&
      stripped.result !== response.result
    ) {
      return { ...response, result: stripped.result };
    }
    return response;
  }
}

export async function resolveCompactedRoleEnvelope(
  snapshot: ThreadRoleSnapshot | null | undefined,
  getRole: (slug: string) => Promise<AgentRole | null>,
): Promise<string | undefined> {
  if (!snapshot) return undefined;
  const role = await getRole(snapshot.slug).catch(() => null);
  if (!role || role.instructions.trim().length === 0) return undefined;
  return roleInstructions(role);
}

export interface PreparedOfficialRoleTurnStart {
  readonly threadId: string;
  readonly token: number;
  readonly params?: JsonObject | undefined;
  readonly prefix?: OfficialRoleTurnPrefix | undefined;
}

export async function prepareOfficialRoleTurnStart(input: {
  readonly method: string;
  readonly params: JsonObject;
  readonly compactions: RoleCompactionTracker;
  readonly getSnapshot: (threadId: string) => Promise<ThreadRoleSnapshot | null>;
  readonly getRole: (slug: string) => Promise<AgentRole | null>;
}): Promise<PreparedOfficialRoleTurnStart | undefined> {
  if (input.method !== "turn/start" || typeof input.params.threadId !== "string") return undefined;
  const { threadId } = input.params;
  const token = input.compactions.token(threadId);
  if (token === 0) return undefined;
  const snapshot = await input.getSnapshot(threadId);
  if (!snapshot) {
    input.compactions.delete(threadId);
    return undefined;
  }
  const envelope = await resolveCompactedRoleEnvelope(snapshot, input.getRole);
  if (!envelope) {
    input.compactions.clear(threadId, token);
    return undefined;
  }
  if (!Array.isArray(input.params.input)) return undefined;
  const rewritten = prependRoleToTurnStartParamsWithMeta(input.params, envelope);
  return rewritten
    ? { threadId, token, params: rewritten.params, prefix: rewritten.prefix }
    : { threadId, token };
}

export async function saveOfficialGroupRole(
  repository: {
    savePendingRoleInstructions(id: string, instructions: string): Promise<void>;
    saveOfficialRoleSnapshot(id: string, snapshot: ThreadRoleSnapshot): Promise<void>;
    removePendingRoleInstructions(id: string): Promise<void>;
  },
  id: string,
  snapshot: ThreadRoleSnapshot,
  instructions: string,
): Promise<void> {
  await repository.savePendingRoleInstructions(id, instructions);
  try {
    await repository.saveOfficialRoleSnapshot(id, snapshot);
  } catch (error) {
    await repository.removePendingRoleInstructions(id);
    throw error;
  }
}

export async function resolveCompactedExternalRole(input: {
  readonly threadId: string;
  readonly snapshot: ThreadRoleSnapshot | null | undefined;
  readonly compactions: RoleCompactionTracker;
  readonly getRole: (slug: string) => Promise<AgentRole | null>;
}): Promise<{ readonly token: number; readonly envelope?: string | undefined }> {
  const token = input.compactions.token(input.threadId);
  if (token === 0) return { token: 0 };
  if (!input.snapshot) {
    input.compactions.delete(input.threadId);
    return { token: 0 };
  }
  const envelope = await resolveCompactedRoleEnvelope(input.snapshot, input.getRole);
  if (!envelope) {
    input.compactions.clear(input.threadId, token);
    return { token: 0 };
  }
  return { token, envelope };
}

export async function persistOfficialRoleThreadSnapshot(
  threadId: string,
  role: AgentRole,
  save: (threadId: string, snapshot: ThreadRoleSnapshot) => Promise<void>,
  cleanup: () => Promise<unknown>,
  diagnose: (error: unknown) => void,
): Promise<ThreadRoleSnapshot> {
  const snapshot = roleSnapshot(role);
  try {
    await save(threadId, snapshot);
  } catch (error) {
    await cleanup().catch(diagnose);
    throw error;
  }
  return snapshot;
}

export async function startOfficialRoleThreadResult(input: {
  readonly role: AgentRole;
  readonly clientOrigin: boolean;
  readonly externalOnly: boolean;
  readonly params: JsonObject;
  readonly buildDeveloperInstructions: (existing: unknown, envelope: string) => string;
  readonly prepareClientParams: (
    params: JsonObject,
  ) => Promise<{ params: JsonObject; error?: undefined } | { error: JsonObject }>;
  readonly startClient: (params: JsonObject) => Promise<JsonObject>;
  readonly startOfficial: (params: JsonObject) => Promise<JsonObject>;
  readonly deleteThread: (threadId: string) => Promise<unknown>;
  readonly saveSnapshot: (threadId: string, snapshot: ThreadRoleSnapshot) => Promise<void>;
  readonly diagnose: (error: unknown) => void;
}): Promise<
  | { readonly ok: true; readonly threadId: string; readonly result: JsonObject }
  | { readonly ok: false; readonly error: JsonObject }
> {
  const { roleSlug: _slug, developerInstructions, ...rest } = input.params;
  const nativeParams: JsonObject = {
    ...rest,
    developerInstructions: input.buildDeveloperInstructions(
      developerInstructions,
      roleInstructions(input.role),
    ),
  };
  let started: JsonObject;
  if (input.clientOrigin) {
    if (!input.externalOnly) {
      return {
        ok: false,
        error: { code: -32078, message: "Native Codex is unavailable to this client" },
      };
    }
    const prepared = await input.prepareClientParams(nativeParams);
    if (prepared.error) return { ok: false, error: prepared.error };
    started = await input.startClient(prepared.params);
  } else {
    started = await input.startOfficial(nativeParams);
  }
  if (
    typeof started.error === "object" &&
    started.error !== null &&
    !Array.isArray(started.error)
  ) {
    return { ok: false, error: started.error as JsonObject };
  }
  const result =
    typeof started.result === "object" && started.result !== null && !Array.isArray(started.result)
      ? (started.result as JsonObject)
      : null;
  const thread =
    result &&
    typeof result.thread === "object" &&
    result.thread !== null &&
    !Array.isArray(result.thread)
      ? (result.thread as JsonObject)
      : null;
  if (!thread || typeof thread.id !== "string") {
    throw new Error("Official thread/start returned no Thread identity");
  }
  const threadId = thread.id;
  const snapshot = await persistOfficialRoleThreadSnapshot(
    threadId,
    input.role,
    input.saveSnapshot,
    () => input.deleteThread(threadId),
    input.diagnose,
  );
  return {
    ok: true,
    threadId,
    result: {
      ...result,
      thread: {
        ...thread,
        roleSnapshot: snapshot,
        turns: Array.isArray(thread.turns) ? thread.turns : [],
      },
    },
  };
}

export async function resumeUnmaterializedOfficialRoleThread(input: {
  readonly params: JsonObject;
  readonly generation: number;
  readonly cache: Map<string, { generation: number; result: JsonObject }>;
  readonly resume: (params: JsonObject) => Promise<JsonObject>;
}): Promise<{ result?: JsonObject; error?: JsonObject } | undefined> {
  const { threadId } = input.params;
  if (typeof threadId !== "string") return undefined;
  const cached = input.cache.get(threadId);
  if (!cached) return undefined;
  if (cached.generation !== input.generation) {
    input.cache.delete(threadId);
    return undefined;
  }
  const resumed = await input.resume(input.params);
  if (typeof resumed.error !== "object" || resumed.error === null || Array.isArray(resumed.error)) {
    input.cache.delete(threadId);
    return {
      result: (resumed.result ?? null) as JsonObject,
    };
  }
  const error = resumed.error as JsonObject;
  if (typeof error.message === "string" && /no rollout found/i.test(error.message)) {
    return {
      result: {
        ...cached.result,
        ...(cached.result.initialTurnsPage === undefined ? { initialTurnsPage: null } : {}),
        ...(cached.result.turnsBackwardsCursor === undefined ? { turnsBackwardsCursor: null } : {}),
        ...(cached.result.itemsBackwardsCursor === undefined ? { itemsBackwardsCursor: null } : {}),
      },
    };
  }
  return { error };
}

/**
 * Optional Role identity on Thread reads and lists, matching `/v1/group/list` members:
 * each field is emitted only when present and valid, never as null or an empty string.
 */
export function threadRoleFields(snapshot: unknown): { roleSlug?: string; roleName?: string } {
  if (typeof snapshot !== "object" || snapshot === null || Array.isArray(snapshot)) return {};
  const { slug, name } = snapshot as { slug?: unknown; name?: unknown };
  const parsedSlug = roleSlugSchema.safeParse(slug);
  const roleName = typeof name === "string" && name.trim().length > 0 ? name : undefined;
  return {
    ...(parsedSlug.success ? { roleSlug: parsedSlug.data } : {}),
    ...(roleName !== undefined ? { roleName } : {}),
  };
}

export function roleInstructions(role: AgentRole): string {
  const name = role.name
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<codexhost_role slug="${role.slug}" name="${name}">\n${role.instructions}\n</codexhost_role>`;
}

export function roleThreadStartup(role: AgentRole) {
  return { roleSnapshot: roleSnapshot(role), pendingInjectedText: [roleInstructions(role)] };
}

/** Preserve explicit native selections and encoded external selections; fill only missing choices. */
export function roleThreadParams(
  request: JsonRpcRequest,
  params: JsonObject,
  role: AgentRole,
): JsonObject {
  const route = decodeCreateRoute(request);
  const externalRoute = route && route.harnessId !== "codex" ? route : undefined;
  const hasExplicitModel =
    params.model !== undefined &&
    params.model !== null &&
    (typeof params.model !== "string" || params.model.trim().length > 0);
  const harnessId =
    externalRoute?.harnessId ??
    (typeof params.harnessId === "string"
      ? params.harnessId
      : hasExplicitModel
        ? "codex"
        : role.harnessId);
  const sameHarness = harnessId === role.harnessId;
  const model =
    (externalRoute ? undefined : params.model) ?? (sameHarness ? role.model : undefined);
  const config =
    params.config && typeof params.config === "object" && !Array.isArray(params.config)
      ? params.config
      : {};
  const thinkingCleared = params.thinkingOptionId === null;
  const explicitThinking = thinkingCleared
    ? undefined
    : (params.thinkingOptionId ?? config.model_reasoning_effort);
  const thinking = thinkingCleared
    ? undefined
    : (explicitThinking ?? (sameHarness ? role.thinkingOptionId : undefined));
  const { harnessId: _harness, thinkingOptionId: _thinking, ...nativeParams } = params;
  if (harnessId === "codex") {
    let codexModelFields: JsonObject = {};
    if (typeof model === "string") {
      const ref = parseRoleModelRef(model);
      codexModelFields = {
        model: ref.id,
        ...(ref.serviceTier === undefined ? {} : { serviceTier: ref.serviceTier }),
      };
    } else if (model !== undefined) {
      codexModelFields = { model };
    }
    return {
      ...nativeParams,
      ...codexModelFields,
      ...(thinking === undefined
        ? {}
        : { config: { ...config, model_reasoning_effort: thinking } }),
    };
  }
  const selectedModel =
    externalRoute?.model ??
    (model === undefined
      ? undefined
      : typeof model === "string"
        ? parseRoleModelRef(model)
        : harnessModelRefSchema.parse(model));
  const selectedThinking = thinkingCleared
    ? undefined
    : (externalRoute?.thinkingOptionId ??
      (thinking === undefined ? undefined : harnessThinkingOptionIdSchema.parse(thinking)));
  return {
    ...nativeParams,
    model: encodeExternalTransportSelection(harnessId, {
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(selectedThinking ? { thinkingOptionId: selectedThinking } : {}),
      ...(externalRoute?.permissionModeId
        ? { permissionModeId: externalRoute.permissionModeId }
        : {}),
      ...(externalRoute?.prewarm ? { prewarm: true } : {}),
    }),
  };
}
