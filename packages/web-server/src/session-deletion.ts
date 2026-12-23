import {
  threadOwnershipListResultSchema,
  webDeleteSessionSideChatsSchema,
  type WebSessionSideChat,
} from "@codexhost/shared-contracts";
import { WEB_DELETE_SESSION_SIDE_CHATS_METHOD } from "@codexhost/shared-contracts/constants";
import type { ChHostClient } from "./ch-host-client.ts";
import { threadListTitle } from "./ch-thread-title.ts";
import type { ChThread } from "./ch-thread-view.ts";
import { classifyThreadVisibility } from "./related-threads-relation.ts";
import { requestOf } from "./store.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";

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

// The sidebar's display tree omits attachments. Even an archived source can have
// active and archived Side Chats, so do not rely on the visible viewer's cache.
async function listAttachments(
  host: ChHostClient,
  parentId: string,
  result: Map<string, WebSessionSideChat>,
) {
  let checkedParent = false;
  for (const archived of [false, true]) {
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
        if (
          !thread ||
          thread.id !== row.id ||
          !attached(thread, parentId) ||
          thread.modelProvider !== row.modelProvider ||
          (typeof thread.archived === "boolean" && thread.archived !== archived)
        )
          changed();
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
) {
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
    for (const parent of parents) await listAttachments(host, parent, pending);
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
    for (const { childId } of confirmed) {
      await host.request("thread/delete", { threadId: childId });
      // Legacy connections don't receive thread/deleted. A later deletion may still fail.
      forgetDeleted(childId);
    }
    return [];
  });
}
