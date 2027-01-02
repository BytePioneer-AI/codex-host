import { describeAuthError, sanitizeAuthErrorText } from "@codexhost/harness-adapter";
import {
  HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE,
  type HarnessAdapterAuthStatus,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import { resolveEffectiveProxy } from "../network-proxy-settings.js";

export { sanitizeAuthErrorText, type SanitizeAuthErrorOptions } from "@codexhost/harness-adapter";

export function sanitizeAuthErrorMessage(error: unknown, params?: HarnessAuthParams): string {
  return sanitizeAuthErrorText(error, { params });
}

export function authErrorCode(error: unknown): number {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE
    ? HARNESS_AUTH_EXTERNAL_CLIENT_CONFLICT_CODE
    : -32077;
}

/** Failures may arrive as exceptions or as a terminal login snapshot, including via Broker. */
export class AuthErrorReporter {
  readonly #lastStatusError = new Map<string, string>();
  readonly #lastFailedLogin = new Map<string, string>();

  constructor(
    private readonly host: {
      readonly environment: NodeJS.ProcessEnv;
      diagnose(message: string): void;
    },
  ) {}

  failure(
    error: unknown,
    params: HarnessAuthParams,
    login?: HarnessAuthStatus["activeLogin"],
  ): string {
    const { message, chain, target } = describeAuthError(error, {
      params,
      extraSecrets: [login?.userCode, login?.loginId],
      maxLength: login ? 1024 : 512,
    });
    if (
      login?.state !== "failed" &&
      (params.action === "status" || params.action === "loginStatus")
    ) {
      const key = JSON.stringify([login?.loginId, target, chain]);
      if (this.#lastStatusError.get(params.harnessId) === key) return message;
      this.#lastStatusError.set(params.harnessId, key);
    }
    if (login?.state === "failed") {
      if (this.#lastFailedLogin.get(params.harnessId) === login.loginId) return message;
      this.#lastFailedLogin.set(params.harnessId, login.loginId);
    }
    const methodId = params.action === "loginStart" ? params.methodId : login?.methodId;
    const { effectiveProxySource, effectiveProxyUrl } = resolveEffectiveProxy(
      this.host.environment,
    );
    const diagnostic = {
      harnessId: params.harnessId,
      action: params.action,
      methodId: methodId && sanitizeAuthErrorText(methodId, { params, maxLength: 128 }),
      target,
      effectiveProxySource,
      effectiveProxyUrl: effectiveProxyUrl?.slice(0, 384) ?? null,
      chain,
    };
    this.host.diagnose(`Harness auth failed: ${JSON.stringify(diagnostic)}`);
    return message;
  }

  status(status: HarnessAdapterAuthStatus, params: HarnessAuthParams): HarnessAuthStatus {
    const { authDiagnostic, ...result } = status;
    const login = status.activeLogin;
    const error = login?.error ?? status.error;
    if (!error && login?.state !== "failed") {
      this.#lastStatusError.delete(params.harnessId);
      return result;
    }
    const message = this.failure(
      authDiagnostic ? { message: error, authDiagnostic } : error,
      params,
      login,
    );
    if (status.error) {
      result.error =
        status.error === error
          ? message
          : sanitizeAuthErrorText(status.error, {
              params,
              extraSecrets: [login?.userCode, login?.loginId],
              maxLength: 1024,
            });
    }
    if (login?.error) result.activeLogin = { ...login, error: message };
    return result;
  }
}
