import type { HarnessError, HostCommand } from "@codexhost/harness-adapter";

import { ModernModelCatalogError } from "./catalog.js";
import { ModernCommandError } from "./commands.js";
import { ModernConfigurationError, modernConfigurationHarnessError } from "./configuration.js";
import { ModernControlStoreError } from "./control-store.js";
import { ModernEventGatewayError } from "./event-gateway.js";
import { ModernHistoryError } from "./history.js";
import { ModernJournalDesyncError, ModernJournalError } from "./journal.js";
import { ModernRemoteConnectionError } from "./remote-connection.js";
import {
  redactModernCredential,
  sanitizeModernRemoteFailure,
  type ModernRemoteFailure,
} from "./wire.js";

export function remoteFailure(endpoint: string, failure: ModernRemoteFailure): HarnessError {
  const safe = sanitizeModernRemoteFailure(failure);
  return nativeFailure(safe.code, `DeepSeek Harness ${endpoint} failed: ${safe.message}`);
}

export function nativeFailure(nativeCode: string, message: string): HarnessError {
  const code =
    nativeCode === "session/not-found"
      ? "sessionNotFound"
      : nativeCode === "session/agent-busy"
        ? "sessionBusy"
        : nativeCode.includes("auth")
          ? "authenticationRequired"
          : "nativeFailure";
  return {
    code,
    message: redactModernCredential(message),
    retryable: code === "sessionBusy",
    diagnostic: redactModernCredential(nativeCode),
  };
}

export function journalFailure(error: unknown): HarnessError {
  if (error instanceof ModernRemoteConnectionError) {
    const code = error.code === "cancelled" ? "unavailable" : error.code;
    return sanitizedHarnessError({
      code,
      message: error.message,
      retryable: code === "unavailable" || code === "processExited",
      diagnostic: error.nativeCode ?? error.code,
    });
  }
  if (error instanceof ModernJournalError) {
    if (error.code === "remoteError" && error.nativeCode) {
      return nativeFailure(error.nativeCode, error.message);
    }
    const code =
      error.code === "authenticationRequired" ||
      error.code === "notInstalled" ||
      error.code === "processExited"
        ? error.code
        : error.code === "protocolError" || error.code === "limitExceeded"
          ? "protocolError"
          : error.code === "remoteError"
            ? "nativeFailure"
            : "unavailable";
    return sanitizedHarnessError({
      code,
      message: error.message,
      retryable: code === "unavailable" || code === "processExited",
      diagnostic: error.code,
    });
  }
  return protocolError(error, "DeepSeek Harness journal failed");
}

export function isRecoverableJournalFailure(error: unknown): boolean {
  return (
    error instanceof ModernJournalDesyncError ||
    (error instanceof ModernJournalError && error.code === "unavailable")
  );
}

export function sessionCloseFailure(stopFailure: unknown, cleanupFailure: unknown): unknown {
  if (stopFailure === undefined) {
    return cleanupFailure;
  }
  const stopMessage =
    stopFailure instanceof Error ? stopFailure.message : "Native stop or persistence failed";
  const cleanupMessage =
    cleanupFailure instanceof Error ? cleanupFailure.message : "Session cleanup failed";
  return new AggregateError(
    [stopFailure, cleanupFailure],
    redactModernCredential(
      `DeepSeek Harness Session close failed: ${stopMessage}; ${cleanupMessage}`,
    ),
  );
}

export function unavailableError(error: unknown, message: string, retryable = true): HarnessError {
  const detail = error instanceof Error ? error.message : String(error);
  return {
    code: "unavailable",
    message: redactModernCredential(`${message}: ${detail}`),
    retryable,
  };
}

export function protocolError(error: unknown, message: string): HarnessError {
  if (error instanceof ModernHistoryError) {
    return {
      code: "protocolError",
      message: redactModernCredential(error.message),
      retryable: false,
    };
  }
  return {
    code: "protocolError",
    message: redactModernCredential(
      `${message}: ${error instanceof Error ? error.message : String(error)}`,
    ),
    retryable: false,
  };
}

export function sanitizedHarnessError(error: HarnessError): HarnessError {
  return {
    ...error,
    message: redactModernCredential(error.message),
    ...(error.diagnostic ? { diagnostic: redactModernCredential(error.diagnostic) } : {}),
    ...(error.stderrTail ? { stderrTail: redactModernCredential(error.stderrTail) } : {}),
  };
}

export function closedError(): HarnessError {
  return {
    code: "invalidState",
    message: "DeepSeek Harness Session is closed",
    retryable: false,
  };
}

export function invalidState(message: string): HarnessError {
  return { code: "invalidState", message, retryable: false };
}

export function busyError(operation: string): HarnessError {
  return {
    code: "sessionBusy",
    message: `DeepSeek Harness Session cannot ${operation} while another operation is active`,
    retryable: true,
  };
}

export class ModernCatalogRefreshError extends Error {
  constructor(readonly harnessError: HarnessError) {
    super(harnessError.message);
    this.name = "ModernCatalogRefreshError";
  }
}

export function catalogRefreshError(error: unknown): HarnessError {
  if (error instanceof ModernModelCatalogError) {
    const code: HarnessError["code"] =
      error.code === "authenticationRequired" ||
      error.code === "notInstalled" ||
      error.code === "processExited" ||
      error.code === "protocolError" ||
      error.code === "unavailable"
        ? error.code
        : error.code === "remoteError"
          ? "nativeFailure"
          : error.code === "limitExceeded"
            ? "protocolError"
            : "unavailable";
    return sanitizedHarnessError({
      code,
      message: error.message,
      retryable: code === "unavailable" || code === "nativeFailure",
      ...(error.nativeCode ? { diagnostic: error.nativeCode } : {}),
    });
  }
  return sanitizedHarnessError({
    code: "unavailable",
    message:
      error instanceof Error && error.message.length > 0
        ? error.message
        : "DeepSeek Harness model catalog refresh failed",
    retryable: true,
  });
}

export function configurationOrProtocolError(error: unknown, message: string): HarnessError {
  if (error instanceof ModernCatalogRefreshError) {
    return sanitizedHarnessError(error.harnessError);
  }
  if (error instanceof ModernConfigurationError) {
    return sanitizedHarnessError(modernConfigurationHarnessError(error));
  }
  if (error instanceof ModernControlStoreError) {
    const code =
      error.code === "protocolError" || error.code === "resourceLimit"
        ? "protocolError"
        : error.code === "closed" || error.code === "detached"
          ? "invalidState"
          : "unavailable";
    return sanitizedHarnessError({
      code,
      message: error.message,
      retryable: code === "unavailable",
      diagnostic: error.code,
    });
  }
  return protocolError(error, message);
}

export function configurationFailureRequiresSessionFault(error: unknown): boolean {
  if (error instanceof ModernCatalogRefreshError) return false;
  if (error instanceof ModernConfigurationError) {
    return ![
      "invalidRequest",
      "remoteError",
      "unsupported",
      "authenticationRequired",
      "notInstalled",
      "cancelled",
    ].includes(error.code);
  }
  return !(error instanceof ModernControlStoreError && error.code === "cancelled");
}

export function commandHarnessError(error: unknown): HarnessError {
  if (!(error instanceof ModernCommandError)) {
    return {
      code: "unavailable",
      message: "DeepSeek Harness command request failed",
      retryable: true,
    };
  }
  if (error.code === "remoteError" && error.nativeCode) {
    return nativeFailure(error.nativeCode, error.message);
  }
  const code =
    error.code === "authenticationRequired" ||
    error.code === "notInstalled" ||
    error.code === "processExited" ||
    error.code === "protocolError" ||
    error.code === "unavailable"
      ? error.code
      : error.code === "limitExceeded"
        ? "protocolError"
        : error.code === "cancelled"
          ? "unavailable"
          : "nativeFailure";
  return sanitizedHarnessError({
    code,
    message: error.message,
    retryable: code === "unavailable" || code === "processExited",
    ...(error.nativeCode ? { diagnostic: error.nativeCode } : {}),
  });
}

export function commandFailureRequiresSessionFault(error: unknown): boolean {
  return (
    error instanceof ModernCommandError &&
    ["limitExceeded", "processExited", "protocolError", "unavailable"].includes(error.code)
  );
}

export function eventGatewayHarnessError(error: unknown): HarnessError {
  if (error instanceof TypeError) {
    return {
      code: "invalidRequest",
      message: redactModernCredential(error.message),
      retryable: false,
    };
  }
  if (!(error instanceof ModernEventGatewayError)) {
    return unavailableError(error, "DeepSeek Harness Interaction failed");
  }
  const code =
    error.code === "closed"
      ? "invalidState"
      : error.code === "protocolError" || error.code === "resourceLimit"
        ? "protocolError"
        : error.code === "remoteError"
          ? "nativeFailure"
          : "unavailable";
  return sanitizedHarnessError({
    code,
    message: error.message,
    retryable: code === "unavailable",
    ...(error.nativeCode ? { diagnostic: error.nativeCode } : {}),
  });
}

export function eventGatewayFailureRequiresSessionFault(error: unknown): boolean {
  return (
    error instanceof ModernEventGatewayError &&
    ["protocolError", "resourceLimit"].includes(error.code)
  );
}

export function unsupportedError(command: HostCommand["type"]): HarnessError {
  return {
    code: "unsupported",
    message: `DeepSeek Harness Modern protocol does not yet support '${command}'`,
    retryable: false,
  };
}
