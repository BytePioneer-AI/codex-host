/**
 * Controlled-side `/api/peer/v1/computer`, called after the Peer auth and same-origin gates. The
 * owner opt-in lives in a local file that only this computer's user can write; Peer credentials
 * can read the state but never change it.
 */
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import * as c from "@codexhost/shared-contracts";
import { compressResponse } from "./compression.ts";
import { PeerComputerDriver, PeerComputerError } from "./peer-computer-driver.ts";

const MAX_BODY_BYTES = 256 * 1024;
const SETTINGS_POLL_MS = 5_000;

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

/** Owns the driver for one Web server and stops it as soon as the owner turns the switch off. */
export class PeerComputerService {
  readonly #driver: PeerComputerDriver;
  #watch: NodeJS.Timeout | undefined;

  constructor(private readonly dataDirectory: string) {
    this.#driver = new PeerComputerDriver({
      stateDirectory: join(dataDirectory, "peer-computer"),
    });
  }

  settings(): Promise<c.PeerComputerSettings | undefined> {
    return readPeerComputerSettings(this.dataDirectory);
  }

  async enabled(): Promise<boolean> {
    return (await this.settings())?.enabled === true;
  }

  async handle(request: c.PeerComputerRequest): Promise<c.PeerComputerResponse> {
    const settings = await this.settings();
    if (request.operation === "status") {
      return {
        ok: true,
        value: {
          enabled: settings?.enabled === true,
          driverVersion: settings?.enabled ? await this.#driver.version(settings.driverPath) : null,
          platform: process.platform,
        } satisfies c.PeerComputerStatus,
      };
    }
    if (settings?.enabled !== true) {
      return failure("disabled", "The owner of this computer has not allowed remote control");
    }
    this.#startWatch();
    try {
      if (request.operation === "tools") {
        const tools = await this.#driver.listTools(settings.driverPath);
        return { ok: true, value: { tools } as unknown as c.JsonValue };
      }
      const result = await this.#driver.callTool(
        settings.driverPath,
        request.tool ?? "",
        request.arguments ?? {},
      );
      return { ok: true, value: result as unknown as c.JsonValue };
    } catch (error) {
      if (error instanceof PeerComputerError) return failure(error.code, error.message);
      console.error("[peer-computer] call failed:", error);
      return failure("driverFailed", "Computer use failed on this computer");
    }
  }

  async close(): Promise<void> {
    if (this.#watch) clearInterval(this.#watch);
    this.#watch = undefined;
    await this.#driver.close();
  }

  #startWatch(): void {
    if (this.#watch) return;
    this.#watch = setInterval(() => {
      void (async () => {
        if (!this.#driver.active) {
          if (this.#watch) clearInterval(this.#watch);
          this.#watch = undefined;
          return;
        }
        if (!(await this.enabled())) await this.close();
      })();
    }, SETTINGS_POLL_MS);
    this.#watch.unref();
  }
}

const services = new Map<string, PeerComputerService>();

/** One service per data directory; its idle driver exits with the Web server's stdio. */
export function sharedPeerComputerService(dataDirectory: string): PeerComputerService {
  let service = services.get(dataDirectory);
  if (!service) {
    service = new PeerComputerService(dataDirectory);
    services.set(dataDirectory, service);
  }
  return service;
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
  await sendJson(request, response, 200, await service.handle(parsed.data));
}
