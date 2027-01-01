import {
  harnessModelRefSchema,
  harnessThinkingOptionIdSchema,
  hostThreadIdSchema,
  parseRoleModelRef,
  roleSlugSchema,
  threadRoleSnapshotSchema,
  type AgentRole,
  type HostThreadId,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";
import {
  decodeCreateRoute,
  encodeExternalTransportSelection,
  type JsonObject,
  type JsonRpcRequest,
} from "@codexhost/protocol-core";

import { roleInsertion, type RoleInsertion } from "./codex-runtime/official-role-replay.js";

export class RoleCompactionTracker {
  readonly #tokens = new Map<string, number>();
  readonly #overrides = new Map<string, { readonly envelope: string; readonly fresh: boolean }>();
  readonly #maxEntries: number;
  #nextToken = 0;
  #onOverrideCleared: ((threadId: string) => void) | undefined;

  constructor(maxEntries = 1024) {
    this.#maxEntries = maxEntries;
  }

  bindOverrideClearHandler(handler: (threadId: string) => void): void {
    this.#onOverrideCleared = handler;
  }

  mark(threadId: string, override?: { readonly envelope: string; readonly fresh: boolean }): void {
    if (!threadId) return;
    this.#tokens.delete(threadId);
    this.#tokens.set(threadId, ++this.#nextToken);
    if (override !== undefined) {
      this.#overrides.set(threadId, override);
    }
    while (this.#tokens.size > this.#maxEntries) {
      const oldest = this.#tokens.keys().next().value;
      if (oldest === undefined) break;
      this.#tokens.delete(oldest);
      this.#overrides.delete(oldest);
    }
  }

  token(threadId: string): number {
    return this.#tokens.get(threadId) ?? 0;
  }

  override(threadId: string): { readonly envelope: string; readonly fresh: boolean } | undefined {
    return this.#overrides.get(threadId);
  }

  clear(threadId: string, expectedToken?: number): void {
    if (expectedToken === undefined || this.#tokens.get(threadId) === expectedToken) {
      const hadOverride = this.#overrides.delete(threadId);
      this.#tokens.delete(threadId);
      if (hadOverride) this.#onOverrideCleared?.(threadId);
    }
  }

  delete(threadId: string): void {
    const hadOverride = this.#overrides.delete(threadId);
    this.#tokens.delete(threadId);
    if (hadOverride) this.#onOverrideCleared?.(threadId);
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

/**
 * Prepend a `<codexhost_role>` envelope to a Turn input text, preserving Desktop's leading
 * attachment context block (`# Files mentioned by the user: ... ## My request:`) when present.
 */
export function prependRoleToTurnText(text: string, envelope: string): string {
  if (hasRoleInstructionsEntry(text)) return text;
  if (/^\s*# Files mentioned by the user:/u.test(text)) {
    const heading = ATTACHMENT_REQUEST_HEADING.exec(text);
    if (heading) {
      const end = heading.index + heading[0].length;
      const context = text.slice(0, end);
      const rest = text.slice(end);
      const sep = rest.length === 0 && !context.endsWith("\n") ? "\n" : "";
      if (hasRoleInstructionsEntry(rest)) return text;
      return `${context}${sep}${envelope}\n\n${rest}`;
    }
  }
  return `${envelope}\n\n${text}`;
}

function prependRoleToTurnStartParams(
  params: JsonObject,
  envelope: string,
): { params: JsonObject; receipt: RoleInsertion } | null {
  if (!Array.isArray(params.input)) return null;
  const input = [...params.input];
  const textIndex = input.findIndex(
    (part) =>
      typeof part === "object" &&
      part !== null &&
      !Array.isArray(part) &&
      part.type === "text" &&
      typeof part.text === "string",
  );
  if (textIndex === -1) {
    return {
      params: { ...params, input: [{ type: "text", text: envelope }, ...input] },
      receipt: roleInsertion(envelope),
    };
  }
  const part = input[textIndex] as JsonObject;
  const updatedText = prependRoleToTurnText(part.text as string, envelope);
  if (updatedText === part.text) return null;
  input[textIndex] = { ...part, text: updatedText };
  return { params: { ...params, input }, receipt: roleInsertion(updatedText, part.text as string) };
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
  readonly receipt?: RoleInsertion;
  readonly threadId: string;
  readonly token: number;
  readonly params?: JsonObject | undefined;
}

export async function prepareOfficialRoleTurnStart(input: {
  readonly method: string;
  readonly params: JsonObject;
  readonly compactions: RoleCompactionTracker;
  readonly getSnapshot?: (threadId: string) => Promise<ThreadRoleSnapshot | null>;
  readonly getRole?: (slug: string) => Promise<AgentRole | null>;
  readonly getOfficialOverride?: (
    threadId: string,
  ) => { readonly envelope: string; readonly fresh: boolean } | undefined;
  readonly removeOfficialOverride?: (threadId: string) => Promise<void>;
  readonly repository?: {
    getOfficialRoleSnapshot(threadId: string): Promise<ThreadRoleSnapshot | null>;
    getOfficialRoleOverride?(
      threadId: string,
    ): { readonly envelope: string; readonly fresh: boolean } | undefined;
    removeOfficialRoleOverride?(threadId: string): Promise<void>;
  };
  readonly roles?: { get(slug: string): Promise<AgentRole | null> };
}): Promise<PreparedOfficialRoleTurnStart | undefined> {
  if (input.method !== "turn/start" || typeof input.params.threadId !== "string") return undefined;
  const { threadId } = input.params;
  const removeOverride =
    input.removeOfficialOverride ??
    (input.repository?.removeOfficialRoleOverride
      ? (id: string) => input.repository!.removeOfficialRoleOverride!(id)
      : undefined);
  if (removeOverride) {
    input.compactions.bindOverrideClearHandler((id) => {
      void removeOverride(id).catch(() => undefined);
    });
  }
  const getOverride =
    input.getOfficialOverride ??
    (input.repository?.getOfficialRoleOverride
      ? (id: string) => input.repository!.getOfficialRoleOverride!(id)
      : undefined);
  let token = input.compactions.token(threadId);
  let override = input.compactions.override(threadId);
  if (override === undefined && getOverride) {
    const persisted = getOverride(threadId);
    if (persisted !== undefined) {
      input.compactions.mark(threadId, persisted);
      token = input.compactions.token(threadId);
      override = persisted;
    }
  }
  if (token === 0) return undefined;
  const getSnapshot =
    input.getSnapshot ?? ((id: string) => input.repository!.getOfficialRoleSnapshot(id));
  const getRole = input.getRole ?? ((slug: string) => input.roles!.get(slug));
  let envelope: string | undefined;
  if (override !== undefined) {
    envelope = override.envelope;
  } else {
    const snapshot = await getSnapshot(threadId);
    if (!snapshot) {
      input.compactions.delete(threadId);
      return undefined;
    }
    envelope = await resolveCompactedRoleEnvelope(snapshot, getRole);
  }
  if (!envelope) {
    input.compactions.clear(threadId, token);
    return undefined;
  }
  if (!Array.isArray(input.params.input)) return undefined;
  const injection = prependRoleToTurnStartParams(input.params, envelope);
  return { threadId, token, ...injection };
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
  const override = input.compactions.override(input.threadId);
  if (override !== undefined) {
    return { token, envelope: override.envelope };
  }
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

export function roleSwitchInstructions(role: AgentRole): string {
  const name = role.name
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<codexhost_role slug="${role.slug}" name="${name}" mode="switch">\nSwitch to this role for this and subsequent turns, replacing any previous role assignment.\n\n${role.instructions}\n</codexhost_role>`;
}

export function roleClearInstructions(): string {
  return `<codexhost_role slug="none" name="Default" mode="clear">\nThe user cleared the previous role assignment. For this and subsequent turns, stop adopting any previous role persona and respond as the default assistant.\n</codexhost_role>`;
}

function isPriorRoleOverrideEntry(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("<codexhost_role ")) return false;
  const openTagEnd = trimmed.indexOf(">");
  if (openTagEnd === -1) return false;
  const openTag = trimmed.slice(0, openTagEnd);
  return openTag.includes('mode="switch"') || openTag.includes('mode="clear"');
}

function resolvePendingRoleEnvelope(
  role: AgentRole | null,
  hadDeliveredRole: boolean,
): string | null {
  if (role !== null && role.instructions.trim().length > 0) {
    return hadDeliveredRole ? roleSwitchInstructions(role) : roleInstructions(role);
  }
  return hadDeliveredRole ? roleClearInstructions() : null;
}

export async function setThreadRoleInPlace(input: {
  readonly threadId: string;
  readonly roleSlug: string | null;
  readonly getRole: (slug: string) => Promise<AgentRole | null>;
  readonly findExternal: (threadId: string) => Promise<{
    readonly hostThreadId: string;
    readonly roleSnapshot?: ThreadRoleSnapshot | undefined;
    readonly pendingInjectedText?: readonly string[] | undefined;
  } | null>;
  readonly setExternalRole: (
    threadId: string,
    snapshot: ThreadRoleSnapshot | null,
    pendingRoleText: string | null,
  ) => Promise<unknown>;
  readonly getOfficialSnapshot: (threadId: string) => Promise<ThreadRoleSnapshot | null>;
  readonly replaceOfficialSnapshot: (
    threadId: string,
    snapshot: ThreadRoleSnapshot | null,
  ) => Promise<void>;
  readonly getOfficialOverride?: (
    threadId: string,
  ) => { readonly envelope: string; readonly fresh: boolean } | undefined;
  readonly saveOfficialOverride?: (
    threadId: string,
    entry: { readonly envelope: string; readonly fresh: boolean },
  ) => Promise<void>;
  readonly removeOfficialOverride?: (threadId: string) => Promise<void>;
  readonly compactions: RoleCompactionTracker;
  readonly onUpdated: (threadId: string) => void;
}): Promise<
  | { readonly ok: true; readonly roleSnapshot: ThreadRoleSnapshot | null }
  | { readonly ok: false; readonly message: string }
> {
  const role = input.roleSlug === null ? null : await input.getRole(input.roleSlug);
  if (input.roleSlug !== null && role === null) {
    return { ok: false, message: `Role not found: ${input.roleSlug}` };
  }
  const nextSnapshot = role ? roleSnapshot(role) : null;
  const external = await input.findExternal(input.threadId);
  if (external !== null) {
    const previous = external.roleSnapshot ?? null;
    if (previous?.slug === nextSnapshot?.slug) {
      return { ok: true, roleSnapshot: previous };
    }
    const unsentRole = (external.pendingInjectedText ?? []).find(hasRoleInstructionsEntry);
    const hadDeliveredRole =
      unsentRole !== undefined ? isPriorRoleOverrideEntry(unsentRole) : previous !== null;
    const pendingRoleText = resolvePendingRoleEnvelope(role, hadDeliveredRole);
    await input.setExternalRole(external.hostThreadId, nextSnapshot, pendingRoleText);
    input.compactions.delete(input.threadId);
    input.onUpdated(input.threadId);
    return { ok: true, roleSnapshot: nextSnapshot };
  }
  const previous = await input.getOfficialSnapshot(input.threadId);
  if (previous?.slug === nextSnapshot?.slug) {
    return { ok: true, roleSnapshot: previous };
  }
  const existingOverride =
    input.compactions.override(input.threadId) ?? input.getOfficialOverride?.(input.threadId);
  const hadDeliveredRole =
    existingOverride !== undefined ? !existingOverride.fresh : previous !== null;
  const envelope = resolvePendingRoleEnvelope(role, hadDeliveredRole);
  await input.replaceOfficialSnapshot(input.threadId, nextSnapshot);
  if (envelope !== null) {
    const nextOverride = { envelope, fresh: !hadDeliveredRole };
    await input.saveOfficialOverride?.(input.threadId, nextOverride);
    if (input.removeOfficialOverride) {
      input.compactions.bindOverrideClearHandler((id) => {
        void input.removeOfficialOverride!(id).catch(() => undefined);
      });
    }
    input.compactions.mark(input.threadId, nextOverride);
  } else {
    await input.removeOfficialOverride?.(input.threadId);
    input.compactions.delete(input.threadId);
  }
  input.onUpdated(input.threadId);
  return { ok: true, roleSnapshot: nextSnapshot };
}

export function createHostThreadRoleSetter<
  TRecord extends {
    readonly hostThreadId: string;
    readonly roleSnapshot?: ThreadRoleSnapshot | undefined;
    readonly pendingInjectedText?: readonly string[] | undefined;
  },
>(deps: {
  readonly roles: { get(slug: string): Promise<AgentRole | null> };
  readonly repository: {
    find(threadId: string): Promise<TRecord | null>;
    setExternalThreadRole(
      threadId: HostThreadId,
      snapshot: ThreadRoleSnapshot | null,
      pendingRoleText: string | null,
    ): Promise<TRecord>;
    getOfficialRoleSnapshot(threadId: string): Promise<ThreadRoleSnapshot | null>;
    replaceOfficialRoleSnapshot(
      threadId: string,
      snapshot: ThreadRoleSnapshot | null,
    ): Promise<void>;
    getOfficialRoleOverride?(
      threadId: string,
    ): { readonly envelope: string; readonly fresh: boolean } | undefined;
    saveOfficialRoleOverride?(
      threadId: string,
      entry: { readonly envelope: string; readonly fresh: boolean },
    ): Promise<void>;
    removeOfficialRoleOverride?(threadId: string): Promise<void>;
  };
  readonly liveExternal: {
    get(id: string): { record: TRecord; thread: JsonObject } | undefined;
  };
  readonly compactions: RoleCompactionTracker;
  readonly onUpdated: (threadId: string) => void;
}) {
  return ({
    threadId,
    roleSlug,
  }: {
    readonly threadId: string;
    readonly roleSlug: string | null;
  }) =>
    setThreadRoleInPlace({
      threadId,
      roleSlug,
      getRole: (slug) => deps.roles.get(slug),
      findExternal: (id) => deps.repository.find(id),
      setExternalRole: async (id, snapshot, pendingRoleText) => {
        const updated = await deps.repository.setExternalThreadRole(
          hostThreadIdSchema.parse(id),
          snapshot,
          pendingRoleText,
        );
        const live = deps.liveExternal.get(id);
        if (live) {
          live.record = updated;
          if (updated.roleSnapshot)
            live.thread.roleSnapshot = updated.roleSnapshot as unknown as JsonObject;
          else delete live.thread.roleSnapshot;
        }
      },
      getOfficialSnapshot: (id) => deps.repository.getOfficialRoleSnapshot(id),
      replaceOfficialSnapshot: (id, snapshot) =>
        deps.repository.replaceOfficialRoleSnapshot(id, snapshot),
      ...(deps.repository.getOfficialRoleOverride
        ? { getOfficialOverride: (id: string) => deps.repository.getOfficialRoleOverride!(id) }
        : {}),
      ...(deps.repository.saveOfficialRoleOverride
        ? {
            saveOfficialOverride: (
              id: string,
              entry: { readonly envelope: string; readonly fresh: boolean },
            ) => deps.repository.saveOfficialRoleOverride!(id, entry),
          }
        : {}),
      ...(deps.repository.removeOfficialRoleOverride
        ? {
            removeOfficialOverride: (id: string) => deps.repository.removeOfficialRoleOverride!(id),
          }
        : {}),
      compactions: deps.compactions,
      onUpdated: deps.onUpdated,
    });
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
