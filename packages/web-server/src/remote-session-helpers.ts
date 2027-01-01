/** Pure identity, schema, and row-normalization helpers extracted from `remote-sessions.ts`. */
import { z } from "zod";
import {
  remotePeerColorSchema,
  threadRoleSnapshotSchema,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";
import type { ChThread, ChThreadWire } from "./ch-thread-types.ts";
import { relatedThreadRequestOf } from "./related-threads-request.ts";
import { remoteThreadRowSchema as rowSchema } from "./remote-session-history.ts";
import { RpcError } from "./transport.ts";

export const REMOTE_SESSION_PREFIX = "web-remote:";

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

export interface RemoteUsageRequestState<TView = unknown> {
  view: TView;
  updatedAt: number;
  lastTurnId: string | undefined;
  retryAt: number;
  pending: boolean;
  dirty?: boolean;
}

export function shouldFetchRemoteUsage(
  entry: {
    readonly identity: { readonly hostId: string };
    readonly usageRequest?: RemoteUsageRequestState;
  },
  view: unknown,
  updatedAt: number,
  lastTurnId: string | undefined,
  force: boolean,
  now = Date.now(),
): "fetch" | "defer" | "skip" {
  if (entry.identity.hostId.startsWith("remote-wsl:")) return "skip";
  const previous = entry.usageRequest;
  if (!previous || previous.view !== view) return "fetch";
  if (previous.pending) return force ? "defer" : "skip";
  if (
    !force &&
    previous.updatedAt === updatedAt &&
    previous.lastTurnId === lastTurnId &&
    now < previous.retryAt
  ) {
    return "skip";
  }
  return "fetch";
}

export function peerThreadRow(
  row: ChThreadWire,
  previous?: {
    readonly row: ChThread;
    readonly peerRoleRevision?: number;
    readonly peerDetailRevision?: number;
    readonly roleCleared?: boolean;
  },
  catalogRevision = Infinity,
): ChThread {
  const { roleSnapshot, ...thread } = row;
  const explicitClear = roleSnapshot === null;
  const parsed = threadRoleSnapshotSchema.safeParse(roleSnapshot);
  const confirmedRole = previous?.row.roleSnapshot;
  const priorNewer = previous !== undefined && (previous.peerRoleRevision ?? 0) > catalogRevision;
  const role = priorNewer
    ? previous.roleCleared
      ? undefined
      : (confirmedRole ?? (parsed.success ? parsed.data : undefined))
    : parsed.success
      ? parsed.data
      : explicitClear || previous?.roleCleared
        ? undefined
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

export function applyPeerInspectedRole<
  TEntry extends {
    row: ChThread;
    roleCleared?: boolean;
    peerRoleRevision?: number;
    peerInspectRevision?: number;
  },
>(
  entry: TEntry,
  roleSnapshot: ThreadRoleSnapshot | null | undefined,
  nextDetailRevision: () => number,
  guard?: {
    readonly startInspectRevision: number;
    readonly startRoleRevision: number;
    readonly view?: {
      readonly thread: ChThread;
      readonly log: { setProjection(key: string, value: unknown): void };
    };
  },
): void {
  if (
    guard &&
    ((entry.peerInspectRevision ?? 0) !== guard.startInspectRevision ||
      (entry.peerRoleRevision ?? 0) > guard.startRoleRevision)
  ) {
    return;
  }
  if (roleSnapshot && entry.row.roleSnapshot?.slug !== roleSnapshot.slug) {
    entry.row.roleSnapshot = roleSnapshot;
    delete entry.roleCleared;
    entry.peerRoleRevision = nextDetailRevision();
    if (guard?.view) {
      guard.view.thread.roleSnapshot = roleSnapshot;
      guard.view.log.setProjection("roleSnapshot", roleSnapshot);
    }
  } else if (roleSnapshot === null && entry.row.roleSnapshot) {
    delete entry.row.roleSnapshot;
    entry.roleCleared = true;
    entry.peerRoleRevision = nextDetailRevision();
    if (guard?.view) {
      delete guard.view.thread.roleSnapshot;
      guard.view.log.setProjection("roleSnapshot", null);
    }
  }
}

export function remoteRoleProjection(
  role: ThreadRoleSnapshot | undefined,
  roleCleared: boolean | undefined,
): { readonly roleSnapshot?: ThreadRoleSnapshot | null } {
  return role ? { roleSnapshot: role } : roleCleared ? { roleSnapshot: null } : {};
}

export function applyPeerSnapshotRow<
  TEntry extends {
    row: ChThread;
    roleCleared?: boolean;
    peerRoleRevision?: number;
    peerDetailRevision?: number;
  },
>(
  entry: TEntry,
  snapshotRow: ChThreadWire,
  detailRevision: number,
  readStartRevision = Infinity,
  view?: {
    readonly thread: ChThread;
    readonly log: { setProjection(key: string, value: unknown): void };
  },
): void {
  const priorRoleNewer = (entry.peerRoleRevision ?? 0) > readStartRevision;
  const explicitClear = snapshotRow.roleSnapshot === null;
  const hadRole = entry.row.roleSnapshot !== undefined;
  entry.row = peerThreadRow(snapshotRow, entry, readStartRevision);
  entry.peerDetailRevision = detailRevision;
  if (priorRoleNewer) {
    if (view) {
      if (entry.row.roleSnapshot) view.thread.roleSnapshot = entry.row.roleSnapshot;
      else delete view.thread.roleSnapshot;
      view.log.setProjection("roleSnapshot", entry.row.roleSnapshot ?? null);
    }
    return;
  }
  if (entry.row.roleSnapshot) {
    delete entry.roleCleared;
    entry.peerRoleRevision = detailRevision;
  } else if (explicitClear) {
    entry.roleCleared = true;
    if (hadRole) entry.peerRoleRevision = detailRevision;
  }
}

export const REMOTE_READ_PROJECTION_KEYS: ReadonlySet<string> = new Set([
  "threadReference",
  "threadTreeParent",
  "threadTreeDescendantCount",
  "title",
  "nativeConnection",
  "nativeDiscovery",
  "attachmentInput",
  "imageLimits",
  "remoteHost",
  "harnessIdentity",
  "roleSnapshot",
  "remoteHistoryError",
]);

export function applyRemoteThreadRoleSnapshot<
  TEntry extends {
    row: ChThread;
    roleCleared?: boolean;
    peerRoleRevision?: number;
    peerInspectRevision?: number;
  },
  TSummary,
>(
  sessionId: string,
  snapshot: ThreadRoleSnapshot | null,
  deps: {
    readonly entries: ReadonlyMap<string, TEntry>;
    readonly nextDetailRevision: () => number;
    readonly summary: (id: string, entry: TEntry) => TSummary;
    readonly syncProjections: (id: string, entry: TEntry, nextSummary: TSummary) => void;
    readonly emitAdded: (summary: TSummary) => void;
  },
): void {
  const entry = deps.entries.get(sessionId);
  if (!entry) return;
  if (snapshot) {
    entry.row = { ...entry.row, roleSnapshot: snapshot };
    delete entry.roleCleared;
  } else {
    const { roleSnapshot: _removed, ...rest } = entry.row;
    entry.row = rest;
    entry.roleCleared = true;
  }
  entry.peerRoleRevision = deps.nextDetailRevision();
  entry.peerInspectRevision = (entry.peerInspectRevision ?? 0) + 1;
  const nextSummary = deps.summary(sessionId, entry);
  deps.syncProjections(sessionId, entry, nextSummary);
  deps.emitAdded(nextSummary);
}
