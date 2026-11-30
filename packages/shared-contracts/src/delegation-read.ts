import { z } from "zod";

/** Serialized Controller replies are bounded independently of Turn-range reads. */
export const REMOTE_THREAD_REPLY_MAX_BYTES = 16 * 1024 * 1024;
export const REMOTE_THREAD_READ_TIMEOUT_MS = 35_000;
export const REMOTE_THREAD_CONTROL_TIMEOUT_MS = 40_000;

/** Read-only, Host-local operation. Remote routing is performed by the caller. */
export const DELEGATION_READ_METHOD = "codexhost/thread/delegation-read";
export const THREAD_REFERENCE_CONTEXT_CAPABILITY_METHOD =
  "codexhost/thread/reference-context/capability";
/** Per-submission Desktop connection identity; never a machine-global Host alias. */
export const THREAD_REFERENCE_SOURCE_HOST_PARAM = "codexhostSourceHostId";

export function isDesktopSshHostId(hostId: unknown): hostId is `remote-ssh${string}` {
  return (
    typeof hostId === "string" &&
    hostId.length <= 1024 &&
    /^remote-ssh(?:-[^:\x00-\x20\x7f]+)?:[^\x00-\x20\x7f]+$/u.test(hostId)
  );
}

export function threadReferenceSourceHost(params: Record<string, unknown>): string | undefined {
  const direct = params[THREAD_REFERENCE_SOURCE_HOST_PARAM];
  if (typeof direct === "string") return direct;
  const context = params.additionalContext;
  if (!context || typeof context !== "object") return undefined;
  const source = (context as Record<string, unknown>)[THREAD_REFERENCE_SOURCE_HOST_PARAM];
  if (!source || typeof source !== "object") return undefined;
  const { kind, value } = source as Record<string, unknown>;
  return kind === "application" && isDesktopSshHostId(value) ? value : undefined;
}
export const delegationReadParamsSchema = z.strictObject({
  threadId: z.string().min(1).max(1024),
  view: z.enum(["result", "messages"]),
  from: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  to: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
});
export type DelegationReadParams = z.infer<typeof delegationReadParamsSchema>;
