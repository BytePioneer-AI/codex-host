import type { RendererModelClient } from "./renderer-model-client.js";
import type { RendererMessageTarget } from "./renderer-manual-compaction.js";
import { restoreRpcThreadReferenceCapability } from "./renderer-thread-reference-persistence.js";

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Backfill missing native UI metadata only after the owning Host proves support. */
export function restoreThreadReferenceCapability(
  client: RendererModelClient,
  manager: unknown,
  isCurrent: () => boolean,
  messages: RendererMessageTarget | null = null,
): RendererModelClient {
  if (
    record(messages) &&
    record(messages.electronBridge) &&
    typeof messages.electronBridge.sendMessageFromView === "function"
  ) {
    return restoreRpcThreadReferenceCapability(client, messages, isCurrent);
  }
  if (!record(manager) || !record(manager.storage)) return client;
  const storage = manager.storage;
  const read = storage.readValue;
  const write = storage.writeValue;
  if (typeof read !== "function" || typeof write !== "function") return client;
  const inspect = client.inspectThread.bind(client);
  const checked = new Set<string>();
  const isMissing = (key: string): boolean => {
    try {
      return read.call(storage, key) === undefined;
    } catch {
      return false;
    }
  };
  const inspectThread: RendererModelClient["inspectThread"] = async (input) => {
    const key = `thread-reference-capability:${input.threadId}`;
    if (
      !isCurrent() ||
      (checked.has(input.threadId) && input.includeReferenceCapability !== true) ||
      !isMissing(key)
    ) {
      return inspect(input);
    }
    checked.add(input.threadId);
    // Older Hosts reject the optional field. Fall back once to normal inspection;
    // a missing capability must never break ownership or trigger polling.
    const result = await inspect({ ...input, includeReferenceCapability: true }).catch(() =>
      inspect(input),
    );
    if (
      result.owner === "codex" &&
      result.supportsThreadReferences === true &&
      isCurrent() &&
      isMissing(key)
    ) {
      try {
        write.call(storage, key, true);
      } catch {
        // Native persistence is optional; preserve successful ownership inspection.
      }
    }
    return result;
  };
  return Object.freeze({ ...client, inspectThread });
}
