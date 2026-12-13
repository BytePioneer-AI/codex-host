import type { JsonObject } from "@codexhost/protocol-core";
import {
  CODEX_RESET_CREDITS_ERROR_CODES,
  codexResetCreditsOutcomeSchema,
  type CodexResetCreditsOutcome,
} from "@codexhost/shared-contracts";
import { readCodexCredentialFile } from "./codex-credential-export.js";

export const CODEX_RESET_CREDITS_RPC_METHOD = "account/rateLimitResetCredit/consume";
export const CODEX_RESET_CREDITS_FALLBACK_URL =
  "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume";
export const CODEX_RESET_CREDITS_FALLBACK_TIMEOUT_MS = 10_000;

const HTTP_CODE_TO_OUTCOME: Readonly<Record<string, CodexResetCreditsOutcome>> = {
  reset: "reset",
  nothing_to_reset: "nothingToReset",
  no_credit: "noCredit",
  already_redeemed: "alreadyRedeemed",
};

export class CodexResetCreditsError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "CodexResetCreditsError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTimeoutOrAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError" || error.name === "TimeoutError") return true;
  return /timed?\s*out/iu.test(error.message);
}

function classifyOfficialRpcError(error: Record<string, unknown>): CodexResetCreditsError {
  const rawMessage = typeof error.message === "string" ? error.message : "";
  if (/\b401\b|unauthori[sz]ed|token.*expired|re-?login|sign\s*in/iu.test(rawMessage)) {
    return new CodexResetCreditsError(
      CODEX_RESET_CREDITS_ERROR_CODES.AUTH_EXPIRED,
      "Codex sign-in expired; sign in again",
    );
  }
  if (/\b403\b|forbidden|permission\s+denied/iu.test(rawMessage)) {
    return new CodexResetCreditsError(
      CODEX_RESET_CREDITS_ERROR_CODES.FORBIDDEN,
      "This account is not permitted to use reset credits",
    );
  }
  if (/\b429\b|too\s+many\s+requests|rate\s*limit(?:ed|\s+exceeded)/iu.test(rawMessage)) {
    return new CodexResetCreditsError(
      CODEX_RESET_CREDITS_ERROR_CODES.RATE_LIMITED,
      "Too many reset credit requests; try again later",
    );
  }
  if (/timed?\s*out/iu.test(rawMessage)) {
    return new CodexResetCreditsError(
      CODEX_RESET_CREDITS_ERROR_CODES.TIMEOUT,
      "Reset credit request timed out",
    );
  }
  return new CodexResetCreditsError(
    CODEX_RESET_CREDITS_ERROR_CODES.NETWORK,
    "Failed to redeem Codex reset credit",
  );
}

export interface ConsumeCodexResetCreditInput {
  readonly idempotencyKey: string;
  readonly requestOfficial: (method: string, params: JsonObject) => Promise<JsonObject>;
  readonly environment: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface ConsumeCodexResetCreditResult {
  readonly outcome: CodexResetCreditsOutcome;
  readonly via: "official-rpc" | "http-fallback";
}

async function consumeViaHttpFallback(
  idempotencyKey: string,
  environment: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<ConsumeCodexResetCreditResult> {
  let credential;
  try {
    credential = await readCodexCredentialFile(environment);
  } catch {
    credential = undefined;
  }
  if (!credential) {
    throw new CodexResetCreditsError(
      CODEX_RESET_CREDITS_ERROR_CODES.CREDENTIALS_UNAVAILABLE,
      "ChatGPT file sign-in credentials are unavailable",
    );
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let response: Response;
  try {
    response = await fetchImpl(CODEX_RESET_CREDITS_FALLBACK_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credential.oauth.access}`,
        "ChatGPT-Account-Id": credential.oauth.accountId,
        "Content-Type": "application/json",
        "User-Agent": "codexhost",
      },
      body: JSON.stringify({ redeem_request_id: idempotencyKey }),
      redirect: "manual",
      signal: controller.signal,
    });
  } catch (error) {
    if (timedOut || isTimeoutOrAbortError(error)) {
      throw new CodexResetCreditsError(
        CODEX_RESET_CREDITS_ERROR_CODES.TIMEOUT,
        "Reset credit request timed out",
      );
    }
    throw new CodexResetCreditsError(
      CODEX_RESET_CREDITS_ERROR_CODES.NETWORK,
      "Failed to reach Codex reset credit service",
    );
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 401) {
    throw new CodexResetCreditsError(
      CODEX_RESET_CREDITS_ERROR_CODES.AUTH_EXPIRED,
      "Codex sign-in expired; sign in again",
    );
  }
  if (response.status === 403) {
    throw new CodexResetCreditsError(
      CODEX_RESET_CREDITS_ERROR_CODES.FORBIDDEN,
      "This account is not permitted to use reset credits",
    );
  }
  if (response.status === 429) {
    throw new CodexResetCreditsError(
      CODEX_RESET_CREDITS_ERROR_CODES.RATE_LIMITED,
      "Too many reset credit requests; try again later",
    );
  }
  if (!response.ok) {
    throw new CodexResetCreditsError(
      CODEX_RESET_CREDITS_ERROR_CODES.NETWORK,
      "Reset credit request failed",
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new CodexResetCreditsError(
      CODEX_RESET_CREDITS_ERROR_CODES.NETWORK,
      "Invalid response from reset credit service",
    );
  }

  const rawCode = isRecord(body) && typeof body.code === "string" ? body.code : undefined;
  const outcome = rawCode ? HTTP_CODE_TO_OUTCOME[rawCode] : undefined;
  if (!outcome) {
    throw new CodexResetCreditsError(
      CODEX_RESET_CREDITS_ERROR_CODES.NETWORK,
      "Unexpected response from reset credit service",
    );
  }
  return { outcome, via: "http-fallback" };
}

function isUnsupportedResetCreditRpcError(error: Record<string, unknown>): boolean {
  if (error.code === -32601) return true;
  if (error.code === -32600 && typeof error.message === "string") {
    return error.message.includes(
      `Invalid request: unknown variant \`${CODEX_RESET_CREDITS_RPC_METHOD}\``,
    );
  }
  return false;
}

/**
 * Consumes one Codex rate-limit reset credit. Uses the native app-server RPC first
 * and falls back to the ChatGPT backend HTTP endpoint only when the official binary
 * reports the method is unsupported (`-32601` or `-32600` unknown variant).
 * All errors are sanitized so credentials and raw upstream details never reach callers.
 */
export async function consumeCodexResetCredit(
  input: ConsumeCodexResetCreditInput,
): Promise<ConsumeCodexResetCreditResult> {
  let response: JsonObject;
  try {
    response = await input.requestOfficial(CODEX_RESET_CREDITS_RPC_METHOD, {
      idempotencyKey: input.idempotencyKey,
    });
  } catch (error) {
    if (isTimeoutOrAbortError(error)) {
      throw new CodexResetCreditsError(
        CODEX_RESET_CREDITS_ERROR_CODES.TIMEOUT,
        "Reset credit request timed out",
      );
    }
    throw new CodexResetCreditsError(
      CODEX_RESET_CREDITS_ERROR_CODES.NETWORK,
      "Failed to redeem Codex reset credit",
    );
  }

  if (isRecord(response.error)) {
    if (isUnsupportedResetCreditRpcError(response.error)) {
      return consumeViaHttpFallback(
        input.idempotencyKey,
        input.environment,
        input.fetchImpl ?? fetch,
        input.timeoutMs ?? CODEX_RESET_CREDITS_FALLBACK_TIMEOUT_MS,
      );
    }
    throw classifyOfficialRpcError(response.error);
  }

  const parsed = isRecord(response.result)
    ? codexResetCreditsOutcomeSchema.safeParse(response.result.outcome)
    : null;
  if (!parsed?.success) {
    throw new CodexResetCreditsError(
      CODEX_RESET_CREDITS_ERROR_CODES.NETWORK,
      "Codex returned an invalid reset credit response",
    );
  }
  return { outcome: parsed.data, via: "official-rpc" };
}
