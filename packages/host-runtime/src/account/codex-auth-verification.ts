import type { Writable } from "node:stream";
import type { JsonObject } from "@codexhost/protocol-core";

import { sanitizeAuthErrorText } from "./auth-error-sanitize.js";
import type {
  CodexAuthMaintenanceControl,
  CodexAuthRuntimeOwner,
  ParsedCodexAuth,
} from "./codex-auth.js";

const DEFAULT_CONFIG_READ_TIMEOUT_MS = 2_000;
const CONFIG_READ_TIMED_OUT = Symbol("codex-config-read-timed-out");

export type CredentialStoreModeSource = "config/read" | "config.toml";

export interface ResolvedCredentialStoreMode {
  readonly mode: string;
  readonly source: CredentialStoreModeSource;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function hasDecodableJwtPayload(token: string): boolean {
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return false;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return isRecord(parsed);
  } catch {
    return false;
  }
}

export function unsupportedCodexStoreErrorMessage(
  storeMode: string,
  source: CredentialStoreModeSource = "config.toml",
): string {
  if (source === "config/read") {
    return (
      `Codex credential storage is currently "${storeMode}" (reported by Codex config/read). ` +
      `Set cli_auth_credentials_store = "file" in ~/.codex/config.toml to enable multi-account switching.`
    );
  }
  return (
    `Codex credential storage is configured as "${storeMode}" in config.toml. ` +
    `Set cli_auth_credentials_store = "file" in ~/.codex/config.toml to enable multi-account switching.`
  );
}

/**
 * Resolves the active `cli_auth_credentials_store` mode, preferring live official `config/read`
 * when the official runtime is running and falling back to `$CODEX_HOME/config.toml`.
 */
export async function resolveEffectiveCodexCredentialStoreMode(input: {
  readonly owner: Pick<CodexAuthRuntimeOwner, "running" | "controlRequest">;
  readonly readConfigTomlMode: () => Promise<string>;
  readonly timeoutMs?: number;
}): Promise<ResolvedCredentialStoreMode> {
  if (input.owner.running) {
    const timeoutMs = input.timeoutMs ?? DEFAULT_CONFIG_READ_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = input.owner.controlRequest("config/read", { includeLayers: false });
      const response =
        timeoutMs > 0
          ? await Promise.race([
              pending,
              new Promise<typeof CONFIG_READ_TIMED_OUT>((resolve) => {
                timer = setTimeout(() => resolve(CONFIG_READ_TIMED_OUT), timeoutMs);
                timer.unref?.();
              }),
            ])
          : await pending;
      if (response === CONFIG_READ_TIMED_OUT) {
        void pending.catch(() => undefined);
      } else if (!response.error && isRecord(response.result) && isRecord(response.result.config)) {
        const liveMode = nonEmptyString(
          response.result.config.cli_auth_credentials_store,
        )?.toLowerCase();
        if (liveMode) {
          return { mode: liveMode, source: "config/read" };
        }
      }
    } catch {
      // Fall back to config.toml when config/read is unavailable or fails.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  return {
    mode: await input.readConfigTomlMode(),
    source: "config.toml",
  };
}

/**
 * Verifies a slot's `auth.json` bytes are structurally complete before overwriting live
 * `$CODEX_HOME/auth.json`. API-key slots require a non-empty key; ChatGPT OAuth slots require
 * `access_token`, `refresh_token`, and a decodable JWT `id_token`.
 */
export function assertCodexSlotAuthCompleteForSwitch(raw: Buffer): void {
  const text = raw.toString("utf8").trim();
  if (!text) {
    throw new Error("Target Codex account slot auth.json is empty");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Target Codex account slot auth.json contains invalid JSON");
  }
  if (!isRecord(parsed)) {
    throw new Error("Target Codex account slot auth.json must contain a JSON object");
  }

  if (nonEmptyString(parsed.OPENAI_API_KEY)) {
    return;
  }

  const authMode = nonEmptyString(parsed.auth_mode)?.toLowerCase();
  if (authMode && authMode !== "chatgpt") {
    throw new Error(
      `Target Codex account slot auth.json has unsupported auth_mode "${authMode}" without OPENAI_API_KEY`,
    );
  }

  const tokens = isRecord(parsed.tokens) ? parsed.tokens : null;
  if (!tokens) {
    throw new Error("Target Codex account slot auth.json is missing tokens object");
  }

  const missing: string[] = [];
  const accessToken = nonEmptyString(tokens.access_token);
  const refreshToken = nonEmptyString(tokens.refresh_token);
  const idToken = nonEmptyString(tokens.id_token);
  if (!accessToken) missing.push("tokens.access_token");
  if (!refreshToken) missing.push("tokens.refresh_token");
  if (!idToken) missing.push("tokens.id_token");
  if (missing.length > 0) {
    throw new Error(
      `Target Codex account slot auth.json is incomplete (missing ${missing.join(", ")}); sign in again before switching`,
    );
  }
  if (!hasDecodableJwtPayload(idToken!)) {
    throw new Error(
      "Target Codex account slot auth.json has a malformed tokens.id_token; sign in again before switching",
    );
  }
}

/**
 * Validates an official `account/read` JSON-RPC reply against the expected target slot.
 * Preserves sanitized RPC error codes/messages and distinguishes protocol errors from invalid results.
 */
export function verifyOfficialCodexAccountResponse(
  response: JsonObject,
  targetAuth: ParsedCodexAuth,
): { readonly email?: string; readonly plan?: string } {
  if (response.error !== undefined) {
    const rpcError = isRecord(response.error) ? response.error : null;
    const rawCode = rpcError?.code;
    const code =
      typeof rawCode === "number" || typeof rawCode === "string" ? String(rawCode) : undefined;
    const rawMessage =
      typeof rpcError?.message === "string"
        ? rpcError.message
        : typeof response.error === "string"
          ? response.error
          : "";
    const message = sanitizeAuthErrorText(rawMessage, { fallback: "" });
    if (code !== undefined && message) {
      throw new Error(
        `Official Codex account verification failed at account/read (RPC ${code}: ${message})`,
      );
    }
    if (code !== undefined) {
      throw new Error(`Official Codex account verification failed at account/read (RPC ${code})`);
    }
    if (message) {
      throw new Error(`Official Codex account verification failed at account/read (${message})`);
    }
    throw new Error(
      "Official Codex account verification failed at account/read (unknown RPC error)",
    );
  }

  if (!isRecord(response.result)) {
    throw new Error(
      "Official Codex account verification failed at account/read (invalid non-object result)",
    );
  }

  const account = response.result.account;
  if (!isRecord(account)) {
    throw new Error(
      "Official Codex did not activate the target account (account/read returned no active account)",
    );
  }
  if (targetAuth.kind === "api-key") {
    if (account.type !== "apiKey" && account.type !== "apikey") {
      throw new Error("Official Codex active account mode does not match target API key slot");
    }
    return {};
  }
  if (account.type !== "chatgpt") {
    throw new Error("Official Codex active account mode does not match target ChatGPT slot");
  }
  const liveEmail = nonEmptyString(account.email);
  if (liveEmail && targetAuth.email && liveEmail.toLowerCase() !== targetAuth.email.toLowerCase()) {
    throw new Error("Official Codex active account email does not match target slot");
  }
  const liveAccountId = nonEmptyString(account.accountId);
  if (liveAccountId && targetAuth.accountId && liveAccountId !== targetAuth.accountId) {
    throw new Error("Official Codex active account workspace does not match target slot");
  }
  const livePlan = nonEmptyString(account.planType)?.toLowerCase();
  return {
    ...(liveEmail ? { email: liveEmail } : {}),
    ...(livePlan ? { plan: livePlan } : {}),
  };
}

export interface CodexSwitchRollbackInput {
  readonly primaryError: unknown;
  readonly wroteLiveAuth: boolean;
  readonly backupRaw: Buffer | null;
  readonly control: CodexAuthMaintenanceControl;
  readonly owner: Pick<CodexAuthRuntimeOwner, "controlRequest">;
  readonly parseBackupAuth: (raw: Buffer) => ParsedCodexAuth | null;
  readonly restoreBackupAuthFile: (raw: Buffer) => Promise<void>;
  readonly clearLiveAuthAndActiveSlot: () => Promise<void>;
  readonly diagnosticOutput?: Writable;
}

/**
 * Rolls back a failed Codex account switch under the active maintenance barrier, explicitly
 * tracking every rollback step, verifying the restored account when one existed, and releasing
 * the ready barrier only after recovery finishes.
 */
export async function rollbackCodexAccountSwitch(input: CodexSwitchRollbackInput): Promise<never> {
  const sanitize = (raw: unknown, fallback: string) => sanitizeAuthErrorText(raw, { fallback });
  const rollbackErrors: string[] = [];
  let backupAuth: ParsedCodexAuth | null = null;
  if (input.backupRaw !== null) {
    try {
      backupAuth = input.parseBackupAuth(input.backupRaw);
    } catch (parseError) {
      rollbackErrors.push(
        `parse backup auth failed: ${sanitize(parseError, "invalid backup auth.json")}`,
      );
    }
  }

  let restoredDisk = true;
  if (input.wroteLiveAuth) {
    try {
      await input.control.stop();
    } catch (stopError) {
      rollbackErrors.push(`stop failed: ${sanitize(stopError, "could not stop official Codex")}`);
    }
    if (input.backupRaw !== null) {
      try {
        await input.restoreBackupAuthFile(input.backupRaw);
      } catch (restoreError) {
        restoredDisk = false;
        rollbackErrors.push(`restore auth.json failed: ${sanitize(restoreError, "write error")}`);
      }
    } else {
      try {
        await input.clearLiveAuthAndActiveSlot();
      } catch (removeError) {
        restoredDisk = false;
        rollbackErrors.push(`clear auth.json failed: ${sanitize(removeError, "remove error")}`);
      }
    }
  }

  let restarted = false;
  try {
    await input.control.start({ publishReady: false });
    restarted = true;
  } catch (restartError) {
    rollbackErrors.push(
      `restart failed: ${sanitize(restartError, "could not restart official Codex")}`,
    );
  }

  if (input.wroteLiveAuth && restarted && restoredDisk && backupAuth !== null) {
    try {
      const restoredResponse = await input.owner.controlRequest("account/read", {
        refreshToken: false,
      });
      verifyOfficialCodexAccountResponse(restoredResponse, backupAuth);
    } catch (verifyError) {
      rollbackErrors.push(
        `restored account verification failed: ${sanitize(verifyError, "account/read mismatch")}`,
      );
    }
  }

  if (restarted) {
    input.control.publishReady?.();
  }

  const primaryMessage = sanitize(input.primaryError, "Failed to switch Codex account");
  if (rollbackErrors.length > 0) {
    const rollbackSummary = sanitize(rollbackErrors.join("; "), "rollback error");
    input.diagnosticOutput?.write(
      `codexhost: Codex account switch rollback incomplete: ${rollbackSummary}\n`,
    );
    const maxTotalLength = 512;
    const prefix = " (rollback incomplete: ";
    const end = ")";
    const overhead = prefix.length + end.length;
    const minPrimaryReserve = Math.min(
      primaryMessage.length,
      Math.floor((maxTotalLength - overhead) / 2),
    );
    const maxSummaryLength = Math.max(0, maxTotalLength - overhead - minPrimaryReserve);
    const boundedSummary =
      rollbackSummary.length > maxSummaryLength
        ? `${rollbackSummary.slice(0, Math.max(0, maxSummaryLength - 1)).trimEnd()}…`
        : rollbackSummary;
    const suffix = `${prefix}${boundedSummary}${end}`;
    const maxPrimaryLength = Math.max(0, maxTotalLength - suffix.length);
    const boundedPrimary =
      primaryMessage.length > maxPrimaryLength
        ? `${primaryMessage.slice(0, Math.max(0, maxPrimaryLength - 1)).trimEnd()}…`
        : primaryMessage;
    const combined = `${boundedPrimary}${suffix}`;
    throw new Error(sanitize(combined, combined));
  }
  throw new Error(primaryMessage);
}
