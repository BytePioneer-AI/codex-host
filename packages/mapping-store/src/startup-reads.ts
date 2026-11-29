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
