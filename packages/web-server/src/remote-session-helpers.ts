/** Pure identity, schema, and row-normalization helpers extracted from `remote-sessions.ts`. */
import { z } from "zod";
import { remotePeerColorSchema, threadRoleSnapshotSchema } from "@codexhost/shared-contracts";
import type { ChThread } from "./ch-thread-view.ts";
import { relatedThreadRequestOf } from "./related-threads-request.ts";
import { remoteThreadRowSchema as rowSchema } from "./remote-session-history.ts";
import { RpcError } from "./transport.ts";

export const REMOTE_SESSION_PREFIX = "web-remote:";

/** The Host reports an `expectedRevision` mismatch for Harness preferences with this JSON-RPC code. */
export const PREFERENCE_REVISION_CONFLICT_CODE = -32091;
/** A Peer preference write is retried once past the edit that invalidated the read revision. */
export const PEER_PREFERENCE_WRITE_ATTEMPTS = 2;

export function assertLocalRelatedRoute(args: Record<string, unknown>): void {
  const { hostId, parentId, childId } = relatedThreadRequestOf(args);
  if (
    (typeof hostId === "string" && hostId !== "local") ||
    (typeof parentId === "string" && parentId.startsWith(REMOTE_SESSION_PREFIX)) ||
    (typeof childId === "string" && childId.startsWith(REMOTE_SESSION_PREFIX))
  ) {
    throw new RpcError(
      "related-thread/unsupported-host",
      "Related thread viewing is currently supported only on the local execution Host.",
    );
  }
}

export const hostsSchema = z.array(
  z.object({
    hostId: z.string().min(1),
    online: z.boolean(),
    epoch: z.string().min(1).optional(),
    displayName: z.string().optional(),
    color: remotePeerColorSchema.optional(),
    state: z.string().optional(),
    projects: z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          path: z.string(),
          threadIds: z.array(z.string()),
        }),
      )
      .optional(),
  }),
);

export const pageSchema = z.object({
  data: z.array(rowSchema),
  nextCursor: z.string().nullable(),
  loaded: z.array(z.string()).optional(),
  epoch: z.string().optional(),
});

export function remoteSessionId(hostId: string, threadId: string): string {
  return (
    REMOTE_SESSION_PREFIX + Buffer.from(JSON.stringify([hostId, threadId])).toString("base64url")
  );
}

export function remoteSessionIdentity(
  id: string,
): { hostId: string; threadId: string } | undefined {
  if (!id.startsWith(REMOTE_SESSION_PREFIX)) return;
  try {
    const value: unknown = JSON.parse(
      Buffer.from(id.slice(REMOTE_SESSION_PREFIX.length), "base64url").toString(),
    );
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      value.every((item) => typeof item === "string" && item) &&
      value[0] !== "local" &&
      value[0] !== "durable" &&
      remoteSessionId(value[0], value[1]) === id
    )
      return { hostId: value[0], threadId: value[1] };
  } catch {
    /* Reserved malformed identities never fall through to the local owner. */
  }
  throw new RpcError("remote/identity-invalid", "Invalid remote Thread identity");
}

export const PROXY_NOT_FOUND_HEADERS = {
  "Content-Type": "text/plain; charset=utf-8",
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "sandbox; default-src 'none'",
} as const;

export function hasContentPartType(content: unknown, type: string): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      (part) =>
        typeof part === "object" && part !== null && (part as { type?: unknown }).type === type,
    )
  );
}

export function hasNonTextContentPart(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      (part) =>
        typeof part !== "object" || part === null || (part as { type?: unknown }).type !== "text",
    )
  );
}

/** A Peer rejected the write because another edit advanced the revision read for it. */
export function isPreferenceRevisionConflict(error: unknown): boolean {
  return (
    error instanceof RpcError &&
    (error.details as { hostCode?: unknown }).hostCode === PREFERENCE_REVISION_CONFLICT_CODE
  );
}

export function peerThreadRow(
  row: ChThread,
  previous?: {
    readonly row: ChThread;
    readonly peerRoleRevision?: number;
    readonly peerDetailRevision?: number;
  },
  catalogRevision = Infinity,
): ChThread {
  const { roleSnapshot, ...thread } = row;
  const parsed = threadRoleSnapshotSchema.safeParse(roleSnapshot);
  const confirmedRole = previous?.row.roleSnapshot;
  const role =
    previous && (previous.peerRoleRevision ?? 0) > catalogRevision
      ? (confirmedRole ?? (parsed.success ? parsed.data : undefined))
      : parsed.success
        ? parsed.data
        : confirmedRole;
  return {
    ...thread,
    turns: [],
    status:
      previous && (previous.peerDetailRevision ?? 0) > catalogRevision
        ? previous.row.status
        : thread.status,
    ...(role === undefined ? {} : { roleSnapshot: role }),
  };
}
