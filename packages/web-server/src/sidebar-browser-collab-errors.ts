import type {
  JsonObject,
  JsonValue,
  SidebarBrowserBridgeResponse,
  SidebarBrowserErrorCode,
} from "@codexhost/shared-contracts";
import type { SettledActionDiagnostics } from "./sidebar-browser-diagnostics.ts";
import { UserTakeoverError, type SidebarBrowserTab } from "./sidebar-browser-tab.ts";

export class SidebarBrowserCollabError extends Error {
  constructor(
    readonly code: SidebarBrowserErrorCode,
    message: string,
    readonly details?: JsonObject,
  ) {
    super(message);
    this.name = "SidebarBrowserCollabError";
  }
}

export function okResponse(value: JsonValue): SidebarBrowserBridgeResponse {
  return { ok: true, value };
}

export function errorResponse(
  code: SidebarBrowserErrorCode,
  message: string,
  details?: JsonObject,
): SidebarBrowserBridgeResponse {
  return {
    ok: false,
    error: {
      code,
      message,
      ...(details === undefined ? {} : { details }),
    },
  };
}

export function emptySettled(): SettledActionDiagnostics {
  return {
    settled: true,
    failedRequests: [],
    pendingRequests: [],
    pageErrors: [],
    consoleErrors: [],
  };
}

export function mapCollabRunError(
  error: unknown,
  tab: SidebarBrowserTab,
  runEpoch: number,
  completedSteps: number,
  totalSteps: number,
  listAllTabSummaries: () => unknown,
): SidebarBrowserBridgeResponse {
  if (error instanceof SidebarBrowserCollabError) {
    return errorResponse(error.code, error.message, {
      ...(error.details ?? {}),
      tabKey: tab.key,
      completedSteps,
      totalSteps,
    });
  }
  if (
    error instanceof UserTakeoverError ||
    tab.controlMode === "user_control" ||
    tab.controlEpoch !== runEpoch
  ) {
    return errorResponse("USER_TOOK_OVER", "User took over control of the browser tab.", {
      tabKey: tab.key,
      completedSteps,
      totalSteps,
    });
  }
  if (tab.currentPage === undefined || tab.currentPage.isClosed()) {
    return errorResponse("TAB_CLOSED", `Browser tab "${tab.key}" was closed during execution.`, {
      tabKey: tab.key,
      completedSteps,
      totalSteps,
      aliveTabs: listAllTabSummaries() as JsonValue,
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && (error.name === "TimeoutError" || /timed?\s*out/iu.test(message))) {
    return errorResponse("ACTION_TIMEOUT", message, {
      tabKey: tab.key,
      completedSteps,
      totalSteps,
    });
  }
  return errorResponse("ACTION_FAILED", message, {
    tabKey: tab.key,
    completedSteps,
    totalSteps,
  });
}
