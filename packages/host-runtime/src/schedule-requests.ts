import type { JsonRpcRequest } from "@codexhost/protocol-core";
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
  jsonValueSchema,
  schedulesCreateParamsSchema,
  schedulesDeleteParamsSchema,
  schedulesGetParamsSchema,
  schedulesListParamsSchema,
  schedulesPauseParamsSchema,
  schedulesResetBindingParamsSchema,
  schedulesResumeParamsSchema,
  schedulesRunNowParamsSchema,
  schedulesRunsListParamsSchema,
  schedulesUpdateParamsSchema,
} from "@codexhost/shared-contracts";

import { DelegationControlError } from "./delegation-types.js";
import { rpcEnvelope, rpcError } from "./desktop-rpc.js";
import type { ScheduleEngine } from "./schedule-engine.js";

export type ScheduleRpc = Pick<
  ScheduleEngine,
  | "list"
  | "get"
  | "create"
  | "update"
  | "delete"
  | "pause"
  | "resume"
  | "runNow"
  | "listRuns"
  | "resetBinding"
>;

function endpoint<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  invoke: (schedules: ScheduleRpc, value: T) => Promise<unknown>,
) {
  return (schedules: ScheduleRpc, params: unknown) => {
    const parsed = schema.safeParse(params);
    if (!parsed.success) {
      throw new DelegationControlError("INVALID_ARGUMENT", "Invalid Schedule request");
    }
    return invoke(schedules, parsed.data);
  };
}

const handlers = {
  [SCHEDULES_LIST_METHOD]: endpoint(schedulesListParamsSchema, (schedules, params) =>
    schedules.list(params),
  ),
  [SCHEDULES_GET_METHOD]: endpoint(schedulesGetParamsSchema, (schedules, params) =>
    schedules.get(params),
  ),
  [SCHEDULES_CREATE_METHOD]: endpoint(schedulesCreateParamsSchema, (schedules, params) =>
    schedules.create(params),
  ),
  [SCHEDULES_UPDATE_METHOD]: endpoint(schedulesUpdateParamsSchema, (schedules, params) =>
    schedules.update(params),
  ),
  [SCHEDULES_DELETE_METHOD]: endpoint(schedulesDeleteParamsSchema, (schedules, params) =>
    schedules.delete(params),
  ),
  [SCHEDULES_PAUSE_METHOD]: endpoint(schedulesPauseParamsSchema, (schedules, params) =>
    schedules.pause(params),
  ),
  [SCHEDULES_RESUME_METHOD]: endpoint(schedulesResumeParamsSchema, (schedules, params) =>
    schedules.resume(params),
  ),
  [SCHEDULES_RUN_NOW_METHOD]: endpoint(schedulesRunNowParamsSchema, (schedules, params) =>
    schedules.runNow(params),
  ),
  [SCHEDULES_RUNS_LIST_METHOD]: endpoint(schedulesRunsListParamsSchema, (schedules, params) =>
    schedules.listRuns(params),
  ),
  [SCHEDULES_RESET_BINDING_METHOD]: endpoint(
    schedulesResetBindingParamsSchema,
    (schedules, params) => schedules.resetBinding(params),
  ),
};

export function isScheduleMethod(method: string): method is keyof typeof handlers {
  return Object.hasOwn(handlers, method);
}

export async function handleScheduleRequest(request: JsonRpcRequest, schedules: ScheduleRpc) {
  const { method } = request;
  if (!isScheduleMethod(method)) return rpcError(request, -32601, "Unknown Schedule method");
  try {
    return rpcEnvelope(request, {
      result: jsonValueSchema.parse(await handlers[method](schedules, request.params ?? {})),
    });
  } catch (error) {
    if (!(error instanceof DelegationControlError)) throw error;
    const code = error.code === "INVALID_ARGUMENT" ? -32602 : -32000;
    if (error.details !== undefined) {
      return rpcEnvelope(request, {
        error: {
          code,
          message: error.message,
          data: jsonValueSchema.parse(error.details),
        },
      });
    }
    return rpcError(request, code, error.message);
  }
}
