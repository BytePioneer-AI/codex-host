/**
 * Managed SSH Peer transport: remote handshake, optional dedicated ed25519 key installation,
 * one-click remote `@codexhost/cli` installation, and supervised `-L` local port forwarding.
 */
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createConnection, createServer, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import * as c from "@codexhost/shared-contracts";
import type { SshAskpassBroker, SshAskpassSession } from "./peer-ssh-askpass.ts";
import { expandSshHomePath } from "./peer-ssh-config.ts";
import { RpcError } from "./transport.ts";

export const SSH_HANDSHAKE_MARKER = "__CODEXHOST_SSH_HANDSHAKE__=";
const SSH_MISSING_MARKER = "__CODEXHOST_SSH_MISSING__";
const SSH_NPM_MISSING_MARKER = "__CODEXHOST_SSH_NPM_MISSING__";
const SSH_INSTALL_VERSION_MARKER = "__CODEXHOST_SSH_INSTALLED_VERSION__=";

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
}

export function posixShellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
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

export function buildSshBaseArgs(
  config: c.RemotePeerSshConfig,
  options: {
    interactive: boolean;
    homeDir?: string | undefined;
    clearAllForwardings?: boolean | undefined;
    extraArgs?: readonly string[] | undefined;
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

function buildRemoteHandshakeCommand(remoteDataDir?: string): string {
  const dataFlag = remoteDataDir ? ` --data ${posixShellQuote(remoteDataDir)}` : "";
  return [
    'export PATH="$PATH:$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/opt/homebrew/bin"',
    "BIN=$(command -v codexhost 2>/dev/null || true)",
    'if [ -z "$BIN" ]; then for d in "$HOME"/.nvm/versions/node/*/bin "$HOME"/.volta/bin "$HOME"/.fnm/current/bin; do if [ -x "$d/codexhost" ]; then BIN="$d/codexhost"; break; fi; done; fi',
    'if [ -z "$BIN" ]; then if ! command -v npm >/dev/null 2>&1; then for d in "$HOME"/.nvm/versions/node/*/bin "$HOME"/.volta/bin "$HOME"/.fnm/current/bin; do if [ -x "$d/npm" ]; then export PATH="$d:$PATH"; break; fi; done; fi; NPM_PREFIX=$(npm prefix -g 2>/dev/null || true); if [ -n "$NPM_PREFIX" ] && [ -x "$NPM_PREFIX/bin/codexhost" ]; then BIN="$NPM_PREFIX/bin/codexhost"; fi; fi',
    `if [ -z "$BIN" ]; then printf '${SSH_MISSING_MARKER}\\n'; exit 127; fi`,
    `exec "$BIN" web ssh-handshake --json${dataFlag}`,
  ].join("; ");
}

function buildRemoteInstallCommand(version?: string): string {
  const pkgSpec = version ? `@codexhost/cli@${version}` : "@codexhost/cli";
  return [
    'export PATH="$PATH:$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/opt/homebrew/bin"',
    'if ! command -v npm >/dev/null 2>&1; then for d in "$HOME"/.nvm/versions/node/*/bin "$HOME"/.volta/bin "$HOME"/.fnm/current/bin; do if [ -x "$d/npm" ]; then export PATH="$d:$PATH"; break; fi; done; fi',
    `if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then printf '${SSH_NPM_MISSING_MARKER}\\n'; exit 127; fi`,
    `npm install -g ${posixShellQuote(pkgSpec)}`,
    "BIN=$(command -v codexhost 2>/dev/null || true)",
    'if [ -z "$BIN" ]; then NPM_PREFIX=$(npm prefix -g 2>/dev/null || true); if [ -n "$NPM_PREFIX" ] && [ -x "$NPM_PREFIX/bin/codexhost" ]; then BIN="$NPM_PREFIX/bin/codexhost"; fi; fi',
    `if [ -n "$BIN" ]; then VER=$("$BIN" --version 2>/dev/null | head -n 1 || true); printf '${SSH_INSTALL_VERSION_MARKER}%s\\n' "$VER"; fi`,
  ].join(" && ");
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

    const onAbort = () => {
      terminateChild(child);
      finish({ stdout, stderr, code: null, signal: "SIGTERM", timedOut: false });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild(child);
    }, options.timeoutMs);
    timer.unref();

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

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
      finish({ stdout, stderr, code, signal: sig, timedOut });
    });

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
  if (
    /unrecognized subcommand\s+['`"]?ssh-handshake/iu.test(combined) ||
    /unknown (?:command|subcommand).*ssh-handshake/iu.test(combined) ||
    /unexpected argument\s+['`"]?ssh-handshake/iu.test(combined) ||
    (/usage:\s*codexhost\s+web/iu.test(combined) && /ssh-handshake/iu.test(combined))
  ) {
    return {
      codexhostInstalled: true,
      errorCode: "remote/ssh-codexhost-outdated",
      error: "Remote codexhost version does not support SSH handshake; please upgrade",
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
        extraArgs: ["-T"],
      }),
      "--",
      sshDestination(safe),
      buildRemoteHandshakeCommand(safe.remoteDataDir),
    ];

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(askpassSession ? askpassSession.env() : {}),
    };

    const result = await execChild(options.sshBinary ?? "ssh", args, {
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

/** Generate a dedicated `ed25519` key pair under `<keysDir>/<peerId>` and append its public key remotely. */
export async function installSshAuthorizedKey(
  config: c.RemotePeerSshConfig,
  options: SshRuntimeOverrides & {
    peerId: string;
    keysDir: string;
    askpass: SshAskpassBroker;
    password?: string | undefined;
    sessionId?: string | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<{ keyPath: string }> {
  const safe = validateSshConfig(config);
  if (!c.REMOTE_PEER_ID_PATTERN.test(options.peerId)) {
    throw new RpcError("remote/ssh-invalid-config", "Invalid peer identifier");
  }

  mkdirSync(options.keysDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(options.keysDir, 0o700);
  } catch {
    // Ignore on platforms without POSIX permissions.
  }

  const keyPath = join(options.keysDir, options.peerId);
  const pubPath = `${keyPath}.pub`;
  removeSshKeyFiles(keyPath);

  const keygen = await execChild(
    options.sshKeygenBinary ?? "ssh-keygen",
    ["-t", "ed25519", "-N", "", "-C", `codexhost-peer-${options.peerId}`, "-f", keyPath],
    {
      timeoutMs: KEYGEN_TIMEOUT_MS,
      signal: options.signal,
      spawnImpl: options.spawnImpl,
    },
  );
  if (keygen.spawnError || keygen.code !== 0) {
    removeSshKeyFiles(keyPath);
    throw new RpcError(
      "remote/ssh-keygen-failed",
      keygen.spawnError
        ? keygen.spawnError.message
        : firstSanitizedLine(keygen.stderr, "Failed to generate dedicated SSH key"),
    );
  }

  try {
    chmodSync(keyPath, 0o600);
  } catch {
    // Ignore on non-POSIX filesystems.
  }

  let publicKey: string;
  try {
    publicKey = readFileSync(pubPath, "utf8").trim();
    if (!publicKey) throw new Error("Generated SSH public key is empty");
  } catch (error) {
    removeSshKeyFiles(keyPath);
    throw new RpcError(
      "remote/ssh-keygen-failed",
      error instanceof Error ? error.message : "Failed to read generated SSH public key",
    );
  }

  const askpassSession = await options.askpass.openSession({
    host: safe.host,
    sessionId: options.sessionId,
    peerId: options.peerId,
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
      removeSshKeyFiles(keyPath);
      const failure = classifySshExecFailure(result, {
        wasCanceled: askpassSession.wasCanceled(),
        interactive: true,
      });
      throw new RpcError(failure.errorCode, `Failed to install SSH key: ${failure.error}`);
    }
    return { keyPath };
  } finally {
    askpassSession.close();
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
      buildRemoteInstallCommand(version),
    ];

    const result = await execChild(options.sshBinary ?? "ssh", args, {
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

    let installedVersion: string | undefined;
    for (const line of result.stdout.split(/\r?\n/u)) {
      const idx = line.indexOf(SSH_INSTALL_VERSION_MARKER);
      if (idx >= 0) {
        const ver = line.slice(idx + SSH_INSTALL_VERSION_MARKER.length).trim();
        if (ver) installedVersion = ver.slice(0, 128);
      }
    }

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
  private activePort: number | undefined;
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
    return this.activePort;
  }

  private stopCurrentChild(): void {
    this.activePort = undefined;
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
          clearAllForwardings: false,
          extraArgs: [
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
          const wasActive = this.activePort !== undefined;
          this.child = undefined;
          this.activePort = undefined;
          askpassSession?.close();
          if (this.activeAskpass === askpassSession) this.activeAskpass = undefined;
          if (wasActive && !this.closed) {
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
        this.activePort = localPort;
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
