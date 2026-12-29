/** Pure error classification helpers shared by Workspace navigation and session opening. */
import type { SessionCreateError } from "@deepseek-ai/dsh-api-session-controller/client";
import type { HiddenRelatedThread, SessionCreationFailureReason } from "./navigation.ts";

/**
 * `error` as the Session Controller's creation failure, or undefined when it
 * is not one. Client plugin bundles do not share error-class identity, so the
 * name decides.
 */
export function sessionCreateErrorOf(error: unknown): SessionCreateError | undefined {
  return error instanceof Error && error.name === "SessionCreateError"
    ? (error as SessionCreateError)
    : undefined;
}

export function hiddenRelatedThreadOf(
  error: unknown,
  sessionId: string,
): HiddenRelatedThread | undefined {
  if (remoteFailureCode(error) !== "session/related-thread-hidden") return undefined;
  const details =
    typeof error === "object" && error !== null && "details" in error
      ? (error as { details?: unknown }).details
      : undefined;
  const target =
    typeof details === "object" && details !== null && "relatedThread" in details
      ? (details as { relatedThread?: unknown }).relatedThread
      : undefined;
  const reason =
    typeof details === "object" &&
    details !== null &&
    "reason" in details &&
    typeof (details as { reason?: unknown }).reason === "string"
      ? (details as { reason: string }).reason
      : undefined;
  if (typeof target !== "object" || target === null) {
    return {
      kind: "unavailable",
      childId: sessionId,
      ...(reason ? { reason } : {}),
    };
  }
  const record = target as Record<string, unknown>;
  if (
    typeof record.hostId === "string" &&
    typeof record.parentId === "string" &&
    typeof record.childId === "string" &&
    (record.kind === "subagent" || record.kind === "sidechat")
  ) {
    return {
      hostId: record.hostId,
      parentId: record.parentId,
      childId: record.childId,
      kind: record.kind,
    };
  }
  return {
    kind: "unavailable",
    childId: sessionId,
    ...(reason ? { reason } : {}),
  };
}

export function remoteFailureCode(error: unknown): unknown {
  if (
    typeof error === "object" &&
    error !== null &&
    "isDSHRemoteError" in error &&
    error.isDSHRemoteError === true &&
    "code" in error
  )
    return error.code;
}

export function isMissingSessionError(error: unknown): boolean {
  const code = remoteFailureCode(error);
  return (
    code === "session/not-found" ||
    code === "session/related-thread-hidden" ||
    code === "remote/not-found" ||
    code === "remote/identity-invalid"
  );
}

export class WorkspaceRequiredError extends Error {
  override readonly name = "WorkspaceRequiredError";

  constructor() {
    super("This Host requires a Workspace.");
  }
}

/** Map a creation failure to a product-facing failure category without leaking wire codes. */
export function classifyCreationFailure(error: unknown): SessionCreationFailureReason {
  const refused = sessionCreateErrorOf(error);
  const code: string | undefined = refused?.rpcError.code;
  if (code === "host/no-harness") return "no-harness";
  if (error instanceof WorkspaceRequiredError) return "workspace-required";
  return "unknown";
}

/** Extract a clean failure detail without wire-code prefixes for unknown creation errors. */
export function creationFailureDetail(error: unknown): string | undefined {
  const refused = sessionCreateErrorOf(error);
  const raw =
    refused !== undefined
      ? refused.rpcError.message
      : error instanceof Error
        ? error.message
        : String(error);
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * The words a failed Session creation is reported in: a Host refusal keeps its
 * stable code and message; any other failure keeps its own message.
 */
export function creationFailureMessage(error: unknown): string {
  const refused = sessionCreateErrorOf(error);
  if (refused !== undefined) return `${refused.rpcError.code}: ${refused.rpcError.message}`;
  return error instanceof Error ? error.message : String(error);
}
