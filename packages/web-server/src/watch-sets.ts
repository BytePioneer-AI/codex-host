import {
  WATCH_SETS_CHANGED_EVENT,
  WATCH_SETS_HOST_LIST_METHOD,
  WATCH_SETS_LIST_METHOD,
  watchSetsHostListResultSchema,
  watchSetsListRequestSchema,
  watchSetsListResponseSchema,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { isRecord } from "./collab-tool-normalize.ts";
import type { RelatedThreadsService } from "./related-threads.ts";
import { requestOf } from "./store.ts";
import { RpcError, type EventHub, type RpcRegistry } from "./transport.ts";

export function registerWatchSets(
  rpc: RpcRegistry,
  host: ChHostClient,
  parents: RelatedThreadsService,
  events: Pick<EventHub, "emit">,
) {
  rpc.register(WATCH_SETS_LIST_METHOD, async (args) => {
    const parsed = watchSetsListRequestSchema.safeParse(
      isRecord(args) ? requestOf(args) : undefined,
    );
    if (!parsed.success)
      throw new RpcError("watch-sets/invalid-request", "Invalid watchSets/list request.");
    const { hostId } = parsed.data;
    const threadId = await parents.resolveVisibleLocalParent(hostId, parsed.data.threadId);
    const result = watchSetsHostListResultSchema.safeParse(
      await host.request(WATCH_SETS_HOST_LIST_METHOD, { threadId }),
    );
    if (!result.success || result.data.threadId !== threadId)
      throw new RpcError("watch-sets/invalid-response", "Host returned an invalid watch set list.");
    return watchSetsListResponseSchema.parse({ hostId, ...result.data });
  });

  let online = true;
  return host.realtime?.subscribe((event) => {
    if (event.type === "connection") online = event.online;
    else if (event.type === "hello") {
      online = true;
      events.emit(WATCH_SETS_CHANGED_EVENT, {});
    } else if (online && event.type === "watch-sets-changed") {
      events.emit(WATCH_SETS_CHANGED_EVENT, { threadId: event.threadId });
    }
  });
}
