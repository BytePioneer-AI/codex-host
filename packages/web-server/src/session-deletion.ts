import {
  EXTERNAL_SIDE_CHAT_DELETE_METHOD,
  isArchivedOfficialThread,
  threadOwnershipListResultSchema,
  webDeleteSessionSideChatsSchema,
  type WebSessionSideChat,
} from "@codexhost/shared-contracts";
import { WEB_DELETE_SESSION_SIDE_CHATS_METHOD } from "@codexhost/shared-contracts/constants";
import type { ChHostClient } from "./ch-host-client.ts";
import { threadListTitle } from "./ch-thread-title.ts";
import type { ChThread } from "./ch-thread-view.ts";
import { classifyThreadVisibility } from "./related-threads-relation.ts";
import { deleteSideChat } from "./side-chat-deletion.ts";
import { requestOf } from "./store.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";

/** A missing load alone does not establish deletion. The caller must also scan the catalog. */
export async function threadNotLoaded(host: ChHostClient, id: string): Promise<boolean> {
  try {
    await host.request("thread/read", { threadId: id, includeTurns: false });
    return false;
  } catch (error) {
    return (
      error instanceof RpcError &&
      error.code === "host/rejected" &&
      "hostCode" in error.details &&
      error.details.hostCode === -32600 &&
      error.message === `thread not loaded: ${id}`
    );
  }
}

function changed(): never {
  throw new RpcError("session/side-chats-changed", "Check Side Chats again before deleting.");
}

function attached(thread: ChThread, parentId: string): boolean {
  const relation = classifyThreadVisibility(thread);
  return (
    relation.visibility === "viewable" &&
    relation.kind === "sidechat" &&
    relation.parentId === parentId
  );
}

function readArchivedState(thread: ChThread & { path?: unknown }): boolean | undefined {
  if (typeof thread.archived === "boolean") return thread.archived;
  if (typeof thread.path === "string" && thread.path.length > 0)
    return isArchivedOfficialThread(thread);
  return undefined;
}

function readRunningState(thread: ChThread): boolean {
  const status = thread.status?.type;
  const running = ["active", "running", "inProgress"].includes(status);
  if (
    !running &&
    ![
      "idle",
      "completed",
      "interrupted",
      "cancelled",
      "failed",
      "error",
      "errored",
      "notLoaded",
    ].includes(status)
  )
    changed();
  return running;
}

async function isListedInPartition(
  host: ChHostClient,
  parentId: string,
  childId: string,
  archived: boolean,
): Promise<boolean> {
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: { data: ChThread[]; nextCursor?: string | null } = await host.request(
      "thread/list",
      {
        attachedToThreadId: parentId,
        archived,
        limit: 50,
        sortKey: "recency_at",
        sortDirection: "desc",
        modelProviders: [],
        ...(cursor ? { cursor } : {}),
      },
    );
    if (page.data.some((row) => row.id === childId && !row.ephemeral && attached(row, parentId)))
      return true;
    cursor = page.nextCursor ?? null;
    if (cursor && seen.has(cursor)) changed();
    if (cursor) seen.add(cursor);
  } while (cursor);
  return false;
}

async function verifyNativeSideChat(
  host: ChHostClient,
  item: Pick<WebSessionSideChat, "parentId" | "childId" | "archived">,
): Promise<void> {
  const { thread } = await host.request<{ thread: ChThread }>("thread/read", {
    threadId: item.childId,
    includeTurns: false,
  });
  const threadArchived = thread ? readArchivedState(thread) : undefined;
  if (
    !thread ||
    thread.id !== item.childId ||
    !attached(thread, item.parentId) ||
    thread.modelProvider === "codexhost" ||
    readRunningState(thread) ||
    (threadArchived !== undefined && threadArchived !== item.archived)
  )
    changed();
  if (
    threadArchived === undefined &&
    !(await isListedInPartition(host, item.parentId, item.childId, item.archived))
  )
    changed();
}

// The sidebar's display tree omits attachments. Even an archived source can have
// active and archived Side Chats, so do not rely on the visible viewer's cache.
async function listAttachments(
  host: ChHostClient,
  parentId: string,
  result: Map<string, WebSessionSideChat>,
  allowParentCheck: boolean,
) {
  let checkedParent = false;
  for (const archived of [false, true]) {
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      let page: { data: ChThread[]; nextCursor?: string | null };
      try {
        page = await host.request("thread/list", {
          attachedToThreadId: parentId,
          archived,
          limit: 50,
          sortKey: "recency_at",
          sortDirection: "desc",
          modelProviders: [],
          ...(cursor ? { cursor } : {}),
        });
      } catch (error) {
        // An unavailable aggregate list is not evidence of absence. For one ordinary
        // external source its owner can check the same mappings as thread/delete.
        if (
          !allowParentCheck ||
          checkedParent ||
          cursor ||
          !(error instanceof RpcError && error.code === "host/rejected")
        )
          throw error;
        const proof = await host.request<{ ready?: boolean }>(EXTERNAL_SIDE_CHAT_DELETE_METHOD, {
          threadId: parentId,
          mode: "checkParent",
        });
        if (proof?.ready !== true) throw error;
        return;
      }
      const candidates = page.data.filter(
        (row) => row.attachedToThreadId === parentId && !row.ephemeral,
      );
      if (candidates.length && !checkedParent) {
        const { thread } = await host.request<{ thread: ChThread }>("thread/read", {
          threadId: parentId,
          includeTurns: false,
        });
        if (
          !thread ||
          thread.id !== parentId ||
          classifyThreadVisibility(thread).visibility !== "ordinary"
        )
          changed();
        checkedParent = true;
      }
      const owners = candidates.length
        ? threadOwnershipListResultSchema.parse(
            await host.request("codexhost/thread/ownership/list", {
              threadIds: candidates.map((row) => row.id),
            }),
          ).threads
        : [];
      for (const row of candidates) {
        const owner = owners.find((entry) => entry.threadId === row.id);
        if (!owner || (owner.owner === "external") !== (row.modelProvider === "codexhost"))
          changed();
        if (
          !row.id ||
          row.id.startsWith("web-remote:") ||
          !attached(row, parentId) ||
          result.has(row.id)
        )
          changed();
        const { thread } = await host.request<{ thread: ChThread }>("thread/read", {
          threadId: row.id,
          includeTurns: false,
        });
        const threadArchived = thread ? readArchivedState(thread) : undefined;
        if (
          !thread ||
          thread.id !== row.id ||
          !attached(thread, parentId) ||
          thread.modelProvider !== row.modelProvider ||
          (threadArchived !== undefined && threadArchived !== archived)
        )
          changed();
        const running = readRunningState(thread);
        result.set(row.id, {
          parentId,
          childId: row.id,
          title: threadListTitle(thread),
          archived,
          external: owner.owner === "external",
          running,
        });
      }
      cursor = page.nextCursor ?? null;
      if (cursor && seen.has(cursor)) changed();
      if (cursor) seen.add(cursor);
    } while (cursor);
  }
}

export function registerSessionDeletion(
  rpc: RpcRegistry,
  host: ChHostClient,
  drafts: ReadonlyMap<string, { canonicalId?: string }>,
  deleteSession: (id: string) => Promise<void>,
  forgetDeleted: (id: string) => void,
  confirmedAbsent: (id: string) => Promise<boolean>,
) {
  // CDP can disconnect after committing a deletion and has no thread/deleted stream.
  // Retain only uncertain writes, and never replay them to discover the outcome.
  const uncertain = new Map<string, { parentId: string }>();
  async function reconcile(childId: string, attempt: { parentId: string }) {
    if ((await confirmedAbsent(childId)) && uncertain.get(childId) === attempt) {
      uncertain.delete(childId);
      forgetDeleted(childId);
    }
  }

  for (const method of ["workspace/deleteSession", "session/delete"] as const)
    rpc.register(method, async (args) => {
      const { sessionId } = requestOf<{ sessionId: string }>(args);
      await deleteSession(sessionId);
      return {};
    });

  rpc.register(WEB_DELETE_SESSION_SIDE_CHATS_METHOD, async (args) => {
    const parsed = webDeleteSessionSideChatsSchema.safeParse(requestOf(args));
    if (!parsed.success)
      throw new RpcError("session/invalid-request", "Invalid Session deletion request.");
    const { sessionIds, confirmed } = parsed.data;
    const parents = new Set<string>();
    for (const id of sessionIds) {
      if (id.startsWith("web-remote:"))
        throw new RpcError("session/unsupported-host", "Expected a local Session.");
      const draft = drafts.get(id);
      if (!draft || draft.canonicalId) parents.add(draft?.canonicalId ?? id);
    }
    const pending = new Map<string, WebSessionSideChat>();
    for (const parent of parents) {
      const allowParentCheck =
        !confirmed &&
        sessionIds.length === 1 &&
        ![...uncertain.values()].some((attempt) => attempt.parentId === parent);
      await listAttachments(host, parent, pending, allowParentCheck);
    }
    for (const [childId, attempt] of uncertain) {
      if (!parents.has(attempt.parentId)) continue;
      if (pending.has(childId)) uncertain.delete(childId);
      else await reconcile(childId, attempt);
    }
    if (!confirmed) return [...pending.values()];

    // Validate the entire selection before the first write. Never substitute new
    // attachments for ones the user saw, even if the count stayed the same.
    if (pending.size !== confirmed.length) changed();
    for (const item of confirmed) {
      const actual = pending.get(item.childId);
      if (
        !actual ||
        actual.running ||
        actual.parentId !== item.parentId ||
        actual.archived !== item.archived ||
        actual.external !== item.external
      )
        changed();
      pending.delete(item.childId);
    }
    // Check every external owner before deleting even the first native attachment.
    for (const item of confirmed) if (item.external) await deleteSideChat(host, item, "check");
    for (const item of confirmed) {
      const { childId, parentId } = item;
      if (!item.external) await verifyNativeSideChat(host, item);
      try {
        await deleteSideChat(host, item, "delete");
      } catch (error) {
        if (
          !host.realtime &&
          error instanceof RpcError &&
          (error.code === "host/disconnected" || error.code === "side-chat/unconfirmed")
        ) {
          const attempt = { parentId };
          uncertain.set(childId, attempt);
          await reconcile(childId, attempt);
        }
        throw error;
      }
      uncertain.delete(childId);
      forgetDeleted(childId);
    }
    return [];
  });
}
