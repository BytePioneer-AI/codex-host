import {
  clientChannelEventSchema,
  CODEX_RESET_CREDITS_CONSUME_METHOD,
  HARNESS_AUTH_METHOD,
  USAGE_STATISTICS_METHOD,
  type UpdateCancelRestartWhenIdleResult,
  type UpdateCheckParams,
  type UpdateCheckResult,
  type UpdatePreferences,
  type UpdatePreferencesSetParams,
  type UpdateReleaseHistoryParams,
  type UpdateReleaseHistoryResult,
  type UpdateRestartWhenIdleParams,
  type UpdateRestartWhenIdleResult,
  type UpdateStartParams,
  type UpdateStartResult,
  type UpdateStatusResult,
} from "@codexhost/shared-contracts";

import {
  captureCodexHomeScope,
  publishCodexHomeScope,
} from "../renderer-codex-isolation-client.js";
import {
  parseUpdateRecoverySnapshot,
  type UpdateRecoveryDismissResult,
  type UpdateRecoverySnapshot,
} from "../renderer-update-client.js";
import type { RendererUpdateClient } from "../settings/pages.js";

/** Sent with every change; browsers cannot add it from other sites. */
const CONSOLE_REQUEST_HEADER = "x-codexhost-console";

export class ConsoleApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
  ) {
    super(message);
    this.name = "ConsoleApiError";
  }
}

function errorMessage(payload: unknown, status: number): { message: string; code?: number } {
  if (typeof payload === "object" && payload !== null && "error" in payload) {
    const error = (payload as { error: unknown }).error;
    if (typeof error === "string") return { message: error };
    if (typeof error === "object" && error !== null) {
      const record = error as { message?: unknown; code?: unknown };
      return {
        message: typeof record.message === "string" ? record.message : `HTTP ${status}`,
        ...(typeof record.code === "number" ? { code: record.code } : {}),
      };
    }
  }
  return { message: `HTTP ${status}` };
}

export async function consoleGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(path, { credentials: "same-origin", ...(signal ? { signal } : {}) });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = errorMessage(payload, response.status);
    throw new ConsoleApiError(error.message, response.status, error.code);
  }
  return payload as T;
}

export async function consolePost<T>(
  path: string,
  body: unknown = {},
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", [CONSOLE_REQUEST_HEADER]: "1" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = errorMessage(payload, response.status);
    throw new ConsoleApiError(error.message, response.status, error.code);
  }
  return payload as T;
}

/**
 * Request manager for the settings clients: every request goes to the running
 * Host through the console. Host errors keep their JSON-RPC code so the
 * settings pages classify them as they do inside Codex.
 */
export function hostRequestManager(): {
  sendRequest(method: string, params: unknown, options?: unknown): Promise<unknown>;
  addNotificationCallback?(
    methods: string | readonly string[],
    listener: (notification: unknown) => void,
  ): () => void;
} {
  return {
    addNotificationCallback(methods, listener) {
      const requested = typeof methods === "string" ? [methods] : methods;
      if (!requested.includes("codexhost/harness/display-settings/changed")) return () => {};
      const source = new EventSource("/api/host/display-events");
      source.onmessage = () =>
        listener({ method: "codexhost/harness/display-settings/changed", params: {} });
      return () => source.close();
    },
    async sendRequest(method, params, options) {
      if (method === "codexhost/harness/display-settings/capabilities") {
        try {
          const transport = await consoleGet<{ events: boolean }>("/api/host/display-capabilities");
          if (!transport.events) return { events: false };
        } catch (error) {
          if (error instanceof ConsoleApiError && error.status === 404) return { events: false };
          throw error;
        }
      }
      const signal = options instanceof AbortSignal ? options : undefined;
      const profile =
        method === USAGE_STATISTICS_METHOD ||
        method === CODEX_RESET_CREDITS_CONSUME_METHOD ||
        method.startsWith("codexhost/account/") ||
        (method === HARNESS_AUTH_METHOD &&
          typeof params === "object" &&
          params !== null &&
          "harnessId" in params &&
          params.harnessId === "codex")
          ? captureCodexHomeScope()
          : undefined;
      const reply = await consolePost<{
        result?: unknown;
        error?: { code: number; message: string };
        codexHomeScope?: string | null;
      }>("/api/host/request", { method, params, codexHomeScope: profile?.scope }, signal);
      if (reply.error) {
        if (!signal?.aborted && reply.codexHomeScope !== undefined && profile?.isCurrent()) {
          publishCodexHomeScope(reply.codexHomeScope);
        }
        throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
      }
      return reply.result;
    },
  };
}

export function subscribeHarnessInspectionChanged(
  listener: (harnessId?: string, directoryChanged?: boolean) => void,
): () => void {
  const source = new EventSource("/api/host/display-events");
  // Events published before the stream (re)opened are not replayed, so every open resyncs.
  source.onopen = () => listener();
  source.addEventListener("harness-inspection-changed", (message: MessageEvent<string>) => {
    let value: unknown;
    try {
      value = JSON.parse(message.data);
    } catch {
      return;
    }
    const event = clientChannelEventSchema.safeParse(value);
    if (event.success && event.data.type === "harness-inspection-changed") {
      const { harnessId, directoryChanged } = event.data;
      if (directoryChanged === undefined) listener(harnessId);
      else listener(harnessId, directoryChanged);
    }
  });
  return () => source.close();
}

/** Updates go through the console, which uses the running Host when there is one. */
export function consoleUpdateClient(): RendererUpdateClient {
  return {
    checkUpdate: (params?: UpdateCheckParams) =>
      consolePost<UpdateCheckResult | null>("/api/update/check", params ?? {}),
    listReleaseHistory: (params?: UpdateReleaseHistoryParams) =>
      consolePost<UpdateReleaseHistoryResult>("/api/update/releases", params ?? {}),
    startUpdate: (params?: UpdateStartParams) =>
      consolePost<UpdateStartResult>("/api/update/start", { ...params, restartTarget: "web" }),
    readUpdateStatus: () => consoleGet<UpdateStatusResult>("/api/update/status"),
    restartWhenIdle: (params?: UpdateRestartWhenIdleParams) =>
      consolePost<UpdateRestartWhenIdleResult>("/api/update/restart-when-idle", {
        ...params,
        restartTarget: "web",
      }),
    cancelRestartWhenIdle: () =>
      consolePost<UpdateCancelRestartWhenIdleResult>("/api/update/cancel-restart-when-idle", {}),
    readUpdateRecovery: async (): Promise<UpdateRecoverySnapshot | null> => {
      try {
        const result = await consoleGet<unknown>("/api/update/recovery");
        return parseUpdateRecoverySnapshot(result);
      } catch {
        return null;
      }
    },
    dismissUpdateRecovery: async (): Promise<UpdateRecoveryDismissResult> => {
      try {
        const result = await consolePost<unknown>("/api/update/recovery/dismiss", {});
        if (
          typeof result === "object" &&
          result !== null &&
          "dismissed" in result &&
          typeof (result as { dismissed: unknown }).dismissed === "boolean"
        ) {
          return { dismissed: (result as { dismissed: boolean }).dismissed };
        }
        return { dismissed: false };
      } catch {
        return { dismissed: false };
      }
    },
    readUpdatePreferences: () => consoleGet<UpdatePreferences>("/api/update/preferences"),
    setUpdatePreferences: (params: UpdatePreferencesSetParams) =>
      consolePost<UpdatePreferences>("/api/update/preferences", params),
  };
}
