import {
  THREAD_HANDOFF_CHAIN_MAX_THREADS,
  THREAD_HANDOFF_CHAIN_METHOD,
  THREAD_HANDOFF_RETURN_METHOD,
  THREAD_HANDOFF_RETURN_PREVIEW_METHOD,
  WEB_HANDOFF_STATE_PROJECTION,
  threadHandoffChainResultSchema,
  threadHandoffReturnParamsSchema,
  threadHandoffReturnPreviewResultSchema,
  threadHandoffReturnResultSchema,
  threadInspectionSchema,
  type ThreadHandoffReturnResult,
  type WebHandoffState,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { ChThreadHistory } from "./ch-thread-history.ts";
import { supportsWatchRebind } from "./ch-thread-handoff.ts";
import { requestOf } from "./store.ts";
import { isMethodUnavailableError, RpcError, type RpcRegistry } from "./transport.ts";

export function registerHandback(
  rpc: RpcRegistry,
  host: ChHostClient,
  canonicalId: (id: string) => string,
  applied: (result: ThreadHandoffReturnResult) => void,
): void {
  for (const [name, method] of [
    ["session/handbackPreview", THREAD_HANDOFF_RETURN_PREVIEW_METHOD],
    ["session/handback", THREAD_HANDOFF_RETURN_METHOD],
  ] as const) {
    rpc.register(name, async (args) => {
      const params = threadHandoffReturnParamsSchema.safeParse(requestOf(args));
      if (!params.success)
        throw new RpcError("session/handback-invalid", "Invalid handback request.");
      const { rebindWatches, ...rest } = params.data;
      const sourceThreadId = canonicalId(rest.sourceThreadId);
      if (rebindWatches && !(await supportsWatchRebind(host, sourceThreadId))) {
        throw new RpcError(
          "session/handback-unavailable",
          "This Host does not support watch rebinding. Update the Host or disable watch rebinding to hand back.",
        );
      }
      const request = {
        ...rest,
        sourceThreadId,
        targetThreadId: canonicalId(rest.targetThreadId),
        ...(rebindWatches && { rebindWatches }),
      };
      const raw = await host.request(method, request);
      if (method === THREAD_HANDOFF_RETURN_PREVIEW_METHOD) {
        return threadHandoffReturnPreviewResultSchema.parse(raw);
      }
      const result = threadHandoffReturnResultSchema.parse(raw);
      if (
        result.threadId !== request.targetThreadId ||
        result.handoffReturn.sourceThreadId !== request.sourceThreadId
      ) {
        throw new RpcError(
          "session/handback-unconfirmed",
          "Host did not confirm the requested handback.",
        );
      }
      applied(result);
      return result;
    });
  }
}

/** Refresh only open conversations. Comparing the read identities keeps stale replies out of the log. */
export class ChHandoffState {
  private readonly reads = new WeakMap<
    ChThreadHistory,
    Promise<WebHandoffState | null> | "retry" | "unsupported"
  >();

  constructor(
    private readonly host: ChHostClient,
    private readonly title: (threadId: string) => Promise<string>,
    private readonly harnessName: (harnessId: string) => Promise<string>,
  ) {}

  refresh(view: ChThreadHistory, mode: "refresh" | "retry" | "poll" = "refresh"): void {
    const previous = this.reads.get(view);
    if (mode === "retry" && previous !== "retry") return;
    if (mode === "poll" && previous !== undefined && previous !== "retry") return;
    const read = this.read(view.thread.id);
    this.reads.set(view, read);
    void read.then(
      (state) => {
        if (this.reads.get(view) !== read) return;
        this.reads.delete(view);
        if (view.log.hasFollowers) view.log.setProjection(WEB_HANDOFF_STATE_PROJECTION, state);
      },
      (error: unknown) => {
        if (this.reads.get(view) === read)
          this.reads.set(view, isMethodUnavailableError(error) ? "unsupported" : "retry");
      },
    );
  }

  applied(view: ChThreadHistory, result: ThreadHandoffReturnResult): void {
    this.reads.delete(view);
    const previous = view.log.projections[WEB_HANDOFF_STATE_PROJECTION] as WebHandoffState | null;
    view.log.setProjection(WEB_HANDOFF_STATE_PROJECTION, {
      ...(previous?.sent ? { sent: previous.sent } : {}),
      received: result.handoffReturn,
    } satisfies WebHandoffState);
  }

  private async read(threadId: string): Promise<WebHandoffState | null> {
    const chain = threadHandoffChainResultSchema.parse(
      await this.host.request(THREAD_HANDOFF_CHAIN_METHOD, { threadId }),
    );
    if (chain.threads.length === 1 && chain.links.length === 0) return null;
    const returns = chain.links.filter((link) => link.kind === "return");
    const sent = returns.findLast((link) => link.sourceThreadId === threadId);
    const inspect = async (id: string) =>
      threadInspectionSchema.parse(
        await this.host.request("codexhost/thread/inspect", { threadId: id }),
      );
    const headId = chain.headThreadId;
    const [head, received, sentTitle] = await Promise.all([
      headId === threadId
        ? undefined
        : Promise.all([this.title(headId), inspect(headId)]).then(async ([title, owner]) => {
            const harnessId = owner.owner === "codex" ? "codex" : owner.harnessId;
            const model = owner.resolvedModelLabel ?? owner.effectiveModel?.id;
            return {
              threadId: headId,
              title,
              harnessId,
              harnessLabel: await this.harnessName(harnessId),
              ...(model ? { model } : {}),
            };
          }),
      // The bounded chain can omit the incoming edge; the Thread retains its own return receipt.
      chain.threads.length === THREAD_HANDOFF_CHAIN_MAX_THREADS ||
      returns.some((link) => link.targetThreadId === threadId)
        ? inspect(threadId).then((owner) => owner.handoffReturn)
        : undefined,
      sent && sent.targetThreadId !== headId ? this.title(sent.targetThreadId) : undefined,
    ]);
    return {
      ...(head ? { head } : {}),
      ...(received ? { received } : {}),
      ...(sent
        ? {
            sent: {
              threadId: sent.targetThreadId,
              title: sentTitle ?? head?.title ?? sent.targetThreadId,
              createdAtMs: sent.createdAtMs,
            },
          }
        : {}),
    };
  }
}
