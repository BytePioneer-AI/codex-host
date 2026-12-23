import { hostThreadIdSchema, type HostThreadId } from "@codexhost/shared-contracts";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, rename, rm, type FileHandle } from "node:fs/promises";
import { ZodError, z } from "zod";

const isoDateSchema = z.string().refine((value) => !Number.isNaN(Date.parse(value)), {
  message: "Timestamp must be an ISO date",
});

export const storedThreadTreePlacementV1Schema = z
  .object({
    hostThreadId: hostThreadIdSchema,
    parentThreadId: hostThreadIdSchema,
    placedAt: isoDateSchema,
  })
  .strict()
  .refine((entry) => entry.hostThreadId !== entry.parentThreadId, {
    path: ["parentThreadId"],
    message: "Thread tree placement cannot reference itself as parent",
  });

export type StoredThreadTreePlacementV1 = z.infer<typeof storedThreadTreePlacementV1Schema>;

const storedThreadTreePlacementsFileV1Schema = z
  .object({
    formatVersion: z.literal(1),
    placements: z.array(storedThreadTreePlacementV1Schema),
  })
  .strict()
  .refine(
    ({ placements }) =>
      new Set(placements.map((entry) => entry.hostThreadId)).size === placements.length,
    "A Thread can have only one manual tree placement",
  );

function systemErrorCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

export function isThreadTreePlacementParseError(error: unknown): boolean {
  return error instanceof SyntaxError || error instanceof ZodError;
}

export async function readThreadTreePlacementsFile(
  file: string,
): Promise<Map<HostThreadId, StoredThreadTreePlacementV1>> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (systemErrorCode(error) === "ENOENT") return new Map();
    throw error;
  }
  const parsed = storedThreadTreePlacementsFileV1Schema.parse(JSON.parse(raw));
  return new Map(parsed.placements.map((entry) => [entry.hostThreadId, entry]));
}

export async function writeThreadTreePlacementsFile(
  file: string,
  placements: ReadonlyMap<HostThreadId, StoredThreadTreePlacementV1>,
): Promise<Map<HostThreadId, StoredThreadTreePlacementV1>> {
  const ordered = [...placements.values()].sort((a, b) =>
    a.hostThreadId.localeCompare(b.hostThreadId),
  );
  const parsed = storedThreadTreePlacementsFileV1Schema.parse({
    formatVersion: 1,
    placements: ordered,
  });
  const temp = `${file}.tmp-${randomUUID()}`;
  let handle: FileHandle | null = null;
  try {
    handle = await open(temp, "wx", constants.S_IRUSR | constants.S_IWUSR);
    await handle.writeFile(`${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temp, file);
    return new Map(parsed.placements.map((entry) => [entry.hostThreadId, entry]));
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}
