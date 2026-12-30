import { readFile, stat } from "node:fs/promises";

const snapshotUrl = new URL("./usage.json", import.meta.url);
const sourceId = "snapshot";

async function fingerprint(signal) {
  signal.throwIfAborted();
  const { size, mtimeNs, ctimeNs, ino } = await stat(snapshotUrl, { bigint: true });
  signal.throwIfAborted();
  return `${size}:${mtimeNs}:${ctimeNs}:${ino}`;
}

function sourceChanged() {
  return Object.assign(new Error("Usage snapshot changed"), {
    code: "HARNESS_USAGE_SOURCE_CHANGED",
  });
}

export function createUsageStatisticsAdapter() {
  let listedFingerprint;

  return {
    harnessId: "snapshot-usage-example",
    usageStatistics: {
      async listSources(signal) {
        listedFingerprint = await fingerprint(signal);
        return [{ id: sourceId, fingerprint: listedFingerprint }];
      },

      async readSource(id, signal) {
        if (id !== sourceId) throw new Error("Unknown usage source");
        const expected = listedFingerprint;
        if ((await fingerprint(signal)) !== expected) throw sourceChanged();
        const bytes = await readFile(snapshotUrl, { signal });
        if ((await fingerprint(signal)) !== expected) throw sourceChanged();

        const requests = new Map();
        for (const {
          id: requestId,
          occurredAtMs,
          model,
          inputTokens,
          outputTokens,
          cachedInputTokens,
          cacheWriteInputTokens,
        } of JSON.parse(bytes.toString("utf8"))) {
          requests.set(requestId, {
            id: requestId,
            occurredAtMs,
            inputTokens,
            outputTokens,
            ...(model === undefined ? {} : { model }),
            ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
            ...(cacheWriteInputTokens === undefined ? {} : { cacheWriteInputTokens }),
          });
        }
        return [...requests.values()];
      },
    },
    async close() {},
  };
}
