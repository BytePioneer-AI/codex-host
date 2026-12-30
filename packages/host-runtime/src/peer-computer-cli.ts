/**
 * `codexhost computer`: drive the desktop of a paired computer through its Computer Use driver,
 * and the local owner switch that lets paired computers control this one.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";

import {
  PEER_COMPUTER_BRIDGE_ROUTE,
  PEER_COMPUTER_SETTINGS_FILE,
  jsonObjectSchema,
  peerComputerBridgeRequestSchema,
  peerComputerResponseSchema,
  peerComputerSettingsSchema,
  type JsonObject,
  type PeerComputerBridgeRequest,
  type PeerComputerSettings,
} from "@codexhost/shared-contracts";

import { DelegationControlError } from "./delegation-types.js";
import { codexhostDataDirectory } from "./external-clients.js";
import { readPeerDelegationBridges } from "./remote-peer-delegation.js";

export const COMPUTER_CLI_HELP = `usage: codexhost computer <command> [options]

Drive the desktop of a paired computer through its Cua Driver, or decide whether paired
computers may control this one.

Remote commands (run on the controlling computer):
  status --host <remote-peer:id>                  Whether the remote owner allowed control, and its driver version
  tools  --host <remote-peer:id>                  List the driver tools the remote computer allows
  call <tool> --host <remote-peer:id> [--args <json> | --args-file <path|->] [--timeout <seconds>]
                                                  Run one driver tool; images are saved to local files

Local owner commands (run on the computer to be controlled):
  enable [--driver-path <path>]                   Allow paired computers to control this desktop
  disable                                         Stop any running control and refuse new requests
  local-status                                    Show this computer's setting

Find remote host ids with 'codexhost host list'. Tool names and arguments are the driver's own;
read them from 'tools' before calling.
`;

const MAX_ARGS_BYTES = 128 * 1024;

function invalid(message: string): DelegationControlError {
  return new DelegationControlError("INVALID_ARGUMENT", message);
}

function flag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw invalid(`${name} needs a value`);
  return value;
}

function settingsPath(environment: NodeJS.ProcessEnv): string {
  return path.join(codexhostDataDirectory(environment), "web", PEER_COMPUTER_SETTINGS_FILE);
}

async function readSettings(file: string): Promise<PeerComputerSettings | undefined> {
  try {
    const parsed = peerComputerSettingsSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

async function writeSettings(file: string, settings: PeerComputerSettings): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

async function readArgs(args: readonly string[], stdin: Readable | undefined): Promise<JsonObject> {
  const inline = flag(args, "--args");
  const file = flag(args, "--args-file");
  if (inline !== undefined && file !== undefined) throw invalid("Use either --args or --args-file");
  let raw = inline;
  if (file === "-") {
    if (!stdin) throw invalid("--args-file - needs standard input");
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) chunks.push(Buffer.from(chunk as Uint8Array));
    raw = Buffer.concat(chunks).toString("utf8");
  } else if (file !== undefined) {
    raw = await readFile(file, "utf8");
  }
  if (raw === undefined || raw.trim() === "") return {};
  if (Buffer.byteLength(raw) > MAX_ARGS_BYTES) throw invalid("Tool arguments are too large");
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw invalid("Tool arguments must be a JSON object");
  }
  const parsed = jsonObjectSchema.safeParse(json);
  if (!parsed.success) throw invalid("Tool arguments must be a JSON object");
  return parsed.data;
}

/** Sends one request through the local Web server's loopback bridge to the paired computer. */
export async function requestPeerComputer(
  environment: NodeJS.ProcessEnv,
  request: PeerComputerBridgeRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  const [bridge] = await readPeerDelegationBridges(environment);
  if (!bridge) {
    throw new DelegationControlError(
      "RUNTIME_UNREACHABLE",
      "codexhost web is not running on this computer, so paired computers are unreachable",
    );
  }
  const timeoutMs = request.timeoutMs ?? 90_000;
  let response: Response;
  try {
    response = await fetchImpl(new URL(PEER_COMPUTER_BRIDGE_ROUTE, bridge.endpoint), {
      method: "POST",
      headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json" },
      body: JSON.stringify(request),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs + 5_000),
    });
  } catch {
    throw new DelegationControlError("RUNTIME_UNREACHABLE", "The local peer bridge is unreachable");
  }
  const parsed = peerComputerResponseSchema.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) {
    throw new DelegationControlError("INTERNAL_ERROR", "The peer bridge returned an invalid reply");
  }
  if (!parsed.data.ok) {
    throw new DelegationControlError("DELEGATION_FAILED", parsed.data.error.message, {
      code: parsed.data.error.code,
    });
  }
  return parsed.data.value;
}

/** Writes image content to local files so Agents read pixels from disk, not from JSON. */
export async function saveImageContent(value: unknown, hostId: string): Promise<unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    !Array.isArray((value as { content?: unknown }).content)
  ) {
    return value;
  }
  const result = value as { content: Array<Record<string, unknown>> };
  const directory = path.join(tmpdir(), "codexhost-computer");
  const stamp = `${hostId.replace(/[^A-Za-z0-9_-]/gu, "_")}-${Date.now()}`;
  let index = 0;
  const content = [];
  for (const item of result.content) {
    if (item.type === "image" && typeof item.data === "string") {
      await mkdir(directory, { recursive: true });
      const mimeType = typeof item.mimeType === "string" ? item.mimeType : "image/png";
      const extension = mimeType === "image/jpeg" ? "jpg" : "png";
      const file = path.join(directory, `${stamp}-${index++}.${extension}`);
      const bytes = Buffer.from(item.data, "base64");
      await writeFile(file, bytes);
      content.push({ type: "image", path: file, mimeType, bytes: bytes.byteLength });
    } else {
      content.push(item);
    }
  }
  return { ...result, content };
}

export async function runComputerCli(input: {
  command: string | undefined;
  arguments: readonly string[];
  environment: NodeJS.ProcessEnv;
  stdin?: Readable;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const { command, environment } = input;
  const args = input.arguments;
  if (!command || command === "--help" || command === "help" || args.includes("--help")) {
    return COMPUTER_CLI_HELP;
  }
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  if (command === "enable" || command === "disable" || command === "local-status") {
    const file = settingsPath(environment);
    const current = await readSettings(file);
    if (command === "local-status") {
      return json({ enabled: current?.enabled === true, settingsFile: file, ...current });
    }
    const driverPath = command === "enable" ? flag(args, "--driver-path") : undefined;
    if (driverPath !== undefined && !path.isAbsolute(driverPath)) {
      throw invalid("--driver-path must be an absolute path");
    }
    const next: PeerComputerSettings = {
      version: 1,
      enabled: command === "enable",
      updatedAt: Date.now(),
      ...((driverPath ?? current?.driverPath)
        ? { driverPath: driverPath ?? current?.driverPath }
        : {}),
    };
    await writeSettings(file, next);
    return json({ ...next, settingsFile: file });
  }
  if (command !== "status" && command !== "tools" && command !== "call") {
    throw invalid("Unknown computer command. Run 'codexhost computer --help'.");
  }
  const hostId = flag(args, "--host");
  if (!hostId?.startsWith("remote-peer:")) throw invalid("--host remote-peer:<id> is required");
  const timeoutSeconds = flag(args, "--timeout");
  const timeoutMs =
    timeoutSeconds === undefined
      ? undefined
      : Math.min(120, Math.max(1, Number(timeoutSeconds))) * 1000;
  if (timeoutMs !== undefined && !Number.isFinite(timeoutMs))
    throw invalid("--timeout must be a number");
  const tool = command === "call" ? args[0] : undefined;
  if (command === "call" && (!tool || tool.startsWith("--")))
    throw invalid("call needs a tool name");
  const request: PeerComputerBridgeRequest = {
    hostId,
    operation: command,
    ...(tool ? { tool, arguments: await readArgs(args, input.stdin) } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
  const value = await requestPeerComputer(environment, request, input.fetchImpl);
  return json(command === "call" ? await saveImageContent(value, hostId) : value);
}

/** Control route shared by external-client MCP tools; same JSON as `codexhost computer`. */
export const PEER_COMPUTER_CONTROL_ROUTE = "/v1/computer";

export async function routePeerComputerControlRequest(
  body: Record<string, unknown>,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<unknown> {
  const parsed = peerComputerBridgeRequestSchema.safeParse(body);
  if (!parsed.success) throw invalid("Invalid computer use request");
  const value = await requestPeerComputer(environment, parsed.data);
  return parsed.data.operation === "call" ? saveImageContent(value, parsed.data.hostId) : value;
}
