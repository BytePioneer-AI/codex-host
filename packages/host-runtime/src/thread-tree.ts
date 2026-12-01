import type { JsonObject, JsonRpcRequest } from "@codexhost/protocol-core";
import {
  clientThreadTreeReadParamsSchema,
  type ClientThreadTree,
} from "@codexhost/shared-contracts";
import type { ExternalThreadRepository } from "./external-thread-repository.js";
import { rpcEnvelope, errorMessage } from "./desktop-rpc.js";
import { isSyntheticOrigin } from "./external-client-origin.js";

/** Sidebar parents are delegation parents, excluding pins and external client origins. */
export class ThreadTree {
  constructor(
    private readonly repository: ExternalThreadRepository,
    private readonly pinnedThreadIds: () => Promise<readonly string[]>,
  ) {}

  async read(extraParents?: Readonly<Record<string, string>>): Promise<ClientThreadTree> {
    const delegations = await this.repository.listDelegations();
    const entries: Array<[string, string]> = delegations.map((entry) => [
      entry.childHostThreadId,
      entry.parentHostThreadId,
    ]);
    if (extraParents) {
      const localChildren = new Set(entries.map(([child]) => child));
      for (const [child, parent] of Object.entries(extraParents)) {
        if (!localChildren.has(child)) entries.push([child, parent]);
      }
    }
    const pinned = new Set(entries.length ? await this.pinnedThreadIds() : []);
    return {
      parents: Object.fromEntries(
        entries.filter(([child, parent]) => !pinned.has(child) && !isSyntheticOrigin(parent)),
      ),
    };
  }

  async handle(
    request: JsonRpcRequest,
    extraParents?:
      | Readonly<Record<string, string>>
      | (() => Promise<Readonly<Record<string, string>> | undefined>),
  ): Promise<JsonObject> {
    const parsed = clientThreadTreeReadParamsSchema.safeParse(request.params ?? {});
    if (!parsed.success)
      return rpcEnvelope(request, {
        error: {
          code: -32602,
          message: "Invalid Thread tree parameters.",
          data: { code: "INVALID_ARGUMENT" },
        },
      });
    try {
      const mergedExtra = typeof extraParents === "function" ? await extraParents() : extraParents;
      return rpcEnvelope(request, { result: await this.read(mergedExtra) });
    } catch (error) {
      return rpcEnvelope(request, {
        error: {
          code: -32603,
          message: errorMessage(error),
          data: { code: "INTERNAL_ERROR" },
        },
      });
    }
  }
}
