import type { FileHandle } from "node:fs/promises";
import type { JsonObject, JsonRpcRequest } from "@codexhost/protocol-core";
import {
  THREAD_HANDOFF_CHAIN_METHOD,
  THREAD_HANDOFF_LINK_METHOD,
  THREAD_HANDOFF_RETURN_METHOD,
  THREAD_HANDOFF_RETURN_PREVIEW_METHOD,
  THREAD_HANDOFF_UNLINK_METHOD,
  threadHandoffChainParamsSchema,
  threadHandoffLinkParamsSchema,
  threadHandoffUnlinkParamsSchema,
  threadHandoffReturnParamsSchema,
  jsonValueSchema,
  type HostThreadId,
  type ThreadHandoffChainParams,
  type ThreadHandoffLinkParams,
  type ThreadHandoffReturnParams,
  type ThreadHandoffReturnResult,
  type ThreadHandoffReturnMetadata,
  type ThreadHandoffUnlinkParams,
} from "@codexhost/shared-contracts";
import {
  MappingStoreError,
  handoffChainRevision,
  threadHandoffComponentLinks,
} from "@codexhost/mapping-store";
import { ZodError } from "zod";
import type { DelegationControlRegistry } from "./delegation-control-registry.js";
import { DelegationControlError } from "./delegation-types.js";
import { errorMessage, rpcEnvelope } from "./desktop-rpc.js";
import type { ExternalThreadRepository } from "./external-thread-repository.js";
import type { GroupRoomHost } from "./group-room-host.js";
import { handoffSeatHost } from "./group-room-members.js";
import { handbackRolloutCursor, rolloutContainsHandback } from "./native-handoff-receipt.js";
import { gitOutput } from "./git-output.js";
import { buildThreadHandoffChain } from "./thread-handoff-chain.js";
import {
  buildHandoffReturn,
  handbackProgressRevision,
  returnDeparture,
  type HandoffChild,
  type ReturnHistory,
} from "./thread-handoff-return-package.js";

async function workspaceSnapshot(cwd: string) {
  if (!cwd) return "Git workspace directory is unavailable.";
  const [branch, head, status, changes] = await Promise.all([
    gitOutput(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    gitOutput(cwd, ["rev-parse", "HEAD"]),
    gitOutput(cwd, ["status", "--porcelain=v1", "--untracked-files=normal"]),
    gitOutput(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--shortstat", "HEAD", "--"]),
  ]);
  if (!branch && !head && status === undefined) return "Git workspace information is unavailable.";
  return `Branch: ${branch ?? "unavailable"}\nHEAD: ${head ?? "unavailable"}\nChange summary: ${changes === undefined ? "unavailable" : changes || "No tracked changes"}\nStatus: ${status === undefined ? "unavailable" : status || "clean"}`;
}

type WatchRebindGuard = Awaited<ReturnType<DelegationControlRegistry["beginWatchRebind"]>>;

interface ReturnHost {
  repository: ExternalThreadRepository;
  groups: GroupRoomHost;
  reservations: Map<string, Promise<void>>;
  isArchiving?(id: HostThreadId): boolean;
  local(threadId: HostThreadId): Promise<boolean>;
  history(threadId: HostThreadId, cutoffMs?: number): Promise<ReturnHistory>;
  children(threadId: HostThreadId): Promise<HandoffChild[]>;
  nativeRollout(threadId: HostThreadId): Promise<FileHandle | undefined>;
  inject(
    target: ReturnHistory,
    text: string,
    rebindGroupMembers: boolean,
    operationId: string,
  ): Promise<number | void>;
  changed(threadId: HostThreadId): void;
  watchRebindRegistry?: Pick<DelegationControlRegistry, "beginWatchRebind" | "previewWatchRebind">;
  notify?(source: string, target: string): Promise<void>;
  diagnose(error: unknown): void;
}

export const returnMethods = [
  THREAD_HANDOFF_RETURN_METHOD,
  THREAD_HANDOFF_RETURN_PREVIEW_METHOD,
  THREAD_HANDOFF_LINK_METHOD,
  THREAD_HANDOFF_UNLINK_METHOD,
  THREAD_HANDOFF_CHAIN_METHOD,
] as const;

/** Serialize returns and plugin link changes on this Host. */
export class ThreadHandoffReturns {
  #writes: Promise<void> = Promise.resolve();
  constructor(private readonly host: ReturnHost) {}
  #write<T>(action: () => Promise<T>): Promise<T> {
    const result = this.#writes.then(action);
    this.#writes = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async chain({ threadId }: ThreadHandoffChainParams) {
    return buildThreadHandoffChain(threadId, await this.host.repository.listHandoffLinks());
  }

  async #requireLocal(id: HostThreadId) {
    if (!(await this.host.local(id)))
      throw new DelegationControlError(
        "THREAD_NOT_FOUND",
        "The Thread does not exist on this Host.",
      );
  }

  link(params: ThreadHandoffLinkParams) {
    return this.#write(async () => {
      if (params.sourceThreadId === params.targetThreadId)
        throw new DelegationControlError(
          "INVALID_ARGUMENT",
          "Source and target must be different Threads.",
        );
      await Promise.all([
        this.#requireLocal(params.sourceThreadId),
        this.#requireLocal(params.targetThreadId),
      ]);
      await this.host.repository.linkThreadHandoff(params).catch(mapConflict);
      this.host.changed(params.targetThreadId);
      return {};
    });
  }

  unlink(params: ThreadHandoffUnlinkParams) {
    return this.#write(async () => {
      await this.#requireLocal(params.targetThreadId);
      await this.host.repository.unlinkThreadHandoff(params).catch(mapConflict);
      this.host.changed(params.targetThreadId);
      return {};
    });
  }

  #watchRegistry() {
    const registry = this.host.watchRebindRegistry;
    if (!registry)
      throw new DelegationControlError("UNSUPPORTED", "Watch rebind registry is unavailable");
    return registry;
  }

  async #prepare(params: ThreadHandoffReturnParams, watches?: WatchRebindGuard) {
    const { repository } = this.host;
    const links = threadHandoffComponentLinks(
      params.targetThreadId,
      await repository.listHandoffLinks(),
    );
    await Promise.all([
      this.#requireLocal(params.sourceThreadId),
      this.#requireLocal(params.targetThreadId),
    ]);
    const { departure, edges } = returnDeparture(params, links);
    const target = await this.host.history(params.targetThreadId, departure.createdAtMs);
    const ids = new Set(edges.flatMap((e) => [e.sourceThreadId, e.targetThreadId]));
    ids.delete(params.targetThreadId);
    const histories = [target];
    const cutoffs = new Map([[target.threadId, departure.createdAtMs]]);
    // A chain can outgrow the 32-member public view. Read it in full without waking all
    // Harnesses at once, or forwarding progress from a partial component.
    for (const id of ids) {
      const firstReceipt = edges.find(
        (edge) => edge.kind === "handoff" && edge.targetThreadId === id,
      );
      const cutoff = Math.max(departure.createdAtMs, firstReceipt?.createdAtMs ?? 0);
      cutoffs.set(id, cutoff);
      histories.push(await this.host.history(id, cutoff));
    }
    const source = histories.find((h) => h.threadId === params.sourceThreadId)!;
    const [children, workspace, rooms, forward, watchSnapshot] = await Promise.all([
      this.host.children(source.threadId),
      workspaceSnapshot(source.cwd),
      this.host.repository.listGroupRooms().catch((error) => {
        this.host.diagnose(error);
        return [];
      }),
      departure.sourceThreadId === target.threadId &&
      departure.kind === "handoff" &&
      !departure.provider
        ? repository.getThreadHandoff(departure.targetThreadId)
        : null,
      params.rebindWatches
        ? (watches?.items ?? this.#watchRegistry().previewWatchRebind(source.threadId))
        : undefined,
    ]);
    const packet = buildHandoffReturn({
      params,
      links,
      histories,
      workspace,
      children,
      watchSnapshot,
      ...(forward ? { targetTurnsAtDeparture: forward.totalTurns } : {}),
    });
    const canRebindGroupMembers = rooms.some((room) =>
      room.members.some(
        (member) => handoffSeatHost(member, source.threadId, target.threadId) === "local",
      ),
    );
    return {
      source,
      target,
      cutoffs,
      links,
      revision: handoffChainRevision(links),
      preview: { ...packet, canRebindGroupMembers },
    };
  }

  async #pending(params: ThreadHandoffReturnParams) {
    const op = await this.host.repository.getPendingThreadHandoffReturn(params.targetThreadId);
    if (!op) return undefined;
    const context = op.context;
    const links = threadHandoffComponentLinks(
      params.targetThreadId,
      await this.host.repository.listHandoffLinks(),
    );
    if (
      !context ||
      op.handoffReturn.sourceThreadId !== params.sourceThreadId ||
      (params.lastTurnId !== undefined && params.lastTurnId !== context.lastTurnId) ||
      (params.previewRevision !== undefined &&
        params.previewRevision !== context.previewRevision) ||
      context.chainRevision !== handoffChainRevision(links)
    )
      throw new DelegationControlError(
        "CONFLICT",
        `Handback ${op.operationId} from thread://${op.handoffReturn.sourceThreadId} to thread://${op.targetThreadId} awaits publication. Check the chain head and retry the original source Turn.`,
      );
    await Promise.all([
      this.#requireLocal(params.sourceThreadId),
      this.#requireLocal(params.targetThreadId),
    ]);
    return { ...op, context };
  }

  async preview(params: ThreadHandoffReturnParams) {
    const pending = await this.#pending(params);
    if (pending)
      return {
        handoffReturn: pending.handoffReturn,
        ...(pending.context.lastTurnId ? { lastTurnId: pending.context.lastTurnId } : {}),
        legCount: pending.context.legCount,
        previewRevision: pending.context.previewRevision,
        pendingRebindGroupMembers: pending.context.rebindGroupMembers,
        canRebindGroupMembers: pending.context.rebindGroupMembers,
        pendingRebindWatches: pending.context.rebindWatches === true,
      };
    return (await this.#prepare(params)).preview;
  }

  async handback(params: ThreadHandoffReturnParams): Promise<ThreadHandoffReturnResult> {
    if (!params.rebindWatches) return this.#write(() => this.#handback(params));
    if (params.sourceThreadId === params.targetThreadId)
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "Source and target must be different Threads.",
      );
    const registry = this.#watchRegistry();
    const guards: WatchRebindGuard[] = [];
    try {
      // Claim both existing recipients before the write queue so competing handoffs fail fast.
      const source = await registry.beginWatchRebind(params.sourceThreadId);
      guards.push(source);
      guards.push(await registry.beginWatchRebind(params.targetThreadId));
      return await this.#write(() => this.#handback(params, source));
    } finally {
      for (const guard of guards.reverse()) {
        try {
          guard.release();
        } catch (error) {
          this.host.diagnose(error);
        }
      }
    }
  }

  async #handback(
    params: ThreadHandoffReturnParams,
    watches?: WatchRebindGuard,
  ): Promise<ThreadHandoffReturnResult> {
    const { sourceThreadId, targetThreadId } = params;
    const checkArchives = () => {
      if (this.host.isArchiving?.(sourceThreadId) || this.host.isArchiving?.(targetThreadId))
        throw new DelegationControlError(
          "THREAD_BUSY",
          "A Thread is being archived. Retry after the archive finishes.",
        );
    };
    checkArchives();
    const release = await this.host.groups.beginGroupHandoffGuard({
      sourceThreadId,
      rebindGroupMembers: params.rebindGroupMembers === true,
    });
    try {
      const pending = await this.#pending(params);
      if (pending) {
        if (params.lastTurnId === undefined && pending.context.lastTurnId !== undefined) {
          const source = await this.host.history(sourceThreadId);
          if (source.turns.at(-1)?.id !== pending.context.lastTurnId)
            throw new DelegationControlError(
              "CONFLICT",
              `Source progress changed. Reopen the handback preview or retry with --last-turn-id ${pending.context.lastTurnId} to publish the previously accepted packet.`,
            );
        }
        if ((params.rebindGroupMembers === true) !== pending.context.rebindGroupMembers)
          throw new DelegationControlError(
            "CONFLICT",
            "Retry the pending handback with its original group seat setting.",
          );
        if ((params.rebindWatches === true) !== (pending.context.rebindWatches === true))
          throw new DelegationControlError(
            "CONFLICT",
            "Retry the pending handback with its original watch transfer setting.",
          );
        if (!pending.receipt) {
          const cursor = pending.context.nativeCursor;
          const recorded =
            cursor &&
            (await this.host
              .nativeRollout(targetThreadId)
              .then((file) => rolloutContainsHandback(file, cursor, pending.handoffReturn.preview))
              .catch(() => false));
          if (!recorded)
            throw new DelegationControlError(
              "CONFLICT",
              `Codex did not confirm handback ${pending.operationId}. Check thread://${targetThreadId} for the packet shown in the preview. No second injection was attempted.`,
            );
        }
        const position = await this.host.repository.saveThreadHandoffReturn(
          targetThreadId,
          pending.handoffReturn,
          undefined,
          pending.context,
          pending.operationId,
        );
        return await this.#finish(params, pending.handoffReturn, position, watches);
      }
      const { target, preview, revision, cutoffs, links } = await this.#prepare(params, watches);
      const { handoffReturn } = preview;
      let handbackInjection: number | undefined;
      const reservations = this.host.reservations;
      checkArchives();
      if ([...cutoffs.keys()].some((id) => reservations.has(id)))
        throw new DelegationControlError("THREAD_BUSY", "A handback is already in progress.");
      const released = Promise.withResolvers<void>();
      for (const id of cutoffs.keys()) reservations.set(id, released.promise);
      try {
        // History reads, worktree inspection and fsync can span a Turn transition.
        const current = [];
        for (const [id, cutoff] of cutoffs) {
          const now = await this.host.history(id, cutoff);
          if (
            (id === targetThreadId && (now.archived || now.busy)) ||
            (id === sourceThreadId && now.busy)
          )
            throw new DelegationControlError(
              "THREAD_BUSY",
              "The source or target changed while preparing the handback. Reopen the preview.",
            );
          current.push(now);
        }
        if (handbackProgressRevision(links, current) !== preview.previewRevision)
          throw new DelegationControlError(
            "CONFLICT",
            "Thread history changed while preparing the handback. Reopen the preview.",
          );
        const nativeCursor =
          target.harnessId === "codex"
            ? await this.host
                .nativeRollout(targetThreadId)
                .then(handbackRolloutCursor)
                .catch(() => undefined)
            : undefined;
        handbackInjection = await this.host.repository.saveThreadHandoffReturn(
          targetThreadId,
          handoffReturn,
          (operationId) =>
            this.host.inject(
              target,
              handoffReturn.preview,
              params.rebindGroupMembers === true,
              operationId,
            ),
          {
            chainRevision: revision,
            previewRevision: preview.previewRevision,
            legCount: preview.legCount,
            lastTurnId: preview.lastTurnId,
            // Older journals require this list for their former copy-on-return behavior.
            runningChildren: [],
            rebindGroupMembers: params.rebindGroupMembers === true,
            rebindWatches: params.rebindWatches === true,
            nativeCursor,
          },
        );
      } finally {
        for (const id of cutoffs.keys()) reservations.delete(id);
        released.resolve();
      }
      return await this.#finish(params, handoffReturn, handbackInjection, watches, target.cwd);
    } finally {
      release();
    }
  }

  async #finish(
    params: ThreadHandoffReturnParams,
    handoffReturn: ThreadHandoffReturnMetadata,
    handbackInjection: number | undefined,
    watches?: WatchRebindGuard,
    knownTargetCwd?: string,
  ): Promise<ThreadHandoffReturnResult> {
    const { sourceThreadId, targetThreadId } = params;
    this.host.changed(targetThreadId);
    this.host.changed(sourceThreadId);
    const result: ThreadHandoffReturnResult = { threadId: targetThreadId, handoffReturn };
    if (params.rebindGroupMembers) {
      try {
        let cwd = knownTargetCwd;
        if (cwd === undefined) {
          // A recovered journal has the accepted packet, but no working directory for the seat.
          try {
            cwd = (await this.host.history(targetThreadId)).cwd;
          } catch (error) {
            this.host.diagnose(error);
          }
        }
        const { reboundGroups, failures } = await this.host.groups.rebindThreadsForHandoff({
          sourceThreadId,
          targetThread: { threadId: targetThreadId, harnessId: handoffReturn.targetHarnessId, cwd },
          returnToFormerSeat: true,
          ...(typeof handbackInjection === "number" ? { handbackInjection } : {}),
        });
        if (reboundGroups.length) result.reboundGroups = reboundGroups;
        if (failures.length) result.groupRebindFailures = failures;
      } catch (error) {
        this.host.diagnose(error);
        result.groupRebindFailures = [{ message: errorMessage(error) }];
      }
    }
    if (watches) {
      try {
        Object.assign(result, await watches.apply(targetThreadId));
      } catch (error) {
        this.host.diagnose(error);
        result.watchRebindFailures = [
          { message: errorMessage(error).trim() || "Watch rebind failed" },
        ];
      }
    }
    await this.host.notify?.(sourceThreadId, targetThreadId).catch(this.host.diagnose);
    return result;
  }

  async handle(request: JsonRpcRequest): Promise<JsonObject> {
    try {
      let result;
      switch (request.method) {
        case THREAD_HANDOFF_CHAIN_METHOD:
          result = await this.chain(threadHandoffChainParamsSchema.parse(request.params));
          break;
        case THREAD_HANDOFF_LINK_METHOD:
          result = await this.link(threadHandoffLinkParamsSchema.parse(request.params));
          break;
        case THREAD_HANDOFF_UNLINK_METHOD:
          result = await this.unlink(threadHandoffUnlinkParamsSchema.parse(request.params));
          break;
        case THREAD_HANDOFF_RETURN_METHOD:
          result = await this.handback(threadHandoffReturnParamsSchema.parse(request.params));
          break;
        case THREAD_HANDOFF_RETURN_PREVIEW_METHOD:
          result = await this.preview(threadHandoffReturnParamsSchema.parse(request.params));
          break;
        default:
          throw new DelegationControlError("INVALID_ARGUMENT", "Unknown handoff operation.");
      }
      return rpcEnvelope(request, { result: jsonValueSchema.parse(result) });
    } catch (error) {
      const code =
        error instanceof ZodError
          ? "INVALID_ARGUMENT"
          : error instanceof DelegationControlError
            ? error.code
            : error instanceof MappingStoreError && error.code === "MAPPING_CONFLICT"
              ? "CONFLICT"
              : "INTERNAL_ERROR";
      const message =
        error instanceof ZodError ? "Invalid Thread handoff parameters." : errorMessage(error);
      return rpcEnvelope(request, {
        error: { code: code === "INVALID_ARGUMENT" ? -32602 : -32000, message, data: { code } },
      });
    }
  }
}

function mapConflict(error: unknown): never {
  if (error instanceof MappingStoreError && error.code === "MAPPING_CONFLICT")
    throw new DelegationControlError("CONFLICT", error.message);
  throw error;
}
