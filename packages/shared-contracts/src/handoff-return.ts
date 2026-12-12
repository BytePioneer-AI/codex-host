import {
  THREAD_HANDOFF_RETURN_METHOD,
  THREAD_HANDOFF_RETURN_PREVIEW_METHOD,
} from "./web-constants.js";

/** Only these handback diagnostics have client-facing recovery instructions. */
export function handoffReturnErrorCode(data: unknown) {
  if (typeof data !== "object" || data === null || !("code" in data)) return undefined;
  switch (data.code) {
    case "CONFLICT":
    case "THREAD_BUSY":
    case "THREAD_NOT_FOUND":
    case "INVALID_ARGUMENT":
    case "UNSUPPORTED":
      return data.code;
    default:
      return undefined;
  }
}

export type ThreadHandoffReturnErrorCode = NonNullable<ReturnType<typeof handoffReturnErrorCode>>;

export function handoffReturnErrorData(method: unknown, data: unknown) {
  if (method !== THREAD_HANDOFF_RETURN_METHOD && method !== THREAD_HANDOFF_RETURN_PREVIEW_METHOD)
    return undefined;
  const code = handoffReturnErrorCode(data);
  return code === undefined ? undefined : { code };
}
