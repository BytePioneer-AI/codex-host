/** Runtime validation for Connection RPC envelopes. */

import type { ClientRequest, RpcId, RpcMessage, ServerResponse } from "./rpc.ts";

/** Structured validation issue reported when a Connection RPC envelope is malformed. */
export interface RpcValidationIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

/** Error thrown by {@link RpcSchema.parse} and attached to failed {@link RpcSchema.safeParse} results. */
export class RpcValidationError extends Error {
  readonly issues: readonly RpcValidationIssue[];

  constructor(issues: readonly RpcValidationIssue[]) {
    super(
      issues
        .map((issue) =>
          issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
        )
        .join("; ") || "Invalid Connection RPC value",
    );
    this.name = "RpcValidationError";
    this.issues = issues;
  }
}

/** Discriminated validation outcome mirroring standard safeParse semantics. */
export type RpcSafeParseResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly error: RpcValidationError };

/** Minimal runtime parser interface for Connection RPC envelopes. */
export interface RpcSchema<T> {
  parse(value: unknown): T;
  safeParse(value: unknown): RpcSafeParseResult<T>;
}

/** Structural parser input accepted by {@link rpcResultSchema}. */
export interface RpcValueParser<T> {
  safeParse(value: unknown):
    | { readonly success: true; readonly data: T }
    | {
        readonly success: false;
        readonly error: {
          readonly issues: readonly {
            readonly path?: readonly PropertyKey[];
            readonly message?: string;
          }[];
        };
      };
}

/** Validated generic endpoint failure carried in a response envelope. */
export interface ParsedRpcError {
  readonly code: string;
  readonly message: string;
  readonly details: Record<string, unknown>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail<T>(issues: readonly RpcValidationIssue[]): RpcSafeParseResult<T> {
  return { success: false, error: new RpcValidationError(issues) };
}

function makeSchema<T>(safeParse: (value: unknown) => RpcSafeParseResult<T>): RpcSchema<T> {
  return {
    safeParse,
    parse(value: unknown): T {
      const result = safeParse(value);
      if (!result.success) throw result.error;
      return result.data;
    },
  };
}

function prefixIssues(
  segment: string | number,
  issues: readonly { readonly path?: readonly PropertyKey[]; readonly message?: string }[],
): RpcValidationIssue[] {
  return issues.map((issue) => ({
    path: [
      segment,
      ...(issue.path ?? []).filter(
        (part): part is string | number => typeof part === "string" || typeof part === "number",
      ),
    ],
    message: typeof issue.message === "string" ? issue.message : "Invalid value",
  }));
}

/** Correlation id after wire validation. */
export const rpcIdSchema: RpcSchema<RpcId> = makeSchema((value) => {
  if (typeof value !== "string") {
    return fail([{ path: [], message: "Expected string" }]);
  }
  return { success: true, data: value as RpcId };
});

/** Generic endpoint failure carried in a response envelope. */
export const rpcErrorSchema: RpcSchema<ParsedRpcError> = makeSchema((value) => {
  if (!isPlainRecord(value)) {
    return fail([{ path: [], message: "Expected object" }]);
  }
  const issues: RpcValidationIssue[] = [];
  if (typeof value.code !== "string") {
    issues.push({ path: ["code"], message: "Expected string" });
  }
  if (typeof value.message !== "string") {
    issues.push({ path: ["message"], message: "Expected string" });
  }
  if (!isPlainRecord(value.details)) {
    issues.push({ path: ["details"], message: "Expected record object" });
  }
  if (issues.length > 0) return fail(issues);
  return {
    success: true,
    data: {
      code: value.code as string,
      message: value.message as string,
      details: { ...(value.details as Record<string, unknown>) },
    },
  };
});

/**
 * Build the result parser for one endpoint value parser.
 * @param value - endpoint-owned success-value parser.
 * @returns parser for either a success value or generic failure.
 */
export function rpcResultSchema<T>(value: RpcValueParser<T>): RpcSchema<
  | {
      readonly ok: true;
      readonly value: T;
    }
  | {
      readonly ok: false;
      readonly error: ParsedRpcError;
    }
> {
  return makeSchema((input) => {
    if (!isPlainRecord(input)) {
      return fail([{ path: [], message: "Expected object" }]);
    }
    if (input.ok === true) {
      const parsed = value.safeParse(input.value);
      if (!parsed.success) {
        return fail(prefixIssues("value", parsed.error.issues));
      }
      return { success: true, data: { ok: true, value: parsed.data } };
    }
    if (input.ok === false) {
      const parsed = rpcErrorSchema.safeParse(input.error);
      if (!parsed.success) {
        return fail(prefixIssues("error", parsed.error.issues));
      }
      return { success: true, data: { ok: false, error: parsed.data } };
    }
    return fail([{ path: ["ok"], message: "Expected boolean" }]);
  });
}

const unknownValueSchema: RpcSchema<unknown> = makeSchema((value) => ({
  success: true,
  data: value,
}));

const serverResultSchema = rpcResultSchema(unknownValueSchema);

/** Client request envelope; endpoint payload validation belongs to its owner. */
export const clientRequestSchema: RpcSchema<ClientRequest> = makeSchema((value) => {
  if (!isPlainRecord(value)) {
    return fail([{ path: [], message: "Expected object" }]);
  }
  const issues: RpcValidationIssue[] = [];
  if (value.type !== "client-request") {
    issues.push({ path: ["type"], message: 'Expected literal "client-request"' });
  }
  if (typeof value.rpcId !== "string") {
    issues.push({ path: ["rpcId"], message: "Expected string" });
  }
  if (typeof value.method !== "string") {
    issues.push({ path: ["method"], message: "Expected string" });
  }
  if (issues.length > 0) return fail(issues);
  return {
    success: true,
    data: {
      type: "client-request",
      rpcId: value.rpcId as RpcId,
      method: value.method as string,
      payload: value.payload,
    },
  };
});

/** Server response envelope; endpoint value validation belongs to its caller. */
export const serverResponseSchema: RpcSchema<ServerResponse> = makeSchema((value) => {
  if (!isPlainRecord(value)) {
    return fail([{ path: [], message: "Expected object" }]);
  }
  const issues: RpcValidationIssue[] = [];
  if (value.type !== "server-response") {
    issues.push({ path: ["type"], message: 'Expected literal "server-response"' });
  }
  if (typeof value.rpcId !== "string") {
    issues.push({ path: ["rpcId"], message: "Expected string" });
  }
  const result = serverResultSchema.safeParse(value.result);
  if (!result.success) {
    issues.push(...prefixIssues("result", result.error.issues));
  }
  if (issues.length > 0 || !result.success) return fail(issues);
  return {
    success: true,
    data: {
      type: "server-response",
      rpcId: value.rpcId as RpcId,
      result: result.data,
    },
  };
});

/** Either Connection RPC envelope direction. */
export const rpcMessageSchema: RpcSchema<RpcMessage> = makeSchema((value) => {
  if (!isPlainRecord(value)) {
    return fail([{ path: [], message: "Expected object" }]);
  }
  if (value.type === "client-request") return clientRequestSchema.safeParse(value);
  if (value.type === "server-response") return serverResponseSchema.safeParse(value);
  return fail([{ path: ["type"], message: 'Expected "client-request" or "server-response"' }]);
});
