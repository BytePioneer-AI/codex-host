/** Tailscale diagnostics and explicitly confirmed Serve changes. */
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { delimiter, extname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

import type { WebTailscaleState } from "@codexhost/shared-contracts";
import { z } from "zod";

const exec = promisify(execFile);
const STATUS_TIMEOUT_MS = 3_000;
const CACHE_TTL_MS = 60_000;
/** Loopback proxy trust refresh cadence matching `docs/product/web-remote-access.md`. */
export const TAILSCALE_TRUST_REFRESH_MS = 30_000;
const LOOPBACK_TARGETS = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** The macOS app does not always install a `tailscale` command on PATH. */
const CLI_CANDIDATES = ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];

async function isExistingFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/**
 * Lightweight filesystem presence check for any candidate Tailscale CLI binary without spawning a
 * child process. Returns `true` as soon as a candidate file exists so `execFile` can surface real
 * permission or runtime errors while keeping uninstalled hosts at zero subprocess spawns.
 */
export async function hasTailscaleCli(
  candidates: readonly string[] = CLI_CANDIDATES,
  pathEnv: string | undefined = process.env.PATH,
): Promise<boolean> {
  const pathDirs = (pathEnv ?? "").split(delimiter).filter((dir) => dir.length > 0);
  const winExts =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter((ext) => ext.length > 0)
      : [""];
  for (const candidate of candidates) {
    if (candidate.length === 0) continue;
    const isPath = isAbsolute(candidate) || candidate.includes("/") || candidate.includes("\\");
    if (isPath) {
      if (await isExistingFile(candidate)) return true;
      if (process.platform === "win32" && extname(candidate) === "") {
        for (const ext of winExts) {
          if (await isExistingFile(`${candidate}${ext}`)) return true;
        }
      }
      continue;
    }
    const extensions = process.platform === "win32" && extname(candidate) === "" ? winExts : [""];
    for (const dir of pathDirs) {
      for (const ext of extensions) {
        if (await isExistingFile(join(dir, `${candidate}${ext}`))) return true;
      }
    }
  }
  return false;
}

/**
 * Periodically refresh loopback proxy trust (~30s) when the Tailscale CLI is installed, avoiding
 * subprocess spawns when no Tailscale binary exists on the host.
 */
export function startTailscaleTrustRefresh(options: {
  port: number;
  intervalMs?: number;
  candidates?: readonly string[];
  hasCli?: () => Promise<boolean>;
  readServeState?: () => Promise<WebTailscaleState>;
  onTailscaleState: (state: WebTailscaleState) => void;
}): () => void {
  const intervalMs = options.intervalMs ?? TAILSCALE_TRUST_REFRESH_MS;
  const candidates = options.candidates ?? CLI_CANDIDATES;
  const hasCli = options.hasCli ?? (() => hasTailscaleCli(candidates));
  const readServeState =
    options.readServeState ??
    (() => tailscaleServeState(options.port, candidates, { forceRefresh: true }));
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(async () => {
      timer = undefined;
      if (stopped) return;
      try {
        if (!(await hasCli())) {
          if (!stopped) options.onTailscaleState({ status: "not-installed" });
        } else {
          const next = await readServeState();
          if (!stopped) options.onTailscaleState(next);
        }
      } catch {
        // Transient probe failures leave existing trust state untouched until the next tick.
      }
      schedule();
    }, intervalMs);
    timer.unref();
  };
  schedule();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
}

interface CachedTailscaleEntry {
  readonly state: WebTailscaleState;
  readonly expiresAt: number;
}
interface CachedTailscaleStatusEntry {
  readonly state: WebTailscaleState;
  readonly addresses: readonly string[];
  readonly expiresAt: number;
}
interface CachedTailscaleAddressesEntry {
  readonly addresses: readonly string[];
  readonly expiresAt: number;
}
const serveCache = new Map<number, CachedTailscaleEntry>();
const serveInFlight = new Map<number, Promise<WebTailscaleState>>();
const statusCache = new Map<number, CachedTailscaleStatusEntry>();
const statusInFlight = new Map<
  number,
  Promise<{ state: WebTailscaleState; addresses: string[] }>
>();
let addressesCache: CachedTailscaleAddressesEntry | undefined;
let addressesInFlight: Promise<string[]> | undefined;
let cacheEpoch = 0;

/** Clear cached Tailscale CLI diagnostics so the next check spawns fresh commands. */
export function invalidateTailscaleCache(port?: number): void {
  cacheEpoch += 1;
  addressesCache = undefined;
  addressesInFlight = undefined;
  if (port === undefined) {
    serveCache.clear();
    serveInFlight.clear();
    statusCache.clear();
    statusInFlight.clear();
  } else {
    serveCache.delete(port);
    serveInFlight.delete(port);
    statusCache.delete(port);
    statusInFlight.delete(port);
  }
}
const statusSchema = z.object({
  BackendState: z.string(),
  Self: z
    .object({
      CapMap: z.record(z.string(), z.unknown()).optional(),
      TailscaleIPs: z.array(z.string()).optional(),
    })
    .nullable()
    .optional(),
});

/** This computer's own Tailscale addresses, which exist only while Tailscale runs. */
function addressesOf(status: z.infer<typeof statusSchema>): string[] {
  return status.BackendState === "Running" ? (status.Self?.TailscaleIPs ?? []) : [];
}
const serveStatusSchema = z
  .object({
    TCP: z.record(z.string(), z.object({ HTTPS: z.boolean().optional() })).optional(),
    Web: z
      .record(
        z.string(),
        z.object({
          Handlers: z
            .record(
              z.string(),
              z.object({
                Proxy: z.string().optional(),
                Path: z.string().optional(),
                Text: z.string().optional(),
              }),
            )
            .optional(),
        }),
      )
      .optional(),
    AllowFunnel: z.record(z.string(), z.boolean()).optional(),
  })
  .nullable();

function forwardsTo(proxy: string | undefined, port: number): boolean {
  if (proxy === undefined || !URL.canParse(proxy)) return false;
  const target = new URL(proxy);
  return (
    target.protocol === "http:" &&
    LOOPBACK_TARGETS.has(target.hostname) &&
    Number(target.port || 80) === port &&
    target.pathname === "/"
  );
}

/** Tries the next candidate only when one is not installed. */
async function run(args: string[], candidates: readonly string[]): Promise<string> {
  let missing: Error | undefined;
  for (const command of candidates) {
    try {
      // macOS Tailscale.app starts a GUI unless this is set; the official CLI ignores it.
      const { stdout } = await exec(command, args, {
        timeout: STATUS_TIMEOUT_MS,
        windowsHide: true,
        env: { ...process.env, TAILSCALE_BE_CLI: "1" },
      });
      return stdout;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing = error as Error;
    }
  }
  throw missing;
}

async function readJson(args: string[], candidates: readonly string[]): Promise<unknown> {
  return JSON.parse(await run(args, candidates));
}

function failure(error: unknown): WebTailscaleState {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
    ? { status: "not-installed" }
    : { status: "error", message: (error as Error).message };
}

/** An HTTPS root forwarding here supplies the address and loopback proxy trust. */
export async function tailscaleServeState(
  port: number,
  candidates: readonly string[] = CLI_CANDIDATES,
  options?: { forceRefresh?: boolean },
): Promise<WebTailscaleState> {
  const useCache = candidates === CLI_CANDIDATES;
  if (useCache && !options?.forceRefresh) {
    const cached = serveCache.get(port);
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.state;
    const inFlight = serveInFlight.get(port);
    if (inFlight !== undefined) return inFlight;
  }
  const runProbe = async (): Promise<WebTailscaleState> => {
    try {
      const status = serveStatusSchema.parse(
        await readJson(["serve", "status", "--json"], candidates),
      );
      let occupied: string | undefined;
      for (const [hostPort, web] of Object.entries(status?.Web ?? {})) {
        const separator = hostPort.lastIndexOf(":");
        const servePort = hostPort.slice(separator + 1);
        const root = web.Handlers?.["/"];
        if (root === undefined) continue;
        if (status?.TCP?.[servePort]?.HTTPS === true && forwardsTo(root.Proxy, port)) {
          const host = hostPort.slice(0, separator);
          return {
            status: "serving",
            url: servePort === "443" ? `https://${host}/` : `https://${host}:${servePort}/`,
            funnel: status.AllowFunnel?.[hostPort] === true,
          };
        }
        if (servePort === "443") {
          occupied = root.Proxy ?? root.Path ?? root.Text ?? JSON.stringify(root);
        }
      }
      if (occupied !== undefined) return { status: "occupied", target: occupied };
      return {
        status: "not-serving",
        command: `tailscale serve --bg http://127.0.0.1:${String(port)}`,
      };
    } catch (error) {
      return failure(error);
    }
  };
  if (!useCache) return runProbe();
  const epoch = cacheEpoch;
  const task = runProbe().then((state) => {
    if (epoch === cacheEpoch) {
      serveCache.set(port, { state, expiresAt: Date.now() + CACHE_TTL_MS });
    }
    return state;
  });
  serveInFlight.set(port, task);
  try {
    return await task;
  } finally {
    if (serveInFlight.get(port) === task) serveInFlight.delete(port);
  }
}

/** Re-read before writing: --bg otherwise replaces an existing root without asking. */
export async function setTailscaleServe(
  port: number,
  enabled: boolean,
): Promise<{ state: WebTailscaleState; error?: string }> {
  invalidateTailscaleCache(port);
  const before = await tailscaleState(port, CLI_CANDIDATES, { forceRefresh: true });
  if (enabled ? before.status !== "not-serving" : before.status !== "serving") {
    return { state: before, error: "Tailscale status changed; no configuration was modified." };
  }
  const servePort = before.status === "serving" ? new URL(before.url).port || "443" : "443";
  let error: string | undefined;
  try {
    await run(
      enabled
        ? ["serve", "--bg", `http://127.0.0.1:${String(port)}`]
        : ["serve", `--https=${servePort}`, "--set-path=/", "off"],
      CLI_CANDIDATES,
    );
  } catch (cause) {
    error = (cause as Error).message;
  }
  invalidateTailscaleCache(port);
  const state = await tailscaleState(port, CLI_CANDIDATES, { forceRefresh: true });
  // A successful CLI exit does not mean HTTPS provisioning wrote the configuration.
  const applied = enabled
    ? state.status === "serving"
    : state.status === "not-serving" ||
      state.status === "occupied" ||
      (state.status === "serving" && before.status === "serving" && state.url !== before.url);
  return applied
    ? { state }
    : { state, error: error ?? "Tailscale Serve configuration did not take effect." };
}

/**
 * Full diagnostics for startup and the connection page, with this computer's own Tailscale
 * addresses from the same status read, bounded to three seconds.
 */
export async function tailscaleStatus(
  port: number,
  candidates: readonly string[] = CLI_CANDIDATES,
  options?: { forceRefresh?: boolean },
): Promise<{ state: WebTailscaleState; addresses: string[] }> {
  const useCache = candidates === CLI_CANDIDATES;
  if (useCache && !options?.forceRefresh) {
    const cached = statusCache.get(port);
    if (cached !== undefined && cached.expiresAt > Date.now()) {
      return { state: cached.state, addresses: [...cached.addresses] };
    }
    const inFlight = statusInFlight.get(port);
    if (inFlight !== undefined) {
      const value = await inFlight;
      return { state: value.state, addresses: [...value.addresses] };
    }
  }
  const runProbe = async (): Promise<{ state: WebTailscaleState; addresses: string[] }> => {
    try {
      const [raw, serve] = await Promise.all([
        readJson(["status", "--json"], candidates),
        tailscaleServeState(port, candidates, options),
      ]);
      const status = statusSchema.parse(raw);
      const addresses = addressesOf(status);
      if (status.BackendState === "NeedsLogin")
        return { state: { status: "not-logged-in" }, addresses };
      if (status.BackendState !== "Running") return { state: { status: "not-running" }, addresses };
      if (status.Self?.CapMap?.https === undefined)
        return { state: { status: "https-disabled" }, addresses };
      return { state: serve, addresses };
    } catch (error) {
      return { state: failure(error), addresses: [] };
    }
  };
  if (!useCache) return runProbe();
  const epoch = cacheEpoch;
  const task = runProbe().then((value) => {
    if (epoch === cacheEpoch) {
      const expiresAt = Date.now() + CACHE_TTL_MS;
      statusCache.set(port, {
        state: value.state,
        addresses: [...value.addresses],
        expiresAt,
      });
      addressesCache = { addresses: [...value.addresses], expiresAt };
    }
    return value;
  });
  statusInFlight.set(port, task);
  try {
    const value = await task;
    return { state: value.state, addresses: [...value.addresses] };
  } finally {
    if (statusInFlight.get(port) === task) statusInFlight.delete(port);
  }
}

/** Full diagnostics for startup and the connection page, bounded to three seconds. */
export async function tailscaleState(
  port: number,
  candidates: readonly string[] = CLI_CANDIDATES,
  options?: { forceRefresh?: boolean },
): Promise<WebTailscaleState> {
  return (await tailscaleStatus(port, candidates, options)).state;
}

/**
 * This computer's own Tailscale addresses; empty when Tailscale is not installed, not running or
 * its status cannot be read, bounded to three seconds.
 */
export async function tailscaleAddresses(
  candidates: readonly string[] = CLI_CANDIDATES,
  options?: { forceRefresh?: boolean },
): Promise<string[]> {
  const useCache = candidates === CLI_CANDIDATES;
  if (useCache && !options?.forceRefresh) {
    if (addressesCache !== undefined && addressesCache.expiresAt > Date.now()) {
      return [...addressesCache.addresses];
    }
    if (addressesInFlight !== undefined) return [...(await addressesInFlight)];
  }
  const runProbe = async (): Promise<string[]> => {
    try {
      return addressesOf(statusSchema.parse(await readJson(["status", "--json"], candidates)));
    } catch {
      return [];
    }
  };
  if (!useCache) return runProbe();
  const epoch = cacheEpoch;
  const task = runProbe().then((addresses) => {
    if (epoch === cacheEpoch) {
      addressesCache = { addresses: [...addresses], expiresAt: Date.now() + CACHE_TTL_MS };
    }
    return addresses;
  });
  addressesInFlight = task;
  try {
    return [...(await task)];
  } finally {
    if (addressesInFlight === task) addressesInFlight = undefined;
  }
}
