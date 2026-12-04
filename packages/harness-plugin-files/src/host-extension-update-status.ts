import { z } from "zod";
import {
  DESKTOP_EXTENSION_LIMIT,
  HOST_EXTENSION_OPERATION_ERROR_MAX_LENGTH,
  hostExtensionIdSchema,
  hostExtensionOperationStatusSchema,
  type HostExtensionOperationStatus,
} from "@codexhost/shared-contracts";
import {
  hostExtensionsRoot,
  ifMissing,
  readHostFile,
  storeRoot,
  utf8,
  withHostExtensionWrite,
  writePrivateExtensionFile,
} from "./host-extension-io.js";

const UPDATE_STATUS_FILE = ".update-status.json";
const MAX_UPDATE_STATUS_BYTES = 64 * 1024;

type PersistedFailedOperation = Extract<HostExtensionOperationStatus, { state: "failed" }>;

const persistedFailedOperationSchema = z.object({
  state: z.literal("failed"),
  targetVersion: z.string().trim().min(1).max(128).optional(),
  startedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  error: z.string().min(1).max(HOST_EXTENSION_OPERATION_ERROR_MAX_LENGTH),
  interruptedByShutdown: z.boolean().optional(),
});

const persistedUpdateStatusFileSchema = z.object({
  version: z.literal(1),
  entries: z.record(hostExtensionIdSchema, persistedFailedOperationSchema),
});

function emptyFile(): { version: 1; entries: Record<string, PersistedFailedOperation> } {
  return { version: 1, entries: {} };
}

async function readAt(root: string): Promise<Record<string, PersistedFailedOperation>> {
  const parsed = await ifMissing(async () =>
    persistedUpdateStatusFileSchema.parse(
      JSON.parse(
        utf8.decode(await readHostFile(root, UPDATE_STATUS_FILE, MAX_UPDATE_STATUS_BYTES)),
      ),
    ),
  );
  return parsed ? { ...parsed.entries } : {};
}

function boundedEntries(
  entries: Record<string, PersistedFailedOperation>,
): Record<string, PersistedFailedOperation> {
  const rows = Object.entries(entries);
  if (rows.length <= DESKTOP_EXTENSION_LIMIT) return entries;
  rows.sort(([, a], [, b]) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return Object.fromEntries(rows.slice(0, DESKTOP_EXTENSION_LIMIT));
}

export async function readHostExtensionUpdateStatuses(
  dataDir: string,
): Promise<Record<string, PersistedFailedOperation>> {
  const root = await ifMissing(() => storeRoot(hostExtensionsRoot(dataDir), false));
  if (!root) return {};
  return readAt(root).catch(() => ({}));
}

export async function saveHostExtensionUpdateStatuses(
  dataDir: string,
  mutate: (entries: Record<string, PersistedFailedOperation>) => boolean,
): Promise<void> {
  await withHostExtensionWrite(dataDir, async (root, assertLocked) => {
    const entries = await readAt(root).catch(() => emptyFile().entries);
    if (!mutate(entries)) return;
    const next = persistedUpdateStatusFileSchema.parse({
      version: 1,
      entries: boundedEntries(entries),
    });
    // Validate each entry against the shared contract schema as well.
    for (const value of Object.values(next.entries)) {
      hostExtensionOperationStatusSchema.parse(value);
    }
    await writePrivateExtensionFile(root, UPDATE_STATUS_FILE, JSON.stringify(next), assertLocked);
  });
}
