/** Custom Thread section mutation and draft-section RPC registration. */
import {
  CLIENT_THREAD_SECTION_MUTATIONS,
  clientThreadSectionMutationResultSchema,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { requestOf } from "./store.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";
import type { Workspaces } from "./workspaces.ts";

interface DraftSectionTarget {
  readonly creating?: Promise<string>;
  readonly started?: unknown;
  readonly canonicalId?: string;
  sectionId?: string;
}

/** Register section CRUD and draft section assignment RPC handlers. */
export function registerThreadSectionRpc(
  rpc: RpcRegistry,
  deps: {
    readonly host: ChHostClient;
    readonly workspaces: Workspaces;
    readonly drafts: ReadonlyMap<string, DraftSectionTarget>;
    readonly refreshAfterCurrent: () => Promise<unknown>;
  },
): void {
  for (const [method, mutation] of [
    ["workspace/createThreadSection", CLIENT_THREAD_SECTION_MUTATIONS.create],
    ["workspace/updateThreadSection", CLIENT_THREAD_SECTION_MUTATIONS.update],
    ["workspace/deleteThreadSection", CLIENT_THREAD_SECTION_MUTATIONS.delete],
  ] as const) {
    rpc.register(method, async (args) => {
      const params = mutation.params.safeParse(requestOf(args));
      if (!params.success)
        throw new RpcError("workspace/section-invalid", "Invalid Thread section request.");
      const value = await deps.host
        .request(mutation.method, params.data)
        .catch((error: unknown) => {
          if (error instanceof RpcError) {
            const { code, details } = error;
            const hostCode = "hostCode" in details ? details.hostCode : undefined;
            // Only the shared channel can prove a disconnect happened before the write was sent.
            if (
              (code === "host/disconnected" &&
                !("requestNotSent" in details && details.requestNotSent === true)) ||
              code === "host/resync" ||
              code === "remote/offline" ||
              (code === "host/rejected" && (hostCode === -32093 || hostCode === -32094))
            )
              return { status: "unknown" };
          }
          throw error;
        });
      const result = clientThreadSectionMutationResultSchema.safeParse(value);
      if (
        method === "workspace/deleteThreadSection" &&
        result.success &&
        result.data.status === "confirmed"
      ) {
        deps.workspaces.pruneDeletedSection(result.data.sectionId);
      }
      // An invalid response also cannot confirm or reject an already-submitted write.
      await deps.refreshAfterCurrent().catch(() => undefined);
      return result.success ? result.data : { status: "unknown" };
    });
  }
  rpc.register("workspace/setDraftSection", (args) => {
    const input = requestOf<{ sessionId?: unknown; sectionId?: unknown }>(args);
    const { sessionId, sectionId } = input;
    if (
      typeof sessionId !== "string" ||
      !sessionId ||
      (sectionId !== null && (typeof sectionId !== "string" || !sectionId))
    )
      throw new RpcError("workspace/section-invalid", "Invalid draft section.");
    const draft = deps.drafts.get(sessionId);
    if (!draft || draft.creating || draft.started || draft.canonicalId)
      throw new RpcError(
        "workspace/section-unavailable",
        "This conversation has already started or is no longer a draft.",
      );
    if (sectionId !== null && !deps.workspaces.hasThreadSection(sectionId))
      throw new RpcError("workspace/section-unavailable", "This section is unavailable.");
    if (sectionId === null) delete draft.sectionId;
    else draft.sectionId = sectionId;
    return { sectionId };
  });
}
