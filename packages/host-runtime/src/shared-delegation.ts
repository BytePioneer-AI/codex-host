import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { mergeThreadListPages, listSortSeconds } from "./delegation-thread-list-merge.js";
import { hostThreadIdSchema, jsonValueSchema } from "@codexhost/shared-contracts";
import type { JsonObject } from "@codexhost/protocol-core";
import type { ExternalThreadRepository } from "./external-thread-repository.js";
import type { SharedThreadBridge } from "./shared-thread-bridge.js";
import {
  DelegationControlError,
  type DelegationControlApi,
  type DelegationControlRegistration,
  type PersistedDelegationLookup,
} from "./delegation-types.js";

export const SHARED_DELEGATION_METHOD = "codexhost/shared-threads/delegation";

/** Repository-backed lineage and idempotency lookup hooks for `DelegationControlRegistration`. */
export function delegationMetadataLookupHooks(
  repository: Pick<
    ExternalThreadRepository,
    "getDelegationByChild" | "findDelegationByRequest" | "find"
  >,
): Pick<
  DelegationControlRegistration,
  "delegationParent" | "attachedParent" | "findDelegationByRequest"
> {
  return {
    delegationParent: async (threadId) => {
      const parsed = hostThreadIdSchema.safeParse(threadId);
      if (!parsed.success) return undefined;
      const record = await repository.getDelegationByChild(parsed.data);
      return record?.parentHostThreadId;
    },
    attachedParent: async (threadId) => {
      const parsed = hostThreadIdSchema.safeParse(threadId);
      if (!parsed.success) return undefined;
      const record = await repository.find(parsed.data);
      return record?.attachedToThreadId;
    },
    findDelegationByRequest: async (requestId) => {
      const record = await repository.findDelegationByRequest(requestId);
      if (!record) return null;
      const thread = await repository.find(record.childHostThreadId);
      return {
        delegationId: record.delegationId,
        parentHostThreadId: record.parentHostThreadId,
        childHostThreadId: record.childHostThreadId,
        targetHarnessId: record.targetHarnessId as PersistedDelegationLookup["targetHarnessId"],
        status: record.status,
        taskDigest: record.taskDigest,
        ...(thread ? { cwd: thread.cwd, title: thread.title } : {}),
      };
    },
  };
}
const operations = [
  "listHarnesses",
  "inspect",
  "recycleHarness",
  "listHarnessAccounts",
  "start",
  "send",
  "cancel",
  "rename",
  "read",
  "exportThread",
  "wait",
  "answer",
  "list",
  "delegationParent",
  "attachedParent",
  "findDelegationByRequest",
] as const;
type Operation = (typeof operations)[number];
type SharedDelegationLookupApi = {
  delegationParent(input: { threadId: string }): Promise<string | null>;
  attachedParent(input: { threadId: string }): Promise<string | null>;
  findDelegationByRequest(input: { requestId: string }): Promise<PersistedDelegationLookup | null>;
};
type OperationApi = Required<DelegationControlApi> & SharedDelegationLookupApi;

/** The SSH catalog is a proxy; legacy records still use its local coordinator. */
export function sharedDelegationRegistration(
  local: DelegationControlRegistration,
  bridge?: SharedThreadBridge,
): DelegationControlRegistration {
  if (!bridge?.options.delegateCreates) return local;
  const owner = bridge;
  const generation = randomUUID();
  async function call<K extends Operation>(
    operation: K,
    input: Parameters<OperationApi[K]>[0],
  ): Promise<Awaited<ReturnType<OperationApi[K]>>> {
    const response = await owner.request(SHARED_DELEGATION_METHOD, {
      operation,
      input: jsonValueSchema.parse(input ?? {}),
    });
    if (response.error)
      throw new DelegationControlError(
        "RUNTIME_UNREACHABLE",
        "Shared delegation request failed; do not retry automatically",
      );
    const result = response.result as {
      value?: Awaited<ReturnType<OperationApi[K]>>;
      error?: {
        code: ConstructorParameters<typeof DelegationControlError>[0];
        message: string;
        details?: Record<string, unknown>;
      };
    };
    if (result.error)
      throw new DelegationControlError(
        result.error.code,
        result.error.message,
        result.error.details,
      );
    if (!Object.hasOwn(result, "value"))
      throw new DelegationControlError(
        "RUNTIME_UNREACHABLE",
        "Shared delegation reply is unavailable",
      );
    return result.value as Awaited<ReturnType<OperationApi[K]>>;
  }
  async function thread<
    K extends "send" | "cancel" | "rename" | "read" | "wait" | "answer" | "exportThread",
  >(
    operation: K,
    input: Parameters<OperationApi[K]>[0],
  ): Promise<Awaited<ReturnType<OperationApi[K]>>> {
    if ((await owner.ownership([input.threadId])).has(input.threadId))
      return call(operation, input);
    // Each operation keeps its native/local validation and error contract.
    const handler = local[operation] as
      ((input: Parameters<OperationApi[K]>[0]) => ReturnType<OperationApi[K]>) | undefined;
    if (!handler) {
      throw new DelegationControlError(
        "UNSUPPORTED",
        operation === "rename" ? "Thread renaming is unavailable" : "Thread export is unavailable",
      );
    }
    return await handler(input);
  }
  return {
    ...local,
    ownsThread: async (threadId) =>
      (await owner.ownership([threadId])).has(threadId) || local.ownsThread(threadId),
    canHandleStart: async (input) =>
      (input.parentThreadId !== undefined &&
        (await owner.ownership([input.parentThreadId])).has(input.parentThreadId)) ||
      local.canHandleStart(input),
    list: async (input) => {
      if (!input.parentThreadId) {
        const page = await local.list(input);
        const shared = await owner.ownership(page.threads.map((thread) => thread.threadId));
        return {
          ...page,
          threads: page.threads.map((thread) => {
            const harnessId = shared.get(thread.threadId);
            return harnessId ? { ...thread, harnessId } : thread;
          }),
        };
      }
      return mergeThreadListPages(
        [(page) => local.list(page), (page) => call("list", page)],
        input,
        (a, b) => {
          const field = input.sort.startsWith("created")
            ? "createdAt"
            : input.sort.startsWith("recency")
              ? "recencyAt"
              : "updatedAt";
          const time = (item: typeof a) =>
            listSortSeconds(item, field) ?? listSortSeconds(item, "updatedAt") ?? 0;
          return (
            (input.sort.endsWith("asc") ? 1 : -1) * (time(a) - time(b)) ||
            a.threadId.localeCompare(b.threadId)
          );
        },
        `${generation}:${input.parentThreadId}`,
      );
    },
    listHarnesses: (input) => call("listHarnesses", input),
    inspect: (input) =>
      input.harnessId === "codex" ? local.inspect(input) : call("inspect", input),
    // The shared owner holds the external Sessions and the shared Account cache.
    recycleHarness: (input) => call("recycleHarness", input),
    listHarnessAccounts: (input) => call("listHarnessAccounts", input),
    start: async (input) =>
      input.harnessId === "codex" ||
      (input.parentThreadId !== undefined && (await local.ownsThread(input.parentThreadId)))
        ? local.start(input)
        : call("start", input),
    exportThread: (input) => thread("exportThread", input),
    read: (input) => thread("read", input),
    answer: (input) => thread("answer", input),
    wait: async (input) => {
      if (!(await owner.ownership([input.threadId])).has(input.threadId)) return local.wait(input);
      if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs <= 0)
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "timeoutMs must be a positive integer",
        );
      const { timeoutMs, ...read } = input;
      const deadline = Date.now() + timeoutMs;
      // Keep each RPC bounded even when the CLI asks to wait longer than a peer timeout.
      for (;;) {
        const snapshot = await call("read", read);
        if (
          ["completed", "failed", "interrupted"].includes(snapshot.status) ||
          snapshot.pendingQuestions?.length
        )
          return { ...snapshot, timedOut: false };
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { ...snapshot, timedOut: true };
        await delay(Math.min(100, remaining));
      }
    },
    send: (input) => thread("send", input),
    cancel: (input) => thread("cancel", input),
    rename: (input) => thread("rename", input),
    delegationParent: async (threadId) => {
      const localParent = await local.delegationParent?.(threadId);
      if (localParent !== undefined) return localParent;
      const sharedParent = await call("delegationParent", { threadId });
      return typeof sharedParent === "string" ? sharedParent : undefined;
    },
    attachedParent: async (threadId) => {
      const localParent = await local.attachedParent?.(threadId);
      if (localParent !== undefined) return localParent;
      const sharedParent = await call("attachedParent", { threadId });
      return typeof sharedParent === "string" ? sharedParent : undefined;
    },
    findDelegationByRequest: async (requestId) => {
      const localMatch = await local.findDelegationByRequest?.(requestId);
      if (localMatch) return localMatch;
      return await call("findDelegationByRequest", { requestId });
    },
  };
}

/** Private, authenticated owner transport; coordinator methods validate their inputs. */
export async function dispatchSharedDelegation(
  api: DelegationControlApi &
    Partial<
      Pick<
        DelegationControlRegistration,
        "delegationParent" | "attachedParent" | "findDelegationByRequest"
      >
    >,
  params: JsonObject,
) {
  if (
    !operations.includes(params.operation as Operation) ||
    !params.input ||
    typeof params.input !== "object" ||
    Array.isArray(params.input)
  ) {
    return { error: { code: "INVALID_ARGUMENT", message: "Invalid shared delegation operation" } };
  }
  try {
    const operation = params.operation as Operation;
    if (operation === "delegationParent" || operation === "attachedParent") {
      const threadId = (params.input as { threadId?: unknown }).threadId;
      if (typeof threadId !== "string" || !threadId)
        throw new DelegationControlError("INVALID_ARGUMENT", "threadId is required");
      const parent = (await api[operation]?.(threadId)) ?? null;
      return { value: jsonValueSchema.parse(parent) };
    }
    if (operation === "findDelegationByRequest") {
      const requestId = (params.input as { requestId?: unknown }).requestId;
      if (typeof requestId !== "string" || !requestId)
        throw new DelegationControlError("INVALID_ARGUMENT", "requestId is required");
      const found = (await api.findDelegationByRequest?.(requestId)) ?? null;
      return { value: jsonValueSchema.parse(found) };
    }
    const handler = api[operation] as ((input: unknown) => Promise<unknown>) | undefined;
    if (!handler) {
      throw new DelegationControlError(
        "UNSUPPORTED",
        operation === "rename" ? "Thread renaming is unavailable" : "Thread export is unavailable",
      );
    }
    return { value: jsonValueSchema.parse(await handler(params.input)) };
  } catch (error) {
    return {
      error: {
        code: error instanceof DelegationControlError ? error.code : "INTERNAL_ERROR",
        message: error instanceof Error ? error.message : String(error),
        ...(error instanceof DelegationControlError && error.details
          ? { details: error.details }
          : {}),
      },
    };
  }
}
