import {
  CODEX_STATUS_METHOD,
  harnessIdSchema,
  type CodexStatusResult,
  type CodexhostError,
} from "@codexhost/shared-contracts";
import type { RendererAgentAvailability } from "./agent-selection-state.js";
import type { RendererModelClient } from "./renderer-model-client.js";
import { isUnsupportedMethod, RendererMethodUnavailableError } from "./renderer-request-sender.js";
import type { RendererConnectionCodexSnapshot } from "./settings/connections-page.js";

export function codexSnapshotFromStatus(
  status: CodexStatusResult,
): RendererConnectionCodexSnapshot {
  if (status.status === "ready") {
    return {
      availability: "ready",
      status,
      error: null,
    };
  }
  if (status.status === "notInstalled") {
    return {
      availability: "notInstalled",
      status,
      error: null,
    };
  }
  if (status.status === "authenticationRequired") {
    return {
      availability: "error",
      status,
      error: {
        code: "authenticationRequired",
        message: status.errorMessage ?? "Codex login is required.",
        retryable: true,
      },
    };
  }
  if (status.status === "outdated") {
    const version = status.rejectedCandidate?.version ?? status.version ?? "unknown";
    return {
      availability: "error",
      status,
      error: {
        code: "unavailable",
        message:
          status.errorMessage ??
          `Codex CLI ${version} is older than minimum required ${status.minimumVersion}.`,
        retryable: false,
      },
    };
  }
  return {
    availability: "error",
    status,
    error: {
      code: "unavailable",
      message: status.errorMessage ?? "Codex is unavailable.",
      retryable: true,
    },
  };
}

function errorFromInspection(
  error:
    | {
        code: CodexhostError["code"];
        message: string;
        retryable: boolean;
        diagnostic?: string | undefined;
        stage?: CodexhostError["stage"] | undefined;
        durationMs?: number | undefined;
        stderrTail?: string | undefined;
      }
    | undefined,
): CodexhostError | null {
  if (!error) return null;
  return {
    code: error.code,
    message: error.message,
    retryable: error.retryable,
    ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}),
    ...(error.stage ? { stage: error.stage } : {}),
    ...(error.durationMs !== undefined ? { durationMs: error.durationMs } : {}),
    ...(error.stderrTail ? { stderrTail: error.stderrTail } : {}),
  };
}

export async function inspectCodexConnection(
  client: Pick<RendererModelClient, "inspectCodexStatus" | "inspectHarness">,
  refresh: boolean,
): Promise<RendererConnectionCodexSnapshot | null> {
  if (!client.inspectCodexStatus) return null;
  try {
    const status = await client.inspectCodexStatus({ refresh }, { priority: "background" });
    return codexSnapshotFromStatus(status);
  } catch (error) {
    if (
      error instanceof RendererMethodUnavailableError ||
      isUnsupportedMethod(error, CODEX_STATUS_METHOD)
    ) {
      try {
        const inspection = await client.inspectHarness(
          { harnessId: harnessIdSchema.parse("codex"), refresh, purpose: "availability" },
          { priority: "background" },
        );
        return {
          availability: inspection.status,
          status: null,
          error: inspection.status === "ready" ? null : errorFromInspection(inspection.error),
          legacyFallback: true,
        };
      } catch (fallbackError) {
        return {
          availability: "error",
          status: null,
          error: {
            code: "internalError",
            message: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
            retryable: true,
            stage: "request",
          },
          legacyFallback: true,
        };
      }
    }
    return {
      availability: "error",
      status: null,
      error: {
        code: "internalError",
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
        stage: "request",
      },
    };
  }
}

export function checkingCodexSnapshot(
  previous: RendererConnectionCodexSnapshot | null | undefined,
): RendererConnectionCodexSnapshot {
  return {
    availability: "checking" as RendererAgentAvailability,
    status: previous?.status ?? null,
    error: null,
    ...(previous?.legacyFallback ? { legacyFallback: true } : {}),
  };
}
