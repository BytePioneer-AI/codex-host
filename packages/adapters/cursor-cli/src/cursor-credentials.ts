import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const SECRET_SERVICE = "cursor-credentials";
const SECRET_ACCOUNT = "cursor-user";
const KEYCHAIN_SERVICE = "cursor-access-token";
const DPAPI_BLOB = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_OUTPUT_BYTES = 64 * 1024;
const COMMAND_TIMEOUT_MS = 5_000;

const DPAPI_COMMAND = [
  "$ErrorActionPreference='Stop'",
  "$ProgressPreference='SilentlyContinue'",
  "Add-Type -AssemblyName System.Security",
  "$r=[Console]::In.ReadToEnd()|ConvertFrom-Json",
  "$s=[Security.Cryptography.DataProtectionScope]::CurrentUser",
  "$d=[Convert]::FromBase64String($r.data)",
  "try{$u=[Security.Cryptography.ProtectedData]::Unprotect($d,$null,$s)}catch{[Console]::Error.Write($_.Exception.GetBaseException().GetType().FullName);exit 3}",
  "[Console]::Out.Write('F'+[Convert]::ToBase64String($u))",
].join(";");

const VAULT_COMMAND = [
  "$ErrorActionPreference='Stop'",
  "$ProgressPreference='SilentlyContinue'",
  "$null=[Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]",
  "$r=[Console]::In.ReadToEnd()|ConvertFrom-Json",
  "$v=New-Object Windows.Security.Credentials.PasswordVault",
  "function IsNotFound($e){$x=$e.Exception;while($x){if($x.HResult -eq -2147023728){return $true};$x=$x.InnerException};return $false}",
  "try{$c=$v.Retrieve($r.resource,$r.user);$c.RetrievePassword();[Console]::Out.Write('F'+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($c.Password)))}catch{if(IsNotFound $_){[Console]::Out.Write('N')}else{throw}}",
].join(";");

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface CursorCredentialReader {
  platform?: NodeJS.Platform;
  run?: (command: string, args: string[], input?: string) => Promise<CommandResult>;
  readText?: (filePath: string) => Promise<string>;
}

type RunCommand = NonNullable<CursorCredentialReader["run"]>;
type ReadText = NonNullable<CursorCredentialReader["readText"]>;

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

function credentialStore(environment: NodeJS.ProcessEnv): "default" | "file" | "memory" {
  const value = environment.AGENT_CLI_CREDENTIAL_STORE;
  return value === "file" || value === "memory" ? value : "default";
}

function authFilePath(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const home = environment.HOME ?? environment.USERPROFILE ?? homedir();
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  if (platform === "darwin") return join(home, ".cursor", "auth.json");
  if (platform === "win32") {
    return join(environment.APPDATA ?? join(home, "AppData", "Roaming"), "Cursor", "auth.json");
  }
  return join(environment.XDG_CONFIG_HOME ?? join(home, ".config"), "cursor", "auth.json");
}

function powershell(environment: NodeJS.ProcessEnv): string {
  const root = environment.SystemRoot ?? environment.SYSTEMROOT ?? "C:\\Windows";
  return path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function secretToolCommand(): string {
  for (const candidate of ["/usr/bin/secret-tool", "/usr/local/bin/secret-tool"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "secret-tool";
}

function linuxSecretServiceAvailable(environment: NodeJS.ProcessEnv): boolean {
  if (!environment.DISPLAY && !environment.WAYLAND_DISPLAY) return false;
  if (environment.DBUS_SESSION_BUS_ADDRESS?.trim()) return true;
  const runtime = environment.XDG_RUNTIME_DIR;
  if (!runtime) return false;
  try {
    return statSync(path.posix.join(runtime, "bus")).isSocket();
  } catch {
    return false;
  }
}

function decodePrefixedSecret(output: string): string | undefined {
  const trimmed = output.trim();
  if (!trimmed.startsWith("F")) return undefined;
  const payload = trimmed.slice(1);
  if (!DPAPI_BLOB.test(payload)) return undefined;
  return Buffer.from(payload, "base64").toString("utf8");
}

function accessTokenFromSecret(secret: string | undefined): string | undefined {
  if (!secret?.trim()) return undefined;
  try {
    return text(record(JSON.parse(secret)).accessToken);
  } catch {
    return undefined;
  }
}

async function readOptionalText(readText: ReadText, filePath: string): Promise<string | undefined> {
  try {
    return await readText(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function runQuiet(
  run: RunCommand,
  command: string,
  args: string[],
  input?: string,
): Promise<CommandResult | undefined> {
  try {
    return await run(command, args, input);
  } catch {
    return undefined;
  }
}

async function readWindowsDpapi(
  authPath: string,
  environment: NodeJS.ProcessEnv,
  run: RunCommand,
  readText: ReadText,
): Promise<string | undefined> {
  const raw = await readOptionalText(
    readText,
    path.win32.join(path.win32.dirname(authPath), "auth.dpapi"),
  );
  if (!raw) return undefined;
  let parsed: Record<string, unknown>;
  try {
    parsed = record(JSON.parse(raw));
  } catch {
    return undefined;
  }
  if (parsed.version !== 1 || typeof parsed.dpapi !== "string" || !DPAPI_BLOB.test(parsed.dpapi))
    return undefined;
  const result = await runQuiet(
    run,
    powershell(environment),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", DPAPI_COMMAND],
    JSON.stringify({ op: "unprotect", data: parsed.dpapi }),
  );
  if (!result || result.exitCode !== 0) return undefined;
  return decodePrefixedSecret(result.stdout);
}

async function readWindowsCredentialManager(
  environment: NodeJS.ProcessEnv,
  run: RunCommand,
): Promise<string | undefined> {
  const result = await runQuiet(
    run,
    powershell(environment),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", VAULT_COMMAND],
    JSON.stringify({ op: "read", resource: SECRET_SERVICE, user: SECRET_ACCOUNT }),
  );
  if (!result || result.exitCode !== 0 || result.stdout.trim() === "N") return undefined;
  return decodePrefixedSecret(result.stdout);
}

async function readLinuxSecret(
  environment: NodeJS.ProcessEnv,
  run: RunCommand,
): Promise<string | undefined> {
  if (!linuxSecretServiceAvailable(environment)) return undefined;
  const result = await runQuiet(run, secretToolCommand(), [
    "lookup",
    "service",
    SECRET_SERVICE,
    "account",
    SECRET_ACCOUNT,
  ]);
  if (!result || result.exitCode !== 0) return undefined;
  return result.stdout.trim() || undefined;
}

/** Read the OAuth access token from the store the installed Cursor CLI is using. */
export async function readCursorAccessToken(
  environment: NodeJS.ProcessEnv,
  reader: CursorCredentialReader = {},
): Promise<string | undefined> {
  const store = credentialStore(environment);
  if (environment.CURSOR_API_KEY?.trim() || store === "memory") return undefined;
  const platform = reader.platform ?? process.platform;
  const run = reader.run ?? runCommand;
  const readText = reader.readText ?? ((filePath: string) => readFile(filePath, "utf8"));
  if (platform === "darwin" && store !== "file") {
    const result = await runQuiet(run, "/usr/bin/security", [
      "find-generic-password",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      SECRET_ACCOUNT,
      "-w",
    ]);
    if (!result || result.exitCode !== 0) return undefined;
    return text(result.stdout);
  }
  let auth: Record<string, unknown> = {};
  const authPath = authFilePath(environment, platform);
  const raw = await readOptionalText(readText, authPath);
  if (raw !== undefined) {
    try {
      auth = record(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }
  const plaintext = text(auth.accessToken);
  if (plaintext) return plaintext;
  if (store === "file" || auth.storedIn !== "os-secret-store" || auth.signedOut === true)
    return undefined;
  const secret =
    platform === "win32"
      ? environment.CURSOR_CLI_WINDOWS_CREDENTIAL_MANAGER === "1"
        ? await readWindowsCredentialManager(environment, run)
        : await readWindowsDpapi(authPath, environment, run, readText)
      : platform === "linux"
        ? await readLinuxSecret(environment, run)
        : undefined;
  return accessTokenFromSecret(secret);
}

function runCommand(command: string, args: string[], input?: string): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    const finish = (result: CommandResult | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`${command} timed out`));
    }, COMMAND_TIMEOUT_MS);
    const take = (chunks: Buffer[], current: number, chunk: Buffer): number => {
      if (current + chunk.length > MAX_OUTPUT_BYTES) {
        child.kill();
        finish(new Error(`${command} output exceeded ${MAX_OUTPUT_BYTES} bytes`));
        return current;
      }
      chunks.push(chunk);
      return current + chunk.length;
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes = take(stdout, stdoutBytes, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes = take(stderr, stderrBytes, chunk);
    });
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => finish(error));
    child.on("close", (code) => {
      finish({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
    child.stdin.end(input ?? "");
  });
}
