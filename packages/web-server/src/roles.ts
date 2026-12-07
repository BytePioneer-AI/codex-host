import {
  ROLES_CATALOG_METHOD,
  ROLES_CHANGED_EVENT,
  ROLES_DELETE_METHOD,
  ROLES_GET_METHOD,
  ROLES_LIKE_METHOD,
  ROLES_LIST_METHOD,
  ROLES_SAVE_METHOD,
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
} from "@codexhost/shared-contracts";
import type { z } from "zod";
import type { ChHostClient } from "./ch-host-client.ts";
import { RpcError, type EventHub, type RpcRegistry } from "./transport.ts";

export { ROLES_CHANGED_EVENT };

export type RoleHostClient = Pick<ChHostClient, "request"> & {
  readonly realtime?: Pick<NonNullable<ChHostClient["realtime"]>, "subscribe"> | undefined;
};

/** Agent Roles live in the local shared Host; Web validates, forwards, and relays change events. */
export class WebRoles {
  private readonly unsubscribe: (() => void) | undefined;
  private realtimeSeq = 0;
  private closed = false;

  constructor(
    private readonly host: RoleHostClient,
    private readonly events: Pick<EventHub, "emit">,
  ) {
    this.unsubscribe = host.realtime?.subscribe((event) => {
      if (this.closed) return;
      if (event.type === "roles-changed" || event.type === "hello") {
        this.realtimeSeq += 1;
        this.events.emit(ROLES_CHANGED_EVENT);
      }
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
        return value;
      });
    };
    proxy(ROLES_LIST_METHOD, rolesListParamsSchema, rolesListResultSchema);
    proxy(ROLES_GET_METHOD, rolesGetParamsSchema, rolesGetResultSchema);
    proxy(ROLES_SAVE_METHOD, rolesSaveParamsSchema, rolesSaveResultSchema, true);
    proxy(ROLES_DELETE_METHOD, rolesDeleteParamsSchema, rolesDeleteResultSchema, true);
    proxy(ROLES_CATALOG_METHOD, rolesCatalogParamsSchema, rolesCatalogResultSchema);
    proxy(ROLES_LIKE_METHOD, rolesLikeParamsSchema, rolesLikeResultSchema);
  }

  close(): void {
    this.closed = true;
    this.unsubscribe?.();
  }
}
