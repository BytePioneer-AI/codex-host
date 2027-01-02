import {
  harnessAuthDiagnosticSchema,
  type HarnessAuthDiagnostic,
  type HarnessAuthParams,
} from "@codexhost/shared-contracts";

import { redactMultilineSecrets } from "./diagnostic-redaction.js";
import { ESCAPED_QUOTED_VALUE } from "./diagnostics.js";

const PROXY_HINT =
  "Check Settings → General → Network Proxy. Use an HTTP proxy URL and restart Host after changes. 请检查「设置 → 通用设置 → 网络代理」，使用 HTTP 代理地址，更改后重启 Host。";
const PROXY_AUTH_REQUIRED = /\bHTTP 407\b/iu;
const NETWORK_FAILURES = [
  /\b(?:fetch failed|failed to fetch|network (?:error|failure|unreachable|request failed)|socket hang up|connect(?:ion)? (?:timeout|timed out|refused|reset)|getaddrinfo|aborted due to timeout)\b/iu,
  /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|ENETDOWN|ENOTFOUND|EAI_AGAIN|EPIPE|EPROTO|UND_ERR_(?:CONNECT(?:_TIMEOUT)?|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET|(?:PROXY|PRX|TLS|SSL)_\w+)|ERR_(?:TLS|SSL|PROXY|SOCKET|NETWORK)_\w+)\b/iu,
  /\b(?:CERT_\w+|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_(?:VERIFY|GET_ISSUER)\w*|TLS (?:handshake|error)|SSL routines|wrong version number|self[- ]signed certificate)\b/iu,
  /\b(?:proxy (?:authentication|connection|connect|protocol|error|unreachable|tunnel)|HTTP 407)\b/iu,
];
const NON_TRANSPORT =
  /\b(?:HTTP(?:\/[\d.]+)?\s+(?:401|403)|UND_ERR_(?:RESPONSE|INVALID_\w+|ABORTED)|ABORT_ERR|ERR_(?:CANCELED|INVALID_ARG_\w+)|abort(?:ed(?! due to timeout)|error)?|cancel(?:l?ed(?:error)?|lation)|validation\s*(?:error|failed)|invalid (?:argument|input|url))\b/iu;
const NETWORK_FIELDS = ["code", "errno", "syscall", "hostname", "address", "port"] as const;
const URL_PATTERN = /\bhttps?:\/\/[^\s"'<>),]+/giu;
const AUTH_FIELD_PATTERN = new RegExp(
  String.raw`(\b(?:[\w-]*token|client[_-]?secret|verifier|code_verifier|session|csrf)["']?\s*[:=]\s*)(?:${ESCAPED_QUOTED_VALUE}|["']?[^\s"',;}\]]+)`,
  "giu",
);

export interface SanitizeAuthErrorOptions {
  readonly fallback?: string;
  readonly extraSecrets?: readonly (string | undefined)[];
  readonly maxLength?: number;
  readonly target?: string;
  readonly redact?: (text: string) => string;
  readonly params?: HarnessAuthParams | undefined;
}

function redact(value: string, secrets: readonly (string | undefined)[]): string {
  let text = value;
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 3) text = text.replaceAll(trimmed, "[redacted]");
  }
  // Cookies can have arbitrary names. Remove the entire field before joining lines.
  text = text.replace(
    /\b(?:set-cookie|cookies?|cookie[_-]?header|authorization)(?:\\?["']\s*[:,=]|\s*[:=])\s*(?:\[(?:"(?:\\.|[^"\\])*"|[^[\]"])*\]|[^\r\n]*)/giu,
    "[redacted]",
  );
  return redactMultilineSecrets(text)
    .replace(URL_PATTERN, (raw) => {
      const url = URL.parse(raw);
      if (!url) return "[redacted]";
      return url.origin + url.pathname;
    })
    .replace(/(^|[\s('"])[^\s/:@]+:[^\s/]+@/gu, "$1")
    .replace(
      /([?&](?:code|token|id_token|access_token|refresh_token|api_key|secret|password|key)=)[^&\s"'<>]+/giu,
      "$1[redacted]",
    )
    .replace(/\/[^\s"'<>]*/gu, (path) =>
      path
        .split(/[?#]/u, 1)[0]!
        .replace(/(\/(?:[\w-]*token|secret|password|session)\/)[^/]+/giu, "$1[redacted]"),
    )
    .replace(/\b(?:Bearer|Basic)\s+[^\s"',;]+/giu, "[redacted]")
    .replace(/\b(?:sk|xai|ghp|gho|ghu|ghs|ghr|AIza|ya29)[-_A-Za-z0-9.]{8,}\b/gu, "[redacted]")
    .replace(
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{6,})?\b/gu,
      "[redacted]",
    )
    .replace(AUTH_FIELD_PATTERN, (_, field: string, quote?: string) =>
      quote ? `${field}${quote}[redacted]${quote}` : "[redacted]",
    )
    .replace(
      /\b(?=[A-Za-z0-9_-]{40,}\b)(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{40,}\b/gu,
      "[redacted]",
    )
    .replace(/\s+/gu, " ")
    .trim();
}

function endpoint(node: Record<string, unknown>): string | undefined {
  const url = node.url ?? node.href ?? node.target ?? node.input;
  if (url instanceof URL) return url.href;
  if (typeof url === "string" && /^https?:\/\//iu.test(url)) return url;
  const host = node.hostname ?? node.host;
  if (typeof host === "string" && typeof node.path === "string" && node.path.startsWith("/")) {
    return host + node.path;
  }
  return undefined;
}

/** Keep only allowlisted fields. Never serialize an error, request, headers or stack. */
export function describeAuthError(error: unknown, options: SanitizeAuthErrorOptions = {}) {
  const { params, maxLength = 512, fallback = "Harness authentication operation failed" } = options;
  const secrets = [...(options.extraSecrets ?? [])];
  if (params?.action === "loginStart") secrets.push(...Object.values(params.secrets ?? {}));
  if (params?.action === "loginSubmit") secrets.push(params.input);
  const clean = (value: string) => {
    const text = redact(value, secrets);
    return options.redact ? options.redact(text) : text;
  };
  const messages = new Set<string>();
  const chain = new Set<string>();
  const seen = new Set<unknown>();
  let network = false;
  let target = options.target;
  let host: string | undefined;

  const visit = (raw: unknown): void => {
    if (raw == null || seen.has(raw) || seen.size >= 16) return;
    seen.add(raw);
    const node = typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
    const message = typeof raw === "string" ? raw : node?.message;
    const text =
      typeof message === "string"
        ? message
        : node?.name === "TimeoutError"
          ? "Network request timed out"
          : "";
    const detail = clean(text.replaceAll(PROXY_HINT, ""));
    const parts = detail ? [detail] : [];
    if (node) {
      target ??= endpoint(node);
      // Keep rejection metadata when the next hop only receives a message.
      const status = node.statusCode ?? node.status;
      if (
        (status === 401 || status === 403 || status === 407) &&
        !detail.includes(`HTTP ${status}`)
      ) {
        parts.push(`HTTP ${status}`);
      }
      if (
        (node.name === "AbortError" || node.name === "ValidationError") &&
        !detail.includes(node.name)
      ) {
        parts.push(node.name);
      }
      for (const key of NETWORK_FIELDS) {
        const value = node[key];
        if (typeof value !== "string" && typeof value !== "number") continue;
        const field = clean(String(value));
        if (key === "hostname" || key === "address") host ??= field;
        if (field && !detail.includes(field) && (key !== "code" || typeof value === "string")) {
          parts.push(`${key}=${field}`);
        }
      }
    }
    const line = parts.join(" ");
    if (line) messages.add(line);
    // Any cause can have a shortened display message from an earlier hop.
    // Reapply this request's redactions before classifying or forwarding it.
    const forwarded = node?.authDiagnostic
      ? harnessAuthDiagnosticSchema.safeParse(node.authDiagnostic).data
      : undefined;
    target ??= forwarded?.target;
    if (forwarded?.chain.length) {
      for (const entry of forwarded.chain) chain.add(clean(entry));
    } else if (line) {
      chain.add(line);
    }
    network ||= node?.name === "TimeoutError" || text.includes(PROXY_HINT);
    if (node) {
      visit(node.cause);
      if (Array.isArray(node.errors)) {
        for (const child of node.errors.slice(0, 16)) visit(child);
      }
    }
  };
  visit(error);
  const evidence = [...messages, ...chain].join("\n");
  network ||= NETWORK_FAILURES.some((pattern) => pattern.test(evidence));
  network &&= !NON_TRANSPORT.test(evidence) || PROXY_AUTH_REQUIRED.test(evidence);
  const reason = [...messages].join(" → ") || clean(fallback);
  target = target ? clean(target) : (reason.match(URL_PATTERN)?.[0] ?? host);
  const prefix = target && !reason.includes(target) ? `${target} — ` : "";
  const hint = network ? ` ${PROXY_HINT}` : "";
  const limit = Math.max(0, maxLength - hint.length);
  const summary = prefix + reason;
  // A verbose wrapper must not push the innermost transport error off the display.
  const head = Math.floor(limit / 2);
  const message =
    network && summary.length > limit && head > 3
      ? summary.slice(0, head) + " … " + summary.slice(head + 3 - limit)
      : summary.slice(0, limit).trim();
  return {
    message: (message + hint).slice(0, maxLength),
    target: target?.slice(0, 384),
    chain: diagnosticChain([...chain].slice(0, 16)),
  };
}

// Reserve space for routing and proxy fields in the Host's 4096-character JSON line.
function diagnosticChain(chain: string[]): string[] {
  if (JSON.stringify(chain).length <= 2600) return chain;
  const half = Math.floor(560 / chain.length);
  return chain.map((part) => {
    if (part.length <= half * 2) return part;
    const shortened = part.slice(0, half) + "…" + part.slice(-half);
    // The Host reclassifies the forwarded chain, including rejections buried in verbose causes.
    const marker = part.match(PROXY_AUTH_REQUIRED)?.[0] ?? part.match(NON_TRANSPORT)?.[0];
    if (!marker || shortened.includes(marker)) return shortened;
    return (marker + " " + part).slice(0, half) + "…" + part.slice(-half);
  });
}

/** Safe to retain after the login secrets and original exception have been discarded. */
export class SanitizedAuthError extends Error {
  readonly authDiagnostic: HarnessAuthDiagnostic;

  constructor(error: unknown, options?: SanitizeAuthErrorOptions) {
    const { message, ...diagnostic } = describeAuthError(error, options);
    super(message);
    this.authDiagnostic = diagnostic;
  }
}

export function authErrorFields(error?: string | SanitizedAuthError) {
  if (!error) return {};
  return error instanceof SanitizedAuthError
    ? { error: error.message, authDiagnostic: error.authDiagnostic }
    : { error: error.trim().slice(0, 1024) };
}

export function sanitizeAuthErrorText(raw: unknown, options?: SanitizeAuthErrorOptions): string {
  return describeAuthError(raw, options).message;
}
