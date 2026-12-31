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

/** Sidebar parents combine delegation lineage and manual placements, excluding pins and synthetic origins. */
export class ThreadTree {
  constructor(
    private readonly repository: Pick<
      ExternalThreadRepository,
      "listDelegations" | "listThreadHandoffs" | "listThreadTreePlacements"
    >,
    private readonly pinnedThreadIds: () => Promise<readonly string[]>,
  ) {}

  async readWithDelegations(): Promise<ThreadTreeRead> {
    const [rawDelegations, rawPlacements] = await Promise.all([
      this.repository.listDelegations(),
      this.repository.listThreadTreePlacements?.() ?? Promise.resolve([]),
    ]);
    const delegations = rawDelegations.filter(
      (entry) => !isSyntheticOrigin(entry.parentHostThreadId),
    );
    const placements = rawPlacements.filter(
      (entry) =>
        !isSyntheticOrigin(entry.hostThreadId) &&
        !isSyntheticOrigin(entry.parentThreadId) &&
        entry.hostThreadId !== entry.parentThreadId,
    );
    const pinned = new Set(
      delegations.length > 0 || placements.length > 0
        ? await runInCachedPinRead(() => this.pinnedThreadIds())
        : [],
    );
    const parentMap = new Map<string, string>();
    const metadataMap = new Map<string, ThreadTreeDelegation>();
    for (const entry of delegations) {
      if (pinned.has(entry.childHostThreadId)) {
        continue;
      }
      parentMap.set(entry.childHostThreadId, entry.parentHostThreadId);
      const createdAtMs = parseDelegationCreatedAtMs(entry.createdAt);
      if (createdAtMs !== undefined) {
        metadataMap.set(entry.childHostThreadId, { createdAtMs });
      }
    }
    for (const placement of placements) {
      if (pinned.has(placement.hostThreadId)) {
        continue;
      }
      parentMap.set(placement.hostThreadId, placement.parentThreadId);
    }
    // Defensively drop any cycle so clients never receive a cyclic parent map.
    const visited = new Set<string>();
    for (const id of [...parentMap.keys()]) {
      const path: string[] = [];
      const indexes = new Map<string, number>();
      let cursor: string | undefined = id;
      while (cursor !== undefined && !visited.has(cursor)) {
        const cycle = indexes.get(cursor);
        if (cycle !== undefined) {
          for (const member of path.slice(cycle)) parentMap.delete(member);
          break;
        }
        indexes.set(cursor, path.length);
        path.push(cursor);
        cursor = parentMap.get(cursor);
      }
      for (const member of path) visited.add(member);
    }
    const metadata: Array<[string, ThreadTreeDelegation]> = [];
    for (const [childId, info] of metadataMap) {
      if (parentMap.has(childId)) metadata.push([childId, info]);
    }
    return {
      parents: Object.fromEntries(parentMap),
      delegations: Object.fromEntries(metadata),
    };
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
