import os from "node:os";

import {
  observeCodexRateLimitResetCredits,
  observeCodexRateLimitSnapshot,
  parseCodexResetCreditExpiries,
  projectCodexRateLimitSnapshotToCredits,
  type CodexRateLimitResetCredits,
} from "@codexhost/protocol-core";
import {
  CODEX_STANDBY_AUTH_EXPIRED_SUMMARY,
  type AccountCreditsSnapshot,
} from "@codexhost/shared-contracts";

export { CODEX_STANDBY_AUTH_EXPIRED_SUMMARY };

export const CODEX_WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const CODEX_WHAM_RESET_CREDITS_URL =
  "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
export const CODEX_WHAM_USAGE_TIMEOUT_MS = 8_000;
export const CODEX_WHAM_RESET_CREDITS_TIMEOUT_MS = 4_000;
export const CODEX_WHAM_ORIGINATOR = "codex_cli_rs";

const MAX_RETRY_AFTER_MS = 15 * 60_000;
const MIN_RETRY_AFTER_MS = 1_000;

function formatWhamOsPlatform(): string {
  if (process.platform === "darwin") return `Mac OS ${os.release()}`;
  if (process.platform === "win32") return `Windows ${os.release()}`;
  return `Linux ${os.release()}`;
}

export function buildCodexWhamUserAgent(): string {
  return `${CODEX_WHAM_ORIGINATOR}/0.0.0 (${formatWhamOsPlatform()}; ${process.arch}) codexhost`;
}

/**
 * Builds ChatGPT `/backend-api/wham/*` headers aligned with official `codex_cli_rs`
 * (`originator` + structured `User-Agent`, intentionally omitting any `version` header).
 */
export function buildCodexWhamHeaders(input: {
  readonly accessToken: string;
  readonly accountId: string;
  readonly contentType?: string;
}): Record<string, string> {
  return {
    Authorization: `Bearer ${input.accessToken}`,
    "ChatGPT-Account-Id": input.accountId,
    Accept: "application/json",
    originator: CODEX_WHAM_ORIGINATOR,
    "User-Agent": buildCodexWhamUserAgent(),
    ...(input.contentType ? { "Content-Type": input.contentType } : {}),
  };
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return undefined;
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.ceil(seconds * 1_000)));
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  const delta = timestamp - nowMs;
  if (delta <= 0) return MIN_RETRY_AFTER_MS;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.ceil(delta)));
}

export function isCloudflareChallengeResponse(
  status: number,
  contentType: string | null,
  bodyText: string,
): boolean {
  const ct = (contentType ?? "").toLowerCase();
  const sample = bodyText.slice(0, 4_096).toLowerCase();
  const looksHtml =
    ct.includes("text/html") ||
    sample.trimStart().startsWith("<!doctype html") ||
    sample.trimStart().startsWith("<html");
  if (!looksHtml) return false;
  if (
    sample.includes("cloudflare") ||
    sample.includes("cf-browser-verification") ||
    sample.includes("__cf_chl_") ||
    sample.includes("just a moment") ||
    sample.includes("challenge-platform")
  ) {
    return true;
  }
  return status === 403 || status === 503 || status === 200;
}

function isAbortOrTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "AbortError" ||
    error.name === "TimeoutError" ||
    /timed?\s*out/iu.test(error.message)
  );
}

function isTlsCertificateError(error: unknown): boolean {
  const inspect = (candidate: unknown): boolean => {
    if (!candidate || typeof candidate !== "object") return false;
    const record = candidate as { code?: unknown; message?: unknown; cause?: unknown };
    const code = typeof record.code === "string" ? record.code : "";
    if (
      /^(?:ERR_TLS_|UNABLE_TO_VERIFY|CERT_|SELF_SIGNED|DEPTH_ZERO_SELF_SIGNED|HOSTNAME_MISMATCH)/u.test(
        code,
      )
    ) {
      return true;
    }
    const message = typeof record.message === "string" ? record.message : "";
    if (/certificate|self[- ]signed|unable to verify/iu.test(message)) {
      return true;
    }
    return record.cause ? inspect(record.cause) : false;
  };
  return inspect(error);
}

function isRetryableTransportError(error: unknown): boolean {
  if (isAbortOrTimeoutError(error) || isTlsCertificateError(error)) return false;
  return error instanceof Error;
}

function readTextWithAbort(response: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => {
      void response.body?.cancel().catch(() => undefined);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    response.text().then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function delayMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function fetchResponseWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{
  readonly response: Response;
  readBodyText(): Promise<string>;
  cleanup(): void;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException("Timed out", "TimeoutError"));
  }, timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: controller.signal,
    });
    let bodyReadStarted = false;
    return {
      response,
      readBodyText: async () => {
        bodyReadStarted = true;
        try {
          return await readTextWithAbort(response, controller.signal);
        } finally {
          clearTimeout(timer);
        }
      },
      cleanup: () => {
        clearTimeout(timer);
        if (!bodyReadStarted) {
          void response.body?.cancel().catch(() => undefined);
        }
      },
    };
  } catch (error) {
    clearTimeout(timer);
    throw error;
  }
}

async function fetchResetCreditDetailsBestEffort(
  fetchImpl: typeof fetch,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<number[]> {
  let pending: Awaited<ReturnType<typeof fetchResponseWithTimeout>> | undefined;
  try {
    pending = await fetchResponseWithTimeout(
      fetchImpl,
      CODEX_WHAM_RESET_CREDITS_URL,
      headers,
      timeoutMs,
    );
    const { response } = pending;
    if (response.status !== 200) {
      pending.cleanup();
      return [];
    }
    const bodyText = await pending.readBodyText();
    if (
      isCloudflareChallengeResponse(response.status, response.headers.get("content-type"), bodyText)
    ) {
      return [];
    }
    const parsed: unknown = JSON.parse(bodyText);
    return parseCodexResetCreditExpiries(parsed);
  } catch {
    pending?.cleanup();
    return [];
  }
}

export type CodexWhamUsageResult =
  | {
      readonly kind: "ok";
      readonly credits: AccountCreditsSnapshot;
      readonly observedAt: string;
      readonly planType?: string;
    }
  | { readonly kind: "auth_expired" }
  | { readonly kind: "rate_limited"; readonly retryAfterMs?: number }
  | { readonly kind: "transient"; readonly reason: string }
  | { readonly kind: "empty" };

export interface FetchCodexWhamUsageInput {
  readonly accessToken: string;
  readonly accountId: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly resetCreditsTimeoutMs?: number;
  readonly retryDelayMs?: number;
  readonly now?: () => Date;
}

/**
 * Strictly read-only query of `GET https://chatgpt.com/backend-api/wham/usage` for a local
 * file-backed ChatGPT OAuth slot. Never refreshes or rotates tokens.
 */
export async function fetchCodexWhamUsage(
  input: FetchCodexWhamUsageInput,
): Promise<CodexWhamUsageResult> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const timeoutMs = input.timeoutMs ?? CODEX_WHAM_USAGE_TIMEOUT_MS;
  const resetCreditsTimeoutMs = input.resetCreditsTimeoutMs ?? CODEX_WHAM_RESET_CREDITS_TIMEOUT_MS;
  const now = input.now ?? (() => new Date());
  const headers = buildCodexWhamHeaders({
    accessToken: input.accessToken,
    accountId: input.accountId,
  });

  let pending: Awaited<ReturnType<typeof fetchResponseWithTimeout>> | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      pending = await fetchResponseWithTimeout(fetchImpl, CODEX_WHAM_USAGE_URL, headers, timeoutMs);
      break;
    } catch (error) {
      if (attempt === 0 && isRetryableTransportError(error)) {
        const backoff = input.retryDelayMs ?? 250 + Math.floor(Math.random() * 250);
        await delayMs(backoff);
        continue;
      }
      return {
        kind: "transient",
        reason: isAbortOrTimeoutError(error) ? "timeout" : "network",
      };
    }
  }

  if (!pending) {
    return { kind: "transient", reason: "network" };
  }

  const { response } = pending;
  const contentType = response.headers.get("content-type");
  const nowDate = now();
  const nowMs = nowDate.getTime();

  if (response.status === 401) {
    pending.cleanup();
    return { kind: "auth_expired" };
  }
  if (response.status === 429) {
    const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), nowMs);
    pending.cleanup();
    return {
      kind: "rate_limited",
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  if (response.status >= 300 && response.status < 400) {
    pending.cleanup();
    return { kind: "transient", reason: "redirect" };
  }

  let bodyText: string;
  try {
    bodyText = await pending.readBodyText();
  } catch (error) {
    pending.cleanup();
    return {
      kind: "transient",
      reason: isAbortOrTimeoutError(error) ? "timeout" : "network",
    };
  }
  if (isCloudflareChallengeResponse(response.status, contentType, bodyText)) {
    return { kind: "transient", reason: "cloudflare" };
  }
  if (!response.ok) {
    return { kind: "transient", reason: `http_${response.status}` };
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(bodyText);
  } catch {
    return { kind: "transient", reason: "invalid_json" };
  }

  const snapshot = observeCodexRateLimitSnapshot(parsedBody, { nowMs });
  let resetCredits: CodexRateLimitResetCredits | null =
    observeCodexRateLimitResetCredits(parsedBody);

  // Best-effort second-stage lookup for per-card expiry timestamps when reset cards are available.
  if (
    resetCredits &&
    resetCredits.availableCount > 0 &&
    (!resetCredits.expiresAtUnix || resetCredits.expiresAtUnix.length === 0)
  ) {
    const expiries = await fetchResetCreditDetailsBestEffort(
      fetchImpl,
      headers,
      resetCreditsTimeoutMs,
    );
    if (expiries.length > 0) {
      resetCredits = {
        availableCount: resetCredits.availableCount,
        nextExpiresAtUnix: expiries[0]!,
        expiresAtUnix: expiries,
      };
    }
  }

  const credits = projectCodexRateLimitSnapshotToCredits(snapshot, resetCredits);
  if (!credits) {
    return { kind: "empty" };
  }
  return {
    kind: "ok",
    credits,
    observedAt: nowDate.toISOString(),
    ...(snapshot?.planType ? { planType: snapshot.planType } : {}),
  };
}
