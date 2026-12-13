import type { JsonObject, JsonRpcRequest } from "@codexhost/protocol-core";
import {
  clientThreadTreeReadParamsSchema,
  type ClientThreadTree,
  type ThreadTreeDelegation,
} from "@codexhost/shared-contracts";
import type { ExternalThreadRepository } from "./external-thread-repository.js";
import { rpcEnvelope, errorMessage } from "./desktop-rpc.js";
import { isSyntheticOrigin } from "./external-client-origin.js";
import { runInCachedPinRead } from "./external-thread-pins.js";

interface ThreadTreeRead extends ClientThreadTree {
  delegations: Record<string, ThreadTreeDelegation>;
}

function parseDelegationCreatedAtMs(value: string): number | undefined {
  const parsed = Date.parse(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

/** Sidebar parents are delegation parents, excluding pins and external client origins. */
export class ThreadTree {
  constructor(
    private readonly repository: Pick<
      ExternalThreadRepository,
      "listDelegations" | "listThreadHandoffs"
    >,
    private readonly pinnedThreadIds: () => Promise<readonly string[]>,
  ) {}

  async readWithDelegations(): Promise<ThreadTreeRead> {
    const delegations = (await this.repository.listDelegations()).filter(
      (entry) => !isSyntheticOrigin(entry.parentHostThreadId),
    );
    const pinned = new Set(
      delegations.length ? await runInCachedPinRead(() => this.pinnedThreadIds()) : [],
    );
    const parents: Array<[string, string]> = [];
    const metadata: Array<[string, ThreadTreeDelegation]> = [];
    for (const entry of delegations) {
      if (pinned.has(entry.childHostThreadId)) {
        continue;
      }
      parents.push([entry.childHostThreadId, entry.parentHostThreadId]);
      const createdAtMs = parseDelegationCreatedAtMs(entry.createdAt);
      if (createdAtMs !== undefined) {
        metadata.push([entry.childHostThreadId, { createdAtMs }]);
      }
    }
    return { parents: Object.fromEntries(parents), delegations: Object.fromEntries(metadata) };
  }

  async read(): Promise<ClientThreadTree> {
    const { parents } = await this.readWithDelegations();
    return { parents };
  }

  async handle(request: JsonRpcRequest): Promise<JsonObject> {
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
      const result = await this.read();
      if (parsed.data.includeHandoffs) {
        const entries = (await this.repository.listThreadHandoffs?.()) ?? [];
        result.handoffs = Object.fromEntries(
          entries.map(({ targetThreadId, handoff }) => [
            targetThreadId,
            { sourceThreadId: handoff.sourceThreadId, createdAtMs: handoff.createdAtMs },
          ]),
        );
      }
      return rpcEnvelope(request, {
        result: {
          parents: result.parents,
          ...(result.handoffs === undefined ? {} : { handoffs: result.handoffs }),
        },
      });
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
