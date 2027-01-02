/**
 * Controlled-side `/api/peer/v1/computer`, called after the Peer auth and same-origin gates. The
 * owner opt-in lives in a local file that only this computer's user can write; Every operation also requires a signature from a pinned device.
 */
import { readFile } from "node:fs/promises";
import {
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
  rmSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import * as c from "@codexhost/shared-contracts";
import { compressResponse } from "./compression.ts";
import { PeerComputerDriver, PeerComputerError } from "./peer-computer-driver.ts";

import { authorizedComputerHosts } from "./peer-computer-client.ts";
import type { PeerHostManager } from "./peer-host-manager.ts";
import { RecoveryRequired } from "./peer-computer-native.ts";
import { computerIdentity, verifyComputer } from "./peer-computer-identity.ts";

import { runFileAction, safeFilePath } from "./peer-computer-files.ts";
import { runCommand, availableShells } from "./peer-computer-shell.ts";
export { createWindowsShellResolver } from "./peer-computer-shell.ts";
const MAX_BODY_BYTES = c.PEER_COMPUTER_BODY_BYTES;
export async function readPeerComputerSettings(
  dataDirectory: string,
): Promise<c.PeerComputerSettings | undefined> {
  try {
    const raw = await readFile(join(dataDirectory, c.PEER_COMPUTER_SETTINGS_FILE), "utf8");
    const parsed = c.peerComputerSettingsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

type PeerInfo = {
  nodeId?: string | undefined;
  computerPublicKey?: string | undefined;
  hostname?: string | undefined;
};
type Active = {
  done: Promise<void>;
  controller: AbortController;
  valid: (settings: c.PeerComputerSettings | undefined) => boolean;
};
export function createPeerComputerService(
  directory: string,
  packageRoot: string | undefined,
  manager: PeerHostManager,
  launcher: string,
) {
  const service = new PeerComputerService(
    directory,
    packageRoot,
    () => manager.selfNodeId(),
    (hostId) => {
      const client = manager.client(hostId);
      return client?.record.enabled ? client.manifest : undefined;
    },
    launcher,
  );
  manager.computerOptions = async (hosts) =>
    authorizedComputerHosts(hosts, manager, (await service.identity())?.key);
  return service;
}
export class PeerComputerService {
  readonly #driver: PeerComputerDriver;
  #closing?: Promise<void>;
  readonly #active = new Set<Active>();
  #timer: NodeJS.Timeout | undefined;
  #watcher: FSWatcher | undefined;
  #device: ReturnType<typeof computerIdentity> | undefined;
  constructor(
    private readonly directory: string,
    packageRoot = process.env.CODEXHOST_NPM_PACKAGE_ROOT,
    private readonly self: () => string | undefined = () => undefined,
    private readonly peer: (hostId: string) => PeerInfo | undefined = () => undefined,
    private readonly launcher?: string,
  ) {
    this.#driver = new PeerComputerDriver({
      stateDirectory: join(directory, "peer-computer"),
      ...(packageRoot ? { packageRoot } : {}),
    });
  }
  async identity() {
    try {
      return await (this.#device ??= computerIdentity(this.directory, this.launcher));
    } catch {
      this.#device = undefined;
      return undefined;
    }
  }
  async ownerInfo(hostId: string | undefined, workspaceRoots: string[]) {
    const peer = hostId ? this.peer(hostId) : undefined;
    return c.peerComputerOwnerSchema.safeParse({
      directory: this.directory,
      nodeId: this.self(),
      publicKey: (await this.identity())?.publicKey,
      workspaceRoots,
      ...(peer
        ? {
            peer: {
              nodeId: peer.nodeId,
              publicKey: peer.computerPublicKey,
              label: peer.hostname ?? hostId,
            },
          }
        : {}),
    }).data;
  }
  settings() {
    return readPeerComputerSettings(this.directory);
  }
  // A removed pairing or a changed identity must not become trusted on reconnect.
  pairingChanged(hostId: string, removed = false) {
    const id = hostId.slice("remote-peer:".length);
    const live = removed ? undefined : this.peer(hostId);
    const file = join(this.directory, c.PEER_COMPUTER_SETTINGS_FILE);
    if ((!removed && !live?.nodeId) || !existsSync(file)) return;
    const stale = (grant: c.PeerComputerGrant | undefined) =>
      grant &&
      !grant.manual &&
      (removed || grant.nodeId !== live?.nodeId || grant.publicKey !== live?.computerPublicKey);
    const read = () =>
      c.peerComputerSettingsSchema.safeParse(JSON.parse(readFileSync(file, "utf8"))).data;
    try {
      if (!stale(read()?.peers[id])) return;
      const db = new DatabaseSync(file + ".lock.sqlite");
      const temp = file + "." + randomUUID() + ".tmp";
      try {
        db.exec("PRAGMA busy_timeout=3000; BEGIN IMMEDIATE");
        const current = read();
        if (!current || !stale(current.peers[id])) return;
        delete current.peers[id];
        current.pendingReauthorization = true;
        writeFileSync(temp, JSON.stringify(current), { mode: 0o600, flag: "wx" });
        renameSync(temp, file);
        db.exec("COMMIT");
      } finally {
        db.close();
        rmSync(temp, { force: true });
      }
    } catch {
      console.warn(
        "[peer-computer] Could not persist pairing change. Revoke the affected device before pairing again.",
      );
    } finally {
      this.refresh();
    }
  }
  #bound(id: string, grant: c.PeerComputerGrant) {
    const live = this.peer("remote-peer:" + id);
    if (grant.manual) return !live && id === grant.nodeId;
    return live?.nodeId === grant.nodeId && live.computerPublicKey === grant.publicKey;
  }
  async enabled() {
    const settings = await this.settings();
    return Object.entries(settings?.peers ?? {}).some(
      ([id, g]) => this.#bound(id, g) && Object.values(g.capabilities).some(Boolean),
    );
  }
  async handle(
    request: c.PeerComputerRequest,
    raw: string,
    headers: IncomingMessage["headers"],
    signal: AbortSignal,
  ): Promise<c.PeerComputerResponse> {
    if (this.#closing) return failure("disabled", "Computer service shutting down");
    const budget = request.timeoutMs ?? c.PEER_COMPUTER_TIMEOUT_MS;
    const deadline = Date.now() + budget - Math.min(5000, Math.floor(budget / 4));
    const target = this.self();
    const settings = await this.settings();
    if (this.#closing || !Object.keys(settings?.peers ?? {}).length)
      return failure("disabled", "Computer control is disabled");
    const entry = Object.entries(settings?.peers ?? {}).find(
      ([id, g]) => g.nodeId === request.sourceId && this.#bound(id, g),
    );
    if (
      !entry ||
      !target ||
      !verifyComputer(this.directory, entry[1].publicKey, target, raw, headers)
    )
      return failure("unauthorizedPeer", "Signed device authorization required");
    const [id, grant] = entry;
    if (request.operation === "call" && request.tool === "run_steps")
      return failure("toolNotFound", "Composite actions are disabled");
    const clipboard = request.tool === "clipboard_read" || request.tool === "clipboard_write";
    const capability =
      request.operation === "exec"
        ? "terminal"
        : request.operation === "files"
          ? "files"
          : clipboard
            ? "clipboard"
            : "gui";
    const allowed = (g: c.PeerComputerGrant) =>
      request.operation === "status" ||
      (g.capabilities[capability] && (!clipboard || g.capabilities.gui));
    if (!allowed(grant)) return failure("capabilityDisabled", "Computer capability disabled");
    const controller = new AbortController();
    const combined = AbortSignal.any([
      signal,
      controller.signal,
      ...(capability !== "terminal"
        ? [AbortSignal.timeout(Math.max(1, deadline - Date.now()))]
        : []),
    ]);
    const valid = (next: c.PeerComputerSettings | undefined) => {
      const current = next?.peers[id];
      return (
        !!current &&
        this.self() === target &&
        this.#bound(id, current) &&
        current.grantId === grant.grantId &&
        current.publicKey === grant.publicKey &&
        current.nodeId === grant.nodeId &&
        allowed(current) &&
        (capability === "terminal" ||
          capability === "files" ||
          current.driverPath === grant.driverPath) &&
        (capability === "gui" ||
          capability === "clipboard" ||
          JSON.stringify(current.allowedRoots) === JSON.stringify(grant.allowedRoots))
      );
    };
    const finished = Promise.withResolvers<void>();
    const active = { controller, valid, done: finished.promise };
    this.#active.add(active);
    this.#watch();
    const check = async () => {
      const current = await this.settings();
      if (
        (combined.aborted || (capability === "files" && Date.now() >= deadline)) &&
        !controller.signal.aborted
      )
        throw new PeerComputerError("timeout", "Computer request cancelled");
      if (controller.signal.aborted || !valid(current))
        throw new PeerComputerError("disabled", "Computer authorization changed");
    };
    try {
      await check();
      let value: c.JsonValue;
      if (request.operation === "status") {
        const driverVersion =
          grant.capabilities.gui && !request.discovery
            ? await this.#driver.version(grant.driverPath)
            : null;
        value = {
          protocolSupported: true,
          ...(request.discovery ? {} : { driverReady: driverVersion !== null }),
          ...(grant.capabilities.terminal && !request.discovery
            ? { shells: await availableShells() }
            : {}),
          enabled: Object.values(grant.capabilities).some(Boolean),
          capabilities: grant.capabilities,
          driverVersion,
          platform: process.platform,
        };
      } else if (request.operation === "exec") {
        const cwd = await safeFilePath(
          request.cwd ?? grant.allowedRoots[0] ?? "",
          grant.allowedRoots,
        );
        await check();
        value = await runCommand(
          request.command!,
          cwd,
          request.shell,
          combined,
          deadline,
          check,
          this.launcher,
        );
      } else if (request.operation === "files") {
        value = await runFileAction(
          request,
          grant.allowedRoots,
          check,
          this.launcher,
          combined,
          this.directory,
        );
      } else if (request.operation === "tools") {
        const tools = await this.#driver.listTools(
          grant.driverPath,
          check,
          combined,
          grant.publicKey,
        );
        value = {
          tools: tools.filter(
            (t) => grant.capabilities.clipboard || !t.name.startsWith("clipboard_"),
          ),
        } as unknown as c.JsonValue;
      } else {
        value = (await this.#driver.callTool(
          grant.driverPath,
          request.tool ?? "",
          request.arguments ?? {},
          check,
          combined,
          grant.publicKey,
        )) as unknown as c.JsonValue;
      }
      await check();
      return { ok: true, value };
    } catch (error) {
      if (error instanceof RecoveryRequired) return failure(error.code, error.message);
      if (controller.signal.aborted) return failure("disabled", "Computer authorization changed");
      if (combined.aborted) return failure("timeout", "Computer request cancelled");
      if (error instanceof PeerComputerError) return failure(error.code, error.message);
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") return failure("accessDenied", "OS denied access");
      if (request.operation === "files")
        return code === "ENOENT" || code === "ENOTDIR"
          ? failure("fileNotFound", "File or directory not found")
          : failure("fileFailed", "File operation failed");
      if (request.operation === "exec")
        return failure(
          "shellFailed",
          "Could not start the selected shell or open its working directory",
        );
      return failure("driverFailed", "Computer driver failed");
    } finally {
      finished.resolve();
      this.#active.delete(active);
      if (!this.#active.size && !this.#driver.active) this.#stopWatch();
    }
  }
  refresh() {
    if (!this.#watcher && !this.#timer) return;
    const snapshot = [...this.#active];
    void this.settings().then((settings) => {
      for (const task of snapshot) if (!task.valid(settings)) task.controller.abort();
      if (!this.#active.size) {
        if (!this.#driver.active) this.#stopWatch();
        else if (
          !Object.entries(settings?.peers ?? {}).some(
            ([id, g]) =>
              g.publicKey === this.#driver.owner && g.capabilities.gui && this.#bound(id, g),
          )
        )
          void this.#driver.close();
      }
    });
  }
  #watch() {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.refresh(), 250).unref();
    try {
      this.#watcher = watch(this.directory, { persistent: false }, (_, name) => {
        if (!name || name === c.PEER_COMPUTER_SETTINGS_FILE) this.refresh();
      });
      this.#watcher.on("error", () => this.refresh());
    } catch {
      this.refresh();
    }
  }
  #stopWatch() {
    clearInterval(this.#timer);
    this.#timer = undefined;
    this.#watcher?.close();
    this.#watcher = undefined;
  }
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    const tasks = [...this.#active];
    const closed = Promise.withResolvers<void>();
    this.#closing = closed.promise;
    this.#stopWatch();
    for (const task of tasks) task.controller.abort();
    const timer = setTimeout(() => closed.resolve(), 5000);
    void Promise.allSettled([this.#driver.close(), ...tasks.map((task) => task.done)]).then(() => {
      clearTimeout(timer);
      closed.resolve();
    });
    return this.#closing;
  }
}
function failure(code: c.PeerComputerErrorCode, message: string): c.PeerComputerResponse {
  return { ok: false, error: { code, message } };
}

async function sendJson(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  body: unknown,
): Promise<void> {
  const contentType = "application/json; charset=utf-8";
  const compressed = await compressResponse(
    Buffer.from(JSON.stringify(body)),
    contentType,
    request.headers["accept-encoding"],
  );
  if (response.destroyed || response.writableEnded || response.headersSent) return;
  response
    .writeHead(status, {
      "content-type": contentType,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...compressed.headers,
    })
    .end(compressed.body);
}

async function readBody(request: IncomingMessage): Promise<string | undefined> {
  const contentLength = Number(request.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    request.resume();
    return undefined;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.byteLength;
    if (total > MAX_BODY_BYTES) {
      request.resume();
      return undefined;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export async function servePeerComputer(
  request: IncomingMessage,
  response: ServerResponse,
  service: PeerComputerService,
): Promise<void> {
  if (request.method !== "POST") {
    request.resume();
    await sendJson(request, response, 405, failure("invalidRequest", "Method not allowed"));
    return;
  }
  const raw = await readBody(request);
  if (raw === undefined) {
    await sendJson(request, response, 413, failure("invalidRequest", "Request body is too large"));
    return;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    await sendJson(request, response, 400, failure("invalidRequest", "Invalid JSON request body"));
    return;
  }
  const parsed = c.peerComputerRequestSchema.safeParse(json);
  if (!parsed.success) {
    await sendJson(
      request,
      response,
      400,
      failure("invalidRequest", "Invalid computer use request"),
    );
    return;
  }
  if (parsed.data.hopCount !== c.PEER_COMPUTER_MAX_HOPS) {
    await sendJson(
      request,
      response,
      403,
      failure("invalidRequest", "Only direct pairs may control"),
    );
    return;
  }
  if (response.destroyed) return;
  const controller = new AbortController();
  response.once("close", () => {
    if (!response.writableEnded) controller.abort();
  });
  await sendJson(
    request,
    response,
    200,
    await service.handle(parsed.data, raw, request.headers, controller.signal),
  );
}
