export type RedirectHostPolicy = "github" | "github-static" | "cnb" | "r2";

export const OFFICIAL_R2_HOST = "dl.chost.dev";

export interface SafeRedirectFetchOptions {
  fetch?: typeof fetch;
  policy?: RedirectHostPolicy;
  method?: "GET" | "HEAD";
  headers?: Record<string, string>;
  signal?: AbortSignal;
  maxRedirects?: number;
}

export interface SafeRedirectFetchResult {
  response: Response;
  finalUrl: string;
}

const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const ALWAYS_STRIPPED_HEADERS = new Set(["authorization", "cookie", "proxy-authorization"]);
const CROSS_ORIGIN_STRIPPED_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "if-none-match",
  "x-github-api-version",
]);

const ALLOWED_GITHUB_STATIC_HOSTS = new Set([
  "github.com",
  "codeload.github.com",
  "raw.githubusercontent.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);

export function isAllowedGitHubStaticHost(hostname: string): boolean {
  return ALLOWED_GITHUB_STATIC_HOSTS.has(hostname.toLowerCase());
}

export function isAllowedGitHubHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === "api.github.com" || isAllowedGitHubStaticHost(normalized);
}

export function isAllowedCnbHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === "cnb.cool" || normalized === "asset.cnb.cool";
}

export function isAllowedR2Host(hostname: string): boolean {
  return hostname.toLowerCase() === OFFICIAL_R2_HOST;
}

export function inferRedirectPolicy(rawUrl: string | URL): RedirectHostPolicy {
  const url = typeof rawUrl === "string" ? new URL(rawUrl) : rawUrl;
  if (isAllowedGitHubHost(url.hostname)) return "github";
  if (isAllowedCnbHost(url.hostname)) return "cnb";
  if (isAllowedR2Host(url.hostname)) return "r2";
  throw new Error(`disallowed update host: ${url.hostname}`);
}

export function validateAllowedHttpsUrl(rawUrl: string | URL, policy: RedirectHostPolicy): URL {
  const url = typeof rawUrl === "string" ? new URL(rawUrl) : new URL(rawUrl.toString());
  if (url.protocol !== "https:" || url.username || url.password || url.port !== "") {
    throw new Error(`update URL must use standard HTTPS without credentials: ${url.protocol}`);
  }
  const allowed =
    policy === "github"
      ? isAllowedGitHubHost(url.hostname)
      : policy === "github-static"
        ? isAllowedGitHubStaticHost(url.hostname)
        : policy === "cnb"
          ? isAllowedCnbHost(url.hostname)
          : isAllowedR2Host(url.hostname);
  if (!allowed) {
    throw new Error(`update URL host '${url.hostname}' is not allowed for ${policy}`);
  }
  return url;
}

function sanitizeHeaders(
  headers: Record<string, string> | undefined,
  stripSet: ReadonlySet<string>,
): Record<string, string> {
  if (!headers) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!stripSet.has(key.toLowerCase())) {
      result[key] = value;
    }
  }
  return result;
}

export async function fetchWithAllowedRedirects(
  rawUrl: string,
  options: SafeRedirectFetchOptions = {},
): Promise<SafeRedirectFetchResult> {
  const fetchImpl = options.fetch ?? fetch;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const initialParsed = new URL(rawUrl);
  const policy = options.policy ?? inferRedirectPolicy(initialParsed);
  let currentUrl = validateAllowedHttpsUrl(initialParsed, policy);
  let currentHeaders = sanitizeHeaders(options.headers, ALWAYS_STRIPPED_HEADERS);

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    options.signal?.throwIfAborted();
    const response = await fetchImpl(currentUrl.toString(), {
      method: options.method ?? "GET",
      headers: currentHeaders,
      redirect: "manual",
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (REDIRECT_STATUS_CODES.has(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      if (hop >= maxRedirects) {
        throw new Error(`update request exceeded ${maxRedirects} redirects`);
      }
      const location = response.headers.get("location");
      if (!location) {
        throw new Error(`update redirect HTTP ${response.status} missing Location header`);
      }
      const nextUrl = validateAllowedHttpsUrl(new URL(location, currentUrl), policy);
      if (nextUrl.origin !== currentUrl.origin) {
        currentHeaders = sanitizeHeaders(currentHeaders, CROSS_ORIGIN_STRIPPED_HEADERS);
      } else {
        currentHeaders = sanitizeHeaders(currentHeaders, ALWAYS_STRIPPED_HEADERS);
      }
      currentUrl = nextUrl;
      continue;
    }

    if (response.url) {
      const observedUrl = validateAllowedHttpsUrl(response.url, policy);
      return { response, finalUrl: observedUrl.toString() };
    }
    return { response, finalUrl: currentUrl.toString() };
  }

  throw new Error(`update request exceeded ${maxRedirects} redirects`);
}
