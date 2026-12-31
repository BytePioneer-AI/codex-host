/**
 * Managed SSH Peer transport: remote handshake, optional dedicated ed25519 key installation,
 * one-click remote `@codexhost/cli` installation, and supervised `-L` local port forwarding.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import * as c from "@codexhost/shared-contracts";
import type { SshAskpassBroker, SshAskpassSession } from "./peer-ssh-askpass.ts";
import { expandSshHomePath } from "./peer-ssh-config.ts";
import { parsePeerUrl } from "./peer-host-store.ts";
import {
  buildRemoteHandshakeScript,
  buildRemoteInstallScript,
  buildRemoteUpgradeScript,
  REMOTE_SCRIPT_COMMAND,
  parseMarkerValue,
  posixShellQuote,
  SSH_INSTALL_VERSION_MARKER,
  SSH_MISSING_MARKER,
  SSH_NODE_UNSUPPORTED_MARKER,
  SSH_NPM_MISSING_MARKER,
  SSH_UPGRADE_RESTARTED_MARKER,
} from "./peer-ssh-remote-commands.ts";
import { RpcError } from "./transport.ts";

export {
  buildRemoteHandshakeScript,
  buildRemoteInstallScript,
  buildRemoteUpgradeScript,
  posixShellQuote,
};
export const SSH_HANDSHAKE_MARKER = "__CODEXHOST_SSH_HANDSHAKE__=";

const HANDSHAKE_TIMEOUT_MS = 30_000;
const INTERACTIVE_HANDSHAKE_TIMEOUT_MS = 150_000;
const INSTALL_TIMEOUT_MS = 300_000;
const KEYGEN_TIMEOUT_MS = 15_000;
const TUNNEL_READY_TIMEOUT_MS = 20_000;
const INTERACTIVE_TUNNEL_READY_TIMEOUT_MS = 150_000;
const TUNNEL_PORT_RETRY_LIMIT = 3;
const KILL_GRACE_MS = 2_000;
const MAX_CAPTURED_OUTPUT_BYTES = 256 * 1024;
const NPM_VERSION_PATTERN = /^[a-zA-Z0-9._+-]{1,64}$/u;
const STRICT_UPGRADE_VERSION_PATTERN = /^\d+\.\d+\.\d+$/u;

export const sshHandshakePayloadSchema = z.object({
  port: z.number().int().min(1).max(65535),
  token: z.string().min(1).max(2048),
  nodeId: c.remotePeerNodeIdSchema.optional(),
  version: z.string().max(128).optional(),
  platform: z.string().max(64).optional(),
  hostname: z.string().max(255).optional(),
  homeDir: z.string().max(4096).optional(),
  dataDir: z.string().max(4096).optional(),
});
export type SshHandshakePayload = z.infer<typeof sshHandshakePayloadSchema>;

export type SshHandshakeOutcome =
  | {
      ok: true;
      handshake: SshHandshakePayload;
      latencyMs: number;
    }
  | {
      ok: false;
      codexhostInstalled: boolean;
      errorCode: string;
      error: string;
      latencyMs: number;
    };

export type SshSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface SshRuntimeOverrides {
  sshBinary?: string | undefined;
  sshKeygenBinary?: string | undefined;
  spawnImpl?: SshSpawnFn | undefined;
  homeDir?: string | undefined;
  /** Introduced targets must not inherit aliases, proxies or personal identities. */
  directIdentity?: boolean | undefined;
  resolveDirectHost?: ((host: string) => Promise<string>) | undefined;
}

/** Validate SSH connection parameters to prevent OpenSSH option or shell injection. */
export function validateSshConfig(config: c.RemotePeerSshConfig): c.RemotePeerSshConfig {
  const host = config.host.trim();
  if (!host || host.length > 255 || host.startsWith("-") || /[\s\u0000-\u001f\u007f]/u.test(host)) {
    throw new RpcError("remote/ssh-invalid-config", "Invalid SSH host");
  }
  const user = config.user?.trim();
  if (user !== undefined) {
    if (
      !user ||
      user.length > 128 ||
      user.startsWith("-") ||
      /[\s@\u0000-\u001f\u007f]/u.test(user)
    ) {
      throw new RpcError("remote/ssh-invalid-config", "Invalid SSH username");
    }
  }
  if (
    config.port !== undefined &&
    (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535)
  ) {
    throw new RpcError("remote/ssh-invalid-config", "Invalid SSH port");
  }
  const identityFile = config.identityFile?.trim();
  if (identityFile !== undefined) {
    if (
      !identityFile ||
      identityFile.length > 1024 ||
      identityFile.startsWith("-") ||
      /[\u0000-\u001f\u007f]/u.test(identityFile)
    ) {
      throw new RpcError("remote/ssh-invalid-config", "Invalid SSH identity file path");
    }
  }
  const remoteDataDir = config.remoteDataDir?.trim();
  if (remoteDataDir !== undefined) {
    if (
      !remoteDataDir ||
      remoteDataDir.length > 1024 ||
      /[\u0000-\u001f\u007f]/u.test(remoteDataDir)
    ) {
      throw new RpcError("remote/ssh-invalid-config", "Invalid remote data directory");
    }
  }
  return {
    host,
    authMode: config.authMode ?? "auto",
    ...(config.port !== undefined ? { port: config.port } : {}),
    ...(user !== undefined ? { user } : {}),
    ...(identityFile !== undefined ? { identityFile } : {}),
    ...(remoteDataDir !== undefined ? { remoteDataDir } : {}),
  };
}

function sshDestination(config: c.RemotePeerSshConfig): string {
  return config.user ? `${config.user}@${config.host}` : config.host;
}

async function directHostArgs(
  config: c.RemotePeerSshConfig,
  options: SshRuntimeOverrides,
): Promise<string[]> {
  if (!options.resolveDirectHost) return [];
  const host = await options.resolveDirectHost(config.host);
  const port = config.port ?? 22;
  const alias = port === 22 ? config.host : `[${config.host}]:${port}`;
  return ["-o", `HostName=${host}`, "-o", `HostKeyAlias=${alias}`];
}

export function buildSshBaseArgs(
  config: c.RemotePeerSshConfig,
  options: {
    interactive: boolean;
    homeDir?: string | undefined;
    clearAllForwardings?: boolean | undefined;
    extraArgs?: readonly string[] | undefined;
    directIdentity?: boolean | undefined;
  },
): string[] {
  const safe = validateSshConfig(config);
  const args: string[] = [
    "-o",
    "ConnectTimeout=15",
    "-o",
    options.interactive ? "StrictHostKeyChecking=ask" : "StrictHostKeyChecking=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "ControlPersist=no",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ForwardX11=no",
    "-o",
    "PermitLocalCommand=no",
    "-o",
    "GatewayPorts=no",
    "-o",
    // OpenSSH ClearAllForwardings=yes clears CLI -L forwardings as well as config forwardings;
    // enable it for non-tunnel exec commands and explicitly disable it for managed -L tunnels.
    options.clearAllForwardings === false ? "ClearAllForwardings=no" : "ClearAllForwardings=yes",
  ];

  if (options.directIdentity) {
    if (safe.identityFile === undefined)
      throw new RpcError("remote/ssh-invalid-config", "Dedicated SSH identity is missing");
    args.push("-F", "none", "-o", "IdentityAgent=none", "-o", "PreferredAuthentications=publickey");
  }
  if (!options.interactive) {
    args.push("-o", "BatchMode=yes");
  } else {
    args.push("-o", "NumberOfPasswordPrompts=3");
  }

  if (safe.authMode === "key") {
    args.push("-o", "PubkeyAuthentication=yes", "-o", "PasswordAuthentication=no");
    if (!options.interactive) {
      args.push("-o", "KbdInteractiveAuthentication=no");
    }
  } else if (safe.authMode === "password") {
    args.push(
      "-o",
      "PubkeyAuthentication=no",
      "-o",
      "PreferredAuthentications=keyboard-interactive,password",
    );
  }

  if (safe.port !== undefined) {
    args.push("-p", String(safe.port));
  }

  if (safe.identityFile !== undefined) {
    args.push(
      "-i",
      expandSshHomePath(safe.identityFile, options.homeDir ?? homedir()),
      "-o",
      "IdentitiesOnly=yes",
    );
  }

  if (options.extraArgs) {
    args.push(...options.extraArgs);
  }
  return args;
}

/** Extract the single-line `__CODEXHOST_SSH_HANDSHAKE__={...}` JSON payload from stdout, ignoring shell banners. */
export function parseSshHandshakeOutput(stdout: string): SshHandshakePayload | undefined {
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const markerIndex = line.indexOf(SSH_HANDSHAKE_MARKER);
    if (markerIndex < 0) continue;
    const jsonPart = line.slice(markerIndex + SSH_HANDSHAKE_MARKER.length).trim();
    try {
      const parsed = sshHandshakePayloadSchema.safeParse(JSON.parse(jsonPart));
      if (parsed.success) return parsed.data;
    } catch {
      // Continue scanning lines in case an earlier line happened to echo the marker.
    }
  }
  return undefined;
}

const AUTHORIZED_KEYS_REMOTE_COMMAND = [
  "umask 077",
  'mkdir -p "$HOME/.ssh"',
  'chmod 700 "$HOME/.ssh"',
  'touch "$HOME/.ssh/authorized_keys"',
  'chmod 600 "$HOME/.ssh/authorized_keys"',
  "KEY=$(cat)",
  'if [ -z "$KEY" ]; then exit 1; fi',
  '(grep -qxF "$KEY" "$HOME/.ssh/authorized_keys" || printf \'%s\\n\' "$KEY" >> "$HOME/.ssh/authorized_keys")',
].join(" && ");

function terminateChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }, KILL_GRACE_MS);
  killTimer.unref();
}

interface ExecCommandResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  spawnError?: Error | undefined;
}

function appendBounded(current: string, chunk: Buffer | string): string {
  if (current.length >= MAX_CAPTURED_OUTPUT_BYTES) return current;
  const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
  const remaining = MAX_CAPTURED_OUTPUT_BYTES - current.length;
  return current + (text.length <= remaining ? text : text.slice(0, remaining));
}

async function execChild(
  binary: string,
  args: readonly string[],
  options: {
    env?: NodeJS.ProcessEnv | undefined;
    stdinText?: string | undefined;
    timeoutMs: number;
    signal?: AbortSignal | undefined;
    spawnImpl?: SshSpawnFn | undefined;
  },
): Promise<ExecCommandResult> {
  const spawnFn = options.spawnImpl ?? spawn;
  return await new Promise<ExecCommandResult>((resolveResult) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const child = spawnFn(binary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(options.env ? { env: options.env } : {}),
    });

    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (result: ExecCommandResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveResult(result);
    };

    const onAbort = () => terminateChild(child);

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild(child);
    }, options.timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = appendBounded(stderr, chunk);
    });
    child.once("error", (err) => {
      finish({ stdout, stderr, code: null, signal: null, timedOut, spawnError: err });
    });
    child.once("close", (code, sig) => {
      finish({
        stdout,
        stderr,
        code: options.signal?.aborted ? null : code,
        signal: sig,
        timedOut,
      });
    });
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdin?.on("error", () => {});

    if (options.stdinText !== undefined) {
      child.stdin?.end(options.stdinText, "utf8");
    } else {
      child.stdin?.end();
    }
  });
}

function firstSanitizedLine(text: string, fallback: string): string {
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^(?:debug[123]:|OpenSSH_)/iu.test(trimmed)) continue;
    if (/password|passphrase|bearer\s+/iu.test(trimmed)) continue;
    return trimmed.slice(0, 300);
  }
  return fallback;
}

function isLocalForwardListeningLine(line: string, localPort: number): boolean {
  const pattern = new RegExp(
    `local forwarding listening on (?:127\\.0\\.0\\.1|\\[127\\.0\\.0\\.1\\]) port ${String(localPort)}\\b`,
    "iu",
  );
  return pattern.test(line);
}

export function classifySshExecFailure(
  result: ExecCommandResult,
  options: { wasCanceled?: boolean; interactive?: boolean } = {},
): { codexhostInstalled: boolean; errorCode: string; error: string } {
  if (result.spawnError) {
    const code = (result.spawnError as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        codexhostInstalled: false,
        errorCode: "remote/ssh-binary-missing",
        error: "OpenSSH client (`ssh`) was not found on this machine",
      };
    }
    return {
      codexhostInstalled: false,
      errorCode: "remote/ssh-failed",
      error: result.spawnError.message.slice(0, 300),
    };
  }
  if (options.wasCanceled) {
    return {
      codexhostInstalled: false,
      errorCode: "remote/auth-error",
      error: "SSH authentication was canceled",
    };
  }
  if (result.timedOut) {
    return {
      codexhostInstalled: false,
      errorCode: "remote/ssh-timeout",
      error: "SSH connection timed out",
    };
  }

  const combined = `${result.stdout}\n${result.stderr}`;
  if (result.stdout.includes(SSH_MISSING_MARKER) || result.code === 127) {
    return {
      codexhostInstalled: false,
      errorCode: "remote/ssh-codexhost-missing",
      error: "codexhost is not installed on the remote host",
    };
  }
  const unsupportedNodeVersion = parseMarkerValue(result.stdout, SSH_NODE_UNSUPPORTED_MARKER);
  if (unsupportedNodeVersion) {
    return {
      codexhostInstalled: false,
      errorCode: "remote/ssh-failed",
      error: `Remote Node.js ${unsupportedNodeVersion} is not supported; @codexhost/cli requires Node.js 22.19.0 or later, except 23.x.`,
    };
  }
  const brokenPlatformPackage =
    /missing optional platform package|cannot read platform package metadata|platform package version mismatch|missing launcher:/iu.test(
      combined,
    );
  if (
    brokenPlatformPackage ||
    /unrecognized subcommand\s+['`"]?ssh-handshake/iu.test(combined) ||
    /unknown (?:command|subcommand|web option).*ssh-handshake/iu.test(combined) ||
    /unexpected argument\s+['`"]?ssh-handshake/iu.test(combined) ||
    (/usage:\s*codexhost\s+web/iu.test(combined) && /ssh-handshake/iu.test(combined))
  ) {
    return {
      codexhostInstalled: true,
      errorCode: "remote/ssh-codexhost-outdated",
      error: brokenPlatformPackage
        ? "Remote codexhost installation is missing its native platform package; please reinstall"
        : "Remote codexhost version does not support SSH handshake; please upgrade",
    };
  }
  if (
    /permission denied/iu.test(result.stderr) ||
    /authentication failed/iu.test(result.stderr) ||
    /too many authentication failures/iu.test(result.stderr) ||
    /no more authentication methods/iu.test(result.stderr) ||
    /host key verification failed/iu.test(result.stderr) ||
    /connection closed by authenticating user/iu.test(result.stderr)
  ) {
    return {
      codexhostInstalled: false,
      errorCode: "remote/auth-error",
      error:
        options.interactive === false
          ? "SSH authentication required; reconnect manually to authenticate or install an SSH key"
          : firstSanitizedLine(result.stderr, "SSH authentication failed"),
    };
  }
  if (
    /connection refused/iu.test(result.stderr) ||
    /could not resolve hostname/iu.test(result.stderr) ||
    /operation timed out|connection timed out/iu.test(result.stderr) ||
    /no route to host|network is unreachable/iu.test(result.stderr)
  ) {
    return {
      codexhostInstalled: false,
      errorCode: "remote/ssh-unreachable",
      error: firstSanitizedLine(result.stderr, "Remote SSH host is unreachable"),
    };
  }
  return {
    codexhostInstalled: false,
    errorCode: "remote/ssh-failed",
    error: firstSanitizedLine(result.stderr, "SSH handshake failed"),
  };
}

/** Run `codexhost web ssh-handshake --json` on the remote host over SSH. */
export async function runSshHandshake(
  config: c.RemotePeerSshConfig,
  options: SshRuntimeOverrides & {
    askpass?: SshAskpassBroker | undefined;
    interactive?: boolean | undefined;
    password?: string | undefined;
    onPasswordResolved?: ((password: Buffer) => void) | undefined;
    sessionId?: string | undefined;
    peerId?: string | undefined;
    signal?: AbortSignal | undefined;
    timeoutMs?: number | undefined;
  } = {},
): Promise<SshHandshakeOutcome> {
  const safe = validateSshConfig(config);
  const interactive = options.interactive !== false;
  const start = Date.now();
  let askpassSession: SshAskpassSession | undefined;

  try {
    if (interactive && options.askpass) {
      askpassSession = await options.askpass.openSession({
        host: safe.host,
        sessionId: options.sessionId,
        peerId: options.peerId,
        initialPassword: options.password,
        signal: options.signal,
      });
    }

    const args = [
      ...buildSshBaseArgs(safe, {
        interactive,
        homeDir: options.homeDir,
        directIdentity: options.directIdentity,
        extraArgs: ["-T", ...(await directHostArgs(safe, options))],
      }),
      "--",
      sshDestination(safe),
      REMOTE_SCRIPT_COMMAND,
    ];

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(askpassSession ? askpassSession.env() : {}),
    };

    const result = await execChild(options.sshBinary ?? "ssh", args, {
      stdinText: buildRemoteHandshakeScript(safe.remoteDataDir),
      env,
      timeoutMs:
        options.timeoutMs ??
        (interactive ? INTERACTIVE_HANDSHAKE_TIMEOUT_MS : HANDSHAKE_TIMEOUT_MS),
      signal: options.signal,
      spawnImpl: options.spawnImpl,
    });
    const latencyMs = Math.max(0, Date.now() - start);

    const handshake = parseSshHandshakeOutput(result.stdout);
    if (handshake && (result.code === 0 || (!result.spawnError && !result.timedOut))) {
      const resolvedPassword = askpassSession?.takeLastPasswordBuffer();
      if (resolvedPassword) {
        if (options.onPasswordResolved) {
          options.onPasswordResolved(resolvedPassword);
        } else {
          resolvedPassword.fill(0);
        }
      }
      return { ok: true, handshake, latencyMs };
    }

    const failure = classifySshExecFailure(result, {
      wasCanceled: askpassSession?.wasCanceled() ?? false,
      interactive,
    });
    return {
      ok: false,
      codexhostInstalled: failure.codexhostInstalled,
      errorCode: failure.errorCode,
      error: failure.error,
      latencyMs,
    };
  } finally {
    askpassSession?.close();
  }
}

function validateEd25519PublicKey(key: string): void {
  const base64 = /^ssh-ed25519 ([A-Za-z0-9+/]{68})(?: [\x20-\x7e]+)?$/u.exec(key)?.[1];
  if (key.length > 2048 || /[\u0000-\u001f\u007f]/u.test(key) || base64 === undefined) {
    throw new RpcError("remote/ssh-invalid-key", "Expected a single OpenSSH ed25519 public key");
  }
  const blob = Buffer.from(base64, "base64");
  if (
    blob.readUInt32BE(0) !== 11 ||
    blob.toString("utf8", 4, 15) !== "ssh-ed25519" ||
    blob.readUInt32BE(15) !== 32
  ) {
    throw new RpcError("remote/ssh-invalid-key", "Expected a single OpenSSH ed25519 public key");
  }
}

export async function generateDedicatedSshKey(
  options: Pick<SshRuntimeOverrides, "sshKeygenBinary" | "spawnImpl"> & {
    keyId: string;
    keysDir: string;
    signal?: AbortSignal | undefined;
  },
): Promise<{ keyPath: string; publicKey: string }> {
  if (!c.REMOTE_PEER_ID_PATTERN.test(options.keyId)) {
    throw new RpcError("remote/ssh-invalid-config", "Invalid peer identifier");
  }
  mkdirSync(options.keysDir, { recursive: true, mode: 0o700 });
  const keyPath = join(options.keysDir, options.keyId);
  if (existsSync(keyPath) || existsSync(`${keyPath}.pub`)) {
    throw new RpcError("remote/ssh-keygen-failed", "Dedicated SSH key already exists");
  }
  try {
    options.signal?.throwIfAborted();
    const keygen = await execChild(
      options.sshKeygenBinary ?? "ssh-keygen",
      ["-t", "ed25519", "-N", "", "-C", `codexhost-peer-${options.keyId}`, "-f", keyPath],
      { timeoutMs: KEYGEN_TIMEOUT_MS, signal: options.signal, spawnImpl: options.spawnImpl },
    );
    if (keygen.spawnError || keygen.code !== 0) throw new Error("Key generation did not complete");
    chmodSync(keyPath, 0o600);
    const publicKey = readFileSync(`${keyPath}.pub`, "utf8").replace(/\r?\n$/u, "");
    validateEd25519PublicKey(publicKey);
    return { keyPath, publicKey };
  } catch {
    removeSshKeyFiles(keyPath);
    throw new RpcError("remote/ssh-keygen-failed", "Failed to generate dedicated SSH key");
  }
}

export async function appendRemoteSshAuthorizedKey(
  config: c.RemotePeerSshConfig,
  publicKey: string,
  options: SshRuntimeOverrides & { signal?: AbortSignal | undefined } = {},
): Promise<void> {
  validateEd25519PublicKey(publicKey);
  options.signal?.throwIfAborted();
  const result = await execChild(
    options.sshBinary ?? "ssh",
    [
      ...buildSshBaseArgs(config, {
        interactive: false,
        homeDir: options.homeDir,
        directIdentity: options.directIdentity,
        extraArgs: ["-T", ...(await directHostArgs(config, options))],
      }),
      "--",
      sshDestination(validateSshConfig(config)),
      AUTHORIZED_KEYS_REMOTE_COMMAND,
    ],
    {
      stdinText: `${publicKey}\n`,
      timeoutMs: HANDSHAKE_TIMEOUT_MS,
      signal: options.signal,
      spawnImpl: options.spawnImpl,
    },
  );
  if (result.spawnError || result.code !== 0) {
    throw new RpcError(
      "remote/ssh-key-authorize-failed",
      "Could not authorize the dedicated key over SSH. Check that non-interactive SSH works or use an address or Relay.",
    );
  }
}

export function normalizeIntroducedSshTarget(
  target: c.RemotePeerIntroducedSshTarget,
  allowLoopback: boolean,
): c.RemotePeerIntroducedSshTarget {
  const { host, user, port, remoteDataDir } = validateSshConfig({ ...target, authMode: "key" });
  // Only literal IPs or DNS names, not SSH destinations, options, URL syntax or scoped addresses.
  const address = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const urlHost = address.includes(":") ? `[${address}]` : address;
  if (
    !/^[a-zA-Z0-9_.:-]+$/u.test(address) ||
    (user !== undefined && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*\$?$/u.test(user))
  ) {
    throw new RpcError("remote/ssh-invalid-config", "Invalid direct SSH host or username");
  }
  const hostname = parsePeerUrl(`http://${urlHost}`, { allowLoopback }).hostname;
  return {
    host: hostname.replace(/^\[|\]$/gu, ""),
    port: port ?? 22,
    ...(user === undefined ? {} : { user }),
    ...(remoteDataDir === undefined ? {} : { remoteDataDir }),
  };
}

export async function resolveEffectiveSshTarget(
  config: c.RemotePeerSshConfig,
  options: SshRuntimeOverrides & { allowLoopback?: boolean; signal?: AbortSignal | undefined } = {},
): Promise<c.RemotePeerIntroducedSshTarget> {
  const result = await execChild(
    options.sshBinary ?? "ssh",
    [
      ...buildSshBaseArgs(config, {
        interactive: false,
        homeDir: options.homeDir,
        directIdentity: options.directIdentity,
        extraArgs: ["-G"],
      }),
      "--",
      sshDestination(validateSshConfig(config)),
    ],
    { timeoutMs: KEYGEN_TIMEOUT_MS, signal: options.signal, spawnImpl: options.spawnImpl },
  );
  const lines = result.stdout.split(/\r?\n/u);
  const value = (key: string) =>
    lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1);
  const parsed = c.remotePeerIntroducedSshTargetSchema.safeParse({
    host: value("hostname"),
    port: Number(value("port")),
    user: value("user"),
    remoteDataDir: config.remoteDataDir,
  });
  if (result.spawnError || result.code !== 0 || !parsed.success) {
    throw new RpcError("remote/ssh-invalid-config", "Could not resolve the direct SSH target");
  }
  return normalizeIntroducedSshTarget(parsed.data, options.allowLoopback === true);
}

/** Generate a dedicated `ed25519` key pair under `<keysDir>/<keyId>` and append its public key remotely. */
export async function installSshAuthorizedKey(
  config: c.RemotePeerSshConfig,
  options: SshRuntimeOverrides & {
    peerId: string;
    keyId?: string | undefined;
    keysDir: string;
    askpass: SshAskpassBroker;
    password?: string | undefined;
    sessionId?: string | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<{ keyPath: string }> {
  const safe = validateSshConfig(config);
  const { keyPath, publicKey } = await generateDedicatedSshKey({
    ...options,
    keyId: options.keyId ?? options.peerId,
  });
  let askpassSession: SshAskpassSession | undefined;
  try {
    askpassSession = await options.askpass.openSession({
      host: safe.host,
      sessionId: options.sessionId,
      peerId: options.peerId,
      initialPassword: options.password,
      signal: options.signal,
    });
    const args = [
      ...buildSshBaseArgs(safe, {
        interactive: true,
        homeDir: options.homeDir,
        extraArgs: ["-T"],
      }),
      "--",
      sshDestination(safe),
      AUTHORIZED_KEYS_REMOTE_COMMAND,
    ];
    const result = await execChild(options.sshBinary ?? "ssh", args, {
      env: { ...process.env, ...askpassSession.env() },
      stdinText: `${publicKey}\n`,
      timeoutMs: INTERACTIVE_HANDSHAKE_TIMEOUT_MS,
      signal: options.signal,
      spawnImpl: options.spawnImpl,
    });
    if (result.spawnError || result.code !== 0) {
      const failure = classifySshExecFailure(result, {
        wasCanceled: askpassSession.wasCanceled(),
        interactive: true,
      });
      throw new RpcError(failure.errorCode, `Failed to install SSH key: ${failure.error}`);
    }
    return { keyPath };
  } catch (error) {
    removeSshKeyFiles(keyPath);
    throw error;
  } finally {
    askpassSession?.close();
  }
}

/** Delete a dedicated SSH private/public key pair if present. */
export function removeSshKeyFiles(keyPath: string | undefined): void {
  if (!keyPath) return;
  for (const path of [keyPath, `${keyPath}.pub`]) {
    try {
      rmSync(path, { force: true });
    } catch {
      // Ignore ENOENT or permission races.
    }
  }
}

/** Install `@codexhost/cli` globally on the remote host over SSH without modifying shell profiles. */
export async function installRemoteCodexhost(
  config: c.RemotePeerSshConfig,
  options: SshRuntimeOverrides & {
    askpass: SshAskpassBroker;
    password?: string | undefined;
    sessionId?: string | undefined;
    version?: string | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<c.RemotePeerSshInstallResult> {
  const safe = validateSshConfig(config);
  const version = options.version?.trim();
  if (version !== undefined && !NPM_VERSION_PATTERN.test(version)) {
    throw new RpcError("remote/ssh-invalid-config", "Invalid package version specifier");
  }

  const askpassSession = await options.askpass.openSession({
    host: safe.host,
    sessionId: options.sessionId,
    initialPassword: options.password,
    signal: options.signal,
  });

  try {
    const args = [
      ...buildSshBaseArgs(safe, {
        interactive: true,
        homeDir: options.homeDir,
        extraArgs: ["-T"],
      }),
      "--",
      sshDestination(safe),
      REMOTE_SCRIPT_COMMAND,
    ];

    const result = await execChild(options.sshBinary ?? "ssh", args, {
      stdinText: buildRemoteInstallScript(version),
      env: { ...process.env, ...askpassSession.env() },
      timeoutMs: INSTALL_TIMEOUT_MS,
      signal: options.signal,
      spawnImpl: options.spawnImpl,
    });

    if (result.stdout.includes(SSH_NPM_MISSING_MARKER)) {
      return {
        ok: false,
        message: "Node.js and npm are required on the remote host to install @codexhost/cli",
      };
    }
    if (result.spawnError || result.code !== 0) {
      const failure = classifySshExecFailure(result, {
        wasCanceled: askpassSession.wasCanceled(),
        interactive: true,
      });
      return { ok: false, message: failure.error };
    }
    if (!result.stdout.includes(SSH_INSTALL_VERSION_MARKER)) {
      return { ok: false, message: SCRIPT_NOT_RUN_MESSAGE };
    }

    const installedVersion = parseMarkerValue(result.stdout, SSH_INSTALL_VERSION_MARKER);

    return {
      ok: true,
      ...(installedVersion !== undefined ? { version: installedVersion } : {}),
      message: installedVersion
        ? `Installed @codexhost/cli (${installedVersion})`
        : "Installed @codexhost/cli",
    };
  } finally {
    askpassSession.close();
  }
}

export interface SshUpgradeResult {
  ok: boolean;
  version?: string;
  restarted?: boolean;
  errorCode?: string;
  message: string;
}

/**
 * Upgrade `@codexhost/cli` globally on an existing SSH-managed remote host and restart
 * its background Web + Host services cleanly via `codexhost web --background`.
 */
export async function upgradeRemoteCodexhost(
  config: c.RemotePeerSshConfig,
  options: SshRuntimeOverrides & {
    askpass?: SshAskpassBroker | undefined;
    peerId?: string | undefined;
    password?: string | undefined;
    sessionId?: string | undefined;
    version?: string | undefined;
    signal?: AbortSignal | undefined;
  } = {},
): Promise<SshUpgradeResult> {
  const safe = validateSshConfig(config);
  const rawVersion = options.version?.trim();
  const version =
    rawVersion === undefined || rawVersion === "" || rawVersion === "latest"
      ? "latest"
      : rawVersion;
  if (version !== "latest" && !STRICT_UPGRADE_VERSION_PATTERN.test(version)) {
    throw new RpcError("remote/ssh-invalid-config", "Invalid upgrade version specifier");
  }

  const interactive = !options.directIdentity && options.askpass !== undefined;
  let askpassSession: SshAskpassSession | undefined;
  if (interactive && options.askpass) {
    askpassSession = await options.askpass.openSession({
      host: safe.host,
      sessionId: options.sessionId,
      peerId: options.peerId,
      initialPassword: options.password,
      signal: options.signal,
    });
  }

  try {
    const args = [
      ...buildSshBaseArgs(safe, {
        interactive,
        homeDir: options.homeDir,
        directIdentity: options.directIdentity,
        extraArgs: ["-T", ...(await directHostArgs(safe, options))],
      }),
      "--",
      sshDestination(safe),
      REMOTE_SCRIPT_COMMAND,
    ];

    const result = await execChild(options.sshBinary ?? "ssh", args, {
      stdinText: buildRemoteUpgradeScript(version, safe.remoteDataDir),
      env: { ...process.env, ...(askpassSession ? askpassSession.env() : {}) },
      timeoutMs: INSTALL_TIMEOUT_MS,
      signal: options.signal,
      spawnImpl: options.spawnImpl,
    });

    if (result.stdout.includes(SSH_NPM_MISSING_MARKER)) {
      return {
        ok: false,
        errorCode: "remote/ssh-npm-missing",
        message: "Node.js and npm are required on the remote host to upgrade @codexhost/cli",
      };
    }
    if (result.spawnError || result.code !== 0) {
      const combined = `${result.stdout}\n${result.stderr}`;
      if (/EACCES|EPERM|permission denied.*npm/iu.test(combined)) {
        return {
          ok: false,
          errorCode: "remote/ssh-permission-denied",
          message:
            "Permission denied upgrading @codexhost/cli globally on the remote host; run `codexhost update` or `npm install -g @codexhost/cli@latest` manually on that machine.",
        };
      }
      const failure = classifySshExecFailure(result, {
        wasCanceled: askpassSession?.wasCanceled() ?? false,
        interactive,
      });
      return { ok: false, errorCode: failure.errorCode, message: failure.error };
    }
    if (!result.stdout.includes(SSH_INSTALL_VERSION_MARKER)) {
      return { ok: false, errorCode: "remote/ssh-failed", message: SCRIPT_NOT_RUN_MESSAGE };
    }

    const installedVersion = parseMarkerValue(result.stdout, SSH_INSTALL_VERSION_MARKER);
    const restarted = result.stdout.includes(SSH_UPGRADE_RESTARTED_MARKER);

    return {
      ok: true,
      ...(installedVersion !== undefined ? { version: installedVersion } : {}),
      restarted,
      message: installedVersion
        ? `Upgraded @codexhost/cli (${installedVersion})`
        : "Upgraded @codexhost/cli",
    };
  } finally {
    askpassSession?.close();
  }
}

/** `StdinNull yes` in the user's SSH config leaves `sh -s` without a script, and it exits with 0. */
const SCRIPT_NOT_RUN_MESSAGE =
  "The remote host did not run the setup script; check that the SSH config does not set StdinNull";

/** Allocate an ephemeral free TCP port on `127.0.0.1`. */
export async function allocateFreeLoopbackPort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as AddressInfo | null;
      const port = addr?.port;
      srv.close((closeErr) => {
        if (closeErr) rejectPort(closeErr);
        else if (typeof port !== "number")
          rejectPort(new Error("Failed to allocate loopback port"));
        else resolvePort(port);
      });
    });
  });
}

async function probeTcpLoopback(port: number, timeoutMs: number): Promise<boolean> {
  return await new Promise<boolean>((resolveOk) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolveOk(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

export interface SshTunnelOptions extends SshRuntimeOverrides {
  peerId: string;
  config: c.RemotePeerSshConfig;
  askpass: SshAskpassBroker;
  onHandshake?: ((handshake: SshHandshakePayload) => void) | undefined;
  onDisconnect?: ((reason?: string) => void) | undefined;
  handshakeImpl?: typeof runSshHandshake | undefined;
  allocatePortImpl?: (() => Promise<number>) | undefined;
  waitForReadyImpl?: ((port: number, signal: AbortSignal) => Promise<boolean>) | undefined;
}

/**
 * Supervises a single `ssh -N -T -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort>` child process.
 *
 * Background reconnects always run in non-interactive `BatchMode=yes` so the server never spams
 * password prompts; interactive authentication is triggered only by explicit user actions.
 */
export class SshTunnel {
  private child: ChildProcess | undefined;
  private active: { port: number; controller: AbortController } | undefined;
  private activeAskpass: SshAskpassSession | undefined;
  private connectInFlight: Promise<number> | undefined;
  private closed = false;
  private readonly life = new AbortController();
  private config: c.RemotePeerSshConfig;

  constructor(private readonly options: SshTunnelOptions) {
    this.config = validateSshConfig(options.config);
  }

  updateConfig(config: c.RemotePeerSshConfig): void {
    this.config = validateSshConfig(config);
  }

  /** Returns the currently live local loopback tunnel port, or `undefined` when disconnected. */
  livePort(): number | undefined {
    if (
      this.closed ||
      !this.child ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null
    ) {
      return undefined;
    }
    return this.active?.port;
  }

  /** A new forwarding process can reuse the same port after reconnecting. */
  liveSignal(): AbortSignal | undefined {
    return this.livePort() === undefined ? undefined : this.active?.controller.signal;
  }

  private stopCurrentChild(): void {
    const active = this.active;
    this.active = undefined;
    active?.controller.abort();
    const askpass = this.activeAskpass;
    this.activeAskpass = undefined;
    askpass?.close();
    const child = this.child;
    this.child = undefined;
    if (child) {
      terminateChild(child);
    }
  }

  /** Open the local forwarding tunnel to `remotePort`, retrying fresh local ports on collision. */
  async open(options: {
    remotePort: number;
    interactive: boolean;
    password?: string | undefined;
    sessionId?: string | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<number> {
    if (this.closed) {
      throw new RpcError("remote/offline", "SSH tunnel is closed");
    }
    this.stopCurrentChild();

    const combinedSignal = options.signal
      ? AbortSignal.any([options.signal, this.life.signal])
      : this.life.signal;
    const allocatePort = this.options.allocatePortImpl ?? allocateFreeLoopbackPort;
    const spawnFn = this.options.spawnImpl ?? spawn;
    const pinnedArgs = await directHostArgs(this.config, this.options);

    let lastError: RpcError | undefined;
    for (let attempt = 0; attempt < TUNNEL_PORT_RETRY_LIMIT; attempt += 1) {
      if (combinedSignal.aborted || this.closed) {
        throw new RpcError("remote/offline", "SSH tunnel connection aborted");
      }

      const localPort = await allocatePort();
      let askpassSession: SshAskpassSession | undefined;
      if (options.interactive) {
        askpassSession = await this.options.askpass.openSession({
          host: this.config.host,
          sessionId: options.sessionId,
          peerId: this.options.peerId,
          initialPassword: options.password,
          signal: combinedSignal,
        });
        this.activeAskpass = askpassSession;
      }

      const args = [
        ...buildSshBaseArgs(this.config, {
          interactive: options.interactive,
          homeDir: this.options.homeDir,
          directIdentity: this.options.directIdentity,
          clearAllForwardings: false,
          extraArgs: [
            ...pinnedArgs,
            "-v",
            "-N",
            "-T",
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            "-L",
            `127.0.0.1:${String(localPort)}:127.0.0.1:${String(options.remotePort)}`,
          ],
        }),
        "--",
        sshDestination(this.config),
      ];

      let stderr = "";
      let stderrTail = "";
      let bindConfirmed = false;
      let spawnError: Error | undefined;
      let exited = false;
      let exitCode: number | null = null;

      const child = spawnFn(this.options.sshBinary ?? "ssh", args, {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
        env: {
          ...process.env,
          ...(askpassSession ? askpassSession.env() : {}),
        },
      });
      this.child = child;

      child.stderr?.on("data", (chunk: Buffer | string) => {
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        stderr = appendBounded(stderr, text);
        if (!bindConfirmed) {
          const combined = stderrTail + text;
          const lines = combined.split(/\r?\n/u);
          stderrTail = lines.pop() ?? "";
          for (const line of lines) {
            if (isLocalForwardListeningLine(line, localPort)) {
              bindConfirmed = true;
              stderrTail = "";
              break;
            }
          }
          if (!bindConfirmed && isLocalForwardListeningLine(stderrTail, localPort)) {
            bindConfirmed = true;
            stderrTail = "";
          }
          if (stderrTail.length > 1024) {
            stderrTail = stderrTail.slice(-512);
          }
        }
      });
      child.once("error", (err) => {
        spawnError = err;
        exited = true;
      });
      child.once("close", (code) => {
        exitCode = code;
        exited = true;
        if (this.child === child) {
          const active = this.active;
          this.child = undefined;
          this.active = undefined;
          active?.controller.abort();
          askpassSession?.close();
          if (this.activeAskpass === askpassSession) this.activeAskpass = undefined;
          if (active && !this.closed) {
            this.options.onDisconnect?.(firstSanitizedLine(stderr, "SSH tunnel disconnected"));
          }
        }
      });

      const readyDeadline =
        Date.now() +
        (options.interactive ? INTERACTIVE_TUNNEL_READY_TIMEOUT_MS : TUNNEL_READY_TIMEOUT_MS);
      let ready = false;

      if (this.options.waitForReadyImpl) {
        ready = await this.options.waitForReadyImpl(localPort, combinedSignal).catch(() => false);
      } else {
        while (!exited && !combinedSignal.aborted && !this.closed && Date.now() < readyDeadline) {
          // Wait until our own ssh child confirms it bound 127.0.0.1:<localPort> before probing,
          // preventing a port-stealing local process from receiving the remote Bearer token.
          if (bindConfirmed && (await probeTcpLoopback(localPort, 250))) {
            ready = true;
            break;
          }
          await sleep(100, undefined, { signal: combinedSignal }).catch(() => undefined);
        }
      }

      if (ready && !exited && !this.closed && this.child === child) {
        // Tunnel is up; close askpass session so no one-time token or password lingers.
        askpassSession?.close();
        if (this.activeAskpass === askpassSession) this.activeAskpass = undefined;
        this.active = { port: localPort, controller: new AbortController() };
        return localPort;
      }

      const wasCanceled = askpassSession?.wasCanceled() ?? false;
      this.stopCurrentChild();

      const isPortCollision =
        /address already in use|cannot listen to port|could not request local forwarding/iu.test(
          stderr,
        );
      if (isPortCollision && attempt + 1 < TUNNEL_PORT_RETRY_LIMIT) {
        continue;
      }

      const failure = classifySshExecFailure(
        {
          stdout: "",
          stderr,
          code: exitCode,
          signal: null,
          timedOut: !exited && !combinedSignal.aborted,
          spawnError,
        },
        { wasCanceled, interactive: options.interactive },
      );
      lastError = new RpcError(failure.errorCode, failure.error);
      break;
    }

    throw lastError ?? new RpcError("remote/ssh-failed", "Failed to establish SSH tunnel");
  }

  /**
   * Ensure the tunnel is live. Re-runs remote handshake first so updated remote ports or rotated
   * access tokens are picked up automatically on reconnect.
   */
  async ensureConnected(
    signal?: AbortSignal,
    options: {
      interactive?: boolean | undefined;
      password?: string | undefined;
      sessionId?: string | undefined;
    } = {},
  ): Promise<number> {
    const existing = this.livePort();
    if (existing !== undefined) return existing;
    if (this.connectInFlight) return await this.connectInFlight;

    const run = (async () => {
      const interactive = options.interactive === true;
      const handshakeFn = this.options.handshakeImpl ?? runSshHandshake;
      const combinedSignal = signal
        ? AbortSignal.any([signal, this.life.signal])
        : this.life.signal;
      let passwordBuf: Buffer | undefined =
        options.password !== undefined && options.password.length > 0
          ? Buffer.from(options.password, "utf8")
          : undefined;
      try {
        const handshakeResult = await handshakeFn(this.config, {
          askpass: this.options.askpass,
          interactive,
          password: passwordBuf?.toString("utf8"),
          onPasswordResolved: (resolved) => {
            passwordBuf?.fill(0);
            passwordBuf = resolved;
          },
          sessionId: options.sessionId,
          peerId: this.options.peerId,
          signal: combinedSignal,
          sshBinary: this.options.sshBinary,
          sshKeygenBinary: this.options.sshKeygenBinary,
          spawnImpl: this.options.spawnImpl,
          homeDir: this.options.homeDir,
          directIdentity: this.options.directIdentity,
          resolveDirectHost: this.options.resolveDirectHost,
        });
        if (!handshakeResult.ok) {
          throw new RpcError(handshakeResult.errorCode, handshakeResult.error);
        }
        this.options.onHandshake?.(handshakeResult.handshake);
        return await this.open({
          remotePort: handshakeResult.handshake.port,
          interactive,
          password: passwordBuf?.toString("utf8"),
          sessionId: options.sessionId,
          signal: combinedSignal,
        });
      } finally {
        passwordBuf?.fill(0);
        passwordBuf = undefined;
      }
    })();

    this.connectInFlight = run;
    try {
      return await run;
    } finally {
      if (this.connectInFlight === run) {
        this.connectInFlight = undefined;
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.life.abort();
    this.stopCurrentChild();
  }
}
