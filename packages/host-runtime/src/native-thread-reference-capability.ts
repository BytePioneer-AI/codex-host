import { openNativeRollout } from "./native-rollout.js";
const REFERENCE_READ_TIMEOUT_MS = 2_000;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Read only bounded session metadata, never transcript text or a client-supplied path. */
export async function nativeThreadSupportsReferences(input: {
  codexHome: string;
  threadId: string;
  readThread(): Promise<unknown>;
}): Promise<boolean> {
  try {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const response = await Promise.race([
      input.readThread(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), REFERENCE_READ_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    const result = record(response) && record(response.result) ? response.result : null;
    const thread = result && record(result.thread) ? result.thread : null;
    if (thread?.id !== input.threadId || typeof thread.path !== "string") return false;
    const rollout = await openNativeRollout(input.codexHome, input.threadId, thread.path);
    if (!rollout) return false;
    const { file, metadata } = rollout;
    try {
      if (!Array.isArray(metadata.dynamic_tools)) return false;
      return metadata.dynamic_tools.some((tool: unknown) => {
        if (!record(tool)) return false;
        if (tool.type === "namespace") {
          return (
            tool.name === "codex_app" &&
            Array.isArray(tool.tools) &&
            tool.tools.some((item: unknown) => record(item) && item.name === "read_thread")
          );
        }
        return tool.name === "read_thread";
      });
    } finally {
      await file.close();
    }
  } catch {
    // Unknown, old-format, or inaccessible metadata must not enable a capability.
    return false;
  }
}
