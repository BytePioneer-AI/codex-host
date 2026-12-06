import type { JsonObject, JsonRpcRequest } from "@codexhost/protocol-core";
import {
  clientThreadTreeReadParamsSchema,
  type ClientThreadTree,
  type ThreadTreeDelegation,
} from "@codexhost/shared-contracts";
import type { ExternalThreadRepository } from "./external-thread-repository.js";
import { rpcEnvelope, errorMessage } from "./desktop-rpc.js";
import { isSyntheticOrigin } from "./external-client-origin.js";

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
    private readonly repository: Pick<ExternalThreadRepository, "listDelegations">,
    private readonly pinnedThreadIds: () => Promise<readonly string[]>,
  ) {}

  async readWithDelegations(
    shared?: {
      parents: Readonly<Record<string, string>>;
      delegations?: Readonly<Record<string, ThreadTreeDelegation>> | undefined;
    } | null,
  ): Promise<ThreadTreeRead> {
    const delegations = await this.repository.listDelegations();
    const inherited = Object.entries(shared?.parents ?? {});
    const pinned = new Set(
      delegations.length || inherited.length ? await this.pinnedThreadIds() : [],
    );
    const parents: Array<[string, string]> = [];
    const metadata: Array<[string, ThreadTreeDelegation]> = [];
    const localChildren = new Set<string>(delegations.map((entry) => entry.childHostThreadId));
    for (const [child, parent] of inherited) {
      if (localChildren.has(child) || pinned.has(child) || isSyntheticOrigin(parent)) continue;
      parents.push([child, parent]);
      const detail =
        shared?.delegations && Object.hasOwn(shared.delegations, child)
          ? shared.delegations[child]
          : undefined;
      if (detail) metadata.push([child, detail]);
    }
    for (const entry of delegations) {
      if (pinned.has(entry.childHostThreadId) || isSyntheticOrigin(entry.parentHostThreadId)) {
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

  async read(extraParents?: Readonly<Record<string, string>>): Promise<ClientThreadTree> {
    const { parents } = await this.readWithDelegations(
      extraParents ? { parents: extraParents } : undefined,
    );
    return { parents };
  }

  async handle(
    request: JsonRpcRequest,
    sharedParents?: () => Promise<Readonly<Record<string, string>> | undefined>,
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
      return rpcEnvelope(request, { result: await this.read(await sharedParents?.()) });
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
