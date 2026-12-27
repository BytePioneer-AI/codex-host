import type { Agent, Dispatcher, fetch as undiciFetch, ProxyAgent } from "undici";

/**
 * Proxy routing for host extension downloads.
 *
 * The launcher injects the user's proxy configuration into every service process
 * (`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`), but Node's built-in `fetch` ignores
 * those variables, so downloads fell back to direct connections that fail behind a proxy. This
 * module resolves that environment once per download into proxy slots, routes each request URL
 * through them, and hands back an `undici` dispatcher when the URL must be proxied; without proxy
 * variables nothing is built and downloads keep using the built-in `fetch` unchanged.
 *
 * Routing semantics mirror the launcher's Web-side proxy support
 * (`apps/web-ui/packages/util/http-proxy`), narrowed to what a download needs: scheme-specific
 * slots with an `ALL_PROXY` fallback (HTTPS falls back to the HTTP proxy last, matching undici),
 * a rejected slot stays direct so a diagnostic and the route never disagree, `NO_PROXY` bypass
 * with host-suffix and `:port` entries, and loopback hosts always direct. SOCKS values are
 * reported and skipped rather than routed.
 *
 * Dispatchers are created with this package's own `undici` and handed to that same copy's
 * `fetch`, so the dispatcher and the fetch that drives it always share one wire protocol.
 */

/** What proxy resolution needs from an environment: a name in, the value out. */
export interface ProxyEnvLookup {
  /**
   * Read one variable name.
   * @param name - the variable name, in either casing.
   * @returns the value, or `undefined` when nothing supplies it.
   */
  get(name: string): { readonly value: string } | undefined;
}

/** The `process.env`-backed lookup downloads use when no caller supplies one. */
export const processEnvLookup: ProxyEnvLookup = {
  get: (name) => {
    const value = process.env[name];
    return value === undefined ? undefined : { value };
  },
};

/** Proxy URL schemes this module routes through. */
const SUPPORTED_PROTOCOLS = new Set(["http:", "https:"]);

/** Schemes recognised well enough to name in a diagnostic instead of calling them malformed. */
const SOCKS_PROTOCOLS = new Set(["socks:", "socks4:", "socks4a:", "socks5:", "socks5h:"]);

/** Loopback IPv4 addresses; the 127/8 range. */
const LOOPBACK_IPV4 =
  /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/**
 * Read one environment name in undici's precedence order — lowercase first, uppercase as the
 * fallback — treating a blank value as unset.
 */
function readEnv(env: ProxyEnvLookup, lower: string): string | undefined {
  for (const name of [lower, lower.toUpperCase()]) {
    const value = env.get(name)?.value.trim();
    if (value !== undefined && value !== "") return value;
  }
  return undefined;
}

/**
 * The proxy slots one resolved environment holds. `undefined` marks a direct scheme; a rejected
 * value (SOCKS, unparseable) also leaves its scheme direct and contributes a diagnostic.
 */
export interface DownloadProxySlots {
  readonly httpProxy?: string | undefined;
  readonly httpsProxy?: string | undefined;
  readonly noProxy: string;
  /** Operator-facing sentences for candidate values that were rejected and left direct. */
  readonly diagnostics: readonly string[];
  /**
   * Whether `NODE_USE_ENV_PROXY=1` makes the built-in fetch apply the proxy environment itself.
   * When set, even a routing decision of "direct" must fetch through this module's explicit
   * direct dispatcher, or the built-in env proxy would send loopback and `NO_PROXY` targets
   * through the proxy anyway.
   */
  readonly envProxyActive: boolean;
}

/**
 * What one environment name supplied for a proxy slot: nothing, a value that cannot be routed,
 * or an accepted proxy URL. The distinction matters — a rejected slot keeps its scheme direct
 * instead of falling back, so the diagnostic and the route agree.
 */
type ProxyCandidate =
  { kind: "absent" } | { kind: "rejected" } | { kind: "accepted"; value: string };

function acceptCandidate(
  value: string | undefined,
  origin: string,
  diagnostics: string[],
): ProxyCandidate {
  if (value === undefined) return { kind: "absent" };
  const parsed = URL.parse(value);
  if (parsed === null) {
    diagnostics.push(`${origin} is not a valid proxy URL; downloads connect directly`);
    return { kind: "rejected" };
  }
  if (SOCKS_PROTOCOLS.has(parsed.protocol)) {
    diagnostics.push(
      `${origin} names a SOCKS proxy, which is not supported; downloads connect directly — set an http:// or https:// proxy URL instead`,
    );
    return { kind: "rejected" };
  }
  if (!SUPPORTED_PROTOCOLS.has(parsed.protocol)) {
    diagnostics.push(
      `${origin} uses the unsupported ${parsed.protocol}// scheme; downloads connect directly — set an http:// or https:// proxy URL instead`,
    );
    return { kind: "rejected" };
  }
  return { kind: "accepted", value };
}

/**
 * Resolve one scheme's proxy from its own slot, then the fallbacks — but only when the scheme's
 * own slot was absent. A rejected slot keeps that scheme direct, so the diagnostic and the
 * route agree.
 */
function resolveScheme(
  own: ProxyCandidate,
  ...fallbacks: (string | undefined)[]
): string | undefined {
  if (own.kind === "accepted") return own.value;
  if (own.kind === "rejected") return undefined;
  return fallbacks.find((value) => value !== undefined);
}

/**
 * Resolve the proxy slots for downloads from the environment. Call once per download; rejected
 * values surface as entries on `diagnostics`, which the caller reports where it chooses.
 *
 * `NODE_USE_ENV_PROXY=0` is the repository's forced-direct opt-out (same value rule as the
 * launcher and the web server's outbound proxy): the proxy variables are ignored entirely and
 * produce no diagnostics. `NODE_USE_ENV_PROXY=1` activates the built-in fetch's own env proxy,
 * which is why direct routes still need this module's explicit direct dispatcher.
 */
export function resolveDownloadProxySlots(env: ProxyEnvLookup): DownloadProxySlots {
  const nodeUseEnvProxy = readEnv(env, "node_use_env_proxy");
  if (nodeUseEnvProxy === "0") {
    return {
      httpProxy: undefined,
      httpsProxy: undefined,
      noProxy: readEnv(env, "no_proxy") ?? "",
      diagnostics: [],
      envProxyActive: false,
    };
  }
  const diagnostics: string[] = [];
  const all = acceptCandidate(readEnv(env, "all_proxy"), "ALL_PROXY", diagnostics);
  const allValue = all.kind === "accepted" ? all.value : undefined;
  const http = acceptCandidate(readEnv(env, "http_proxy"), "HTTP_PROXY", diagnostics);
  const https = acceptCandidate(readEnv(env, "https_proxy"), "HTTPS_PROXY", diagnostics);
  const httpProxy = resolveScheme(http, allValue);
  // HTTPS falls back to the HTTP proxy last, matching undici — but never past a value the user
  // named for HTTPS and we refused.
  const httpsProxy = resolveScheme(https, allValue, httpProxy);
  return {
    httpProxy,
    httpsProxy,
    noProxy: readEnv(env, "no_proxy") ?? "",
    diagnostics,
    envProxyActive: nodeUseEnvProxy === "1",
  };
}

/** Split one bypass entry into host and optional port (IPv6 literals carry several colons). */
function splitHostPort(entry: string): { host: string; port?: string } {
  if (entry.startsWith("[")) {
    const close = entry.indexOf("]");
    if (close !== -1) {
      const rest = entry.slice(close + 1);
      const host = entry.slice(1, close);
      return rest.startsWith(":") ? { host, port: rest.slice(1) } : { host };
    }
  }
  const colon = entry.indexOf(":");
  if (colon !== -1 && entry.indexOf(":", colon + 1) === -1) {
    return { host: entry.slice(0, colon), port: entry.slice(colon + 1) };
  }
  return { host: entry };
}

/** Whether a host names this machine; a proxy cannot reach a service on this host's loopback. */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "::" || host === "0.0.0.0") return true;
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mapped !== null) {
    const high = Number.parseInt(mapped[1]!, 16);
    return high >>> 8 === 127;
  }
  return LOOPBACK_IPV4.test(host.startsWith("::ffff:") ? host.slice("::ffff:".length) : host);
}

/**
 * Whether a `NO_PROXY` list exempts one URL. Entries match their host and every subdomain, a
 * leading `.` or `*.` is accepted as the same thing, an entry may carry a `:port`, and `*`
 * bypasses everything.
 */
export function bypassesDownloadProxy(noProxy: string, url: URL): boolean {
  const host = url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();
  const port = url.port !== "" ? url.port : url.protocol === "https:" ? "443" : "80";
  for (const raw of noProxy.split(/[,\s]+/)) {
    const entry = raw.trim().toLowerCase();
    if (entry === "") continue;
    if (entry === "*") return true;
    const split = splitHostPort(entry);
    if (split.port !== undefined && split.port !== port) continue;
    const candidate = split.host.replace(/^\*?\./, "").replace(/\.$/, "");
    if (candidate === "") continue;
    if (host === candidate || host.endsWith(`.${candidate}`)) return true;
  }
  return false;
}

/** The proxy URL one request URL must tunnel through, or `undefined` for a direct connection. */
export function downloadProxyUrlFor(url: URL, slots: DownloadProxySlots): string | undefined {
  const proxy = url.protocol === "https:" ? slots.httpsProxy : slots.httpProxy;
  if (proxy === undefined) return undefined;
  if (isLoopbackHost(url.hostname)) return undefined;
  return bypassesDownloadProxy(slots.noProxy, url) ? undefined : proxy;
}

/** The `undici` exports download routing and fetching depend on. */
export interface DownloadUndiciRuntime {
  readonly Agent: typeof Agent;
  readonly ProxyAgent: typeof ProxyAgent;
  readonly fetch: typeof undiciFetch;
}

/**
 * Normalize the module namespace returned by `import("undici")`.
 *
 * In unbundled Node and single-file esbuild outputs, `undici`'s CommonJS exports appear directly on
 * the namespace object. In code-split esbuild ESM bundles (`splitting: true`), the CommonJS module
 * is emitted into a separate chunk with only a `default` export, leaving named properties on the
 * namespace `undefined`.
 */
export function resolveUndiciNamespace(loaded: unknown): DownloadUndiciRuntime {
  const direct =
    loaded !== null && typeof loaded === "object"
      ? (loaded as Partial<DownloadUndiciRuntime> & { readonly default?: unknown })
      : undefined;
  const candidate =
    typeof direct?.fetch === "function"
      ? direct
      : direct?.default !== null && typeof direct?.default === "object"
        ? (direct.default as Partial<DownloadUndiciRuntime>)
        : undefined;
  if (
    typeof candidate?.fetch !== "function" ||
    typeof candidate.Agent !== "function" ||
    typeof candidate.ProxyAgent !== "function"
  ) {
    throw new Error("Loaded undici module is missing required exports");
  }
  return {
    Agent: candidate.Agent,
    ProxyAgent: candidate.ProxyAgent,
    fetch: candidate.fetch,
  };
}

let undiciRuntime: Promise<DownloadUndiciRuntime> | undefined;

/**
 * Dynamically load this package's `undici` once, normalizing CommonJS interop across unbundled
 * Node and code-split ESM release bundles.
 */
export function loadDownloadUndici(): Promise<DownloadUndiciRuntime> {
  if (undiciRuntime !== undefined) return undiciRuntime;
  const loading = import("undici").then(resolveUndiciNamespace).catch((error) => {
    if (undiciRuntime === loading) undiciRuntime = undefined;
    throw error;
  });
  undiciRuntime = loading;
  return loading;
}

/** Cached dispatcher per proxy URL, so concurrent downloads share one pool instead of dialling per call. */
const dispatchers = new Map<string, Promise<Dispatcher>>();

/**
 * The `undici` dispatcher one request URL must use, or `undefined` to fetch directly.
 *
 * Dispatchers are built with this package's `undici` and handed to that same copy's `fetch`, so
 * they share one wire protocol; the process-wide cache keeps pools warm across downloads.
 */
export async function downloadProxyDispatcherFor(
  slots: DownloadProxySlots,
  url: URL,
): Promise<Dispatcher | undefined> {
  const proxy = downloadProxyUrlFor(url, slots);
  if (proxy === undefined) return undefined;
  const cached = dispatchers.get(proxy);
  if (cached !== undefined) return cached;
  const created = (async (): Promise<Dispatcher> => {
    const { ProxyAgent } = await loadDownloadUndici();
    return new ProxyAgent({ uri: proxy });
  })().catch((error) => {
    if (dispatchers.get(proxy) === created) dispatchers.delete(proxy);
    throw error;
  });
  dispatchers.set(proxy, created);
  return created;
}

/**
 * An explicitly direct dispatcher from this package's undici.
 *
 * Routes that must not use a proxy (loopback, `NO_PROXY` hits, rejected slots, forced direct)
 * still need to avoid the built-in fetch when `NODE_USE_ENV_PROXY=1` is injected, because the
 * built-in fetch would apply the proxy environment to them; this plain `Agent` connects directly.
 */
let directDispatcher: Promise<Dispatcher> | undefined;

export function downloadDirectDispatcher(): Promise<Dispatcher> {
  if (directDispatcher !== undefined) return directDispatcher;
  const created = (async (): Promise<Dispatcher> => {
    const { Agent } = await loadDownloadUndici();
    return new Agent();
  })().catch((error) => {
    if (directDispatcher === created) directDispatcher = undefined;
    throw error;
  });
  directDispatcher = created;
  return created;
}
