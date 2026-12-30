/**
 * Controlled-side Computer Use driver: one `cua-driver mcp` child spoken to over stdio, started on
 * the first call and ended when idle. CodexHost forwards the driver's own tools; it only narrows
 * them to an allowlist, which the driver also enforces through its policy file.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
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
  "run_steps",
  "start_session",
  "end_session",
  "get_session",
  "list_sessions",
  "check_permissions",
  "health_report",
  "get_guide",
];

const IDLE_MS = 5 * 60_000;
const CONNECT_MS = 15_000;
const CALL_MS = 60_000;
const PROBE_MS = 5_000;
const MAX_QUEUED_CALLS = 4;

export class PeerComputerError extends Error {
  constructor(
    readonly code: c.PeerComputerErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Default install locations of the official Cua Driver installer, in lookup order. */
export function defaultDriverCandidates(platform = process.platform): string[] {
  if (platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    return localAppData
      ? [join(localAppData, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe")]
      : [];
  }
  return [
    join(homedir(), ".local", "bin", "cua-driver"),
    "/opt/homebrew/bin/cua-driver",
    "/usr/local/bin/cua-driver",
  ];
}

export function resolveDriverPath(configured: string | undefined): string | undefined {
  if (configured !== undefined) return existsSync(configured) ? configured : undefined;
  return defaultDriverCandidates().find((candidate) => existsSync(candidate));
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
}

export interface PeerComputerDriverOptions {
  /** Directory owned by codexhost for the driver's isolated home and policy file. */
  stateDirectory: string;
}

export class PeerComputerDriver {
  #running: Promise<Running> | undefined;
  #idleTimer: NodeJS.Timeout | undefined;
  #queue: Promise<unknown> = Promise.resolve();
  #queued = 0;
  #version: { path: string; version: string | null } | undefined;

  constructor(private readonly options: PeerComputerDriverOptions) {}

  async version(driverPath: string | undefined): Promise<string | null> {
    const executable = resolveDriverPath(driverPath);
    if (!executable) return null;
    if (this.#version?.path === executable) return this.#version.version;
    const output = await runProbe(executable, ["--version"]);
    const version = output?.match(/\b(\d+\.\d+\.\d+)\b/u)?.[1] ?? null;
    this.#version = { path: executable, version };
    return version;
  }

  async listTools(driverPath: string | undefined): Promise<c.PeerComputerTool[]> {
    return this.#serialize(async () => [...(await this.#ensure(driverPath)).tools.values()]);
  }

  async callTool(
    driverPath: string | undefined,
    name: string,
    args: Record<string, unknown>,
  ): Promise<c.PeerComputerCallResult> {
    return this.#serialize(async () => {
      const running = await this.#ensure(driverPath);
      if (!running.tools.has(name)) {
        throw new PeerComputerError(
          "toolNotFound",
          `Tool '${name}' is not available on this computer`,
        );
      }
      try {
        let result = await running.client.callTool({ name, arguments: args }, undefined, {
          timeout: CALL_MS,
        });
        // A freshly started macOS daemon answers permissions_pending for about a second.
        for (
          let retry = 0;
          retry < PERMISSIONS_PENDING_RETRIES && isPermissionsPending(result);
          retry += 1
        ) {
          await delay(PERMISSIONS_PENDING_DELAY_MS);
          result = await running.client.callTool({ name, arguments: args }, undefined, {
            timeout: CALL_MS,
          });
        }
        return {
          content: Array.isArray(result.content) ? (result.content as c.JsonObject[]) : [],
          ...(result.isError === true ? { isError: true } : {}),
          ...(result.structuredContent && typeof result.structuredContent === "object"
            ? { structuredContent: result.structuredContent as c.JsonObject }
            : {}),
        };
      } catch (error) {
        await this.close();
        if (isTimeout(error))
          throw new PeerComputerError("timeout", "The driver did not answer in time");
        throw new PeerComputerError("driverFailed", "The driver failed while running the tool");
      }
    });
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

  get active(): boolean {
    return this.#running !== undefined;
  }

  #serialize<T>(work: () => Promise<T>): Promise<T> {
    if (this.#queued >= MAX_QUEUED_CALLS) {
      return Promise.reject(new PeerComputerError("busy", "Another computer use call is running"));
    }
    this.#queued += 1;
    const next = this.#queue.then(work, work).finally(() => {
      this.#queued -= 1;
      this.#touch();
    });
    this.#queue = next.catch(() => undefined);
    return next;
  }

  #touch(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    if (!this.#running) return;
    this.#idleTimer = setTimeout(() => void this.close(), IDLE_MS);
    this.#idleTimer.unref();
  }

  #ensure(driverPath: string | undefined): Promise<Running> {
    this.#running ??= this.#start(driverPath).catch((error: unknown) => {
      this.#running = undefined;
      throw error;
    });
    return this.#running;
  }

  async #start(driverPath: string | undefined): Promise<Running> {
    const executable = resolveDriverPath(driverPath);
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
    const home = join(this.options.stateDirectory, "driver-home");
    const policyFile = join(this.options.stateDirectory, "policy.yaml");
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeFile(policyFile, policyYaml(), { mode: 0o600 });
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
      await client.connect(transport, { timeout: CONNECT_MS });
      const tools = new Map<string, c.PeerComputerTool>();
      let cursor: string | undefined;
      for (let page = 0; page < 20; page += 1) {
        const listed = await client.listTools(cursor ? { cursor } : undefined, {
          timeout: CONNECT_MS,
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
      return { client, transport, tools };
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
  return (
    result.isError === true && JSON.stringify(result.content ?? []).includes("permissions_pending")
  );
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
