import type { HarnessAuthParams } from "@codexhost/shared-contracts";

const AUTH_SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/giu,
  /Basic\s+[A-Za-z0-9+/]+=*/giu,
  /\b(?:sk|xai|ghp|gho|ghu|ghs|ghr|AIza|ya29)[-_A-Za-z0-9.]{8,}\b/gu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{6,})?\b/gu,
  /([?&](?:code|token|id_token|access_token|refresh_token|api_key|secret|password|key)=)[^&\s]+/giu,
  /((?:["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|authorization|secret|password|token)["']?\s*[:=]\s*["']?))[^\s"',;}\]]+/giu,
  /\b(?=[A-Za-z0-9_-]{40,}\b)(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{40,}\b/gu,
];

export interface SanitizeAuthErrorOptions {
  readonly fallback?: string;
  readonly extraSecrets?: readonly string[];
  readonly maxLength?: number;
}

/**
 * Normalizes and redacts sensitive tokens, JWTs, credentials, and caller-supplied secrets from
 * authentication error text before it reaches logs, JSON-RPC responses, or UI surfaces.
 */
export function sanitizeAuthErrorText(raw: unknown, options?: SanitizeAuthErrorOptions): string {
  const fallback = options?.fallback ?? "Harness authentication operation failed";
  const maxLength = options?.maxLength ?? 512;
  const text = typeof raw === "string" ? raw : raw instanceof Error ? raw.message : "";
  let sanitized = text.replace(/[\r\n\t]+/gu, " ").trim();
  if (!sanitized) return fallback;

  for (const secret of options?.extraSecrets ?? []) {
    const trimmed = secret.trim();
    if (trimmed.length >= 3) {
      sanitized = sanitized.split(trimmed).join("[redacted]");
    }
  }
  for (const pattern of AUTH_SECRET_PATTERNS) {
    sanitized = sanitized.replace(pattern, (_match, prefix?: string) =>
      typeof prefix === "string" ? `${prefix}[redacted]` : "[redacted]",
    );
  }
  sanitized = sanitized.slice(0, maxLength).trim();
  return sanitized || fallback;
}

/** Sanitizes an authentication error while also redacting any secrets submitted in `params`. */
export function sanitizeAuthErrorMessage(error: unknown, params?: HarnessAuthParams): string {
  const extraSecrets =
    params?.action === "loginStart"
      ? Object.values(params.secrets ?? {})
      : params?.action === "loginSubmit"
        ? [params.input]
        : [];
  return sanitizeAuthErrorText(error, {
    fallback: "Harness authentication operation failed",
    extraSecrets,
  });
}
