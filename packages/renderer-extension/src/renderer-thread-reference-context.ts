import {
  isDesktopSshHostId,
  THREAD_REFERENCE_CONTEXT_CAPABILITY_METHOD,
  THREAD_REFERENCE_SOURCE_HOST_PARAM,
} from "@codexhost/shared-contracts";
import type { RendererHostRouting } from "@codexhost/desktop-control/renderer-bindings";

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function captureThreadReferenceGeneration(
  routing: Pick<RendererHostRouting, "connectionGeneration"> | undefined,
  hostId: string,
): () => boolean {
  const expected = routing?.connectionGeneration?.(hostId);
  return () => {
    const current = routing?.connectionGeneration?.(hostId);
    return (
      expected !== null &&
      current !== null &&
      current?.owner === expected?.owner &&
      current?.revision === expected?.revision
    );
  };
}

export async function supportsThreadReferenceContext(
  send: (method: string, params: unknown) => unknown,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      send(THREAD_REFERENCE_CONTEXT_CAPABILITY_METHOD, {}),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 1_500);
      }),
    ]);
    return record(result) && result.threadReferenceContext === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Capture the submitting connection, not the selected Composer or another window. */
export function createThreadReferenceContext(
  manager: unknown,
  hostId: string,
  isCurrent: () => boolean,
  readRouting?: () => RendererHostRouting | undefined,
): (params: unknown, send: (params: unknown) => unknown) => unknown {
  // Keep the object identity used by attachment preparation stable across retries.
  const prepared = new WeakMap<object, Record<string, unknown>>();
  return (params, send) => {
    if (
      hostId === "local" ||
      !record(manager) ||
      typeof manager.getConversation !== "function" ||
      !record(params) ||
      typeof params.threadId !== "string"
    )
      return send(params);
    const conversation: unknown = manager.getConversation.call(manager, params.threadId);
    if (!record(conversation) || conversation.id !== params.threadId) return send(params);
    const external = conversation.modelProvider === "codexhost";
    if (!external && !isDesktopSshHostId(hostId)) return send(params);
    const forward = (supported: boolean) => {
      if (!isCurrent()) throw new Error("Thread reference connection is no longer available");
      if (!supported) return send(params);
      let result = prepared.get(params);
      if (!result) {
        result = { ...params, [THREAD_REFERENCE_SOURCE_HOST_PARAM]: hostId };
        prepared.set(params, result);
      }
      return send(result);
    };
    const request = manager.sendRequest;
    if (external) return forward(true);
    if (!isCurrent()) throw new Error("Thread reference connection is no longer available");
    const isSameGeneration = captureThreadReferenceGeneration(readRouting?.(), hostId);
    return typeof request === "function"
      ? supportsThreadReferenceContext((method, input) =>
          request.call(manager, method, input),
        ).then((supported) => forward(supported && isSameGeneration()))
      : forward(false);
  };
}
