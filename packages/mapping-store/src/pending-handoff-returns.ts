import { createHash, randomUUID } from "node:crypto";
import { open, readdir, rm } from "node:fs/promises";
import path from "node:path";
import {
  hostThreadIdSchema,
  hostTurnIdSchema,
  threadHandoffReturnMetadataSchema,
  type HostThreadId,
  type ThreadHandoffReturnMetadata,
  type ThreadHandoffChainLink,
} from "@codexhost/shared-contracts";
import { z } from "zod";
import { readHandoffFile, writeHandoffFile } from "./thread-handoffs.js";

/** Edges are undirected for membership. Keep their creation order to resolve tied receipts. */
export function threadHandoffComponentLinks(
  threadId: HostThreadId,
  links: readonly ThreadHandoffChainLink[],
): ThreadHandoffChainLink[] {
  const neighbors = new Map<HostThreadId, HostThreadId[]>();
  for (const { sourceThreadId, targetThreadId } of links) {
    for (const [a, b] of [
      [sourceThreadId, targetThreadId],
      [targetThreadId, sourceThreadId],
    ] as const) {
      const adjacent = neighbors.get(a);
      if (adjacent) adjacent.push(b);
      else neighbors.set(a, [b]);
    }
  }
  const members = new Set([threadId]);
  for (const id of members) {
    for (const neighbor of neighbors.get(id) ?? []) members.add(neighbor);
  }
  return links.filter((link) => members.has(link.targetThreadId));
}

export function handoffChainRevision(links: readonly ThreadHandoffChainLink[]) {
  return createHash("sha256")
    .update(
      JSON.stringify(
        links.map((edge) => [
          edge.kind,
          edge.sourceThreadId,
          edge.targetThreadId,
          edge.createdAtMs,
          edge.provider ?? null,
        ]),
      ),
    )
    .digest("hex");
}

const cursor = z.object({ device: z.string(), inode: z.string(), offset: z.int().nonnegative() });
const context = z.object({
  chainRevision: z.string(),
  previewRevision: z.string().optional(),
  lastTurnId: hostTurnIdSchema.optional(),
  legCount: z.int().nonnegative(),
  rebindGroupMembers: z.boolean(),
  rebindWatches: z.boolean().optional(),
  runningChildren: z.array(z.string()),
  nativeCursor: cursor.optional(),
});
const pending = z.object({
  operationId: z.uuid(),
  targetThreadId: hostThreadIdSchema,
  handoffReturn: threadHandoffReturnMetadataSchema,
  context: context.optional(),
  receipt: z.object({ groupPosition: z.int().positive().optional() }).optional(),
});

export type PendingHandoffReturn = z.infer<typeof pending>;
export type HandoffReturnContext = z.infer<typeof context>;
export type HandoffRolloutCursor = z.infer<typeof cursor>;
/** The native transport lost the reply after dispatch. Keep the intent for read-back. */
export class UnconfirmedHandoffInjection extends Error {}

/** One incomplete operation per recipient. Committed edges carry the same operation ID. */
export class PendingHandoffReturns {
  readonly #accepted = new Map<string, NonNullable<PendingHandoffReturn["receipt"]>>();

  constructor(private readonly directory: string) {}

  #file(targetId: string): string {
    const key = createHash("sha256").update(targetId).digest("hex");
    return path.join(this.directory, `pending-return-${key}.json`);
  }

  async get(targetId: HostThreadId): Promise<PendingHandoffReturn | undefined> {
    const value = await readHandoffFile(this.#file(targetId));
    if (value === undefined) return undefined;
    const operation = pending.parse(value);
    if (operation.targetThreadId !== targetId) throw new Error("Invalid handback journal target");
    operation.receipt ??= this.#accepted.get(operation.operationId);
    return operation;
  }

  prepare(
    targetThreadId: HostThreadId,
    handoffReturn: ThreadHandoffReturnMetadata,
    options?: HandoffReturnContext,
  ) {
    return pending.parse({
      operationId: randomUUID(),
      targetThreadId,
      handoffReturn,
      context: options,
    });
  }

  async #syncDirectory() {
    // Windows does not expose fsync on directory handles.
    if (process.platform === "win32") return;
    const directory = await open(this.directory, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }

  async persist(op: PendingHandoffReturn) {
    await writeHandoffFile(this.#file(op.targetThreadId), op);
    await this.#syncDirectory();
  }

  async accepted(op: PendingHandoffReturn, groupPosition?: number | void) {
    op.receipt = typeof groupPosition === "number" ? { groupPosition } : {};
    this.#accepted.set(op.operationId, op.receipt);
    await this.persist(op);
  }

  async clear(op: PendingHandoffReturn) {
    this.#accepted.delete(op.operationId);
    await rm(this.#file(op.targetThreadId), { force: true });
  }

  async published(op: PendingHandoffReturn) {
    // Keep the durable receipt until the published links file survives a directory sync.
    await this.#syncDirectory();
    await this.clear(op);
  }

  async forget(threadId: HostThreadId) {
    for (const name of await readdir(this.directory)) {
      if (!/^pending-return-[a-f0-9]{64}\.json$/u.test(name)) continue;
      const op = pending.parse(await readHandoffFile(path.join(this.directory, name)));
      if (op.targetThreadId === threadId || op.handoffReturn.sourceThreadId === threadId)
        await this.clear(op);
    }
  }
}
