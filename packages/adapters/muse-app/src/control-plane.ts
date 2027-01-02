// SPDX-License-Identifier: MIT
// HTTPS control plane client for muse.ai: auth check, session profile, VM wake/lease, token & notary.

import { setTimeout as delay } from "node:timers/promises";

import { SanitizedAuthError } from "@codexhost/harness-adapter";

import {
  MuseProtocolError,
  MuseRiskGuard,
  detectMuseRiskSignal,
  sanitizeMuseDiagnostic,
} from "./errors.js";

export const DEFAULT_MUSE_ORIGIN = "https://muse.ai";
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

export type MuseFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface MuseVmLease {
  vmId: string;
  vmName: string;
  gatewayUrl: string;
}

export interface MuseGatewayCredentials extends MuseVmLease {
  authToken: string;
  notaryToken?: string;
}

export interface MuseSessionProfile {
  viewerId: string;
  email?: string;
  name?: string;
  authenticated: boolean;
}

export interface MuseControlPlaneOptions {
  readonly baseUrl?: string | undefined;
  readonly fetch?: MuseFetch | undefined;
  readonly getCookieHeader: () => Promise<string | undefined> | string | undefined;
  readonly userAgent?: string | undefined;
  readonly riskGuard?: MuseRiskGuard | undefined;
}

function vmIdFromGateway(url: string): string | null {
  const match = /^wss:\/\/([a-z0-9-]{8,64})\.metaaivm\.com\/?/iu.exec(url.trim());
  return match ? match[1]!.toLowerCase() : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function firstNonEmpty(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/** Cookie verification exhausted its transport or gateway retries. */
export class MuseVerificationNetworkError extends SanitizedAuthError {}

export class MuseControlPlane {
  readonly #baseUrl: string;
  readonly #fetch: MuseFetch;
  readonly #getCookieHeader: () => Promise<string | undefined> | string | undefined;
  readonly #userAgent: string;
  readonly #riskGuard: MuseRiskGuard;
  #lease: MuseVmLease | null = null;
  #wakeRetry = 0;

  constructor(options: MuseControlPlaneOptions) {
    this.#baseUrl = (options.baseUrl ?? DEFAULT_MUSE_ORIGIN).replace(/\/+$/u, "");
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#getCookieHeader = options.getCookieHeader;
    this.#userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.#riskGuard = options.riskGuard ?? new MuseRiskGuard();
  }

  get riskGuard(): MuseRiskGuard {
    return this.#riskGuard;
  }

  clearLease(): void {
    this.#lease = null;
    this.#wakeRetry = 0;
  }

  async #request(
    method: "GET" | "POST",
    pathname: string,
    body?: unknown,
    signal?: AbortSignal,
    options?: { skipRiskCheck?: boolean; cookieOverride?: string },
  ): Promise<Record<string, unknown>> {
    if (!options?.skipRiskCheck) {
      this.#riskGuard.assertNotBlocked();
    }
    const cookieHeader = options?.cookieOverride ?? (await this.#getCookieHeader());
    if (!cookieHeader?.trim()) {
      throw new MuseProtocolError(
        "Meta Muse is not signed in. Configure session cookies or sign in via Connections.",
        "signed_out",
        { status: 401, riskLevel: "needs_login", retryable: false },
      );
    }

    const secrets = options?.cookieOverride
      ? [cookieHeader, ...cookieHeader.split(";").map((pair) => pair.slice(pair.indexOf("=") + 1))]
      : [cookieHeader];
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await delay(250 * attempt, undefined, { signal });
      signal?.throwIfAborted();
      try {
        const headers: Record<string, string> = {
          Accept: "application/json",
          "Accept-Language": "en-US,en;q=0.9",
          Cookie: cookieHeader,
          Origin: this.#baseUrl,
          Referer: `${this.#baseUrl}/`,
          "Sec-Fetch-Dest": "empty",
          "Sec-Fetch-Mode": "cors",
          "Sec-Fetch-Site": "same-origin",
          "User-Agent": this.#userAgent,
        };
        if (method === "POST") {
          headers["Content-Type"] = "application/json";
        }
        const deadline = options?.cookieOverride ? AbortSignal.timeout(15_000) : undefined;
        const requestSignal =
          deadline && signal ? AbortSignal.any([signal, deadline]) : (deadline ?? signal);
        const response = await this.#fetch(`${this.#baseUrl}${pathname}`, {
          method,
          headers,
          ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
          ...(requestSignal ? { signal: requestSignal } : {}),
        });

        const rawText = options?.cookieOverride
          ? await response.text()
          : await response.text().catch(() => "");
        if (options?.cookieOverride && response.status === 407) {
          throw new Error("Proxy authentication required (HTTP 407)");
        }
        let parsed: Record<string, unknown> = {};
        if (rawText.trim()) {
          try {
            parsed = asRecord(JSON.parse(rawText));
          } catch {
            // Keep rawText for error diagnostics.
          }
        }
        signal?.throwIfAborted();

        const riskSignal = detectMuseRiskSignal(
          response.status,
          rawText || String(parsed.error ?? ""),
        );

        if (riskSignal?.code === "checkpoint" || riskSignal?.code === "anomaly") {
          this.#riskGuard.trip(riskSignal.riskLevel!, `${pathname}: HTTP ${response.status}`);
          throw new MuseProtocolError(riskSignal.message, riskSignal.code, {
            status: response.status,
            riskLevel: riskSignal.riskLevel,
            retryable: false,
          });
        }

        if (response.status === 401 || response.status === 403) {
          const codeDetail = firstNonEmpty(parsed.type, parsed.code, parsed.error);
          const reasonDetail = firstNonEmpty(parsed.reason, parsed.message);
          const summaryParts = [codeDetail, reasonDetail].filter(
            (part, idx, arr): part is string => Boolean(part) && arr.indexOf(part) === idx,
          );
          const sanitizedDetail = sanitizeMuseDiagnostic(summaryParts.join(" / "), secrets).slice(
            0,
            120,
          );
          const statusSuffix = sanitizedDetail
            ? `HTTP ${response.status}: ${sanitizedDetail}`
            : `HTTP ${response.status}`;
          const invalidated = options?.skipRiskCheck
            ? true
            : this.#riskGuard.recordAuthFailure(`${pathname}: ${statusSuffix}`);
          throw new MuseProtocolError(
            invalidated
              ? `${pathname}: Meta Muse credentials expired or unauthorized (${statusSuffix})`
              : `${pathname}: temporary authorization error (${statusSuffix})`,
            "signed_out",
            {
              status: response.status,
              riskLevel: invalidated ? "needs_login" : undefined,
              retryable: !invalidated,
            },
          );
        }

        if (riskSignal?.code === "quota") {
          if (response.status === 429 && attempt < 2) {
            lastError = new MuseProtocolError(riskSignal.message, "quota", {
              status: response.status,
              riskLevel: "quota",
              retryable: true,
            });
            continue;
          }
          this.#riskGuard.trip("quota", `${pathname}: HTTP ${response.status}`);
          throw new MuseProtocolError(riskSignal.message, "quota", {
            status: response.status,
            riskLevel: "quota",
            retryable: response.status === 429,
          });
        }

        const gatewayFailure = [502, 503, 504].includes(response.status);
        if (gatewayFailure && attempt < 2) {
          lastError = new MuseProtocolError(`${pathname}: HTTP ${response.status}`, "http", {
            status: response.status,
            retryable: true,
          });
          continue;
        }

        if (!response.ok) {
          const reason = firstNonEmpty(parsed.error, parsed.message, rawText) ?? "";
          if (gatewayFailure && options?.cookieOverride) {
            throw new Error(`HTTP ${response.status} ${reason}`);
          }
          const detail = sanitizeMuseDiagnostic(reason, secrets).slice(0, 160);
          throw new MuseProtocolError(
            `${pathname}: HTTP ${response.status}${detail ? ` ${detail}` : ""}`,
            "http",
            { status: response.status, retryable: false },
          );
        }

        if (!options?.skipRiskCheck) {
          this.#riskGuard.recordSuccess();
        }
        return parsed;
      } catch (error) {
        signal?.throwIfAborted();
        lastError = error;
        if (error instanceof MuseProtocolError) {
          if (error.code === "signed_out" || !error.retryable || attempt >= 2) throw error;
          continue;
        }
        if (attempt >= 2) {
          if (options?.cookieOverride) {
            throw new MuseVerificationNetworkError(error, {
              target: this.#baseUrl + pathname,
              extraSecrets: secrets,
              redact: sanitizeMuseDiagnostic,
              fallback: "Network request failed",
            });
          }
          throw new MuseProtocolError(
            sanitizeMuseDiagnostic(
              error instanceof Error ? error.message : `${pathname}: network failure`,
              [cookieHeader],
            ),
            "vm_unavailable",
            { retryable: true, cause: error },
          );
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new MuseProtocolError(`${pathname}: request failed`, "http");
  }

  async authCheck(
    signal?: AbortSignal,
    options?: { cookieOverride?: string; skipRiskCheck?: boolean },
  ): Promise<{ ok: boolean; viewerId: string }> {
    const data = await this.#request("POST", "/api/auth/check", {}, signal, options);
    const viewerId = firstNonEmpty(data.viewer_id, data.viewerId, data.user_id, data.userId) ?? "";
    const ok = data.ok === true || (data.ok === undefined && viewerId.length > 0);
    return { ok, viewerId };
  }

  async readSession(
    signal?: AbortSignal,
    options?: { cookieOverride?: string; skipRiskCheck?: boolean },
  ): Promise<MuseSessionProfile> {
    const data = await this.#request("GET", "/api/session", undefined, signal, options);
    const user = asRecord(data.user ?? data.viewer ?? data.account);
    const viewerId =
      firstNonEmpty(user.id, user.user_id, user.viewer_id, data.viewer_id, data.user_id, data.id) ??
      "";
    const email = firstNonEmpty(user.email, data.email);
    const name = firstNonEmpty(user.name, user.display_name, data.name, data.display_name);
    const authenticated =
      data.authenticated !== false &&
      data.ok !== false &&
      (data.authenticated === true || data.ok === true || Boolean(viewerId || email || name));
    return {
      viewerId,
      ...(email ? { email } : {}),
      ...(name ? { name } : {}),
      authenticated,
    };
  }

  /** Verifies a cookie string via `/api/auth/check` + `/api/session` before persisting a slot. */
  async verifyCookies(cookieHeader: string, signal?: AbortSignal): Promise<MuseSessionProfile> {
    const auth = await this.authCheck(signal, {
      cookieOverride: cookieHeader,
      skipRiskCheck: true,
    });
    if (!auth.ok) {
      throw new MuseProtocolError(
        "Meta Muse /api/auth/check rejected the provided cookies.",
        "signed_out",
        { status: 401, riskLevel: "needs_login", retryable: false },
      );
    }
    const session = await this.readSession(signal, {
      cookieOverride: cookieHeader,
      skipRiskCheck: true,
    });
    if (!session.authenticated) {
      throw new MuseProtocolError(
        "Meta Muse /api/session rejected the provided cookies.",
        "signed_out",
        { status: 401, riskLevel: "needs_login", retryable: false },
      );
    }
    return { ...session, viewerId: session.viewerId || auth.viewerId };
  }

  async wake(signal?: AbortSignal, vmId?: string): Promise<void> {
    const targetVmId = vmId ?? this.#lease?.vmId;
    if (!targetVmId) return;
    try {
      await this.#request(
        "POST",
        "/api/hatch/vm/wake",
        { vm_id: targetVmId, retry_count: this.#wakeRetry++ },
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (
        error instanceof MuseProtocolError &&
        (error.code === "signed_out" || error.code === "anomaly" || error.code === "checkpoint")
      ) {
        throw error;
      }
    }
  }

  async leaseVm(signal?: AbortSignal): Promise<MuseVmLease> {
    let lastError: unknown;
    for (const vmType of ["standard", "hatch_vm"] as const) {
      try {
        const data = await this.#request("POST", "/api/hatch/lease-vm", { vmType }, signal);
        signal?.throwIfAborted();
        const gatewayUrl = firstNonEmpty(data.gatewayUrl, data.gateway_url) ?? "";
        const vmName = firstNonEmpty(data.vmName, data.vm_name) ?? "";
        const vmId = firstNonEmpty(data.vmId, data.vm_id) ?? vmIdFromGateway(gatewayUrl) ?? vmName;
        if (data.status === "assigned" && gatewayUrl && vmId) {
          this.#lease = { vmId, vmName: vmName || vmId, gatewayUrl };
          return this.#lease;
        }
        lastError = new MuseProtocolError(
          `lease-vm: status ${String(data.status ?? "unknown")}`,
          "vm_unavailable",
          { retryable: true },
        );
      } catch (error) {
        signal?.throwIfAborted();
        if (
          error instanceof MuseProtocolError &&
          (error.code === "signed_out" || error.code === "anomaly" || error.code === "checkpoint")
        ) {
          throw error;
        }
        lastError = error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new MuseProtocolError("lease-vm failed", "vm_unavailable", { retryable: true });
  }

  /** Full control-plane bootstrap sequence for establishing a Noise WSS connection. */
  async fetchGatewayCredentials(options?: {
    forceRefresh?: boolean;
    signal?: AbortSignal;
  }): Promise<MuseGatewayCredentials> {
    const signal = options?.signal;
    const lease = this.#lease && !options?.forceRefresh ? this.#lease : await this.leaseVm(signal);
    await this.wake(signal, lease.vmId);

    const tokenBody: Record<string, unknown> = {
      vmAddress: lease.gatewayUrl,
      vmName: lease.vmName,
    };
    if (options?.forceRefresh) tokenBody.force_refresh = true;
    const tokenRes = await this.#request("POST", "/api/hatch/token", tokenBody, signal);
    const authToken = firstNonEmpty(tokenRes.token);
    if (!authToken) {
      throw new MuseProtocolError("hatch/token did not return a token", "http", {
        retryable: false,
      });
    }

    let notaryToken = firstNonEmpty(tokenRes.notary_token, tokenRes.notaryToken);
    if (!notaryToken) {
      try {
        const notaryRes = await this.#request(
          "POST",
          "/api/hatch/noise-notary-token",
          { vmName: lease.vmName },
          signal,
        );
        notaryToken = firstNonEmpty(notaryRes.notaryToken, notaryRes.notary_token);
      } catch (error) {
        signal?.throwIfAborted();
        if (
          error instanceof MuseProtocolError &&
          (error.code === "signed_out" || error.code === "anomaly" || error.code === "checkpoint")
        ) {
          throw error;
        }
      }
    }
    // Skip CVM delegation notary tokens (`delegation.*`).
    if (notaryToken?.startsWith("delegation.")) {
      notaryToken = undefined;
    }
    return { ...lease, authToken, ...(notaryToken ? { notaryToken } : {}) };
  }
}
