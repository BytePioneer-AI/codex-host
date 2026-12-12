import { rename } from "node:fs/promises";
import path from "node:path";
import {
  hostThreadIdSchema,
  threadHandoffLinkParamsSchema,
  threadHandoffReturnMetadataSchema,
  type HostThreadId,
  type ThreadHandoffChainLink,
  type ThreadHandoffLinkParams,
  type ThreadHandoffMetadata,
  type ThreadHandoffReturnMetadata,
  type ThreadHandoffReturnResult,
  type ThreadHandoffUnlinkParams,
} from "@codexhost/shared-contracts";
import { z } from "zod";
import {
  PendingHandoffReturns,
  UnconfirmedHandoffInjection,
  handoffChainRevision,
  threadHandoffComponentLinks,
  type HandoffReturnContext,
  type HandoffReturnEffects,
  type HandoffReturnPublishOptions,
  type PendingHandoffReturn,
} from "./pending-handoff-returns.js";
import { MappingStoreError } from "./mapping-store-error.js";
import { readHandoffFile, writeHandoffFile } from "./thread-handoffs.js";

const entrySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("native"), targetThreadId: hostThreadIdSchema }),
  threadHandoffLinkParamsSchema.extend({
    kind: z.literal("handoff"),
    createdAtMs: z.int().nonnegative(),
  }),
  z.object({
    kind: z.literal("return"),
    operationId: z.uuid().optional(),
    targetThreadId: hostThreadIdSchema,
    handoffReturn: threadHandoffReturnMetadataSchema,
  }),
]);
type Entry = z.infer<typeof entrySchema>;
const fileSchema = z.object({ formatVersion: z.literal(1), entries: z.array(entrySchema) });

/** The strict native handoffs.json is also read by older Hosts. References here preserve
 * insertion order across native handoffs, plugin links and returns without duplicating it. */
export class ThreadHandoffLinks {
  #entries: Entry[] = [];
  readonly #pending: PendingHandoffReturns;
  readonly #finishing = new Set<HostThreadId>();

  constructor(
    private readonly file: string,
    private readonly native: () => ReadonlyMap<HostThreadId, ThreadHandoffMetadata>,
    private readonly externalReceipt: (
      target: HostThreadId,
    ) => { operationId: string; groupPosition?: number | undefined } | undefined,
  ) {
    this.#pending = new PendingHandoffReturns(path.dirname(file));
  }

  async load(quarantine: string): Promise<void> {
    this.#entries = [];
    try {
      const value = await readHandoffFile(this.file);
      if (value !== undefined) this.#entries = fileSchema.parse(value).entries;
    } catch {
      await rename(
        this.file,
        path.join(quarantine, `thread-handoff-links.json.${Date.now()}.invalid`),
      ).catch(() => undefined);
    }
  }

  #ordered(): Entry[] {
    // A native handoff does not write this file. Append intervening native entries before
    // the next plugin/return write, including native entries created by an older release.
    const pending = new Set(this.native().keys());
    const entries = this.#entries.filter(
      (entry) => entry.kind !== "native" || pending.delete(entry.targetThreadId),
    );
    for (const targetThreadId of pending) entries.push({ kind: "native", targetThreadId });
    return entries;
  }

  list(skipReturn?: string): ThreadHandoffChainLink[] {
    return this.#ordered()
      .filter((entry) => !skipReturn || entry.kind !== "return" || entry.operationId !== skipReturn)
      .map((entry) => {
        if (entry.kind === "handoff") return { ...entry };
        const info =
          entry.kind === "native" ? this.native().get(entry.targetThreadId)! : entry.handoffReturn;
        return {
          kind: entry.kind === "native" ? "handoff" : "return",
          targetThreadId: entry.targetThreadId,
          sourceThreadId: info.sourceThreadId,
          createdAtMs: info.createdAtMs,
        };
      });
  }

  hasPluginLink(targetThreadId: HostThreadId): boolean {
    return this.#entries.some(
      (entry) => entry.kind === "handoff" && entry.targetThreadId === targetThreadId,
    );
  }

  async link(params: ThreadHandoffLinkParams, now: number): Promise<void> {
    const { sourceThreadId, targetThreadId } = params;
    if (targetThreadId === sourceThreadId)
      throw new MappingStoreError("INVALID_RECORD", "A Thread cannot hand off to itself");
    const existing = this.list().find(
      (link) => link.kind === "handoff" && link.targetThreadId === targetThreadId,
    );
    if (existing?.sourceThreadId === sourceThreadId) return;
    if (existing)
      throw new MappingStoreError(
        "MAPPING_CONFLICT",
        "Target Thread already has a handoff from a different source",
      );
    await this.#write([
      ...this.#ordered(),
      { ...params, kind: "handoff", createdAtMs: params.createdAtMs ?? now },
    ]);
  }

  async unlink({ targetThreadId, provider }: ThreadHandoffUnlinkParams): Promise<void> {
    const entries = this.#ordered();
    const owned = entries.find(
      (entry) =>
        entry.kind === "handoff" &&
        entry.targetThreadId === targetThreadId &&
        entry.provider === provider,
    );
    if (!owned)
      throw new MappingStoreError(
        "MAPPING_CONFLICT",
        "This provider does not own a handoff to the target Thread",
      );
    await this.#write(entries.filter((entry) => entry !== owned));
  }

  latestReturn(targetThreadId: HostThreadId): ThreadHandoffReturnMetadata | null {
    let latest: ThreadHandoffReturnMetadata | undefined;
    for (const entry of this.#entries) {
      if (
        entry.kind === "return" &&
        entry.targetThreadId === targetThreadId &&
        (!latest || entry.handoffReturn.createdAtMs >= latest.createdAtMs)
      )
        latest = entry.handoffReturn;
    }
    return latest ? { ...latest } : null;
  }

  async pendingReturn(target: HostThreadId) {
    const op = await this.#pending.get(target);
    if (!op) return undefined;
    const published = this.#entries.some(
      (entry) => entry.kind === "return" && entry.operationId === op.operationId,
    );
    if (published && !op.context?.finishEffects) return undefined;
    if (!op.receipt && op.handoffReturn.targetHarnessId !== "codex") {
      // The external queue and its operation receipt share one atomic Thread record write.
      const saved = this.externalReceipt(target);
      if (saved?.operationId !== op.operationId) return undefined;
      op.receipt = saved.groupPosition === undefined ? {} : { groupPosition: saved.groupPosition };
    }
    return {
      ...op,
      published,
      baseRevision: handoffChainRevision(
        threadHandoffComponentLinks(target, this.list(op.operationId)),
      ),
    };
  }

  async finishReturn(
    target: HostThreadId,
    operationId: string,
    run: (
      op: PendingHandoffReturn,
      checkpoint: (changes: HandoffReturnEffects) => Promise<void>,
      assertCurrent: () => void,
    ) => Promise<ThreadHandoffReturnResult>,
  ) {
    if (this.#finishing.has(target))
      throw new MappingStoreError("MAPPING_CONFLICT", "This handback is already being finalized.");
    this.#finishing.add(target);
    try {
      const op = await this.pendingReturn(target);
      if (!op?.published || op.operationId !== operationId || !op.context)
        throw new MappingStoreError(
          "MAPPING_CONFLICT",
          "The handback changed before its delivery could be finalized.",
        );
      const assertCurrent = () => {
        if (
          !this.#entries.some(
            (entry) => entry.kind === "return" && entry.operationId === operationId,
          ) ||
          op.context!.chainRevision !==
            handoffChainRevision(threadHandoffComponentLinks(target, this.list(operationId)))
        )
          throw new MappingStoreError(
            "MAPPING_CONFLICT",
            "The handoff chain changed before the original delivery could finish.",
          );
      };
      assertCurrent();
      const result = await run(
        op,
        async (changes) => {
          assertCurrent();
          op.effects = { ...op.effects, ...changes };
          await this.#pending.persist(op);
        },
        assertCurrent,
      );
      await this.#pending.published(op);
      return result;
    } finally {
      this.#finishing.delete(target);
    }
  }

  supersededReturns(target: HostThreadId) {
    return this.#pending.superseded(target);
  }

  publishedEffectTargets() {
    return this.#pending.withJournal(
      new Set(
        this.#entries.flatMap((entry) =>
          entry.kind === "return" && entry.operationId ? [entry.targetThreadId] : [],
        ),
      ),
    );
  }

  async saveReturn(
    targetThreadId: HostThreadId,
    handoffReturn: ThreadHandoffReturnMetadata,
    inject?: (operationId: string) => Promise<number | void>,
    context?: HandoffReturnContext,
    confirmedOperationId?: string,
    options?: HandoffReturnPublishOptions,
  ): Promise<number | undefined> {
    if (this.#finishing.has(targetThreadId))
      throw new MappingStoreError(
        "MAPPING_CONFLICT",
        "A handback is still being finalized for this Thread.",
      );
    if (
      context &&
      context.chainRevision !==
        handoffChainRevision(threadHandoffComponentLinks(targetThreadId, this.list()))
    )
      throw new MappingStoreError(
        "MAPPING_CONFLICT",
        "The handoff chain changed before the operation could publish. Reopen the preview.",
      );
    const existing = await this.pendingReturn(targetThreadId);
    if (existing?.published && existing.operationId !== options?.supersededOperationId)
      throw new MappingStoreError("MAPPING_CONFLICT", "The handback has already been published.");
    let op: PendingHandoffReturn | undefined = existing;
    if (
      op &&
      op.operationId === options?.supersededOperationId &&
      context &&
      op.context?.chainRevision !== context.chainRevision
    ) {
      // The caller verified the receipt (including native rollout read-back) for this exact operation.
      op.receipt ??= {};
      await this.#pending.archive(op);
      op = undefined;
    }
    if (op && context && confirmedOperationId === undefined)
      throw new MappingStoreError(
        "MAPPING_CONFLICT",
        "An existing handback must be recovered first. Reopen the preview.",
      );
    if (op && op.handoffReturn.sourceThreadId !== handoffReturn.sourceThreadId)
      throw new MappingStoreError(
        "MAPPING_CONFLICT",
        "A handback from a different source awaits publication.",
      );
    if (confirmedOperationId !== undefined && op?.operationId !== confirmedOperationId)
      throw new MappingStoreError(
        "MAPPING_CONFLICT",
        "The pending handback changed. Reopen the conversation.",
      );
    if (op && !op.receipt && confirmedOperationId !== op.operationId)
      throw new UnconfirmedHandoffInjection(
        `Handback ${op.operationId} has no confirmed injection receipt. Check the target history before retrying.`,
      );

    if (!op && !inject) {
      await this.#write([...this.#ordered(), { kind: "return", targetThreadId, handoffReturn }]);
      return undefined;
    }
    if (!op) op = this.#pending.prepare(targetThreadId, handoffReturn, context);
    if (op.context && context?.finishEffects) op.context.finishEffects = true;
    const operation = op;
    try {
      await this.#write(
        [
          ...this.#ordered(),
          {
            kind: "return",
            targetThreadId,
            handoffReturn: operation.handoffReturn,
            operationId: operation.operationId,
          },
        ],
        async () => {
          if (operation.receipt || confirmedOperationId) {
            await this.#pending.accepted(operation, operation.receipt?.groupPosition);
            return;
          }
          let position: number | void;
          try {
            await this.#pending.persist(operation);
            position = await inject!(operation.operationId);
          } catch (error) {
            if (
              !(error instanceof UnconfirmedHandoffInjection) &&
              this.externalReceipt(targetThreadId)?.operationId !== operation.operationId
            )
              await this.#pending.clear(operation);
            throw error;
          }
          try {
            if (operation.context && options?.acceptedWatches)
              Object.assign(operation.context, options.acceptedWatches());
          } finally {
            await this.#pending.accepted(operation, position);
          }
        },
      );
    } catch (error) {
      if (operation.receipt)
        throw new MappingStoreError(
          "IO_ERROR",
          `Handback ${operation.operationId} was injected. Retry the original handback to finish publishing its record.`,
          { cause: error },
        );
      throw error;
    }
    // The published operation ID also proves completion if journal cleanup fails or the process stops here.
    await this.#pending
      .published(operation, !operation.context?.finishEffects)
      .catch(() => undefined);
    return operation.receipt?.groupPosition;
  }

  async forgetNativeTarget(targetThreadId: HostThreadId): Promise<void> {
    await this.#removeWhere(
      (entry) => entry.kind === "native" && entry.targetThreadId === targetThreadId,
    );
  }

  async forget(threadId: HostThreadId, diagnose?: (message: string) => void): Promise<void> {
    await this.#pending.forget(threadId, diagnose);
    await this.#removeWhere((entry) => {
      if (entry.targetThreadId === threadId) return true;
      if (entry.kind === "native")
        return this.native().get(entry.targetThreadId)?.sourceThreadId === threadId;
      return (entry.kind === "return" ? entry.handoffReturn : entry).sourceThreadId === threadId;
    });
  }

  async #removeWhere(match: (entry: Entry) => boolean): Promise<void> {
    const remaining = this.#entries.filter((entry) => !match(entry));
    if (remaining.length !== this.#entries.length) await this.#write(remaining);
  }

  async #write(entries: Entry[], beforeCommit?: () => Promise<void>): Promise<void> {
    const value = fileSchema.parse({ formatVersion: 1, entries });
    await writeHandoffFile(this.file, value, beforeCommit);
    this.#entries = value.entries;
  }
}
