import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import { SHELL_READY_FILE, WEB_READY_FILE, type ShellReadyRecord } from "../../shared/contracts.js";
import {
  isPositiveU64Decimal,
  parseJsonObjectWithRawIntegers,
  writeJsonAtomicWithRawU64Sync,
} from "./fs-atomic.js";
import type { LauncherBridge } from "./launcher-bridge.js";
import type { ProcessIdentityProvider } from "./process-identity.js";

export const CONNECTING_POLL_INTERVAL_MS = 600;
export const STEADY_POLL_INTERVAL_MS = 8_000;
export const RECONNECT_GRACE_WINDOW_MS = 6_000;
export const READY_TIMEOUT_MS = 45_000;
export const LOOPBACK_PROBE_TIMEOUT_MS = 1_500;

function monotonicNowMs(): number {
  return performance.now();
}

export function watchPollIntervalMs(connected: boolean): number {
  return connected ? STEADY_POLL_INTERVAL_MS : CONNECTING_POLL_INTERVAL_MS;
}

export class ShellReadyFile {
  readonly path: string;
  readonly owner: ShellReadyRecord;

  private constructor(filePath: string, owner: ShellReadyRecord) {
    this.path = filePath;
    this.owner = owner;
  }

  static async publish(
    dataDir: string,
    version: string,
    processIdentity: ProcessIdentityProvider,
  ): Promise<ShellReadyFile> {
    const identity = await processIdentity.getIdentity(process.pid);
    if (!identity || !isPositiveU64Decimal(identity.startedAtMicros)) {
      throw new Error("Desktop shell process start time is unavailable");
    }
    const owner: ShellReadyRecord = {
      pid: identity.pid,
      started_at_micros: identity.startedAtMicros,
      executable: identity.executable || process.execPath,
      version,
    };
    return ShellReadyFile.write(dataDir, owner);
  }

  static write(dataDir: string, owner: ShellReadyRecord): ShellReadyFile {
    const filePath = path.join(dataDir, SHELL_READY_FILE);
    writeJsonAtomicWithRawU64Sync(
      filePath,
      {
        pid: owner.pid,
        started_at_micros: owner.started_at_micros,
        executable: owner.executable,
        version: owner.version,
      },
      ["started_at_micros"],
      0o600,
    );
    return new ShellReadyFile(filePath, owner);
  }

  removeIfOwned(): void {
    try {
      const raw = fs.readFileSync(this.path, "utf8");
      const decoded = parseJsonObjectWithRawIntegers(raw, ["started_at_micros"]);
      if (!decoded) {
        return;
      }
      const { parsed, rawIntegers } = decoded;
      const startedAtMicros = rawIntegers.get("started_at_micros");
      if (
        parsed.pid === this.owner.pid &&
        startedAtMicros === this.owner.started_at_micros &&
        parsed.executable === this.owner.executable &&
        parsed.version === this.owner.version
      ) {
        fs.unlinkSync(this.path);
      }
    } catch {
      // missing or unreadable
    }
  }
}

export interface WebReadyRecord {
  pid: number;
  startedAtMicros: string;
  webPid: number;
  version: string | null;
  runtime: string | null;
  devWebUi: string | null;
  loginUrl: string;
}

export type WebReadinessEvent =
  | { type: "connected"; ready: WebReadyRecord }
  | { type: "reconnecting" }
  | { type: "error"; message: string };

export function getLoopbackHosts(url: URL): string[] {
  if (url.hostname === "127.0.0.1") {
    return ["127.0.0.1"];
  }
  if (url.hostname === "[::1]" || url.hostname === "::1") {
    return ["::1"];
  }
  if (url.hostname === "localhost") {
    return ["127.0.0.1", "::1"];
  }
  return [];
}

export function validateLoginUrl(
  raw: string,
): { ok: true; url: URL } | { ok: false; error: string } {
  const INVALID =
    "The Web service did not provide a loopback login URL. Check its listen address in diagnostics.";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: INVALID };
  }
  const tokens = url.searchParams.getAll("token");
  if (
    url.protocol !== "http:" ||
    getLoopbackHosts(url).length === 0 ||
    url.port === "0" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.hash !== "" ||
    tokens.length !== 1 ||
    tokens[0].length === 0
  ) {
    return { ok: false, error: INVALID };
  }
  return { ok: true, url };
}

export function displayWebUrl(loginUrl: string): string {
  const url = new URL(loginUrl);
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

export function isSameWebSession(a: WebReadyRecord, b: WebReadyRecord): boolean {
  return (
    a.loginUrl === b.loginUrl &&
    a.version === b.version &&
    a.runtime === b.runtime &&
    a.devWebUi === b.devWebUi
  );
}

export function parseWebReadyRecord(
  rawBytes: string | Buffer,
): { ok: true; ready: WebReadyRecord } | { ok: false; error: string } {
  const text = Buffer.isBuffer(rawBytes) ? rawBytes.toString("utf8") : rawBytes;
  const decoded = parseJsonObjectWithRawIntegers(text, ["started_at_micros"]);
  if (!decoded) {
    return { ok: false, error: "Cannot read the Web service readiness record." };
  }
  const { parsed, rawIntegers } = decoded;

  const pid = parsed.pid;
  const startedAtMicros = rawIntegers.get("started_at_micros");
  const webPid = parsed.web_pid;
  const loginUrlRaw = parsed.loginUrl;
  if (
    typeof pid !== "number" ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    typeof webPid !== "number" ||
    !Number.isInteger(webPid) ||
    webPid <= 0 ||
    !isPositiveU64Decimal(startedAtMicros)
  ) {
    return { ok: false, error: "The Web service readiness record has no process identity." };
  }
  if (typeof loginUrlRaw !== "string") {
    return {
      ok: false,
      error:
        "The Web service did not provide a loopback login URL. Check its listen address in diagnostics.",
    };
  }
  const validated = validateLoginUrl(loginUrlRaw);
  if (!validated.ok) {
    return validated;
  }

  return {
    ok: true,
    ready: {
      pid,
      startedAtMicros,
      webPid,
      version: typeof parsed.version === "string" ? parsed.version : null,
      runtime: typeof parsed.runtime === "string" ? parsed.runtime : null,
      devWebUi: typeof parsed.dev_web_ui === "string" ? parsed.dev_web_ui : null,
      loginUrl: validated.url.toString(),
    },
  };
}

function probeHostPort(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export async function probeLoopbackTcp(
  loginUrl: string,
  timeoutMs = LOOPBACK_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(loginUrl);
  } catch {
    return false;
  }
  const port = url.port ? Number(url.port) : 80;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return false;
  }
  const hosts = getLoopbackHosts(url);
  for (const host of hosts) {
    if (await probeHostPort(host, port, timeoutMs)) {
      return true;
    }
  }
  return false;
}

export async function readLiveWebReady(
  dataDir: string,
  processIdentity: ProcessIdentityProvider,
  probeTcp: (loginUrl: string) => Promise<boolean> = probeLoopbackTcp,
): Promise<{ ok: true; ready: WebReadyRecord } | { ok: false; error: string }> {
  let raw: Buffer;
  try {
    raw = fs.readFileSync(path.join(dataDir, WEB_READY_FILE));
  } catch {
    return { ok: false, error: "Waiting for the Web service readiness record." };
  }
  const parsed = parseWebReadyRecord(raw);
  if (!parsed.ok) {
    return parsed;
  }
  const { ready } = parsed;
  const supervisorAlive = await processIdentity.isSameInstance(ready.pid, ready.startedAtMicros);
  if (!supervisorAlive) {
    return { ok: false, error: "The Web service has stopped." };
  }
  const webIdentity = await processIdentity.getIdentity(ready.webPid);
  if (!webIdentity || (webIdentity.parentPid > 0 && webIdentity.parentPid !== ready.pid)) {
    return { ok: false, error: "The Web service has stopped." };
  }
  const accepting = await probeTcp(ready.loginUrl);
  if (!accepting) {
    return { ok: false, error: "The Web service is not accepting loopback connections." };
  }
  return { ok: true, ready };
}

export async function readLiveWebReadyOptional(
  dataDir: string,
  processIdentity: ProcessIdentityProvider,
): Promise<WebReadyRecord | null> {
  const result = await readLiveWebReady(dataDir, processIdentity);
  return result.ok ? result.ready : null;
}

/**
 * Pure state machine implementing readiness polling intervals (600ms connecting / 8s steady),
 * 6s reconnect grace window, and silent same-session updates without bouncing back to loading.
 */
export class WebReadinessStateMachine {
  private connected: WebReadyRecord | null = null;
  private outageSinceMs: number | null = null;
  private deadlineMs: number | null = null;

  getConnected(): WebReadyRecord | null {
    return this.connected;
  }

  getOutageSinceMs(): number | null {
    return this.outageSinceMs;
  }

  resetForEnsure(deadlineMs: number | null): void {
    this.connected = null;
    this.outageSinceMs = null;
    this.deadlineMs = deadlineMs;
  }

  getPollIntervalMs(): number {
    return watchPollIntervalMs(this.connected !== null && this.outageSinceMs === null);
  }

  observe(
    observed: { ok: true; ready: WebReadyRecord } | { ok: false; error: string },
    nowMs: number,
  ): WebReadinessEvent | null {
    if (this.connected !== null) {
      if (observed.ok) {
        if (isSameWebSession(this.connected, observed.ready)) {
          this.outageSinceMs = null;
          this.connected = observed.ready;
          return null;
        }
        this.connected = null;
        this.outageSinceMs = null;
        this.deadlineMs = nowMs + READY_TIMEOUT_MS;
        return { type: "reconnecting" };
      }
      if (this.outageSinceMs === null) {
        this.outageSinceMs = nowMs;
      }
      if (nowMs - this.outageSinceMs >= RECONNECT_GRACE_WINDOW_MS) {
        this.connected = null;
        this.outageSinceMs = null;
        this.deadlineMs = nowMs + READY_TIMEOUT_MS;
        return { type: "reconnecting" };
      }
      return null;
    }

    if (observed.ok) {
      this.connected = observed.ready;
      this.outageSinceMs = null;
      this.deadlineMs = null;
      return { type: "connected", ready: observed.ready };
    }

    if (this.deadlineMs !== null && nowMs >= this.deadlineMs) {
      this.deadlineMs = null;
      return {
        type: "error",
        message: `Web service readiness timed out. ${observed.error}`,
      };
    }

    return null;
  }
}

export async function ensureWebReady(
  launcher: LauncherBridge,
  processIdentity: ProcessIdentityProvider,
  now: () => number = monotonicNowMs,
): Promise<WebReadyRecord> {
  const initial = await readLiveWebReady(launcher.dataDir, processIdentity);
  if (initial.ok) {
    return initial.ready;
  }
  await launcher.run(["web", "--background"]);
  const deadline = now() + READY_TIMEOUT_MS;
  while (true) {
    const observed = await readLiveWebReady(launcher.dataDir, processIdentity);
    if (observed.ok) {
      return observed.ready;
    }
    if (launcher.isStopping()) {
      throw new Error("CodexHost is shutting down");
    }
    if (now() >= deadline) {
      throw new Error(`Web service readiness timed out. ${observed.error}`);
    }
    await new Promise((resolve) => setTimeout(resolve, CONNECTING_POLL_INTERVAL_MS));
  }
}

export class WebReadinessWatcher {
  private readonly state = new WebReadinessStateMachine();
  private started = false;
  private stopped = false;
  private ensurePending = false;
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;

  constructor(
    private readonly launcher: LauncherBridge,
    private readonly processIdentity: ProcessIdentityProvider,
    private readonly onEvent: (event: WebReadinessEvent) => void,
    private readonly now: () => number = monotonicNowMs,
  ) {}

  triggerEnsure(): void {
    if (this.stopped) {
      return;
    }
    this.started = true;
    this.ensurePending = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.inFlight) {
      void this.tick();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    if (this.stopped || !this.started || this.launcher.isStopping() || this.inFlight) {
      return;
    }
    this.inFlight = true;
    try {
      if (this.ensurePending) {
        this.ensurePending = false;
        try {
          await this.launcher.run(["web", "--background"]);
          this.state.resetForEnsure(this.now() + READY_TIMEOUT_MS);
        } catch (error) {
          this.state.resetForEnsure(null);
          const message = error instanceof Error ? error.message : String(error);
          this.onEvent({ type: "error", message });
        }
      }
      if (this.stopped || this.launcher.isStopping()) {
        return;
      }
      const observed = await readLiveWebReady(this.launcher.dataDir, this.processIdentity);
      if (this.stopped || this.launcher.isStopping()) {
        return;
      }
      const event = this.state.observe(observed, this.now());
      if (event) {
        if (event.type === "reconnecting" && !observed.ok) {
          this.ensurePending = true;
        }
        this.onEvent(event);
      }
    } finally {
      this.inFlight = false;
      if (!this.stopped && this.started && !this.launcher.isStopping()) {
        if (this.ensurePending) {
          void this.tick();
        } else {
          const interval = this.state.getPollIntervalMs();
          this.timer = setTimeout(() => {
            this.timer = null;
            void this.tick();
          }, interval);
        }
      }
    }
  }
}
