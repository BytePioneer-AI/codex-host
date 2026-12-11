import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, rename, rm, type FileHandle } from "node:fs/promises";

import {
  hostThreadIdSchema,
  threadHandoffMetadataSchema,
  type HostThreadId,
  type ThreadHandoffMetadata,
} from "@codexhost/shared-contracts";
import { z } from "zod";

/**
 * Cross-Harness handoff metadata keyed by the derived target Thread ID.
 *
 * Stored separately from External Thread records so both official Codex and External
 * Harness targets persist handoff provenance uniformly across restarts.
 */

export const storedThreadHandoffV1Schema = z
  .object({
    targetThreadId: hostThreadIdSchema,
    handoff: threadHandoffMetadataSchema,
  })
  .strict();

export type StoredThreadHandoffV1 = z.infer<typeof storedThreadHandoffV1Schema>;

const storedThreadHandoffsFileV1Schema = z
  .object({
    formatVersion: z.literal(1),
    handoffs: z.array(storedThreadHandoffV1Schema),
  })
  .strict()
  .superRefine((file, context) => {
    const seen = new Set<string>();
    for (const [index, entry] of file.handoffs.entries()) {
      if (seen.has(entry.targetThreadId)) {
        context.addIssue({
          code: "custom",
          path: ["handoffs", index, "targetThreadId"],
          message: "A Thread can have only one handoff record",
        });
      }
      seen.add(entry.targetThreadId);
    }
  });

export function parseThreadHandoffs(value: unknown): StoredThreadHandoffV1[] {
  return storedThreadHandoffsFileV1Schema.parse(value).handoffs as StoredThreadHandoffV1[];
}

export async function readThreadHandoffsFile(
  file: string,
): Promise<Map<HostThreadId, ThreadHandoffMetadata>> {
  const value = await readHandoffFile(file);
  if (value === undefined) return new Map();
  const entries = parseThreadHandoffs(value);
  return new Map(entries.map(({ targetThreadId, handoff }) => [targetThreadId, handoff] as const));
}

export async function writeThreadHandoffsFile(
  file: string,
  handoffs: ReadonlyMap<HostThreadId, ThreadHandoffMetadata>,
): Promise<Map<HostThreadId, ThreadHandoffMetadata>> {
  const list: StoredThreadHandoffV1[] = [...handoffs.entries()].map(
    ([targetThreadId, handoff]) => ({ targetThreadId, handoff }),
  );
  const parsed = parseThreadHandoffs({ formatVersion: 1, handoffs: list });
  await writeHandoffFile(file, { formatVersion: 1, handoffs: parsed });
  return new Map(parsed.map(({ targetThreadId, handoff }) => [targetThreadId, handoff] as const));
}

export async function readHandoffFile(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function writeHandoffFile(
  file: string,
  value: unknown,
  beforeCommit?: () => Promise<void>,
): Promise<void> {
  const temp = `${file}.tmp-${randomUUID()}`;
  let handle: FileHandle | null = null;
  try {
    handle = await open(temp, "wx", constants.S_IRUSR | constants.S_IWUSR);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    // Prepare and sync the complete file before injecting into an existing Thread.
    await beforeCommit?.();
    await rename(temp, file);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}
