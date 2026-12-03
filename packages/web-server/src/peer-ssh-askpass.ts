/**
 * Local one-shot HTTP callback broker for OpenSSH `SSH_ASKPASS` interactive authentication.
 *
 * Keeps SSH passwords, key passphrases, host-key confirmations, and 2FA/OTP codes strictly in
 * memory (never in CLI arguments, logs, or persisted config). Consumes an optional caller-provided
 * initial password at most once and immediately zeroes its buffer so wrong passwords fall through
 * to an interactive UI prompt instead of looping.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as c from "@codexhost/shared-contracts";
import { RpcError, type EventHub } from "./transport.ts";

const DEFAULT_PROMPT_TIMEOUT_MS = 120_000;
const MAX_ASKPASS_BODY_BYTES = 8 * 1024;
const ASKPASS_PATH = "/askpass";

export interface ClassifiedSshPrompt {
  kind: c.RemotePeerSshAuthPrompt["kind"];
  echo: boolean;
}

/** Classify an OpenSSH `SSH_ASKPASS` prompt string into UI prompt semantics. */
export function classifySshPrompt(prompt: string): ClassifiedSshPrompt {
  const text = prompt.trim();
  if (
    /continue connecting\s*\(yes\/no/iu.test(text) ||
    /authenticity of host\b/iu.test(text) ||
    /fingerprint is\b/iu.test(text) ||
    /host key\b.*\(yes\/no/iu.test(text)
  ) {
    return { kind: "host-key", echo: true };
  }
  if (/passphrase\s+for\b/iu.test(text) || /enter\s+passphrase/iu.test(text)) {
    return { kind: "passphrase", echo: false };
  }
  if (
    /verification\s+code/iu.test(text) ||
    /one-time\s+password/iu.test(text) ||
    /\b(?:otp|2fa|totp|mfa)\b/iu.test(text) ||
    /authenticator/iu.test(text) ||
    /token\s+code/iu.test(text) ||
    /security\s+code/iu.test(text) ||
    /passcode/iu.test(text)
  ) {
    return { kind: "otp", echo: false };
  }
  if (/password\s*:/iu.test(text) || /\bpassword\b/iu.test(text)) {
    return { kind: "password", echo: false };
  }
  return { kind: "generic", echo: false };
}

export interface SshAskpassBrokerOptions {
  /** Optional path to the native `codexhost` launcher supporting `internal ssh-askpass`. */
  launcherPath?: string | undefined;
  /** Maximum time to wait for a user's interactive auth response (default 120s). */
  promptTimeoutMs?: number | undefined;
}

export interface OpenSshAskpassSessionOptions {
  host: string;
  sessionId?: string | undefined;
  peerId?: string | undefined;
  initialPassword?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface SshAskpassSession {
  readonly url: string;
  readonly token: string;
  readonly executablePath: string;
  env(): Record<string, string>;
  wasCanceled(): boolean;
  hadAuthPrompt(): boolean;
  /** Transfer ownership of the last interactively confirmed password buffer (caller must zero it). */
  takeLastPasswordBuffer(): Buffer | undefined;
  close(): void;
}

interface PendingPrompt {
  readonly sessionToken: string;
  readonly sessionId: string;
  readonly resolve: (outcome: { canceled: true } | { canceled: false; response: string }) => void;
  readonly timer: NodeJS.Timeout;
}

interface ActiveSession {
  readonly token: string;
  readonly tokenBuffer: Buffer;
  readonly host: string;
  readonly sessionId: string;
  readonly peerId?: string | undefined;
  initialPasswordBuffer: Buffer | undefined;
  initialPasswordConsumed: boolean;
  lastPasswordBuffer: Buffer | undefined;
  canceled: boolean;
  prompted: boolean;
  closed: boolean;
  readonly pendingPromptIds: Set<string>;
}

function zeroBuffer(buf: Buffer | undefined): void {
  if (buf !== undefined) buf.fill(0);
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

function launcherSupportsInternalAskpass(launcherPath: string | undefined): boolean {
  if (!launcherPath || !existsSync(launcherPath)) return false;
  try {
    const out = execFileSync(launcherPath, ["internal"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3_000,
      windowsHide: true,
    });
    return out.includes("ssh-askpass");
  } catch (error) {
    const stderr =
      typeof (error as { stderr?: unknown })?.stderr === "string"
        ? (error as { stderr: string }).stderr
        : "";
    const stdout =
      typeof (error as { stdout?: unknown })?.stdout === "string"
        ? (error as { stdout: string }).stdout
        : "";
    return `${stdout}\n${stderr}`.includes("ssh-askpass");
  }
}

const FALLBACK_NODE_ASKPASS_SCRIPT = `
import { request } from "node:http";

const url = process.env.CODEXHOST_SSH_ASKPASS_URL;
const token = process.env.CODEXHOST_SSH_ASKPASS_TOKEN;
if (!url || !token) process.exit(1);

const prompt = process.argv.slice(2).join(" ");
const payload = Buffer.from(JSON.stringify({ prompt }), "utf8");

const req = request(
  url,
  {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      "content-length": String(payload.byteLength),
    },
  },
  (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => {
      if (res.statusCode !== 200) process.exit(1);
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (body?.ok === false || typeof body?.response !== "string") process.exit(1);
        process.stdout.write(body.response + "\\n", () => process.exit(0));
      } catch {
        process.exit(1);
      }
    });
  },
);
req.on("error", () => process.exit(1));
req.end(payload);
`;

export class SshAskpassBroker {
  private server: Server | undefined;
  private serverStart: Promise<number> | undefined;
  private listeningPort: number | undefined;
  private helperDir: string | undefined;
  private helperExecutable: string | undefined;
  private launcherChecked = false;
  private launcherSupported = false;
  private readonly sessions = new Map<string, ActiveSession>();
  private readonly pendingPrompts = new Map<string, PendingPrompt>();
  private readonly promptTimeoutMs: number;
  private readonly launcherPath: string | undefined;
  private closed = false;
  private readonly onProcessExit = (): void => {
    this.cleanupHelperDir();
  };

  constructor(
    private readonly events: EventHub,
    options: SshAskpassBrokerOptions = {},
  ) {
    this.launcherPath = options.launcherPath;
    this.promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
  }

  private ensureHelperExecutable(): string {
    if (this.helperExecutable && existsSync(this.helperExecutable)) {
      return this.helperExecutable;
    }
    if (!this.launcherChecked) {
      this.launcherChecked = true;
      this.launcherSupported = launcherSupportsInternalAskpass(this.launcherPath);
    }

    const dir = mkdtempSync(join(tmpdir(), "codexhost-ssh-askpass-"));
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Best-effort permissions on platforms without POSIX modes.
    }
    this.helperDir = dir;
    process.once("exit", this.onProcessExit);

    if (this.launcherSupported && this.launcherPath) {
      if (process.platform === "win32") {
        const cmdPath = join(dir, "askpass.cmd");
        writeFileSync(
          cmdPath,
          `@echo off\r\n"${this.launcherPath.replace(/"/gu, '""')}" internal ssh-askpass %*\r\n`,
          { mode: 0o700 },
        );
        this.helperExecutable = cmdPath;
        return cmdPath;
      }
      const shPath = join(dir, "askpass.sh");
      writeFileSync(
        shPath,
        `#!/bin/sh\nexec ${shellSingleQuote(this.launcherPath)} internal ssh-askpass "$@"\n`,
        { mode: 0o700 },
      );
      chmodSync(shPath, 0o700);
      this.helperExecutable = shPath;
      return shPath;
    }

    const scriptPath = join(dir, "askpass.mjs");
    if (process.platform === "win32") {
      writeFileSync(scriptPath, FALLBACK_NODE_ASKPASS_SCRIPT, { mode: 0o700 });
      const cmdPath = join(dir, "askpass.cmd");
      writeFileSync(
        cmdPath,
        `@echo off\r\n"${process.execPath.replace(/"/gu, '""')}" "${scriptPath.replace(/"/gu, '""')}" %*\r\n`,
        { mode: 0o700 },
      );
      this.helperExecutable = cmdPath;
      return cmdPath;
    }

    writeFileSync(scriptPath, `#!${process.execPath}\n${FALLBACK_NODE_ASKPASS_SCRIPT}`, {
      mode: 0o700,
    });
    chmodSync(scriptPath, 0o700);
    this.helperExecutable = scriptPath;
    return scriptPath;
  }

  private cleanupHelperDir(): void {
    const dir = this.helperDir;
    this.helperDir = undefined;
    this.helperExecutable = undefined;
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup races during process exit.
      }
    }
  }

  private async ensureServerPort(): Promise<number> {
    if (this.closed) {
      throw new RpcError("remote/offline", "SSH askpass broker is closed");
    }
    if (this.listeningPort !== undefined) return this.listeningPort;
    if (this.serverStart) return await this.serverStart;

    this.serverStart = new Promise<number>((resolvePort, rejectPort) => {
      const server = createServer((req, res) => {
        void this.handleRequest(req, res).catch(() => {
          if (!res.headersSent) {
            res.writeHead(500, { "cache-control": "no-store" }).end();
          } else {
            res.destroy();
          }
        });
      });
      server.once("error", rejectPort);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", rejectPort);
        if (this.closed) {
          server.close();
          rejectPort(new RpcError("remote/offline", "SSH askpass broker is closed"));
          return;
        }
        const addr = server.address() as AddressInfo | null;
        if (!addr || typeof addr.port !== "number") {
          server.close();
          rejectPort(new Error("Failed to bind SSH askpass callback server"));
          return;
        }
        this.server = server;
        this.listeningPort = addr.port;
        resolvePort(addr.port);
      });
    });

    try {
      return await this.serverStart;
    } catch (error) {
      this.serverStart = undefined;
      throw error;
    }
  }

  private matchSessionByAuthHeader(header: string | undefined): ActiveSession | undefined {
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return undefined;
    const rawToken = header.slice("Bearer ".length).trim();
    if (!rawToken || rawToken.length !== 64) return undefined;
    const candidate = Buffer.from(rawToken, "utf8");
    for (const session of this.sessions.values()) {
      if (
        !session.closed &&
        session.tokenBuffer.byteLength === candidate.byteLength &&
        timingSafeEqual(session.tokenBuffer, candidate)
      ) {
        return session;
      }
    }
    return undefined;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = (req.url ?? "/").split("?")[0];
    if (req.method !== "POST" || pathname !== ASKPASS_PATH) {
      res.writeHead(404, { "cache-control": "no-store" }).end();
      req.resume();
      return;
    }

    const session = this.matchSessionByAuthHeader(req.headers.authorization);
    if (!session) {
      res.writeHead(401, { "cache-control": "no-store" }).end();
      req.resume();
      return;
    }

    if (Number(req.headers["content-length"]) > MAX_ASKPASS_BODY_BYTES) {
      res.writeHead(413, { "cache-control": "no-store" }).end();
      req.resume();
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buf = chunk as Buffer;
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_ASKPASS_BODY_BYTES) {
        res.writeHead(413, { "cache-control": "no-store" }).end();
        req.resume();
        return;
      }
      chunks.push(buf);
    }

    let prompt = "";
    try {
      const parsed = JSON.parse(Buffer.concat(chunks, totalBytes).toString("utf8")) as {
        prompt?: unknown;
      };
      if (typeof parsed?.prompt !== "string") {
        res.writeHead(400, { "cache-control": "no-store" }).end();
        return;
      }
      prompt = parsed.prompt;
    } catch {
      res.writeHead(400, { "cache-control": "no-store" }).end();
      return;
    }

    if (this.closed || session.closed || res.destroyed || res.writableEnded) {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(403, { "cache-control": "no-store" }).end();
      }
      return;
    }

    const classified = classifySshPrompt(prompt);

    // Consume an initial in-memory password at most once, then zero it immediately.
    if (
      classified.kind === "password" &&
      !session.initialPasswordConsumed &&
      session.initialPasswordBuffer !== undefined
    ) {
      session.initialPasswordConsumed = true;
      const password = session.initialPasswordBuffer.toString("utf8");
      zeroBuffer(session.initialPasswordBuffer);
      session.initialPasswordBuffer = undefined;
      res
        .writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        })
        .end(JSON.stringify({ ok: true, response: password }));
      return;
    }

    session.prompted = true;
    const promptId = randomUUID();
    const outcome = await new Promise<{ canceled: true } | { canceled: false; response: string }>(
      (resolvePrompt) => {
        const settle = (value: { canceled: true } | { canceled: false; response: string }) => {
          const pending = this.pendingPrompts.get(promptId);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.pendingPrompts.delete(promptId);
          session.pendingPromptIds.delete(promptId);
          req.off("close", onDisconnect);
          resolvePrompt(value);
        };
        const onDisconnect = () => {
          if (!res.writableEnded) settle({ canceled: true });
        };
        const timer = setTimeout(() => {
          session.canceled = true;
          settle({ canceled: true });
        }, this.promptTimeoutMs);
        timer.unref();

        this.pendingPrompts.set(promptId, {
          sessionToken: session.token,
          sessionId: session.sessionId,
          resolve: settle,
          timer,
        });
        session.pendingPromptIds.add(promptId);
        req.once("close", onDisconnect);

        const eventPayload: c.RemotePeerSshAuthPrompt = {
          promptId,
          sessionId: session.sessionId,
          ...(session.peerId !== undefined ? { peerId: session.peerId } : {}),
          host: session.host,
          kind: classified.kind,
          prompt: prompt.slice(0, 1000) || "SSH authentication prompt",
          echo: classified.echo,
        };
        this.events.emitLocal(c.REMOTE_PEERS_SSH_AUTH_PROMPT_EVENT, eventPayload);
      },
    );

    if (res.destroyed || res.writableEnded) return;
    if (outcome.canceled) {
      session.canceled = true;
      res
        .writeHead(403, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        })
        .end(JSON.stringify({ ok: false, canceled: true }));
      return;
    }

    if (classified.kind === "password" && outcome.response.length > 0) {
      zeroBuffer(session.lastPasswordBuffer);
      session.lastPasswordBuffer = Buffer.from(outcome.response, "utf8");
    }

    res
      .writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      })
      .end(JSON.stringify({ ok: true, response: outcome.response }));
  }

  /** Open a scoped askpass session for one SSH command invocation. */
  async openSession(options: OpenSshAskpassSessionOptions): Promise<SshAskpassSession> {
    const port = await this.ensureServerPort();
    if (this.closed) {
      throw new RpcError("remote/offline", "SSH askpass broker is closed");
    }
    const executablePath = this.ensureHelperExecutable();
    const token = randomBytes(32).toString("hex");
    const sessionId = options.sessionId?.trim() || randomUUID();
    const session: ActiveSession = {
      token,
      tokenBuffer: Buffer.from(token, "utf8"),
      host: options.host,
      sessionId,
      peerId: options.peerId,
      initialPasswordBuffer:
        options.initialPassword !== undefined && options.initialPassword.length > 0
          ? Buffer.from(options.initialPassword, "utf8")
          : undefined,
      initialPasswordConsumed: false,
      lastPasswordBuffer: undefined,
      canceled: false,
      prompted: false,
      closed: false,
      pendingPromptIds: new Set(),
    };
    this.sessions.set(token, session);

    const closeSession = (): void => {
      if (session.closed) return;
      session.closed = true;
      zeroBuffer(session.initialPasswordBuffer);
      session.initialPasswordBuffer = undefined;
      zeroBuffer(session.lastPasswordBuffer);
      session.lastPasswordBuffer = undefined;
      this.sessions.delete(token);
      for (const promptId of [...session.pendingPromptIds]) {
        const pending = this.pendingPrompts.get(promptId);
        pending?.resolve({ canceled: true });
      }
      session.pendingPromptIds.clear();
      options.signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      session.canceled = true;
      closeSession();
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const url = `http://127.0.0.1:${String(port)}${ASKPASS_PATH}`;
    return {
      url,
      token,
      executablePath,
      env: () => ({
        SSH_ASKPASS: executablePath,
        SSH_ASKPASS_REQUIRE: "force",
        DISPLAY: "codexhost-ssh",
        CODEXHOST_SSH_ASKPASS_URL: url,
        CODEXHOST_SSH_ASKPASS_TOKEN: token,
      }),
      wasCanceled: () => session.canceled,
      hadAuthPrompt: () => session.prompted,
      takeLastPasswordBuffer: () => {
        const buf = session.lastPasswordBuffer;
        session.lastPasswordBuffer = undefined;
        return buf;
      },
      close: closeSession,
    };
  }

  /** Deliver a user's response (or cancellation) for a pending SSH auth prompt. */
  respond(params: c.RemotePeerSshRespondAuthParams): { ok: true } {
    const pending = this.pendingPrompts.get(params.promptId);
    if (!pending) {
      throw new RpcError(
        "remote/ssh-prompt-not-found",
        "SSH authentication prompt has expired or does not exist",
      );
    }
    const providedSessionId = params.sessionId?.trim();
    if (!providedSessionId || providedSessionId !== pending.sessionId) {
      throw new RpcError(
        "remote/ssh-prompt-session-mismatch",
        "SSH authentication prompt belongs to a different session",
      );
    }
    if (params.cancel === true || params.response === undefined) {
      pending.resolve({ canceled: true });
    } else {
      pending.resolve({ canceled: false, response: params.response });
    }
    return { ok: true };
  }

  close(): void {
    this.closed = true;
    for (const session of [...this.sessions.values()]) {
      session.closed = true;
      zeroBuffer(session.initialPasswordBuffer);
      session.initialPasswordBuffer = undefined;
      zeroBuffer(session.lastPasswordBuffer);
      session.lastPasswordBuffer = undefined;
      for (const promptId of [...session.pendingPromptIds]) {
        this.pendingPrompts.get(promptId)?.resolve({ canceled: true });
      }
      session.pendingPromptIds.clear();
    }
    this.sessions.clear();
    for (const pending of [...this.pendingPrompts.values()]) {
      pending.resolve({ canceled: true });
    }
    this.pendingPrompts.clear();
    this.server?.close();
    this.server = undefined;
    this.serverStart = undefined;
    this.listeningPort = undefined;
    process.off("exit", this.onProcessExit);
    this.cleanupHelperDir();
  }
}
