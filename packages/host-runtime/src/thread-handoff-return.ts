import type { FileHandle } from "node:fs/promises";
import type { JsonObject, JsonRpcRequest } from "@codexhost/protocol-core";
import {
  THREAD_HANDOFF_CHAIN_METHOD,
  THREAD_HANDOFF_LINK_METHOD,
  THREAD_HANDOFF_RETURN_METHOD,
  THREAD_HANDOFF_RETURN_PREVIEW_METHOD,
  THREAD_HANDOFF_UNLINK_METHOD,
  handoffReturnErrorData,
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
  type ThreadHandoffUnlinkParams,
} from "@codexhost/shared-contracts";
import {
  MappingStoreError,
  handoffChainRevision,
  threadHandoffComponentLinks,
  type PendingHandoffReturn,
} from "@codexhost/mapping-store";
import { ZodError } from "zod";
import type { DelegationControlRegistry } from "./delegation-control-registry.js";
import { DelegationControlError } from "./delegation-types.js";
import { errorMessage, rpcEnvelope } from "./desktop-rpc.js";
import { groupHandoffSeats } from "./group-room-members.js";
import { handbackRolloutCursor, rolloutContainsHandback } from "./native-handoff-receipt.js";
import { gitOutput } from "./git-output.js";
import {
  finishPublishedHandback,
  type HandbackDeliveryHost,
  type HandbackTarget,
  type WatchRebindGuard,
} from "./thread-handoff-return-delivery.js";
import { PublishedHandbackRecovery } from "./thread-handoff-return-recovery.js";
import { buildThreadHandoffChain } from "./thread-handoff-chain.js";
import {
  buildHandoffReturn,
  handbackProgressRevision,
  handbackThreadBusy,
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

interface ReturnHost extends HandbackDeliveryHost {
  changed(id: HostThreadId): void;
  recoveryTarget?(id: HostThreadId): Promise<HandbackTarget>;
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
  watchRebindRegistry?: Pick<DelegationControlRegistry, "beginWatchRebind" | "previewWatchRebind">;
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
  readonly #recovery: PublishedHandbackRecovery;
  constructor(private readonly host: ReturnHost) {
    this.#recovery = new PublishedHandbackRecovery({
      targets: () => host.repository.listPublishedHandoffEffectTargets(),
      finish: (target, signal) => this.#recoverPublished(target, signal),
      diagnose: host.diagnose,
    });
  }
  startRecovery() {
    return this.host.notify ? this.#recovery.start() : Promise.resolve();
  }
  requestRecovery() {
    this.#recovery.request();
  }
  stopRecovery() {
    return this.#recovery.stop();
  }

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

  async #prepare(
    params: ThreadHandoffReturnParams,
    watches?: WatchRebindGuard,
    superseded?: PendingHandoffReturn,
  ) {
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
        if (params.rebindGroupMembers)
          throw new DelegationControlError(
            "RUNTIME_UNREACHABLE",
            "Could not read the group seats for this handback. Retry when group rooms are available.",
            { retryable: true },
          );
        return undefined;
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
    const accepted = await repository.listSupersededThreadHandoffReturns(target.threadId);
    if (superseded) accepted.push(superseded);
    const { includedProgress, ...packet } = buildHandoffReturn({
      params,
      links,
      histories,
      workspace,
      children,
      watchSnapshot,
      acceptedPackets: accepted.map((op) => ({
        includedProgress: op.context?.includedProgress,
        createdAtMs: op.handoffReturn.createdAtMs,
        preview: op.handoffReturn.preview,
      })),
      ...(forward ? { targetTurnsAtDeparture: forward.totalTurns } : {}),
    });
    const groupSeats = rooms && groupHandoffSeats(rooms, source.threadId, target.threadId);
    const canRebindGroupMembers = groupSeats?.some((seat) => !seat.remote) === true;
    return {
      source,
      target,
      cutoffs,
      links,
      includedProgress,
      groupSeats,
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
      context &&
      context.chainRevision !== op.baseRevision &&
      buildThreadHandoffChain(params.targetThreadId, links).headThreadId === params.sourceThreadId
    ) {
      if (await this.#accepted(op)) return { superseded: op } as const;
    }
    if (
      !context ||
      op.handoffReturn.sourceThreadId !== params.sourceThreadId ||
      (params.lastTurnId !== undefined && params.lastTurnId !== context.lastTurnId) ||
      (params.previewRevision !== undefined &&
        params.previewRevision !== context.previewRevision) ||
      context.chainRevision !== op.baseRevision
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

  async #accepted(op: PendingHandoffReturn) {
    if (op.receipt) return true;
    const cursor = op.context?.nativeCursor;
    return (
      !!cursor &&
      this.host
        .nativeRollout(op.targetThreadId)
        .then((file) => rolloutContainsHandback(file, cursor, op.handoffReturn.preview))
        .catch(() => false)
    );
  }

  async #nativeCursorForInjection(target: ReturnHistory) {
    if (target.harnessId !== "codex") return undefined;
    const cursor = await this.host
      .nativeRollout(target.threadId)
      .then(handbackRolloutCursor)
      .catch((error) => {
        this.host.diagnose(error);
        return undefined;
      });
    if (!cursor)
      throw new DelegationControlError(
        "RUNTIME_UNREACHABLE",
        "Handback requires a readable local rollout for the target Codex Thread. For a new Thread, retry after Codex saves its first Turn. For an existing Thread, restore access to its saved history and retry.",
        { retryable: true },
      );
    return cursor;
  }

  async preview(params: ThreadHandoffReturnParams) {
    const pending = await this.#pending(params);
    if (pending && !("superseded" in pending))
      return {
        handoffReturn: pending.handoffReturn,
        ...(pending.context.lastTurnId ? { lastTurnId: pending.context.lastTurnId } : {}),
        legCount: pending.context.legCount,
        previewRevision: pending.context.previewRevision,
        pendingRebindGroupMembers: pending.context.rebindGroupMembers,
        canRebindGroupMembers: pending.context.rebindGroupMembers,
        pendingRebindWatches: pending.context.rebindWatches === true,
      };
    const { target, preview } = await this.#prepare(params, undefined, pending?.superseded);
    await this.#nativeCursorForInjection(target);
    return preview;
  }

  handback(params: ThreadHandoffReturnParams): Promise<ThreadHandoffReturnResult> {
    return this.#withWatchGuards(params, (watches) => this.#handback(params, watches));
  }
  async #withWatchGuards<T>(
    params: ThreadHandoffReturnParams,
    run: (watches?: WatchRebindGuard) => Promise<T>,
  ): Promise<T> {
    if (!params.rebindWatches) return this.#write(() => run());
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
      return await this.#write(() => run(source));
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

  #checkArchives(ids: readonly HostThreadId[]) {
    if (ids.some((id) => this.host.isArchiving?.(id)))
      throw new DelegationControlError(
        "THREAD_BUSY",
        "A Thread is being archived. Retry after the archive finishes.",
      );
  }
  #reserve(ids: HostThreadId[]) {
    this.#checkArchives(ids);
    const reservations = this.host.reservations;
    if (ids.some((id) => reservations.has(id)))
      throw new DelegationControlError("THREAD_BUSY", "A handback is already in progress.");
    const released = Promise.withResolvers<void>();
    for (const id of ids) reservations.set(id, released.promise);
    return () => {
      for (const id of ids) if (reservations.get(id) === released.promise) reservations.delete(id);
      released.resolve();
    };
  }
  async #withRecoveryTarget<T>(
    params: ThreadHandoffReturnParams,
    run: (target: HandbackTarget) => Promise<T>,
  ) {
    const release = this.#reserve([params.sourceThreadId, params.targetThreadId]);
    try {
      const target = await (this.host.recoveryTarget?.(params.targetThreadId) ??
        this.host.history(params.targetThreadId));
      if (target.archived)
        throw new DelegationControlError(
          "CONFLICT",
          "Unarchive the target Thread to finish the previously accepted handback.",
        );
      return await run(target);
    } finally {
      release();
    }
  }
  async #recoverPublished(targetThreadId: HostThreadId, signal: AbortSignal) {
    const saved = await this.host.repository.getPendingThreadHandoffReturn(targetThreadId);
    if (
      !saved?.published ||
      !saved.context ||
      saved.baseRevision !== saved.context.chainRevision ||
      signal.aborted
    )
      return;
    const params = {
      targetThreadId,
      sourceThreadId: saved.handoffReturn.sourceThreadId,
      rebindWatches: saved.context.rebindWatches === true && !saved.effects?.watches,
      rebindGroupMembers: saved.context.rebindGroupMembers && !saved.effects?.groups,
    };
    try {
      await this.#withWatchGuards(params, (watches) =>
        this.#withRecoveryTarget(params, async (target) => {
          signal.throwIfAborted();
          const release = await this.host.groups.beginGroupHandoffGuard(params);
          try {
            await finishPublishedHandback(
              this.host,
              params,
              saved.operationId,
              target,
              watches,
              signal,
            );
          } finally {
            release();
          }
        }),
      );
    } catch (error) {
      if (signal.aborted) return;
      const remaining = await this.host.repository.getPendingThreadHandoffReturn(targetThreadId);
      if (
        remaining?.operationId === saved.operationId &&
        remaining.baseRevision === saved.context.chainRevision
      )
        throw error;
    }
  }

  async #handback(
    params: ThreadHandoffReturnParams,
    watches?: WatchRebindGuard,
  ): Promise<ThreadHandoffReturnResult> {
    const { sourceThreadId, targetThreadId } = params;
    const finish = (operationId: string, target: HandbackTarget, publishedNow: boolean) => {
      this.requestRecovery();
      if (publishedNow) {
        this.host.changed(targetThreadId);
        this.host.changed(sourceThreadId);
      }
      return finishPublishedHandback(this.host, params, operationId, target, watches);
    };
    this.#checkArchives([sourceThreadId, targetThreadId]);
    const release = await this.host.groups.beginGroupHandoffGuard({
      sourceThreadId,
      rebindGroupMembers: params.rebindGroupMembers === true,
    });
    try {
      const pending = await this.#pending(params);
      if (
        pending &&
        "superseded" in pending &&
        pending.superseded.handoffReturn.sourceThreadId === sourceThreadId &&
        !params.previewRevision
      )
        throw new DelegationControlError(
          "CONFLICT",
          "The chain changed since this return was accepted. Confirm a fresh handback preview.",
        );
      if (pending && !("superseded" in pending)) {
        if (
          !pending.published &&
          params.previewRevision === undefined &&
          params.lastTurnId === undefined &&
          pending.context.lastTurnId !== undefined
        ) {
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
        if (!(await this.#accepted(pending))) {
          throw new DelegationControlError(
            "CONFLICT",
            `Codex did not confirm handback ${pending.operationId}. Check thread://${targetThreadId} for the packet shown in the preview. No second injection was attempted.`,
          );
        }
        return await this.#withRecoveryTarget(params, async (target) => {
          if (!pending.published) {
            await this.host.repository.saveThreadHandoffReturn(
              targetThreadId,
              pending.handoffReturn,
              undefined,
              { ...pending.context, finishEffects: true },
              pending.operationId,
            );
          }
          return finish(pending.operationId, target, !pending.published);
        });
      }
      const { target, preview, revision, cutoffs, links, includedProgress, groupSeats } =
        await this.#prepare(params, watches, pending?.superseded);
      const { handoffReturn } = preview;
      let acceptedOperationId: string | undefined;
      const releaseThreads = this.#reserve([...cutoffs.keys()]);
      try {
        // History reads, worktree inspection and fsync can span a Turn transition.
        const current = [];
        for (const [id, cutoff] of cutoffs) {
          const now = await this.host.history(id, cutoff);
          if ((id === targetThreadId && now.archived) || handbackThreadBusy(now))
            throw new DelegationControlError(
              "THREAD_BUSY",
              "A Thread in the handoff chain is busy or the target was archived. Reopen the preview.",
            );
          current.push(now);
        }
        if (handbackProgressRevision(links, current) !== preview.previewRevision)
          throw new DelegationControlError(
            "CONFLICT",
            "Thread history changed while preparing the handback. Reopen the preview.",
          );
        const nativeCursor = await this.#nativeCursorForInjection(target);
        await this.host.repository.saveThreadHandoffReturn(
          targetThreadId,
          handoffReturn,
          (operationId) => {
            acceptedOperationId = operationId;
            return this.host.inject(
              target,
              handoffReturn.preview,
              params.rebindGroupMembers === true,
              operationId,
            );
          },
          {
            finishEffects: true,
            watchIds: watches?.watchIds,
            inFlightWatches: watches?.inFlightWatches,
            groupSeats: params.rebindGroupMembers ? groupSeats : undefined,
            chainRevision: revision,
            previewRevision: preview.previewRevision,
            includedProgress,
            legCount: preview.legCount,
            lastTurnId: preview.lastTurnId,
            // Older journals require this list for their former copy-on-return behavior.
            runningChildren: [],
            rebindGroupMembers: params.rebindGroupMembers === true,
            rebindWatches: params.rebindWatches === true,
            nativeCursor,
          },
          undefined,
          {
            supersededOperationId: pending?.superseded?.operationId,
            acceptedWatches: watches?.snapshotForReturn,
          },
        );
        if (!acceptedOperationId) throw new Error("The handback has no injection receipt.");
        return await finish(acceptedOperationId, target, true);
      } finally {
        releaseThreads();
      }
    } finally {
      release();
    }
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
      const data = handoffReturnErrorData(request.method, {
        ...((error instanceof DelegationControlError && error.details) || {}),
        code,
      }) ?? { code };
      return rpcEnvelope(request, {
        error: { code: code === "INVALID_ARGUMENT" ? -32602 : -32000, message, data },
      });
    }
  }
}

function mapConflict(error: unknown): never {
  if (error instanceof MappingStoreError && error.code === "MAPPING_CONFLICT")
    throw new DelegationControlError("CONFLICT", error.message);
  throw error;
}
