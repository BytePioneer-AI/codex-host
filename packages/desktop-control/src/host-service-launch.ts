import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { isAbsolute, join } from "node:path";
import { discoverHostClientChannel } from "./host-client-channel.js";
import type { ClientChannelDescriptor } from "@codexhost/shared-contracts";

export interface HostServiceLaunch {
  launcher: string;
  runtime: string;
  dataDirectory: string;
  node?: string;
  bundledPlugins?: string;
  codexHome?: string;
  stockCodex?: string;
  /** Added to this process's environment before the Host filter below. */
  environment?: NodeJS.ProcessEnv;
}

/** How long one event-channel probe and the whole wait for a busy service Host may take. */
export interface HostServiceReadyTiming {
  probeMs: number;
  busyWaitMs: number;
}

const DEFAULT_READY_TIMING: HostServiceReadyTiming = { probeMs: 5_000, busyWaitMs: 60_000 };

type HostChannelProbe = "online" | "offline" | "busy";

/** PID presence alone is not liveness: a descriptor may outlive its original PID.
 * A stopped Host refuses the connection immediately; the timeout only bounds a live Host
 * that is busy, and matches the event channel's connect deadline.
 */
export async function isHostClientChannelOnline(
  descriptor: ClientChannelDescriptor,
): Promise<boolean> {
  return (await probeHostClientChannel(descriptor, DEFAULT_READY_TIMING.probeMs)) === "online";
}

async function probeHostClientChannel(
  descriptor: ClientChannelDescriptor,
  timeoutMs: number,
): Promise<HostChannelProbe> {
  try {
    const response = await fetch(`http://127.0.0.1:${descriptor.port}/v1/events`, {
      headers: { authorization: `Bearer ${descriptor.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return "offline";
    }
    const reader = response.body.getReader();
    try {
      let buffer = "";
      const decoder = new TextDecoder();
      while (buffer.length < 4096) {
        const part = await reader.read();
        if (part.done) return "offline";
        buffer += decoder.decode(part.value, { stream: true });
        const line = buffer.split("\n").find((entry) => entry.trim());
        if (buffer.includes("\n") && line) {
          const hello = JSON.parse(line) as { type?: string; cursor?: { epoch?: string } };
          return hello.type === "hello" && hello.cursor?.epoch === descriptor.epoch
            ? "online"
            : "offline";
        }
      }
      return "offline";
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  } catch (error) {
    // An accepted connection without a timely hello means the Host is alive but saturated.
    return (error as { name?: unknown } | null)?.name === "TimeoutError" ? "busy" : "offline";
  }
}

/** Waits through a busy service Host; a refusal, rejection or epoch mismatch fails at once. */
async function waitForServiceChannel(
  directory: string,
  timing: HostServiceReadyTiming,
): Promise<void> {
  // The shell can copy this message into issue reports. Keep all reasons static.
  const failure = "Independent CH Host did not publish a ready authenticated endpoint";
  const deadline = Date.now() + timing.busyWaitMs;
  for (;;) {
    const ready = await discoverHostClientChannel(directory);
    if (!ready) throw new Error(`${failure} (no usable Host descriptor found)`);
    if (ready.owner !== "service") throw new Error(`${failure} (non-service Host descriptor)`);
    const probe = await probeHostClientChannel(ready, timing.probeMs);
    if (probe === "online") return;
    if (probe === "offline") throw new Error(`${failure} (event channel probe failed)`);
    if (Date.now() >= deadline)
      throw new Error(`${failure} (timed out waiting for the event channel)`);
  }
}

/** Native Launcher owns detachment; callers never spawn a second Adapter or store. */
export async function ensureHostService(
  options: HostServiceLaunch,
  timing: HostServiceReadyTiming = DEFAULT_READY_TIMING,
): Promise<void> {
  const directory = join(options.dataDirectory, "client-hosts");
  const existing = await discoverHostClientChannel(directory);
  const online = existing && (await probeHostClientChannel(existing, timing.probeMs)) === "online";
  if (existing?.owner === "service" && online) return;
  if (existing && online)
    throw new Error(
      "A Desktop-owned CH Host is still running. Update and restart Desktop before enabling the independent Host; it will not be taken over.",
    );
  // The Launcher only confirms a live service owner; a saturated Host may answer late.
  await runHostService(options, "ensure");
  await waitForServiceChannel(directory, timing);
}

/** Refresh the SSH connection's independent owner without starting an unused service. */
export async function restartExistingHostService(options: HostServiceLaunch): Promise<void> {
  const directory = join(options.dataDirectory, "client-hosts");
  const previous = await discoverHostClientChannel(directory);
  await runHostService(options, "restart-existing");
  if (previous?.owner !== "service") return;
  const ready = await discoverHostClientChannel(directory);
  if (
    ready?.owner !== "service" ||
    ready.epoch === previous.epoch ||
    !(await isHostClientChannelOnline(ready))
  )
    throw new Error("Independent CH Host did not publish a fresh authenticated endpoint");
}

async function runHostService(options: HostServiceLaunch, action: "ensure" | "restart-existing") {
  const args = ["host", action];
  for (const [flag, value] of [
    ["--node", options.node ?? process.execPath],
    ["--host-runtime", options.runtime],
    ["--data", options.dataDirectory],
    ["--plugins", options.bundledPlugins],
    ["--codex-home", options.codexHome],
    ["--stock-codex", options.stockCodex],
  ]) {
    if (value === undefined) continue;
    if (!isAbsolute(value)) throw new Error(`Shared Host ${flag} must be an absolute path`);
    args.push(flag as string, value);
  }
  if (!isAbsolute(options.launcher))
    throw new Error("Shared Host Launcher must be an absolute path");
  const source = mergeHostServiceEnvironment(process.env, options.environment);
  const env = Object.fromEntries(
    Object.entries(source)
      .filter(([key, value]) => {
        // Let the service launcher rediscover system settings instead of inheriting
        // an unmarked proxy that would look like an explicit user override.
        if (isSystemProxyVariable(source, key)) return false;
        const upper = key.toUpperCase();
        if (upper === "CODEX_DESKTOP_MANAGED" || upper === "CODEX_SERVICE_OWNER") return false;
        if (upper === "CODEXHOST_WEB_SERVICE") return value === "0" || value === "1";
        if (upper === "CODEXHOST_BACKGROUND_UPDATE") return typeof value === "string";
        if (upper === "CODEXHOST_EXTERNAL_CLIENT_PORT") return typeof value === "string";
        if (upper === "CODEXHOST_CLAUDE_CODE_ENTRYPOINT") return typeof value === "string";
        if (
          [
            "CODEXHOST_NPM_NODE_PATH",
            "CODEXHOST_NPM_CLI_PATH",
            "CODEXHOST_NPM_LAUNCHER_PATH",
            "CODEXHOST_NPM_PACKAGE_ROOT",
          ].includes(upper)
        )
          return typeof value === "string" && isAbsolute(value);
        return !upper.startsWith("CODEXHOST_") && !["NODE_OPTIONS", "NODE_PATH"].includes(upper);
      })
      .map(([key, value]) => {
        const upper = key.toUpperCase();
        if (
          process.platform === "win32" &&
          (upper === "CODEXHOST_WEB_SERVICE" ||
            upper === "CODEXHOST_BACKGROUND_UPDATE" ||
            upper === "CODEXHOST_EXTERNAL_CLIENT_PORT" ||
            upper === "CODEXHOST_CLAUDE_CODE_ENTRYPOINT")
        ) {
          return [upper, value];
        }
        return [key, value];
      }),
  );
  await promisify(execFile)(options.launcher, args, {
    env,
    timeout: action === "restart-existing" ? 65_000 : 45_000,
    maxBuffer: 64 * 1024,
    windowsHide: true,
  });
}

/** Merge explicit overrides onto inherited env without leaving Windows case-variant duplicates. */
export function mergeHostServiceEnvironment(
  base: NodeJS.ProcessEnv,
  overrides?: NodeJS.ProcessEnv,
  caseInsensitive = process.platform === "win32",
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...base };
  if (!overrides) return merged;
  if (!caseInsensitive) return { ...merged, ...overrides };
  const keyByUpper = new Map<string, string>();
  for (const key of Object.keys(merged)) {
    keyByUpper.set(key.toUpperCase(), key);
  }
  for (const [key, value] of Object.entries(overrides)) {
    const upper = key.toUpperCase();
    const existing = keyByUpper.get(upper);
    const targetKey = existing ?? key;
    if (value === undefined) {
      delete merged[targetKey];
      keyByUpper.delete(upper);
    } else {
      merged[targetKey] = value;
      keyByUpper.set(upper, targetKey);
    }
  }
  return merged;
}

/** Match launcher metadata and unchanged Windows proxy fallbacks, never explicit overrides. */
export function isSystemProxyVariable(source: NodeJS.ProcessEnv, key: string): boolean {
  const upper = key.toUpperCase();
  if (/^CODEXHOST_SYSTEM_(HTTP|HTTPS|ALL)_PROXY$/.test(upper)) return true;
  if (!["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].includes(upper)) return false;
  const digest = source[`CODEXHOST_SYSTEM_${upper}`];
  const value = source[key];
  return !!digest && !!value && createHash("sha256").update(value).digest("hex") === digest;
}
