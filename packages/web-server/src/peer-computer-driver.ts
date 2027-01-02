/**
 * Controlled-side Computer Use driver: one `cua-driver mcp` child spoken to over stdio, started on
 * the first call and ended when idle. CodexHost forwards the driver's own tools; it only narrows
 * them to an allowlist, which the driver also enforces through its policy file.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, lstat, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type * as c from "@codexhost/shared-contracts";

/** Observation and input tools a paired computer may use. Everything else stays denied. */
export const PEER_COMPUTER_ALLOWED_TOOLS: readonly string[] = [
  "list_apps",
  "list_windows",
  "launch_app",
  "bring_to_front",
  "get_window_state",
  "get_desktop_state",
  "get_screen_size",
  "get_cursor_position",
  "click",
  "double_click",
  "right_click",
  "drag",
  "scroll",
  "type_text",
  "press_key",
  "hotkey",
  "set_value",
  "invoke_menu",
  "move_cursor",
  "set_window_frame",
  "start_session",
  "end_session",
  "get_session",
  "list_sessions",
  "check_permissions",
  "health_report",
  "get_guide",
  "active_context",
  "hover",
  "parse_visual_regions",
  "clipboard_read",
  "clipboard_write",
];

const COMPATIBILITY_ALIASES: Record<
  string,
  { canonical: string; map: (args: Record<string, unknown>) => Record<string, unknown> }
> = {
  double_click: { canonical: "click", map: (args) => ({ ...args, count: 2 }) },
  right_click: { canonical: "click", map: (args) => ({ ...args, button: "right" }) },
  move_cursor: { canonical: "hover", map: (args) => ({ ...args, delivery_mode: "foreground" }) },
  get_cursor_position: {
    canonical: "get_desktop_state",
    map: (args) => ({ ...args, metadata_only: "pointer" }),
  },
  get_screen_size: {
    canonical: "get_desktop_state",
    map: (args) => ({ ...args, metadata_only: "display" }),
  },
  hotkey: {
    canonical: "press_key",
    map: (args) => {
      if (
        typeof args.key !== "string" ||
        !args.key.trim() ||
        "keys" in args ||
        (args.modifiers !== undefined &&
          (!Array.isArray(args.modifiers) || args.modifiers.some((key) => typeof key !== "string")))
      )
        throw new PeerComputerError(
          "invalidRequest",
          "hotkey expects key: string and modifiers: string[]",
        );
      return { ...args, modifiers: args.modifiers ?? [] };
    },
  },
};

export function compatibilityTool(
  name: string,
  canonicalTools: ReadonlyMap<string, c.PeerComputerTool>,
): c.PeerComputerTool | undefined {
  const alias = COMPATIBILITY_ALIASES[name];
  const canonical = alias && canonicalTools.get(alias.canonical);
  if (!alias || !canonical || canonicalTools.has(name)) return undefined;
  const fields = canonical.inputSchema.properties as
    Record<string, { type?: string; enum?: unknown[] }> | undefined;
  if (!fields) return undefined;
  if (name === "hotkey" && (fields.key?.type !== "string" || fields.modifiers?.type !== "array"))
    return undefined;
  if (name === "double_click" && fields.count?.type !== "integer") return undefined;
  if (name === "right_click" && !fields.button?.enum?.includes("right")) return undefined;
  if (name === "move_cursor" && !fields.delivery_mode?.enum?.includes("foreground"))
    return undefined;
  if (
    alias.canonical === "get_desktop_state" &&
    !fields.metadata_only?.enum?.includes(name === "get_screen_size" ? "display" : "pointer")
  )
    return undefined;
  return {
    name,
    description: `Compatibility alias for ${alias.canonical}.`,
    inputSchema: canonical.inputSchema,
  };
}

export function driverInvocation(
  name: string,
  args: Record<string, unknown>,
  native: ReadonlyMap<string, c.PeerComputerTool>,
) {
  if (native.has(name)) return { name, args };
  const alias = COMPATIBILITY_ALIASES[name];
  if (!alias || !compatibilityTool(name, native))
    throw new PeerComputerError("toolNotFound", "Unavailable driver tool");
  return { name: alias.canonical, args: alias.map(args) };
}
const IDLE_MS = 5 * 60_000;
const CONNECT_MS = 15_000;
const CALL_MS = 60_000;
const PROBE_MS = 5_000;
const MAX_QUEUED_CALLS = 4;
export const BUNDLED_CUA_DRIVER_VERSION = "0.89.0";
const CUA_DRIVER_MACOS_TEAM_ID = "YCK386LBJ7";
const CUA_DRIVER_MACOS_ARCHIVE_SHA256 =
  "1af5851ef16360ff4e64662ea2fb920523655af5b3a0388d0cf2e1be08f4ed22";
const MAC_APP = "/Applications/CuaDriver.app";
const MAC_BINARY = "Contents/MacOS/cua-driver";

export class PeerComputerError extends Error {
  constructor(
    readonly code: c.PeerComputerErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Default install locations of the official Cua Driver installer, in lookup order. */
export function defaultDriverCandidates(
  platform = process.platform,
  packageRoot = process.env.CODEXHOST_NPM_PACKAGE_ROOT,
): string[] {
  if (platform === "win32") {
    const bundled = packageRoot
      ? [join(packageRoot, "resources", "cua-driver", "cua-driver.exe")]
      : [];
    const localAppData = process.env.LOCALAPPDATA;
    return [
      ...bundled,
      ...(localAppData
        ? [join(localAppData, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe")]
        : []),
    ];
  }
  if (platform === "darwin") return [join(MAC_APP, MAC_BINARY)];
  return [
    join(homedir(), ".local", "bin", "cua-driver"),
    "/opt/homebrew/bin/cua-driver",
    "/usr/local/bin/cua-driver",
  ];
}

function runFile(
  command: string,
  args: string[],
  timeout = 30_000,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { encoding: "utf8", timeout, windowsHide: true, signal },
      (error, stdout, stderr) => {
        if (error) reject(new Error(stderr.trim() || error.message));
        else resolve(String(stdout) + "\n" + String(stderr));
      },
    );
  });
}

export async function verifyMacosCuaDriver(app: string, signal?: AbortSignal): Promise<boolean> {
  try {
    if (!(await lstat(app)).isDirectory()) return false;
    const requirement =
      'identifier "com.trycua.driver" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "' +
      CUA_DRIVER_MACOS_TEAM_ID +
      '"';
    await runFile(
      "/usr/bin/codesign",
      ["--verify", "--deep", "--strict", "-R=" + requirement, app],
      30000,
      signal,
    );
    const version = await runFile(
      "/usr/bin/plutil",
      ["-extract", "CFBundleShortVersionString", "raw", join(app, "Contents/Info.plist")],
      30000,
      signal,
    );
    return (
      version.trim() === BUNDLED_CUA_DRIVER_VERSION && (await lstat(join(app, MAC_BINARY))).isFile()
    );
  } catch {
    return false;
  }
}

export async function ensureMacosCuaDriver(
  check: () => Promise<void>,
  directory = "/Applications",
  download = fetch,
  outer?: AbortSignal,
  arch: string = process.arch,
): Promise<string> {
  const signal = AbortSignal.any([AbortSignal.timeout(75_000), ...(outer ? [outer] : [])]);
  const guard = async () => {
    signal.throwIfAborted();
    await check();
    signal.throwIfAborted();
  };
  await guard();
  const target = join(directory, "CuaDriver.app");
  const binary = join(target, MAC_BINARY);
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (existing) {
    if (await verifyMacosCuaDriver(target, signal)) {
      await guard();
      return binary;
    }
    throw new PeerComputerError(
      "driverFailed",
      "Existing CuaDriver.app has an incompatible version or signature. It was preserved.",
    );
  }
  if (arch !== "arm64")
    throw new PeerComputerError("driverMissing", "Automatic installation requires Apple Silicon");
  await guard();
  const staging = await mkdtemp(join(directory, ".codexhost-cua-driver-")).catch(() => {
    throw new PeerComputerError(
      "driverMissing",
      "CodexHost needs write access to /Applications to install CuaDriver.app. Enable control from an administrator account.",
    );
  });
  const archive = join(staging, "cua-driver.tar.gz");
  const extracted = join(staging, "extracted");
  const url =
    "https://github.com/trycua/cua/releases/download/cua-driver-rs-v" +
    BUNDLED_CUA_DRIVER_VERSION +
    "/cua-driver-rs-" +
    BUNDLED_CUA_DRIVER_VERSION +
    "-darwin-arm64.tar.gz";
  try {
    await guard();
    const response = await download(url, { signal });
    if (!response.ok) throw new Error("archive download failed: HTTP " + response.status);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== CUA_DRIVER_MACOS_ARCHIVE_SHA256) {
      throw new Error("official archive SHA-256 mismatch");
    }
    await guard();
    await writeFile(archive, bytes, { mode: 0o600, signal });
    await guard();
    await mkdir(extracted);
    await runFile("/usr/bin/tar", ["-xzf", archive, "-C", extracted], 75_000, signal);
    const app = join(
      extracted,
      "cua-driver-rs-" + BUNDLED_CUA_DRIVER_VERSION + "-darwin-arm64",
      "CuaDriver.app",
    );
    if (!(await verifyMacosCuaDriver(app, signal)))
      throw new Error("extracted CuaDriver.app signature or version is invalid");
    await guard();
    // Foundation refuses an existing destination, including a concurrent installation.
    const move =
      'ObjC.import("Foundation"); function run(argv) { if (!$.NSFileManager.defaultManager.moveItemAtPathToPathError(argv[0],argv[1],null)) throw Error("Installation destination unavailable"); }';
    await runFile(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", move, app, target],
      30_000,
      signal,
    ).catch(async (error) => {
      if (!(await verifyMacosCuaDriver(target, signal))) throw error;
    });
    await guard();
    return binary;
  } catch (error) {
    if (signal.aborted) throw new PeerComputerError("timeout", "Driver installation interrupted");
    if (error instanceof PeerComputerError) throw error;
    throw new PeerComputerError(
      "driverMissing",
      "Could not safely install official CuaDriver.app in /Applications: " + String(error),
    );
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function resolveDriverPath(
  configured: string | undefined,
  platform = process.platform,
  packageRoot = process.env.CODEXHOST_NPM_PACKAGE_ROOT,
): string | undefined {
  if (configured !== undefined) return existsSync(configured) ? configured : undefined;
  const candidates = defaultDriverCandidates(platform, packageRoot);
  return candidates.find((candidate) => existsSync(candidate));
}

function runProbe(executable: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      executable,
      [...args],
      { windowsHide: true, timeout: PROBE_MS, encoding: "utf8", env: { DO_NOT_TRACK: "1" } },
      (error, stdout, stderr) => resolve(error ? undefined : `${stdout}\n${stderr}`),
    );
  });
}

function policyYaml(): string {
  return [
    "allow:",
    "  tools:",
    ...PEER_COMPUTER_ALLOWED_TOOLS.map((tool) => `    - ${tool}`),
    "",
  ].join("\n");
}

function isTimeout(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === -32001 || /timed out/iu.test(String((error as Error | null)?.message ?? ""));
}

interface Running {
  client: Client;
  transport: StdioClientTransport;
  tools: Map<string, c.PeerComputerTool>;
  native: Map<string, c.PeerComputerTool>;
}

export interface PeerComputerDriverOptions {
  /** Directory owned by codexhost for the driver's isolated home and policy file. */
  stateDirectory: string;
  /** Package root used to locate a platform-bundled driver. */
  packageRoot?: string;
  idleMs?: number;
}

export class PeerComputerDriver {
  #driverPath: string | undefined;
  #running: Promise<Running> | undefined;
  #idleTimer: NodeJS.Timeout | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #queued = 0;
  #owner: string | undefined;

  #needsObservation = false;

  constructor(private readonly options: PeerComputerDriverOptions) {}

  async version(driverPath: string | undefined): Promise<string | null> {
    const executable = resolveDriverPath(driverPath, process.platform, this.options.packageRoot);
    if (!executable) return null;

    if (
      process.platform === "darwin" &&
      driverPath === undefined &&
      !(await verifyMacosCuaDriver(MAC_APP))
    )
      return null;
    const output = await runProbe(executable, ["--version"]);
    const version = output?.match(/\b(\d+\.\d+\.\d+)\b/u)?.[1] ?? null;

    return version;
  }

  async listTools(
    driverPath: string | undefined,
    check: () => Promise<void>,
    signal?: AbortSignal,
    owner = "local",
  ): Promise<c.PeerComputerTool[]> {
    return this.#serialize(
      async () => [...(await this.#ensure(driverPath, check, signal, owner)).tools.values()],
      signal,
    );
  }

  async callTool(
    driverPath: string | undefined,
    name: string,
    args: Record<string, unknown>,
    check: () => Promise<void>,
    signal?: AbortSignal,
    owner = "local",
  ): Promise<c.PeerComputerCallResult> {
    return this.#serialize(async () => {
      const running = await this.#ensure(driverPath, check, signal, owner);
      const invocation = driverInvocation(name, args, running.native);
      const observes = [
        "get_window_state",
        "get_desktop_state",
        "active_context",
        "list_windows",
      ].includes(name);
      if (this.#needsObservation && !observes)
        throw new PeerComputerError(
          "observationRequired",
          "Observe the desktop or window after switching computers",
        );
      try {
        const invoke = async () => {
          await check();
          return running.client.callTool(
            { name: invocation.name, arguments: invocation.args },
            undefined,
            {
              timeout: CALL_MS,
              ...(signal ? { signal } : {}),
            },
          );
        };
        let result = await invoke();
        // A freshly started macOS daemon answers permissions_pending for about a second.
        for (
          let retry = 0;
          retry < PERMISSIONS_PENDING_RETRIES && isPermissionsPending(result);
          retry += 1
        ) {
          await delay(PERMISSIONS_PENDING_DELAY_MS);
          result = await invoke();
        }
        if (observes && !result.isError && !isPermissionsPending(result))
          this.#needsObservation = false;
        return {
          content: Array.isArray(result.content) ? (result.content as c.JsonObject[]) : [],
          ...(result.isError === true ? { isError: true } : {}),
          ...(result.structuredContent && typeof result.structuredContent === "object"
            ? { structuredContent: result.structuredContent as c.JsonObject }
            : {}),
        };
      } catch (error) {
        if (error instanceof PeerComputerError) throw error;
        await this.close();
        if (signal?.aborted) throw new PeerComputerError("timeout", "Computer request cancelled");
        if (isTimeout(error))
          throw new PeerComputerError("timeout", "The driver did not answer in time");
        throw new PeerComputerError("driverFailed", "The driver failed while running the tool");
      }
    }, signal);
  }

  async close(): Promise<void> {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = undefined;
    const running = this.#running;
    this.#running = undefined;
    if (!running) return;
    try {
      await (await running).client.close();
    } catch {
      // Startup failed or the child already exited; nothing is left to close.
    }
  }

  get owner() {
    return this.#owner;
  }

  get active(): boolean {
    return this.#running !== undefined;
  }

  #serialize<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.#queued >= MAX_QUEUED_CALLS) {
      return Promise.reject(new PeerComputerError("busy", "Another computer use call is running"));
    }
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#queued += 1;
    const result = Promise.withResolvers<T>();
    const release = () => {
      this.#queued -= 1;
      if (!this.#queued) this.#touch();
    };
    const cancel = () => {
      release();
      result.reject(new PeerComputerError("timeout", "Computer request cancelled"));
    };
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
    this.#queue = this.#queue.then(async () => {
      signal?.removeEventListener("abort", cancel);
      if (signal?.aborted) return;
      try {
        result.resolve(await work());
      } catch (error) {
        result.reject(error);
      } finally {
        release();
      }
    });
    return result.promise;
  }

  #touch(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    if (!this.#running) return;
    this.#idleTimer = setTimeout(() => void this.close(), this.options.idleMs ?? IDLE_MS);
    this.#idleTimer.unref();
  }

  async #ensure(
    driverPath: string | undefined,
    check: () => Promise<void>,
    signal: AbortSignal | undefined,
    owner: string,
  ): Promise<Running> {
    await check();
    if (this.#owner !== undefined && this.#owner !== owner) {
      await this.close();
      this.#needsObservation = true;
    }
    this.#owner = owner;
    if (this.#running && this.#driverPath !== driverPath) await this.close();
    await check();
    this.#driverPath = driverPath;
    this.#running ??= this.#start(driverPath, check, signal, owner).catch((error: unknown) => {
      this.#running = undefined;
      throw error;
    });
    return this.#running;
  }

  async #start(
    driverPath: string | undefined,
    check: () => Promise<void>,
    signal: AbortSignal | undefined,
    owner: string,
  ): Promise<Running> {
    const executable =
      process.platform === "darwin" && driverPath === undefined
        ? await ensureMacosCuaDriver(check, undefined, fetch, signal)
        : resolveDriverPath(driverPath, process.platform, this.options.packageRoot);
    if (!executable) {
      throw new PeerComputerError("driverMissing", "Cua Driver is not installed on this computer");
    }
    const help = await runProbe(executable, ["mcp", "--help"]);
    if (!help || !/--legacy-mcp\b/u.test(help)) {
      throw new PeerComputerError(
        "driverFailed",
        "The installed Cua Driver does not offer the per-tool MCP surface",
      );
    }
    const launch = driverLaunch(process.platform, help);
    const home = join(
      this.options.stateDirectory,
      "driver-home",
      createHash("sha256").update(owner).digest("hex"),
    );
    const policyFile = join(this.options.stateDirectory, "policy.yaml");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeFile(policyFile, policyYaml(), { mode: 0o600 });
    await check();
    const transport = new StdioClientTransport({
      command: executable,
      args: launch.args,
      env: {
        CUA_DRIVER_RS_HOME: home,
        CUA_DRIVER_POLICY_FILE: policyFile,
        ...(launch.embedded ? { CUA_DRIVER_EMBEDDED: "1" } : {}),
        CUA_DRIVER_DISABLE_UNRESTRICTED: "1",
        CUA_DRIVER_RS_UPDATE_CHECK: "false",
        DO_NOT_TRACK: "1",
        ...pickDesktopEnv(process.env),
      },
      stderr: "ignore",
    });
    const client = new Client({ name: "codexhost-peer-computer", version: "1" });
    try {
      await client.connect(transport, { timeout: CONNECT_MS, ...(signal ? { signal } : {}) });
      const tools = new Map<string, c.PeerComputerTool>();
      let cursor: string | undefined;
      for (let page = 0; page < 20; page += 1) {
        const listed = await client.listTools(cursor ? { cursor } : undefined, {
          timeout: CONNECT_MS,
          ...(signal ? { signal } : {}),
        });
        for (const tool of listed.tools) {
          if (!PEER_COMPUTER_ALLOWED_TOOLS.includes(tool.name)) continue;
          tools.set(tool.name, {
            name: tool.name,
            ...(tool.description ? { description: tool.description } : {}),
            inputSchema: tool.inputSchema as c.JsonObject,
          });
        }
        cursor = listed.nextCursor;
        if (!cursor) break;
      }
      const native = new Map(tools);
      for (const alias of Object.keys(COMPATIBILITY_ALIASES)) {
        const tool = compatibilityTool(alias, native);
        if (tool) tools.set(alias, tool);
      }
      return { client, transport, tools, native };
    } catch (error) {
      await client.close().catch(() => undefined);
      if (error instanceof PeerComputerError) throw error;
      throw new PeerComputerError("driverFailed", "Cua Driver failed to start");
    }
  }
}

const PERMISSIONS_PENDING_RETRIES = 3;
const PERMISSIONS_PENDING_DELAY_MS = 500;

/**
 * How to start the driver's MCP server.
 *
 * On macOS the driver ships as the signed CuaDriver.app. Without `--direct` the MCP process
 * relays to that app's daemon, so Accessibility, Screen Recording and the macOS 15 direct
 * capture consent all belong to CuaDriver.app and survive changes to how CodexHost is
 * launched. With `--direct`, TCC follows the launching process while the capture consent
 * check still looks up CuaDriver.app, so screenshots stay blocked. An already running
 * daemon keeps its own policy file; the CodexHost tool allowlist still applies.
 * Elsewhere the MCP process owns the runtime with `--direct` and runs embedded.
 */
export function driverLaunch(
  platform: NodeJS.Platform,
  help: string,
): { args: string[]; embedded: boolean } {
  const direct = platform !== "darwin" && /--direct\b/u.test(help);
  return { args: ["mcp", "--legacy-mcp", ...(direct ? ["--direct"] : [])], embedded: direct };
}

/** Whether a tool result reports that the driver is still checking its permissions. */
export function isPermissionsPending(result: Record<string, unknown>): boolean {
  if (result.isError !== true) return false;
  const pending = (value: unknown) => {
    const data = value as { code?: unknown; error?: { code?: unknown } } | null;
    return data?.code === "permissions_pending" || data?.error?.code === "permissions_pending";
  };
  if (result.structuredContent != null) return pending(result.structuredContent);
  if (!Array.isArray(result.content) || result.content.length !== 1) return false;
  const item = result.content[0];
  if (item?.type !== "text" || typeof item.text !== "string") return false;
  if (item.text.trim() === "permissions_pending") return true;
  try {
    return pending(JSON.parse(item.text));
  } catch {
    return false;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Variables a desktop session needs to reach its display and input, beside the SDK defaults. */
function pickDesktopEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const names = [
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
    "XDG_SESSION_TYPE",
    "DBUS_SESSION_BUS_ADDRESS",
    "TMPDIR",
  ];
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = env[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}
