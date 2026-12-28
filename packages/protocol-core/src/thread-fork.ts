import { redactDiagnosticSecrets, type HarnessError } from "@codexhost/harness-adapter";
import {
  hostTurnIdSchema,
  type HostTurnId,
  type JsonObject,
  type JsonRpcRequest,
} from "@codexhost/shared-contracts";

export interface DecodedThreadForkRequest {
  threadId: string;
  lastTurnId?: HostTurnId;
  beforeTurnId?: HostTurnId;
  path?: string;
  model?: string;
  modelProvider?: string;
  cwd?: string;
  excludeTurns: boolean;
  ephemeral?: boolean;
  /** Desktop's persistent Side Chat: a new Thread attached to the source, not a history copy. */
  attachToSource?: boolean;
  runtimeWorkspaceRoots?: string[];
  approvalPolicy?: string;
  sandbox?: string;
  serviceTier?: string;
}

export interface DecodedThreadRollbackRequest {
  threadId: string;
  numTurns: number;
}

export interface DecodedThreadRevertRequest {
  threadId: string;
  beforeTurnId: HostTurnId;
}

export interface ExternalThreadRpcError {
  code: number;
  message: string;
  /** Sanitized, bounded native failure detail for logs and Thread read diagnostics. */
  diagnostic?: string;
}

const EXTERNAL_DIAGNOSTIC_MESSAGE_LIMIT = 380;
const EXTERNAL_DIAGNOSTIC_STDERR_LIMIT = 380;
const HOME_ROOT = String.raw`(?:\b[A-Za-z]:[/\\]+Users[/\\]+|/(?:Users|home)/)`;
const HOME_PIECE = String.raw`[^/\\\s"]*[^/\\\s"']`;
// A home directory ends at its next path separator, or at the quote that closes a quoted path.
// An unquoted username spans spaces only when a separator, a quote or punctuation follows it; its
// last character is never an apostrophe, so a closing single quote stays outside the name.
const HOME_PATH_PATTERN = new RegExp(
  String.raw`(?:(?<=([\x22\x27\x60]))${HOME_ROOT}(?:(?![/\\]|\1).)+|${HOME_ROOT}(?:${HOME_PIECE}(?: +${HOME_PIECE})+?(?=[/\\"\x27\x60:,;])|${HOME_PIECE}))`,
  "gu",
);

function boundedDiagnosticPart(
  value: string | undefined,
  limit: number,
  keepTail: boolean,
): string | undefined {
  if (typeof value !== "string") return undefined;
  // Redact the complete text before bounding it: a secret cut by the limit is no longer recognized.
  const cleaned = redactDiagnosticSecrets(value)
    .replace(HOME_PATH_PATTERN, "[home]")
    .replace(/\s+/gu, " ")
    .trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= limit) return cleaned;
  return keepTail ? `…${cleaned.slice(-(limit - 1))}` : `${cleaned.slice(0, limit - 1)}…`;
}

function externalThreadFailureDiagnostic(error: HarnessError): string | undefined {
  const message = boundedDiagnosticPart(error.message, EXTERNAL_DIAGNOSTIC_MESSAGE_LIMIT, false);
  const stderr = boundedDiagnosticPart(error.stderrTail, EXTERNAL_DIAGNOSTIC_STDERR_LIMIT, true);
  if (!message && !stderr) return undefined;
  return [
    ...(message ? [`message: ${message}`] : []),
    ...(stderr ? [`stderr: ${stderr}`] : []),
  ].join(" | ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalText(
  params: Record<string, unknown>,
  name: string,
  options: { allowEmpty?: boolean } = {},
): string | undefined {
  const value = params[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || (!options.allowEmpty && value.length === 0)) {
    throw new Error(`thread/fork params.${name} must be text or null`);
  }
  return value;
}

function optionalBoolean(params: Record<string, unknown>, name: string): boolean | undefined {
  const value = params[name];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`thread/fork params.${name} must be boolean`);
  return value;
}

export function decodeThreadForkRequest(request: JsonRpcRequest): DecodedThreadForkRequest | null {
  if (request.method !== "thread/fork") return null;
  if (!isRecord(request.params)) throw new Error("thread/fork params must be an object");
  const params = request.params;
  const threadId = optionalText(params, "threadId");
  if (!threadId) throw new Error("thread/fork params.threadId must be non-empty text");
  const lastTurnText = optionalText(params, "lastTurnId");
  const beforeTurnText = optionalText(params, "beforeTurnId");
  if (lastTurnText && beforeTurnText) {
    throw new Error("thread/fork cannot combine lastTurnId and beforeTurnId");
  }
  const runtimeWorkspaceRoots = params.runtimeWorkspaceRoots;
  if (
    runtimeWorkspaceRoots !== undefined &&
    runtimeWorkspaceRoots !== null &&
    (!Array.isArray(runtimeWorkspaceRoots) ||
      runtimeWorkspaceRoots.some((root) => typeof root !== "string" || root.length === 0))
  ) {
    throw new Error("thread/fork params.runtimeWorkspaceRoots must be text paths or null");
  }
  const path = optionalText(params, "path", { allowEmpty: true });
  const ephemeral = optionalBoolean(params, "ephemeral");
  const attachToSource = optionalBoolean(params, "attachToSource");
  if (attachToSource && ephemeral) {
    throw new Error("thread/fork cannot combine attachToSource with ephemeral");
  }
  return {
    threadId,
    ...(lastTurnText ? { lastTurnId: hostTurnIdSchema.parse(lastTurnText) } : {}),
    ...(beforeTurnText ? { beforeTurnId: hostTurnIdSchema.parse(beforeTurnText) } : {}),
    ...(path ? { path } : {}),
    ...optionalField(params, "model"),
    ...optionalField(params, "modelProvider"),
    ...optionalField(params, "cwd"),
    excludeTurns: optionalBoolean(params, "excludeTurns") ?? false,
    ...(ephemeral !== undefined ? { ephemeral } : {}),
    ...(attachToSource ? { attachToSource } : {}),
    ...(Array.isArray(runtimeWorkspaceRoots)
      ? { runtimeWorkspaceRoots: runtimeWorkspaceRoots as string[] }
      : {}),
    ...optionalField(params, "approvalPolicy"),
    ...optionalField(params, "sandbox"),
    ...optionalField(params, "serviceTier"),
  };
}

export function decodeThreadRevertRequest(
  request: JsonRpcRequest,
): DecodedThreadRevertRequest | null {
  if (request.method !== "thread/revert") return null;
  if (!isRecord(request.params)) throw new Error("thread/revert params must be an object");
  const { threadId, beforeTurnId } = request.params;
  if (typeof threadId !== "string" || threadId.length === 0) {
    throw new Error("thread/revert params.threadId must be non-empty text");
  }
  if (typeof beforeTurnId !== "string" || beforeTurnId.length === 0) {
    throw new Error("thread/revert params.beforeTurnId must be non-empty text");
  }
  return { threadId, beforeTurnId: hostTurnIdSchema.parse(beforeTurnId) };
}

export function decodeThreadRewindRequest(
  request: JsonRpcRequest,
): DecodedThreadRevertRequest | null {
  if (request.method !== "codexhost/thread/rewind") return null;
  if (!isRecord(request.params))
    throw new Error("codexhost/thread/rewind params must be an object");
  const { threadId, beforeTurnId } = request.params;
  if (typeof threadId !== "string" || threadId.length === 0) {
    throw new Error("codexhost/thread/rewind params.threadId must be non-empty text");
  }
  if (typeof beforeTurnId !== "string" || beforeTurnId.length === 0) {
    throw new Error("codexhost/thread/rewind params.beforeTurnId must be non-empty text");
  }
  return { threadId, beforeTurnId: hostTurnIdSchema.parse(beforeTurnId) };
}

export function decodeThreadRollbackRequest(
  request: JsonRpcRequest,
): DecodedThreadRollbackRequest | null {
  if (request.method !== "thread/rollback") return null;
  if (!isRecord(request.params)) throw new Error("thread/rollback params must be an object");
  const { threadId, numTurns } = request.params;
  if (typeof threadId !== "string" || threadId.length === 0) {
    throw new Error("thread/rollback params.threadId must be non-empty text");
  }
  if (!Number.isSafeInteger(numTurns) || (numTurns as number) <= 0) {
    throw new Error("thread/rollback params.numTurns must be a positive safe integer");
  }
  return { threadId, numTurns: numTurns as number };
}

function optionalField<Name extends string>(
  params: Record<string, unknown>,
  name: Name,
): Partial<Record<Name, string>> {
  const value = optionalText(params, name);
  return value === undefined ? {} : ({ [name]: value } as Partial<Record<Name, string>>);
}

export function mapExternalThreadHarnessError(
  error: HarnessError,
  operation: "create" | "read" | "resume" | "fork" | "turn",
): ExternalThreadRpcError {
  switch (error.code) {
    case "invalidRequest":
      return { code: -32602, message: `External Thread ${operation} request is invalid` };
    case "sessionBusy":
      return {
        code: -32072,
        message:
          operation === "resume"
            ? "External Native Session is busy. Close it in the other client or wait for its active operation to finish, then retry."
            : "External Thread has an active operation",
      };
    case "unsupported":
      return { code: -32076, message: `External Harness does not support ${operation}` };
    case "sessionNotFound":
      return { code: -32079, message: "External Native Session is unavailable" };
    case "checkpointNotFound":
      return { code: -32080, message: "External Fork Checkpoint is unavailable" };
    case "credentialAccessRequired":
      return { code: -32077, message: error.message };
    case "rateLimited":
      return { code: -32077, message: "External Harness rate limit reached" };
    case "quotaExhausted":
      return { code: -32077, message: "External Harness quota exhausted" };
    case "notInstalled":
      return {
        code: -32077,
        message: "External Harness CLI is not installed. Install it and retry.",
      };
    case "authenticationRequired":
      return {
        code: -32077,
        message: "External Harness requires authentication. Sign in to its CLI and retry.",
      };
    case "configurationRequired":
      return {
        code: -32077,
        message: "External Harness requires configuration. Check its CLI settings and retry.",
      };
    case "unavailable":
      return { code: -32077, message: "External Harness is unavailable" };
    case "nativeFailure":
    case "protocolError":
    case "processExited":
    case "internalError":
    case "invalidState": {
      const diagnostic = externalThreadFailureDiagnostic(error);
      return {
        code: -32076,
        message: `External Thread ${operation} failed`,
        ...(diagnostic ? { diagnostic } : {}),
      };
    }
  }
}

export function threadRevertResult(thread: JsonObject): JsonObject {
  return { thread: { ...thread, turns: [] } };
}

export function threadRollbackResult(thread: JsonObject): JsonObject {
  return { thread };
}

export function threadForkResult(
  thread: JsonObject,
  input: {
    model: string;
    cwd: string;
    runtimeWorkspaceRoots?: string[];
    approvalPolicy?: string;
    sandbox: JsonObject;
    serviceTier?: string;
  },
): JsonObject {
  return {
    thread,
    model: input.model,
    modelProvider: "codexhost",
    serviceTier: input.serviceTier ?? null,
    cwd: input.cwd,
    runtimeWorkspaceRoots: input.runtimeWorkspaceRoots ?? [],
    instructionSources: [],
    approvalPolicy: input.approvalPolicy ?? "never",
    approvalsReviewer: "user",
    sandbox: input.sandbox,
    activePermissionProfile: null,
    reasoningEffort: "medium",
    multiAgentMode: "explicitRequestOnly",
  };
}
