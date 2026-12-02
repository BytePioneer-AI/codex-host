import {
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_CHANGED_EVENT,
  GROUPS_CREATE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPDATE_METHOD,
  groupsAddMemberParamsSchema,
  groupsAddMemberResultSchema,
  groupsCreateParamsSchema,
  groupsCreateResultSchema,
  groupsDeleteParamsSchema,
  groupsDeleteResultSchema,
  groupsGetParamsSchema,
  groupsGetResultSchema,
  groupsListParamsSchema,
  groupsListResultSchema,
  groupsPostMessageParamsSchema,
  groupsPostMessageResultSchema,
  groupsReadMessagesParamsSchema,
  groupsReadMessagesResultSchema,
  groupsRemoveMemberParamsSchema,
  groupsRemoveMemberResultSchema,
  groupsUpdateMemberParamsSchema,
  groupsUpdateMemberResultSchema,
  groupsUpdateParamsSchema,
  groupsUpdateResultSchema,
} from "@codexhost/shared-contracts";
import type { z } from "zod";
import type { ChHostClient } from "./ch-host-client.ts";
import { RpcError, type EventHub, type RpcRegistry } from "./transport.ts";

type GroupHostClient = Pick<ChHostClient, "request"> & {
  readonly realtime?: Pick<NonNullable<ChHostClient["realtime"]>, "subscribe"> | undefined;
};

/** Multi-Harness Group Chat lives in the local shared Host; Web validates, forwards, and relays updates. */
export class WebGroups {
  private readonly unsubscribe: (() => void) | undefined;
  private closed = false;

  constructor(
    private readonly host: GroupHostClient,
    private readonly events: Pick<EventHub, "emit">,
  ) {
    this.unsubscribe = host.realtime?.subscribe((event) => {
      if (this.closed) return;
      if (event.type === "groups-changed") {
        this.emitChanged(event.roomId);
      } else if (event.type === "hello") {
        this.emitChanged();
      }
    });
  }

  private emitChanged(roomId?: string): void {
    if (roomId) this.events.emit(GROUPS_CHANGED_EVENT, { roomId });
    else this.events.emit(GROUPS_CHANGED_EVENT);
  }

  register(rpc: RpcRegistry): void {
    const proxy = <P extends z.ZodType, R extends z.ZodType>(
      method: string,
      params: P,
      result: R,
      changedRoomId?: (parsedParams: z.infer<P>, parsedResult: z.infer<R>) => string | undefined,
    ) => {
      rpc.register(method, async (args) => {
        const parsed = params.safeParse(args);
        if (!parsed.success) throw new RpcError("groups/invalid", "Invalid Group Chat request.");
        const value = result.parse(
          await this.host.request(method, parsed.data as Record<string, unknown>),
        );
        if (changedRoomId !== undefined) this.emitChanged(changedRoomId(parsed.data, value));
        return value;
      });
    };

    proxy(GROUPS_LIST_METHOD, groupsListParamsSchema, groupsListResultSchema);
    proxy(GROUPS_GET_METHOD, groupsGetParamsSchema, groupsGetResultSchema);
    proxy(
      GROUPS_CREATE_METHOD,
      groupsCreateParamsSchema,
      groupsCreateResultSchema,
      (_params, value) => value.room.roomId,
    );
    proxy(
      GROUPS_UPDATE_METHOD,
      groupsUpdateParamsSchema,
      groupsUpdateResultSchema,
      (_params, value) => value.room.roomId,
    );
    proxy(
      GROUPS_DELETE_METHOD,
      groupsDeleteParamsSchema,
      groupsDeleteResultSchema,
      (params) => params.roomId,
    );
    proxy(
      GROUPS_ADD_MEMBER_METHOD,
      groupsAddMemberParamsSchema,
      groupsAddMemberResultSchema,
      (_params, value) => value.room.roomId,
    );
    proxy(
      GROUPS_UPDATE_MEMBER_METHOD,
      groupsUpdateMemberParamsSchema,
      groupsUpdateMemberResultSchema,
      (_params, value) => value.room.roomId,
    );
    proxy(
      GROUPS_REMOVE_MEMBER_METHOD,
      groupsRemoveMemberParamsSchema,
      groupsRemoveMemberResultSchema,
      (_params, value) => value.room.roomId,
    );
    proxy(
      GROUPS_POST_MESSAGE_METHOD,
      groupsPostMessageParamsSchema,
      groupsPostMessageResultSchema,
      (_params, value) => value.room.roomId,
    );
    proxy(
      GROUPS_READ_MESSAGES_METHOD,
      groupsReadMessagesParamsSchema,
      groupsReadMessagesResultSchema,
    );
  }

  close(): void {
    this.closed = true;
    this.unsubscribe?.();
  }
}
