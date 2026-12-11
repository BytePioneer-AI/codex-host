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
  type ThreadHandoffUnlinkParams,
} from "@codexhost/shared-contracts";
import { z } from "zod";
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

  constructor(
    private readonly file: string,
    private readonly native: () => ReadonlyMap<HostThreadId, ThreadHandoffMetadata>,
  ) {}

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

  list(): ThreadHandoffChainLink[] {
    return this.#ordered().map((entry) => {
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

  async saveReturn(
    targetThreadId: HostThreadId,
    handoffReturn: ThreadHandoffReturnMetadata,
    beforeCommit?: () => Promise<void>,
  ): Promise<void> {
    await this.#write(
      [...this.#ordered(), { kind: "return", targetThreadId, handoffReturn }],
      beforeCommit,
    );
  }

  async forgetNativeTarget(targetThreadId: HostThreadId): Promise<void> {
    await this.#removeWhere(
      (entry) => entry.kind === "native" && entry.targetThreadId === targetThreadId,
    );
  }

  async forget(threadId: HostThreadId): Promise<void> {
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
