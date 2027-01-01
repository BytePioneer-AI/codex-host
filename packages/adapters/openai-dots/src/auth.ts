// SPDX-License-Identifier: LGPL-3.0-only
// Strictly read-only reuse of local Codex ChatGPT OAuth credentials (`$CODEX_HOME/auth.json`).
// Never writes to disk, never reads or uses `refresh_token`, and never calls `/oauth/token`.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { OpenAiDotsError } from "./errors.js";

const DEFAULT_CACHE_TTL_MS = 2_000;

export interface OpenAiDotsCredential {
  readonly accessToken: string;
  readonly accountId: string;
  readonly expiresAtMs: number;
  readonly email?: string | undefined;
  readonly subject?: string | undefined;
  readonly fingerprint: string;
}

export type ParsedCodexAuthResult =
  | { readonly ok: true; readonly credential: OpenAiDotsCredential }
  | {
      readonly ok: false;
      readonly code: "auth_missing" | "auth_api_key" | "auth_expired";
      readonly message: string;
    };

export interface CodexReadOnlyAuthOptions {
  readonly environment?: Readonly<Record<string, string | undefined>> | undefined;
  readonly authFilePath?: string | undefined;
  readonly now?: (() => Date) | undefined;
  readonly cacheTtlMs?: number | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return isRecord(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

export function resolveCodexAuthPath(
  environment: Readonly<Record<string, string | undefined>> = process.env,
  overridePath?: string,
): string {
  if (overridePath?.trim()) return overridePath.trim();
  const codexHome = environment.CODEX_HOME?.trim();
  if (codexHome) return path.join(codexHome, "auth.json");
  const home = environment.HOME?.trim() || os.homedir();
  return path.join(home, ".codex", "auth.json");
}

/**
 * Validates a parsed Codex `auth.json` payload for read-only ChatGPT OAuth reuse.
 * Intentionally ignores `refresh_token` and never rotates tokens.
 */
export function parseCodexReadOnlyAuth(
  raw: unknown,
  nowMs: number = Date.now(),
): ParsedCodexAuthResult {
  if (!isRecord(raw)) {
    return {
      ok: false,
      code: "auth_missing",
      message:
        "No local Codex ChatGPT login found ($CODEX_HOME/auth.json). Sign in to Codex with your ChatGPT account to use OpenAI Dots.",
    };
  }

  const hasApiKey = typeof raw.OPENAI_API_KEY === "string" && raw.OPENAI_API_KEY.trim().length > 0;
  const authMode = typeof raw.auth_mode === "string" ? raw.auth_mode.trim().toLowerCase() : "";
  if (hasApiKey || (authMode && authMode !== "chatgpt")) {
    return {
      ok: false,
      code: "auth_api_key",
      message:
        "Codex is configured with an API key instead of ChatGPT OAuth. Sign in to Codex with your ChatGPT account to use OpenAI Dots.",
    };
  }

  const tokens = isRecord(raw.tokens) ? raw.tokens : null;
  const accessToken =
    tokens && typeof tokens.access_token === "string" ? tokens.access_token.trim() : "";
  const accountId = tokens && typeof tokens.account_id === "string" ? tokens.account_id.trim() : "";

  if (!accessToken || !accountId) {
    return {
      ok: false,
      code: "auth_missing",
      message:
        "No valid ChatGPT OAuth session found in $CODEX_HOME/auth.json. Sign in to Codex with your ChatGPT account to use OpenAI Dots.",
    };
  }

  const claims = decodeJwtPayload(accessToken);
  if (!claims) {
    return {
      ok: false,
      code: "auth_missing",
      message:
        "Codex OAuth access token in $CODEX_HOME/auth.json is malformed. Sign in to Codex with your ChatGPT account and retry.",
    };
  }

  const expSeconds = typeof claims.exp === "number" ? claims.exp : Number.NaN;
  const expiresAtMs = expSeconds * 1_000;
  if (!Number.isFinite(expiresAtMs)) {
    return {
      ok: false,
      code: "auth_missing",
      message:
        "Codex OAuth access token in $CODEX_HOME/auth.json has no valid expiration. Sign in to Codex with your ChatGPT account and retry.",
    };
  }

  const authClaims = isRecord(claims["https://api.openai.com/auth"])
    ? claims["https://api.openai.com/auth"]
    : null;
  const claimAccountId =
    typeof authClaims?.chatgpt_account_id === "string" ? authClaims.chatgpt_account_id : undefined;
  if (claimAccountId && claimAccountId !== accountId) {
    return {
      ok: false,
      code: "auth_missing",
      message:
        "Codex OAuth account_id does not match the access token in $CODEX_HOME/auth.json. Sign in to Codex again.",
    };
  }

  if (expiresAtMs <= nowMs) {
    return {
      ok: false,
      code: "auth_expired",
      message:
        "Your local Codex ChatGPT OAuth session has expired. Open Codex to refresh your login, then retry OpenAI Dots.",
    };
  }

  let email: string | undefined;
  if (tokens && typeof tokens.id_token === "string") {
    const idClaims = decodeJwtPayload(tokens.id_token);
    if (typeof idClaims?.email === "string" && idClaims.email.trim()) {
      email = idClaims.email.trim();
    }
  }
  if (!email) {
    const profileClaims = isRecord(claims["https://api.openai.com/profile"])
      ? claims["https://api.openai.com/profile"]
      : null;
    if (typeof profileClaims?.email === "string" && profileClaims.email.trim()) {
      email = profileClaims.email.trim();
    }
  }

  const subject =
    typeof claims.sub === "string" && claims.sub.trim() ? claims.sub.trim() : undefined;
  const fingerprint = createHash("sha256")
    .update(`${accountId}:${subject ?? ""}:${accessToken}`)
    .digest("hex");

  return {
    ok: true,
    credential: {
      accessToken,
      accountId,
      expiresAtMs,
      ...(email ? { email } : {}),
      ...(subject ? { subject } : {}),
      fingerprint,
    },
  };
}

export class CodexReadOnlyAuthProvider {
  readonly #authFilePath: string;
  readonly #now: () => Date;
  readonly #cacheTtlMs: number;

  #cached: { readonly credential: OpenAiDotsCredential; readonly readAtMs: number } | null = null;
  #lastFingerprint = "none";

  constructor(options: CodexReadOnlyAuthOptions = {}) {
    this.#authFilePath = resolveCodexAuthPath(options.environment, options.authFilePath);
    this.#now = options.now ?? (() => new Date());
    this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  }

  get authFilePath(): string {
    return this.#authFilePath;
  }

  /**
   * Reads local `$CODEX_HOME/auth.json` in strictly read-only mode.
   * Retries the file read once to tolerate concurrent atomic writes by Codex CLI.
   */
  async getCredential(options?: { readonly forceReload?: boolean }): Promise<OpenAiDotsCredential> {
    const nowMs = this.#now().getTime();
    if (
      !options?.forceReload &&
      this.#cached &&
      nowMs - this.#cached.readAtMs < this.#cacheTtlMs &&
      this.#cached.credential.expiresAtMs > nowMs
    ) {
      return this.#cached.credential;
    }

    const parsed = await this.#readFromDiskWithRetry(nowMs);
    if (!parsed.ok) {
      this.#cached = null;
      this.#lastFingerprint = "none";
      throw new OpenAiDotsError(parsed.message, parsed.code, { retryable: false });
    }

    this.#cached = { credential: parsed.credential, readAtMs: nowMs };
    this.#lastFingerprint = parsed.credential.fingerprint.slice(0, 16);
    return parsed.credential;
  }

  async tryGetCredential(options?: {
    readonly forceReload?: boolean;
  }): Promise<OpenAiDotsCredential | null> {
    try {
      return await this.getCredential(options);
    } catch {
      return null;
    }
  }

  /**
   * Called after an upstream HTTP/WS 401. Performs a single read-only disk reload to check
   * whether Codex has already rotated `access_token`; never refreshes tokens itself.
   * Returns `null` if the token is unchanged, missing, or expired so callers circuit-break immediately.
   */
  async reloadAfterUnauthorized(rejectedAccessToken: string): Promise<OpenAiDotsCredential | null> {
    this.#cached = null;
    try {
      const fresh = await this.getCredential({ forceReload: true });
      if (fresh.accessToken === rejectedAccessToken) {
        this.#cached = null;
        return null;
      }
      return fresh;
    } catch {
      this.#cached = null;
      return null;
    }
  }

  invalidateCache(): void {
    this.#cached = null;
  }

  cacheVersion(): string {
    return `dots-auth:${this.#lastFingerprint}`;
  }

  async #readFromDiskWithRetry(nowMs: number): Promise<ParsedCodexAuthResult> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const text = await readFile(this.#authFilePath, "utf8");
        const parsedJson: unknown = JSON.parse(text);
        return parseCodexReadOnlyAuth(parsedJson, nowMs);
      } catch (error) {
        lastError = error;
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? (error as { code?: unknown }).code
            : undefined;
        if (code === "ENOENT") {
          return {
            ok: false,
            code: "auth_missing",
            message:
              "No local Codex auth file found ($CODEX_HOME/auth.json). Sign in to Codex with your ChatGPT account to use OpenAI Dots.",
          };
        }
        // Retry once in case official Codex is mid-rename on auth.json.
      }
    }

    const detail = lastError instanceof Error ? lastError.message : "unreadable auth.json";
    return {
      ok: false,
      code: "auth_missing",
      message: `Unable to read local Codex ChatGPT credentials ($CODEX_HOME/auth.json): ${detail}`,
    };
  }
}
