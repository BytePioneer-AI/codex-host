/**
 * Browser RPC client for `codexhost/schedules/*` endpoints.
 * Follows the `client-request` envelope format used by `groups/api.ts` and degrades
 * gracefully when connected to an older Host that does not implement Schedules yet.
 */
import { randomUUID } from "@deepseek-ai/dsh-util-crypto";
import {
  SCHEDULES_CREATE_METHOD,
  SCHEDULES_DELETE_METHOD,
  SCHEDULES_GET_METHOD,
  SCHEDULES_LIST_METHOD,
  SCHEDULES_PAUSE_METHOD,
  SCHEDULES_RESET_BINDING_METHOD,
  SCHEDULES_RESUME_METHOD,
  SCHEDULES_RUNS_LIST_METHOD,
  SCHEDULES_RUN_NOW_METHOD,
  SCHEDULES_UPDATE_METHOD,
  type ScheduleRecord,
  type ScheduleRunRecord,
} from "@codexhost/shared-contracts/schedules";
import type {
  SchedulesCreateParams,
  SchedulesCreateResult,
  SchedulesDeleteParams,
  SchedulesDeleteResult,
  SchedulesGetParams,
  SchedulesGetResult,
  SchedulesListParams,
  SchedulesListResult,
  SchedulesPauseParams,
  SchedulesPauseResult,
  SchedulesResetBindingParams,
  SchedulesResetBindingResult,
  SchedulesResumeParams,
  SchedulesResumeResult,
  SchedulesRunNowParams,
  SchedulesRunNowResult,
  SchedulesRunsListParams,
  SchedulesRunsListResult,
  SchedulesUpdateParams,
  SchedulesUpdateResult,
} from "@codexhost/shared-contracts";

export const SCHEDULE_REQUEST_TIMEOUT_MS = 15_000;

export class ScheduleRequestError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly httpStatus?: number | undefined,
    readonly jsonRpcCode?: number | undefined,
  ) {
    super(message);
    this.name = "ScheduleRequestError";
  }
}

/** Detect JSON-RPC `-32601` / missing route from Hosts that do not implement Schedules yet. */
export function isSchedulesUnsupportedError(error: unknown): boolean {
  if (error instanceof ScheduleRequestError) {
    if (error.jsonRpcCode === -32601) return true;
    if (error.httpStatus === 404 || error.httpStatus === 501) return true;
    if (
      error.code === "method_not_found" ||
      error.code === "method_unavailable" ||
      error.code === "-32601" ||
      error.code === "not_found"
    ) {
      return true;
    }
    if (/method not found|-32601|not implemented/iu.test(error.message)) return true;
  }
  if (typeof error === "object" && error !== null) {
    if ("name" in error && error.name === "RendererMethodUnavailableError") return true;
    const code =
      "code" in error ? error.code : "jsonRpcCode" in error ? error.jsonRpcCode : undefined;
    if (code === -32601 || code === "-32601") return true;
  }
  return false;
}

interface ScheduleCallOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal | undefined;
}

const READ_CALL_OPTIONS: ScheduleCallOptions = { timeoutMs: SCHEDULE_REQUEST_TIMEOUT_MS };

async function scheduleCall<TResult>(
  method: string,
  args: Record<string, unknown>,
  options?: ScheduleCallOptions,
): Promise<TResult> {
  options?.signal?.throwIfAborted();
  const url = method.startsWith("codexhost/")
    ? `api/codexhost/${method.slice("codexhost/".length)}`
    : `api/${method}`;
  const timeoutMs = options?.timeoutMs;
  const controller =
    (timeoutMs !== undefined || options?.signal !== undefined) &&
    typeof AbortController === "function"
      ? new AbortController()
      : undefined;
  let timedOut = false;
  const externalSignal = options?.signal;
  const onExternalAbort = (): void => {
    controller?.abort(externalSignal?.reason);
  };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer =
    controller === undefined || timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      ...(controller === undefined ? {} : { signal: controller.signal }),
      body: JSON.stringify({
        type: "client-request",
        rpcId: randomUUID(),
        method,
        payload: { args },
      }),
    });
    if (!response.ok) {
      const fallbackBody = (await response.json().catch(() => null)) as {
        result?: { ok?: false; error?: { message?: string; code?: string | number } };
        error?: { message?: string; code?: string | number };
      } | null;
      const errObj = fallbackBody?.result?.error ?? fallbackBody?.error;
      const rawCode = errObj?.code;
      const numericCode = typeof rawCode === "number" ? rawCode : undefined;
      const codeStr = rawCode !== undefined ? String(rawCode) : "http";
      throw new ScheduleRequestError(
        errObj?.message ?? `HTTP ${String(response.status)}`,
        codeStr,
        response.status,
        numericCode,
      );
    }
    const envelope = (await response.json()) as {
      result?:
        | { ok: true; value: TResult }
        | { ok: false; error: { message?: string; code?: string | number; jsonRpcCode?: number } };
    };
    if (!envelope.result || !envelope.result.ok) {
      const err = envelope.result && !envelope.result.ok ? envelope.result.error : undefined;
      const rawCode = err?.code;
      const numericCode =
        typeof err?.jsonRpcCode === "number"
          ? err.jsonRpcCode
          : typeof rawCode === "number"
            ? rawCode
            : undefined;
      throw new ScheduleRequestError(
        err?.message ?? "Schedule request failed.",
        rawCode !== undefined ? String(rawCode) : "rpc_error",
        response.status,
        numericCode,
      );
    }
    return envelope.result.value;
  } catch (error: unknown) {
    if (timedOut) {
      throw new ScheduleRequestError("Schedule request timed out.", "timeout");
    }
    throw error;
  } finally {
    externalSignal?.removeEventListener("abort", onExternalAbort);
    if (timer !== undefined) clearTimeout(timer);
  }
}

export type ScheduleCreateInput = SchedulesCreateParams;
export type ScheduleUpdateInput = SchedulesUpdateParams;

export const schedulesApi = {
  list(
    params: SchedulesListParams = {},
    options?: { readonly signal?: AbortSignal | undefined },
  ): Promise<SchedulesListResult> {
    return scheduleCall<SchedulesListResult>(SCHEDULES_LIST_METHOD, params, {
      ...READ_CALL_OPTIONS,
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    });
  },
  get(params: SchedulesGetParams): Promise<SchedulesGetResult> {
    return scheduleCall<SchedulesGetResult>(SCHEDULES_GET_METHOD, params, READ_CALL_OPTIONS);
  },
  create(params: SchedulesCreateParams): Promise<SchedulesCreateResult> {
    return scheduleCall<SchedulesCreateResult>(SCHEDULES_CREATE_METHOD, params);
  },
  update(params: SchedulesUpdateParams): Promise<SchedulesUpdateResult> {
    return scheduleCall<SchedulesUpdateResult>(SCHEDULES_UPDATE_METHOD, params);
  },
  delete(params: SchedulesDeleteParams): Promise<SchedulesDeleteResult> {
    return scheduleCall<SchedulesDeleteResult>(SCHEDULES_DELETE_METHOD, params);
  },
  pause(params: SchedulesPauseParams): Promise<SchedulesPauseResult> {
    return scheduleCall<SchedulesPauseResult>(SCHEDULES_PAUSE_METHOD, params);
  },
  resume(params: SchedulesResumeParams): Promise<SchedulesResumeResult> {
    return scheduleCall<SchedulesResumeResult>(SCHEDULES_RESUME_METHOD, params);
  },
  runNow(params: SchedulesRunNowParams): Promise<SchedulesRunNowResult> {
    return scheduleCall<SchedulesRunNowResult>(SCHEDULES_RUN_NOW_METHOD, params);
  },
  listRuns(params: SchedulesRunsListParams): Promise<SchedulesRunsListResult> {
    return scheduleCall<SchedulesRunsListResult>(
      SCHEDULES_RUNS_LIST_METHOD,
      params,
      READ_CALL_OPTIONS,
    );
  },
  resetBinding(params: SchedulesResetBindingParams): Promise<SchedulesResetBindingResult> {
    return scheduleCall<SchedulesResetBindingResult>(SCHEDULES_RESET_BINDING_METHOD, params);
  },
};

export type { ScheduleRecord, ScheduleRunRecord };
