import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import {
  SHELL_INSTANCE_FILE,
  SHELL_USER_DATA_DIR_NAME,
  type ExtensionWindowClosePayload,
  type ExtensionWindowManager,
  type ExtensionWindowOpenPayload,
  type ShellActivationAction,
  type ShellActivationRequest,
  type ShellInstanceRecord,
} from "../../shared/contracts.js";
import {
  isPositiveU64Decimal,
  parseJsonObjectWithRawIntegers,
  writeJsonAtomicWithRawU64Sync,
} from "./fs-atomic.js";
import type { ProcessIdentityProvider } from "./process-identity.js";
import { validHostRoute } from "./security.js";

const MAX_RECORD_BYTES = 16 * 1024;
const MAX_REQUEST_BYTES = 4 * 1024;
const IO_TIMEOUT_MS = 500;
const ASYNC_ACTION_TIMEOUT_MS = 10_000;
const EXT_MIN_SIZE = 96;
const EXT_MAX_SIZE = 640;

export function getUserDataPath(canonicalDataDir: string): string {
  return path.join(canonicalDataDir, SHELL_USER_DATA_DIR_NAME);
}

export function isValidInstanceRecord(raw: unknown): raw is ShellInstanceRecord {
  if (!raw || typeof raw !== "object") {
    return false;
  }
  const candidate = raw as Partial<ShellInstanceRecord>;
  return (
    typeof candidate.pid === "number" &&
    Number.isInteger(candidate.pid) &&
    candidate.pid > 0 &&
    isPositiveU64Decimal(candidate.started_at_micros) &&
    typeof candidate.port === "number" &&
    Number.isInteger(candidate.port) &&
    candidate.port > 0 &&
    candidate.port <= 65535 &&
    typeof candidate.nonce === "string" &&
    /^[0-9a-fA-F]{64}$/.test(candidate.nonce)
  );
}

export function parseInstanceRecordJson(raw: string): ShellInstanceRecord | null {
  const decoded = parseJsonObjectWithRawIntegers(raw, ["started_at_micros"]);
  if (!decoded) {
    return null;
  }
  const startedAtMicros = decoded.rawIntegers.get("started_at_micros");
  if (!isPositiveU64Decimal(startedAtMicros)) {
    return null;
  }
  const candidate = {
    ...decoded.parsed,
    started_at_micros: startedAtMicros,
  };
  return isValidInstanceRecord(candidate) ? candidate : null;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

export function validateExtensionWindowOpenPayload(
  raw: unknown,
): { ok: true; payload: ExtensionWindowOpenPayload } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") {
    return { ok: false, error: "Invalid extension window open payload" };
  }
  const input = raw as Partial<ExtensionWindowOpenPayload>;
  if (
    typeof input.windowId !== "string" ||
    input.windowId.length === 0 ||
    input.windowId.length > 128 ||
    hasControlChars(input.windowId)
  ) {
    return { ok: false, error: "Invalid extension windowId" };
  }
  if (typeof input.url !== "string" || input.url.length === 0 || input.url.length > 2048) {
    return { ok: false, error: "Invalid extension window URL" };
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(input.url);
  } catch {
    return { ok: false, error: "Malformed extension window URL" };
  }
  const portNum = parsedUrl.port ? Number(parsedUrl.port) : 0;
  if (
    parsedUrl.protocol !== "http:" ||
    parsedUrl.hostname !== "127.0.0.1" ||
    parsedUrl.username !== "" ||
    parsedUrl.password !== "" ||
    !Number.isInteger(portNum) ||
    portNum <= 0 ||
    portNum > 65535
  ) {
    return {
      ok: false,
      error: "Extension window URL must be http://127.0.0.1:<port> without credentials",
    };
  }
  if (
    typeof input.width !== "number" ||
    !Number.isFinite(input.width) ||
    input.width < EXT_MIN_SIZE ||
    input.width > EXT_MAX_SIZE ||
    typeof input.height !== "number" ||
    !Number.isFinite(input.height) ||
    input.height < EXT_MIN_SIZE ||
    input.height > EXT_MAX_SIZE
  ) {
    return {
      ok: false,
      error: `Extension window dimensions must be within ${EXT_MIN_SIZE}..${EXT_MAX_SIZE}`,
    };
  }
  if (
    typeof input.positionPath !== "string" ||
    input.positionPath.length === 0 ||
    input.positionPath.length > 4096 ||
    input.positionPath.includes("\0")
  ) {
    return { ok: false, error: "Invalid extension window positionPath" };
  }
  return {
    ok: true,
    payload: {
      windowId: input.windowId,
      url: parsedUrl.toString(),
      width: Math.round(input.width),
      height: Math.round(input.height),
      positionPath: input.positionPath,
    },
  };
}

export function validateExtensionWindowClosePayload(
  raw: unknown,
): { ok: true; payload: ExtensionWindowClosePayload } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object") {
    return { ok: false, error: "Invalid extension window close payload" };
  }
  const input = raw as Partial<ExtensionWindowClosePayload>;
  if (
    typeof input.windowId !== "string" ||
    input.windowId.length === 0 ||
    input.windowId.length > 128 ||
    hasControlChars(input.windowId)
  ) {
    return { ok: false, error: "Invalid extension windowId" };
  }
  return { ok: true, payload: { windowId: input.windowId } };
}

function timingSafeNonceMatch(expected: string, actual: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(actual, "utf8");
  if (left.length !== right.length) {
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function isExtensionWindowAction(
  action: ShellActivationAction,
): action is
  | { extensionWindowOpen: ExtensionWindowOpenPayload }
  | { extensionWindowClose: ExtensionWindowClosePayload } {
  return (
    typeof action === "object" &&
    action !== null &&
    ("extensionWindowOpen" in action || "extensionWindowClose" in action)
  );
}

function isTraditionalActivation(
  action: unknown,
): action is "onboarding" | "show" | "tray" | { route: string } {
  if (action === "onboarding" || action === "show" || action === "tray") {
    return true;
  }
  if (typeof action === "object" && action !== null && "route" in action) {
    const candidate = (action as { route?: unknown }).route;
    return typeof candidate === "string" && validHostRoute(candidate);
  }
  return false;
}

export interface InstanceServerOptions {
  dataDir: string;
  processIdentity: ProcessIdentityProvider;
  onActivation: (action: "onboarding" | "show" | "tray" | { route: string }) => void;
  /** Optional gate checked before accepting traditional activation requests. Returning false replies "denied". */
  canAcceptActivation?: () => boolean;
  extensionWindows?: ExtensionWindowManager;
}

export class InstanceServer {
  private server: net.Server | null = null;
  private readonly recordPath: string;
  private owner: { pid: number; started_at_micros: string } | null = null;
  private record: ShellInstanceRecord | null = null;
  private stopped = false;

  constructor(private readonly options: InstanceServerOptions) {
    this.recordPath = path.join(options.dataDir, SHELL_INSTANCE_FILE);
  }

  getRecord(): ShellInstanceRecord | null {
    return this.record;
  }

  async start(): Promise<ShellInstanceRecord> {
    if (this.server) {
      throw new Error("InstanceServer is already running");
    }
    const selfIdentity = await this.options.processIdentity.getIdentity(process.pid);
    if (!selfIdentity || !isPositiveU64Decimal(selfIdentity.startedAtMicros)) {
      throw new Error("Desktop shell process start time is unavailable");
    }

    const nonce = crypto.randomBytes(32).toString("hex");
    const server = net.createServer((socket) => {
      this.handleConnection(socket, nonce);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Cannot read desktop shell activation listener address");
    }

    const record: ShellInstanceRecord = {
      pid: selfIdentity.pid,
      started_at_micros: selfIdentity.startedAtMicros,
      port: address.port,
      nonce,
    };

    try {
      writeJsonAtomicWithRawU64Sync(
        this.recordPath,
        {
          pid: record.pid,
          started_at_micros: record.started_at_micros,
          port: record.port,
          nonce: record.nonce,
        },
        ["started_at_micros"],
        0o600,
      );
    } catch (error) {
      server.close();
      throw error;
    }

    this.server = server;
    this.record = record;
    this.owner = {
      pid: record.pid,
      started_at_micros: record.started_at_micros,
    };
    this.stopped = false;
    return record;
  }

  async shutdown(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    this.removeRecordIfOwned();
  }

  shutdownSync(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    const server = this.server;
    this.server = null;
    if (server) {
      try {
        server.close();
      } catch {
        // ignore close errors on shutdown
      }
    }
    this.removeRecordIfOwned();
  }

  private removeRecordIfOwned(): void {
    if (!this.owner) {
      return;
    }
    try {
      const raw = fs.readFileSync(this.recordPath, "utf8");
      const parsed = parseInstanceRecordJson(raw);
      if (
        parsed &&
        parsed.pid === this.owner.pid &&
        parsed.started_at_micros === this.owner.started_at_micros
      ) {
        fs.unlinkSync(this.recordPath);
      }
    } catch {
      // already absent or unreadable
    }
  }

  private handleConnection(socket: net.Socket, expectedNonce: string): void {
    socket.setTimeout(IO_TIMEOUT_MS);
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (response: string) => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        socket.end(response);
      } catch {
        socket.destroy();
      }
    };

    const processLine = async (line: string) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        finish("denied\n");
        return;
      }
      if (!parsed || typeof parsed !== "object") {
        finish("denied\n");
        return;
      }
      const req = parsed as Partial<ShellActivationRequest>;
      if (typeof req.nonce !== "string" || !timingSafeNonceMatch(expectedNonce, req.nonce)) {
        finish("denied\n");
        return;
      }
      const action = req.action;
      if (isTraditionalActivation(action)) {
        if (this.options.canAcceptActivation && !this.options.canAcceptActivation()) {
          finish("denied\n");
          return;
        }
        try {
          this.options.onActivation(action);
          finish("ok\n");
        } catch {
          finish("denied\n");
        }
        return;
      }

      if (typeof action === "object" && action !== null && "extensionWindowOpen" in action) {
        const validated = validateExtensionWindowOpenPayload(
          (action as { extensionWindowOpen?: unknown }).extensionWindowOpen,
        );
        if (!validated.ok) {
          finish(`${JSON.stringify({ ok: false, error: validated.error })}\n`);
          return;
        }
        if (!this.options.extensionWindows) {
          finish(
            `${JSON.stringify({ ok: false, error: "Extension window manager unavailable" })}\n`,
          );
          return;
        }
        try {
          await this.options.extensionWindows.open(validated.payload);
          finish(`${JSON.stringify({ ok: true })}\n`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          finish(`${JSON.stringify({ ok: false, error: message })}\n`);
        }
        return;
      }

      if (typeof action === "object" && action !== null && "extensionWindowClose" in action) {
        const validated = validateExtensionWindowClosePayload(
          (action as { extensionWindowClose?: unknown }).extensionWindowClose,
        );
        if (!validated.ok) {
          finish(`${JSON.stringify({ ok: false, error: validated.error })}\n`);
          return;
        }
        if (!this.options.extensionWindows) {
          finish(
            `${JSON.stringify({ ok: false, error: "Extension window manager unavailable" })}\n`,
          );
          return;
        }
        try {
          await this.options.extensionWindows.close(validated.payload.windowId);
          finish(`${JSON.stringify({ ok: true })}\n`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          finish(`${JSON.stringify({ ok: false, error: message })}\n`);
        }
        return;
      }

      finish("denied\n");
    };

    socket.on("timeout", () => {
      if (!settled) {
        settled = true;
        socket.destroy();
      }
    });

    socket.on("error", () => {
      settled = true;
    });

    socket.on("data", (chunk: Buffer) => {
      if (settled) {
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > MAX_REQUEST_BYTES + 1) {
        finish("denied\n");
        return;
      }
      const newlineIdx = chunk.indexOf(0x0a);
      if (newlineIdx !== -1) {
        chunks.push(chunk.subarray(0, newlineIdx));
        const line = Buffer.concat(chunks).toString("utf8").trim();
        socket.setTimeout(ASYNC_ACTION_TIMEOUT_MS);
        void processLine(line);
        return;
      }
      chunks.push(chunk);
    });

    socket.on("end", () => {
      if (!settled) {
        const line = Buffer.concat(chunks).toString("utf8").trim();
        if (line.length > 0 && line.length <= MAX_REQUEST_BYTES) {
          socket.setTimeout(ASYNC_ACTION_TIMEOUT_MS);
          void processLine(line);
        } else {
          finish("denied\n");
        }
      }
    });
  }
}

export async function readLiveInstanceRecord(
  dataDir: string,
  processIdentity: ProcessIdentityProvider,
): Promise<ShellInstanceRecord | null> {
  const recordPath = path.join(dataDir, SHELL_INSTANCE_FILE);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(recordPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) {
    return null;
  }
  let parsed: ShellInstanceRecord | null;
  try {
    parsed = parseInstanceRecordJson(fs.readFileSync(recordPath, "utf8"));
  } catch {
    return null;
  }
  if (!parsed) {
    return null;
  }
  const alive = await processIdentity.isSameInstance(parsed.pid, parsed.started_at_micros);
  return alive ? parsed : null;
}

export async function sendActivationRequest(
  record: ShellInstanceRecord,
  action: ShellActivationAction,
  timeoutMs = IO_TIMEOUT_MS,
): Promise<{ ok: true } | { ok: false; error: string }> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: record.port });
    let buffer = "";
    let settled = false;

    const done = (result: { ok: true } | { ok: false; error: string }) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once("timeout", () => done({ ok: false, error: "Activation request timed out" }));
    socket.once("error", (error) =>
      done({ ok: false, error: `Cannot contact existing desktop shell: ${error.message}` }),
    );
    socket.once("connect", () => {
      const payload: ShellActivationRequest = {
        nonce: record.nonce,
        action,
      };
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const newline = buffer.indexOf("\n");
      if (newline === -1) {
        return;
      }
      const line = buffer.slice(0, newline).trim();
      if (line === "ok") {
        done({ ok: true });
        return;
      }
      if (isExtensionWindowAction(action)) {
        try {
          const parsed = JSON.parse(line) as { ok?: boolean; error?: string };
          if (parsed && parsed.ok === true) {
            done({ ok: true });
            return;
          }
          done({
            ok: false,
            error:
              typeof parsed?.error === "string"
                ? parsed.error
                : "Extension window request rejected",
          });
          return;
        } catch {
          // fall through to rejection
        }
      }
      done({ ok: false, error: "The existing desktop shell rejected the activation request" });
    });
    socket.once("end", () => {
      if (!settled) {
        const trimmed = buffer.trim();
        if (trimmed === "ok") {
          done({ ok: true });
        } else {
          done({ ok: false, error: "The existing desktop shell closed the connection" });
        }
      }
    });
  });
}

export async function forwardActivationToExistingInstance(
  dataDir: string,
  action: ShellActivationAction,
  processIdentity: ProcessIdentityProvider,
): Promise<boolean> {
  const record = await readLiveInstanceRecord(dataDir, processIdentity);
  if (!record) {
    return false;
  }
  const result = await sendActivationRequest(record, action);
  return result.ok;
}

const SINGLE_INSTANCE_LOCK_RETRY_TIMEOUT_MS = 5_000;
const SINGLE_INSTANCE_LOCK_RETRY_INTERVAL_MS = 100;

/**
 * Acquires the OS single-instance lock or forwards activation to a live peer.
 * Retries briefly when neither succeeds so a relaunch during a peer's shutdown
 * (after InstanceServer has closed/denied activation) takes over cleanly once it exits.
 */
export async function acquireSingleInstanceLockOrForward(options: {
  dataDir: string;
  action: ShellActivationAction;
  processIdentity: ProcessIdentityProvider;
  requestLock: () => boolean;
  retryTimeoutMs?: number;
  retryIntervalMs?: number;
}): Promise<boolean> {
  if (options.requestLock()) {
    return true;
  }
  if (
    await forwardActivationToExistingInstance(
      options.dataDir,
      options.action,
      options.processIdentity,
    )
  ) {
    return false;
  }
  const timeoutMs = options.retryTimeoutMs ?? SINGLE_INSTANCE_LOCK_RETRY_TIMEOUT_MS;
  const intervalMs = options.retryIntervalMs ?? SINGLE_INSTANCE_LOCK_RETRY_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(intervalMs, Math.max(1, deadline - Date.now()))),
    );
    if (options.requestLock()) {
      return true;
    }
    if (
      await forwardActivationToExistingInstance(
        options.dataDir,
        options.action,
        options.processIdentity,
      )
    ) {
      return false;
    }
  }
  return false;
}
