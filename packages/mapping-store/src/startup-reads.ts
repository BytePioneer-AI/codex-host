import { rename } from "node:fs/promises";
import path from "node:path";

const STARTUP_READ_BATCH_SIZE = 8;

/** Read ahead without changing the directory enumeration order used for recovery and indexing. */
export async function* readStartupBatches<T>(
  names: readonly string[],
  read: (name: string) => Promise<T>,
): AsyncGenerator<T> {
  for (let offset = 0; offset < names.length; offset += STARTUP_READ_BATCH_SIZE) {
    const batch = names.slice(offset, offset + STARTUP_READ_BATCH_SIZE);
    // A failed read must not release store.lock while other reads are still in flight.
    const results = await Promise.allSettled(batch.map(async (name) => read(name)));
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      yield result.value;
    }
  }
}

/** Read an optional presentation JSON file, quarantining corrupt content without blocking startup. */
export async function readOptionalPresentationFile<T>(
  file: string,
  quarantineDirectory: string,
  quarantineName: string,
  nowMs: number,
  read: (file: string) => Promise<T>,
  fallback: () => T,
  shouldQuarantine: (error: unknown) => boolean = () => true,
): Promise<T> {
  try {
    return await read(file);
  } catch (error) {
    if (!shouldQuarantine(error)) throw error;
    await rename(file, path.join(quarantineDirectory, `${quarantineName}.${nowMs}.invalid`)).catch(
      () => undefined,
    );
    return fallback();
  }
}
