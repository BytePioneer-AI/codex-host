import {
  ROLES_CATALOG_METHOD,
  ROLES_CHANGED_EVENT,
  ROLES_DELETE_METHOD,
  ROLES_GET_METHOD,
  ROLES_LIKE_METHOD,
  ROLES_LIST_METHOD,
  ROLES_SAVE_METHOD,
  ROLES_SET_THREAD_METHOD,
  rolesCatalogParamsSchema,
  rolesCatalogResultSchema,
  rolesDeleteParamsSchema,
  rolesDeleteResultSchema,
  rolesGetParamsSchema,
  rolesGetResultSchema,
  rolesLikeParamsSchema,
  rolesLikeResultSchema,
  rolesListParamsSchema,
  rolesListResultSchema,
  rolesSaveParamsSchema,
  rolesSaveResultSchema,
  rolesSetThreadParamsSchema,
  rolesSetThreadResultSchema,
  type ThreadRoleSnapshot,
} from "@codexhost/shared-contracts";
import type { z } from "zod";
import type { ChHostClient } from "./ch-host-client.ts";
import { remoteSessionIdentity } from "./remote-session-helpers.ts";
import { RpcError, type EventHub, type RpcRegistry } from "./transport.ts";

export { ROLES_CHANGED_EVENT };

export type RoleHostClient = Pick<ChHostClient, "request"> & {
  readonly realtime?: Pick<NonNullable<ChHostClient["realtime"]>, "subscribe"> | undefined;
};

export interface RemoteRolePeer {
  readonly hostId: string;
  readonly online: boolean;
  readonly host: Pick<ChHostClient, "request">;
}

export interface RemoteRolePeerSource {
  peer(hostId: string): RemoteRolePeer | undefined;
  subscribe?(listener: (event: { hostId: string }) => void): () => void;
}

function isUnsupportedRolesMethodError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const record = error as { code?: unknown; details?: unknown };
    const code = record.code;
    if (
      code === -32601 ||
      code === "rpc/method-not-found" ||
      code === "gateway/not-found" ||
      code === "host/method-unavailable"
    ) {
      return true;
    }
    if (typeof record.details === "object" && record.details !== null) {
      const details = record.details as { hostCode?: unknown; code?: unknown };
      if (
        details.hostCode === -32601 ||
        details.hostCode === "gateway/not-found" ||
        details.code === "gateway/not-found" ||
        details.code === "rpc/method-not-found"
      ) {
        return true;
      }
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return /unknown .*method|method is not available|method not found|no handler for/iu.test(message);
}

/** Agent Roles live in the local shared Host; Web validates, forwards, and relays change events. */
export class WebRoles {
  private readonly unsubscribe: (() => void) | undefined;
  private readonly unsubscribeRemote: (() => void) | undefined;
  private realtimeSeq = 0;
  private closed = false;

  constructor(
    private readonly host: RoleHostClient,
    private readonly events: Pick<EventHub, "emit">,
    private readonly remotePeers?: RemoteRolePeerSource,
    private readonly onLocalRolesChanged?: () => void,
    private readonly threadRoles?: {
      readonly resolveLocalSessionId?: (sessionId: string) => string;
      readonly onThreadRoleUpdated?: (
        sessionId: string,
        roleSnapshot: ThreadRoleSnapshot | null,
      ) => Promise<void> | void;
    },
  ) {
    this.unsubscribe = host.realtime?.subscribe((event) => {
      if (this.closed) return;
      if (event.type === "roles-changed" || event.type === "hello") {
        this.realtimeSeq += 1;
        this.events.emit(ROLES_CHANGED_EVENT);
        if (event.type === "roles-changed") {
          this.onLocalRolesChanged?.();
        }
      }
    });
    this.unsubscribeRemote = remotePeers?.subscribe?.((event) => {
      if (this.closed) return;
      this.events.emit(ROLES_CHANGED_EVENT, { hostId: event.hostId });
    });
  }

  register(rpc: RpcRegistry): void {
    const proxy = <P extends z.ZodType, R extends z.ZodType>(
      method: string,
      params: P,
      result: R,
      changes = false,
    ) => {
      rpc.register(method, async (args) => {
        const parsed = params.safeParse(args);
        if (!parsed.success) throw new RpcError("roles/invalid", "Invalid Role request.");
        const watermark = this.realtimeSeq;
        const value = result.parse(
          await this.host.request(method, parsed.data as Record<string, unknown>),
        );
        if (changes && (this.unsubscribe === undefined || this.realtimeSeq === watermark)) {
          this.events.emit(ROLES_CHANGED_EVENT);
        }
        if (changes) {
          this.onLocalRolesChanged?.();
        }
        return value;
      });
    };
    rpc.register(ROLES_LIST_METHOD, async (args) => {
      const rawHostId = args.hostId;
      if (rawHostId !== undefined) {
        if (typeof rawHostId !== "string" || rawHostId.trim().length === 0) {
          throw new RpcError("roles/invalid", "Invalid Role request.");
        }
        const { hostId: _omitted, ...rest } = args;
        const parsed = rolesListParamsSchema.safeParse(rest);
        if (!parsed.success) throw new RpcError("roles/invalid", "Invalid Role request.");
        if (rawHostId === "local") {
          return rolesListResultSchema.parse(
            await this.host.request(ROLES_LIST_METHOD, parsed.data as Record<string, unknown>),
          );
        }
        const peer = this.remotePeers?.peer(rawHostId);
        if (!peer || !peer.online) {
          throw new RpcError("remote/offline", "Remote peer is offline.");
        }
        try {
          return rolesListResultSchema.parse(
            await peer.host.request(ROLES_LIST_METHOD, parsed.data as Record<string, unknown>),
          );
        } catch (error) {
          if (isUnsupportedRolesMethodError(error)) {
            return { roles: [] };
          }
          throw error;
        }
      }
      const parsed = rolesListParamsSchema.safeParse(args);
      if (!parsed.success) throw new RpcError("roles/invalid", "Invalid Role request.");
      return rolesListResultSchema.parse(
        await this.host.request(ROLES_LIST_METHOD, parsed.data as Record<string, unknown>),
      );
    });
    rpc.register(ROLES_GET_METHOD, async (args) => {
      const rawHostId = args.hostId;
      if (rawHostId !== undefined) {
        if (typeof rawHostId !== "string" || rawHostId.trim().length === 0) {
          throw new RpcError("roles/invalid", "Invalid Role request.");
        }
        const { hostId: _omitted, ...rest } = args;
        const parsed = rolesGetParamsSchema.safeParse(rest);
        if (!parsed.success) throw new RpcError("roles/invalid", "Invalid Role request.");
        if (rawHostId === "local") {
          return rolesGetResultSchema.parse(
            await this.host.request(ROLES_GET_METHOD, parsed.data as Record<string, unknown>),
          );
        }
        const peer = this.remotePeers?.peer(rawHostId);
        if (!peer || !peer.online) {
          throw new RpcError("remote/offline", "Remote peer is offline.");
        }
        return rolesGetResultSchema.parse(
          await peer.host.request(ROLES_GET_METHOD, parsed.data as Record<string, unknown>),
        );
      }
      const parsed = rolesGetParamsSchema.safeParse(args);
      if (!parsed.success) throw new RpcError("roles/invalid", "Invalid Role request.");
      return rolesGetResultSchema.parse(
        await this.host.request(ROLES_GET_METHOD, parsed.data as Record<string, unknown>),
      );
    });
    proxy(ROLES_SAVE_METHOD, rolesSaveParamsSchema, rolesSaveResultSchema, true);
    proxy(ROLES_DELETE_METHOD, rolesDeleteParamsSchema, rolesDeleteResultSchema, true);
    proxy(ROLES_CATALOG_METHOD, rolesCatalogParamsSchema, rolesCatalogResultSchema);
    proxy(ROLES_LIKE_METHOD, rolesLikeParamsSchema, rolesLikeResultSchema);
    rpc.register(ROLES_SET_THREAD_METHOD, async (args) => {
      const rawTarget =
        typeof args.sessionId === "string"
          ? args.sessionId
          : typeof args.threadId === "string"
            ? args.threadId
            : "";
      if (!rawTarget.trim()) {
        throw new RpcError("roles/invalid", "Invalid Role request.");
      }
      const remote = remoteSessionIdentity(rawTarget);
      if (remote) {
        const parsed = rolesSetThreadParamsSchema.safeParse({
          threadId: remote.threadId,
          roleSlug: args.roleSlug,
        });
        if (!parsed.success) throw new RpcError("roles/invalid", "Invalid Role request.");
        const peer = this.remotePeers?.peer(remote.hostId);
        if (!peer || !peer.online) {
          throw new RpcError("remote/offline", "Remote peer is offline.");
        }
        try {
          const updated = rolesSetThreadResultSchema.parse(
            await peer.host.request(
              ROLES_SET_THREAD_METHOD,
              parsed.data as Record<string, unknown>,
            ),
          );
          await this.threadRoles?.onThreadRoleUpdated?.(rawTarget, updated.roleSnapshot);
          return updated;
        } catch (error) {
          if (isUnsupportedRolesMethodError(error)) {
            throw new RpcError(
              "roles/unsupported",
              "The remote peer does not support switching Roles in place yet.",
            );
          }
          throw error;
        }
      }
      const resolvedId = this.threadRoles?.resolveLocalSessionId?.(rawTarget) ?? rawTarget;
      if (resolvedId.startsWith("draft-")) {
        throw new RpcError("roles/invalid", "Draft Sessions select Roles before their first turn.");
      }
      const parsed = rolesSetThreadParamsSchema.safeParse({
        threadId: resolvedId,
        roleSlug: args.roleSlug,
      });
      if (!parsed.success) throw new RpcError("roles/invalid", "Invalid Role request.");
      const updated = rolesSetThreadResultSchema.parse(
        await this.host.request(ROLES_SET_THREAD_METHOD, parsed.data as Record<string, unknown>),
      );
      await this.threadRoles?.onThreadRoleUpdated?.(resolvedId, updated.roleSnapshot);
      return updated;
    });
  }

  close(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribeRemote?.();
  }
}
