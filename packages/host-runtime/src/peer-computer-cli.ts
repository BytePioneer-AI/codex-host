/**
 * `codexhost computer`: drive the desktop of a paired computer through its Computer Use driver,
 * and the local owner switch that lets paired computers control this one.
 */
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { createHash, createPublicKey, randomUUID, randomBytes } from "node:crypto";
import { realpath, stat, rm, mkdir, readFile } from "node:fs/promises";

import path from "node:path";
import type { Readable } from "node:stream";

import {
  PEER_COMPUTER_BODY_BYTES,
  PEER_COMPUTER_BRIDGE_ROUTE,
  PEER_COMPUTER_TIMEOUT_MS,
  PEER_COMPUTER_OWNER_ROUTE,
  peerComputerOwnerSchema,
  type PeerComputerGrant,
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
import { readPeerDelegationBridges, selectPeerBridge } from "./remote-peer-delegation.js";

import { saveImageContent } from "./peer-computer-images.js";

export const COMPUTER_CLI_HELP = `usage: codexhost computer <command> [options]

Drive the desktop of a paired computer through its Cua Driver, or decide whether paired
computers may control this one.

Remote commands (run on the controlling computer):
  status --host <remote-peer:id>                  Whether the remote owner allowed control, and its driver version
  tools  --host <remote-peer:id>                  List the driver tools the remote computer allows
  call <tool> --host <remote-peer:id> [--args <json> | --args-file <path|->] [--timeout <seconds>]
                                                  Run one driver tool; images are saved to local files
  exec --host <remote-peer:id> --command <shell command> [--cwd <path>] [--shell <name>]
    The initial cwd must be inside an authorized root. The shell runs as the OS user without a filesystem sandbox.
  files <list|read|write|move|mkdir|delete> --host <remote-peer:id> --path <path> [--text <text>] [--encoding utf8|base64] [--recursive]

Local owner commands (run on the computer to be controlled, optionally with --data <Web directory>):
  identity                                        Display local node ID, public key and SHA-256 fingerprint
  enable --gui|--terminal|--files|--full --peer <name|remote-peer:id> [--clipboard]
         [--allow-root <path>] [--include-workspaces] [--confirm-fingerprint <sha256>]
         [--public-key <base64> with remote-peer:<nodeId> for a one-way pairing]
  Terminal/full runs as your OS user outside file root restrictions. Full excludes clipboard.
                                                  Allow selected capabilities for one paired computer
  revoke --peer <remote-peer:id>                  Remove one paired computer authorization
  disable                                         Stop all control and refuse new requests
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

function values(args: readonly string[], name: string): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== name) continue;
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw invalid(name + " needs a value");
    result.push(value);
    index += 1;
  }
  return result;
}

function peerId(value: string): string {
  if (!value.startsWith("remote-peer:")) throw invalid("--peer must be remote-peer:<id>");
  return value.slice("remote-peer:".length);
}

async function resolvePeerIds(
  valuesToResolve: string[],
  environment: NodeJS.ProcessEnv,
): Promise<string[]> {
  const names = valuesToResolve.filter((value) => !value.startsWith("remote-peer:"));
  if (names.length === 0) return valuesToResolve.map(peerId);
  const { createRemotePeerDelegationClient } = await import("./remote-peer-delegation.js");
  const hosts = (await createRemotePeerDelegationClient(environment).listHosts()).hosts;
  return valuesToResolve.map((value) => {
    if (value.startsWith("remote-peer:")) return peerId(value);
    const matches = hosts.filter(
      (host) =>
        host.displayName.toLocaleLowerCase() === value.toLocaleLowerCase() ||
        host.hostname?.toLocaleLowerCase() === value.toLocaleLowerCase(),
    );
    if (matches.length !== 1) {
      throw invalid(
        matches.length === 0
          ? "No paired computer matches " + value
          : "Multiple paired computers match " + value + ". Use remote-peer:<id>",
      );
    }
    return peerId(matches[0]!.hostId);
  });
}

function settingsPath(
  environment: NodeJS.ProcessEnv,
  args: readonly string[],
  enable: boolean,
): string {
  const known = new Set([
    "--data",
    "--peer",
    "--allow-root",
    "--driver-path",
    "--gui",
    "--clipboard",
    "--include-workspaces",
    "--public-key",
    "--confirm-fingerprint",
    "--terminal",
    "--files",
    "--full",
  ]);
  const seen = new Set<string>();
  for (const option of args.filter((arg) => arg.startsWith("--"))) {
    if (!known.has(option) || (!enable && option !== "--data" && option !== "--peer"))
      throw invalid("Unknown local computer option");
    if (seen.has(option) && option !== "--peer" && option !== "--allow-root")
      throw invalid("Unknown or duplicate local computer option");
    seen.add(option);
  }
  const directory =
    flag(args, "--data") ??
    environment.CODEXHOST_WEB_DATA ??
    path.join(codexhostDataDirectory(environment), "web");
  return path.resolve(directory, PEER_COMPUTER_SETTINGS_FILE);
}

function readSettings(file: string): PeerComputerSettings {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (raw?.version === 1) return { version: 2, peers: {}, pendingReauthorization: true };
    return peerComputerSettingsSchema.parse(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 2, peers: {} };
    throw invalid("Cannot read authorization settings. Use disable to reset.");
  }
}
async function changeSettings(
  file: string,
  command: string,
  id: string,
  grant?: PeerComputerGrant,
  expected?: PeerComputerGrant,
) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file + ".lock.sqlite");
  const temp = file + "." + randomBytes(12).toString("hex") + ".tmp";
  try {
    db.exec("PRAGMA busy_timeout=3000; BEGIN IMMEDIATE");
    const next: PeerComputerSettings =
      command === "disable" ? { version: 2, peers: {} } : readSettings(file);
    if (command === "revoke") {
      if (!Object.hasOwn(next.peers, id)) throw invalid("No authorization for this peer");
      delete next.peers[id];
    } else if (grant) {
      if (JSON.stringify(next.peers[id]) !== JSON.stringify(expected))
        throw invalid("Authorization changed. Check local-status and confirm again");
      if (
        Object.entries(next.peers).some(
          ([other, g]) =>
            other !== id && (g.nodeId === grant.nodeId || g.publicKey === grant.publicKey),
        )
      )
        throw invalid("Device already authorized under another peer");
      next.peers[id] = grant;
      delete next.pendingReauthorization;
    }
    peerComputerSettingsSchema.parse(next);
    writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
    db.exec("COMMIT");
    return next;
  } finally {
    db.close();
    await rm(temp, { force: true });
  }
}
function fingerprint(publicKey: string) {
  const der = Buffer.from(publicKey, "base64");
  const key = createPublicKey({ key: der, format: "der", type: "spki" });
  if (
    key.asymmetricKeyType !== "ed25519" ||
    key.export({ format: "der", type: "spki" }).toString("base64") !== publicKey
  )
    throw invalid("Invalid Ed25519 key");
  return createHash("sha256").update(der).digest("hex");
}
async function ownerInfo(
  environment: NodeJS.ProcessEnv,
  file: string,
  id: string,
  request: typeof fetch = fetch,
) {
  for (const bridge of await readPeerDelegationBridges(environment)) {
    const response = await request(new URL(PEER_COMPUTER_OWNER_ROUTE, bridge.endpoint), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: { authorization: "Bearer " + bridge.token, "content-type": "application/json" },
      body: JSON.stringify(id ? { hostId: "remote-peer:" + id } : {}),
    }).catch(() => undefined);
    if (!response?.ok) continue;
    const value = peerComputerOwnerSchema.safeParse(await response.json());
    if (value.success && path.resolve(value.data.directory) === path.dirname(file))
      return value.data;
  }
  throw invalid("Start the updated Web server for this data directory first");
}
async function readArgs(args: readonly string[], stdin: Readable | undefined): Promise<JsonObject> {
  const inline = flag(args, "--args");
  const file = flag(args, "--args-file");
  if (inline !== undefined && file !== undefined) throw invalid("Use either --args or --args-file");
  let raw = inline;
  if (file === "-") {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of stdin ?? process.stdin) {
      const bytes = Buffer.from(chunk as Uint8Array);
      size += bytes.length;
      if (size > MAX_ARGS_BYTES) throw invalid("Tool arguments are too large");
      chunks.push(bytes);
    }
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
  signal?: AbortSignal,
): Promise<unknown> {
  const timeoutMs = request.timeoutMs ?? PEER_COMPUTER_TIMEOUT_MS;
  if (Buffer.byteLength(JSON.stringify({ ...request, timeoutMs })) > PEER_COMPUTER_BODY_BYTES)
    throw invalid("Computer request exceeds 256 KiB");
  const startedAt = performance.now();
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const bridges = await readPeerDelegationBridges(environment);
  const bridge =
    bridges.length > 1
      ? await selectPeerBridge(bridges, request.hostId, { signal: combined, fetchImpl, timeoutMs })
      : bridges[0];
  if (!bridge) {
    throw new DelegationControlError(
      "RUNTIME_UNREACHABLE",
      "codexhost web is not running on this computer, so paired computers are unreachable",
    );
  }
  const remainingMs = Math.floor(timeoutMs - (performance.now() - startedAt));
  if (remainingMs <= 0 || deadline.aborted) {
    throw new DelegationControlError("RUNTIME_UNREACHABLE", "Peer computer request timed out", {
      timedOut: true,
    });
  }
  let response: Response;
  try {
    combined.throwIfAborted();
    response = await fetchImpl(new URL(PEER_COMPUTER_BRIDGE_ROUTE, bridge.endpoint), {
      method: "POST",
      headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json" },
      body: JSON.stringify({ ...request, timeoutMs: remainingMs }),
      redirect: "error",
      signal: combined,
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

export { saveImageContent } from "./peer-computer-images.js";

export async function runComputerCli(input: {
  command: string | undefined;
  arguments: readonly string[];
  environment: NodeJS.ProcessEnv;
  stdin?: Readable;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const { command, environment } = input;
  // Consume free-form values before scanning for options, even for literal "--help".
  const args = [...input.arguments];
  const option = command === "files" ? "--text" : command === "exec" ? "--command" : undefined;
  const index = option ? args.indexOf(option) : -1;
  const literal = index < 0 ? undefined : args[index + 1];
  if (index >= 0) {
    if (literal === undefined) throw invalid(`${option} needs a value`);
    args.splice(index, 2);
  }
  if (!command || command === "--help" || command === "help" || args.includes("--help")) {
    return COMPUTER_CLI_HELP;
  }
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  if (["enable", "revoke", "disable", "local-status", "identity"].includes(command)) {
    const file = settingsPath(environment, args, command === "enable");
    if (command === "identity") {
      const { nodeId, publicKey } = await ownerInfo(environment, file, "", input.fetchImpl);
      return json({ nodeId, publicKey, fingerprint: fingerprint(publicKey) });
    }
    if (command === "local-status") {
      const current = readSettings(file);
      return json({
        protocolSupported: true,
        enabled: Object.values(current.peers).some((peer) =>
          Object.values(peer.capabilities).some(Boolean),
        ),
        settingsFile: file,
        ...current,
        ...(current.pendingReauthorization
          ? { message: "Run enable again to confirm the device fingerprint" }
          : {}),
      });
    }
    if (command === "disable") return json(await changeSettings(file, command, ""));
    const ids = await resolvePeerIds(values(args, "--peer"), environment);
    const id = ids[0];
    if (ids.length !== 1 || !id || id in Object.prototype)
      throw invalid("Specify one --peer from codexhost host list");
    if (command === "revoke") return json(await changeSettings(file, command, id));
    const full = args.includes("--full");
    const capabilities = {
      gui: full || args.includes("--gui"),
      terminal: full || args.includes("--terminal"),
      files: full || args.includes("--files"),
      clipboard: args.includes("--clipboard"),
    };
    if (!Object.values(capabilities).some(Boolean) || (capabilities.clipboard && !capabilities.gui))
      throw invalid("Select capabilities. Clipboard requires GUI");
    const driverPath = flag(args, "--driver-path");
    if (driverPath !== undefined && !path.isAbsolute(driverPath))
      throw invalid("--driver-path must be absolute");
    const manual = flag(args, "--public-key");
    const info = await ownerInfo(environment, file, id, input.fetchImpl);
    if (manual !== undefined && info.peer) throw invalid("Use the paired device identity");
    const peer = manual !== undefined ? { nodeId: id, publicKey: manual, label: id } : info.peer;
    if (!peer || peer.nodeId === info.nodeId || peer.publicKey === info.publicKey)
      throw invalid("No valid remote identity. Check pairing and upgrade both peers");
    const digest = fingerprint(peer.publicKey);
    const warning = capabilities.terminal
      ? "Terminal runs as your OS user and is not isolated by file roots."
      : "";
    const current = readSettings(file).peers[id];
    if (
      flag(args, "--confirm-fingerprint") !== digest &&
      (current?.publicKey !== peer.publicKey ||
        current.nodeId !== peer.nodeId ||
        args.includes("--confirm-fingerprint"))
    )
      throw invalid(
        warning +
          " Verify " +
          JSON.stringify(peer.label) +
          " with computer identity on the other device, then repeat with --confirm-fingerprint " +
          digest,
      );
    const roots = values(args, "--allow-root");
    if (!roots.length || args.includes("--include-workspaces")) roots.push(...info.workspaceRoots);
    const allowedRoots: string[] = [];
    if (capabilities.files || capabilities.terminal) {
      for (const root of roots) {
        const resolved = await realpath(root);
        if (!(await stat(resolved)).isDirectory()) throw invalid("Expected a directory");
        if (!allowedRoots.includes(resolved)) allowedRoots.push(resolved);
      }
      if (!allowedRoots.length) throw invalid("Specify --allow-root or register a workspace first");
    }
    const next = await changeSettings(
      file,
      command,
      id,
      {
        ...peer,
        grantId: randomUUID(),
        manual: manual !== undefined,
        capabilities,
        allowedRoots,
        updatedAt: Date.now(),
        ...(driverPath ? { driverPath } : {}),
      },
      current,
    );
    return json({ settingsFile: file, warning, ...next });
  }
  if (!["status", "tools", "call", "exec", "files"].includes(command)) {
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
  const fileAction = command === "files" ? args[0] : undefined;
  if (command === "files" && !fileAction) throw invalid("files needs an action");
  const request: PeerComputerBridgeRequest = {
    hostId,
    operation: (command === "files" ? "files" : command) as
      "status" | "tools" | "call" | "exec" | "files",
    ...(tool ? { tool, arguments: await readArgs(args, input.stdin) } : {}),
    ...(command === "exec"
      ? {
          command: literal,
          cwd: flag(args, "--cwd"),
          shell: flag(args, "--shell") as PeerComputerBridgeRequest["shell"],
        }
      : {}),
    ...(command === "files"
      ? {
          fileAction: fileAction as "list" | "read" | "write" | "move" | "mkdir" | "delete",
          path: flag(args, "--path"),
          destination: flag(args, "--destination"),
          data: flag(args, "--data"),
          text: literal,
          encoding: (flag(args, "--encoding") ??
            (fileAction === "read" || fileAction === "write"
              ? args.includes("--data")
                ? "base64"
                : "utf8"
              : undefined)) as PeerComputerBridgeRequest["encoding"],
          recursive: args.includes("--recursive"),
          lineStart: flag(args, "--line-start") ? Number(flag(args, "--line-start")) : undefined,
          lineEnd: flag(args, "--line-end") ? Number(flag(args, "--line-end")) : undefined,
          maxBytes: flag(args, "--max-bytes") ? Number(flag(args, "--max-bytes")) : undefined,
        }
      : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
  const value = await requestPeerComputer(environment, request, input.fetchImpl);
  return json(
    command === "call" ? await saveImageContent(value, hostId, undefined, environment) : value,
  );
}

/** Control route shared by external-client MCP tools; same JSON as `codexhost computer`. */
export const PEER_COMPUTER_CONTROL_ROUTE = "/v1/computer";

export async function routePeerComputerControlRequest(
  body: Record<string, unknown>,
  environment: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<unknown> {
  const parsed = peerComputerBridgeRequestSchema.safeParse(body);
  if (!parsed.success) throw invalid("Invalid computer use request");
  const value = await requestPeerComputer(environment, parsed.data, fetch, signal);
  return parsed.data.operation === "call"
    ? saveImageContent(value, parsed.data.hostId, undefined, environment)
    : value;
}
