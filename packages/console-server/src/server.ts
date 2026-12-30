import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import {
  HOST_EXTENSION_ZIP_MAX_BYTES,
  UPDATE_CANCEL_RESTART_WHEN_IDLE_METHOD,
  UPDATE_PREFERENCES_GET_METHOD,
  UPDATE_PREFERENCES_SET_METHOD,
  UPDATE_RECOVERY_DISMISS_METHOD,
  UPDATE_RECOVERY_GET_METHOD,
  UPDATE_RESTART_WHEN_IDLE_METHOD,
  isConsoleHostMethod,
  updateCancelRestartWhenIdleParamsSchema,
  updateEmptyParamsSchema,
  updatePreferencesSetParamsSchema,
  updateRestartWhenIdleParamsSchema,
  updateStartParamsSchema,
  type ConsoleAnnouncement,
} from "@codexhost/shared-contracts";
import { formatUpdateError } from "@codexhost/update-manager";
import { readAnnouncement } from "./announcement.js";
import { allowedChange, allowedHost, CONSOLE_REQUEST_HEADER } from "./request-guard.js";
import {
  listLogFiles,
  processIsAlive,
  readControllerStatus,
  readLogTail,
  readStartupRecords,
  summarize,
} from "./diagnostics.js";
import {
  inspectInstallation,
  launchCommand,
  resolveConsoleRestartTarget,
  type ConsoleInstallation,
  type InspectDocument,
} from "./installation.js";
import { buildDiagnosticReport, issueUrl, serializeDiagnosticReport } from "./diagnostic-report.js";
import { ConsoleHarnessError, type ConsoleHarnesses } from "./harnesses.js";
import { extensionsRoute, isExtensionUploadRoute } from "./extensions.js";
import { HostUnavailableError, type ConsoleHostClient } from "./host-client.js";
import { CONSOLE_PAGE_CSS, CONSOLE_PAGE_HTML } from "./page.js";
import type { ConsolePaths } from "./paths.js";
import { ConsoleUpdateError, type ConsoleUpdates } from "./updates.js";
import { runServiceCommand, serviceCommand } from "./services.js";
import { webConnectionRequest, WEB_CONNECTION_METHODS } from "./web-client.js";

export const CONSOLE_SERVICE = "codexhost-console";
const MAX_BODY_BYTES = 16 * 1024;
const MAX_EXTENSION_INSTALL_BODY_BYTES =
  4 * Math.ceil(HOST_EXTENSION_ZIP_MAX_BYTES / 3) + MAX_BODY_BYTES;
const INSPECT_CACHE_MS = 2_000;

export interface ConsoleServerOptions {
  port: number;
  version: string;
  /** Identifies the running code; a different build replaces this console. */
  buildId?: string;
  installation: ConsoleInstallation;
  paths: ConsolePaths;
  updates: ConsoleUpdates;
  harnesses: ConsoleHarnesses;
  /** The console page bundle. */
  pageScript: string;
  /** The running Host's settings channel, when codexhost runs. */
  host: ConsoleHostClient;
  environment?: NodeJS.ProcessEnv;
  announcement?(): Promise<ConsoleAnnouncement | null>;
  /** Exit after this long without requests. */
  idleTimeoutMs?: number;
  inspect?(launcherExecutable: string): Promise<InspectDocument>;
  launch?(command: string, args: string[]): void;
  service?(command: string, args: string[], environment: NodeJS.ProcessEnv): Promise<void>;
  onExit(): void;
}

export interface RunningConsoleServer {
  server: Server;
  port: number;
  close(): Promise<void>;
}

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
} as const;

function send(
  response: ServerResponse,
  status: number,
  contentType: string,
  body: string,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": contentType,
    "content-length": Buffer.byteLength(body),
    ...headers,
  });
  response.end(body);
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  send(response, status, "application/json; charset=utf-8", `${JSON.stringify(value)}\n`);
}

class RequestBodyError extends Error {}

/** Bounded JSON object body; an empty body is `{}`. */
async function readJsonBody(
  request: IncomingMessage,
  limit = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) throw new RequestBodyError("Request body is too large");
    chunks.push(buffer);
  }
  if (size === 0) return {};
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Reported below.
  }
  throw new RequestBodyError("Request body must be a JSON object");
}

function sanitizeUpdateResult(method: string, result: unknown): unknown {
  if (
    !method.startsWith("codexhost/update/") ||
    typeof result !== "object" ||
    result === null ||
    Array.isArray(result) ||
    !("runningTasks" in result)
  ) {
    return result;
  }
  const { runningTasks: _omitted, ...sanitized } = result as Record<string, unknown>;
  return sanitized;
}

function defaultLaunch(command: string, args: string[]): void {
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  // A launcher that cannot be executed (removed or moved since the console started)
  // reports ENOENT/EACCES as an 'error' event; unhandled, it would take the console down.
  child.on("error", () => {});
  child.unref();
}

export function startConsoleServer(options: ConsoleServerOptions): Promise<RunningConsoleServer> {
  const environment = options.environment ?? process.env;
  const inspect = options.inspect ?? inspectInstallation;
  const launch = options.launch ?? defaultLaunch;
  const loadAnnouncement = options.announcement ?? readAnnouncement;
  // Updated with the bound port; tests may listen on port 0.
  let port = options.port;
  let inspectCache: { at: number; value: Promise<InspectDocument> } | null = null;
  let idleTimer: NodeJS.Timeout | undefined;
  let exiting = false;
  let stopping = false;
  let shutdownRequested = false;
  const service = options.service ?? runServiceCommand;
  const serviceEnvironment = (): NodeJS.ProcessEnv => ({
    ...environment,
    CODEXHOST_DATA_DIR: options.paths.dataDirectory,
    CODEXHOST_CONSOLE_PORT: String(port),
  });

  // The console stays available while codexhost runs; afterwards it exits when idle.
  const scheduleIdleExit = (): void => {
    if (!options.idleTimeoutMs) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      void loadInspect().then(
        (document) => (document.runtime.running ? scheduleIdleExit() : exit()),
        () => exit(),
      );
    }, options.idleTimeoutMs);
    idleTimer.unref();
  };

  const loadInspect = (): Promise<InspectDocument> => {
    const launcher = options.installation.launcherExecutable;
    if (!launcher) return Promise.reject(new Error("codexhost Launcher was not found"));
    const now = Date.now();
    if (!inspectCache || now - inspectCache.at > INSPECT_CACHE_MS) {
      const value = inspect(launcher);
      value.catch(() => undefined);
      inspectCache = { at: now, value };
    }
    return inspectCache.value;
  };

  const updateTarget = async () => {
    const document = await loadInspect().catch(() => null);
    return {
      distribution: options.installation.distribution,
      appDirectory: options.installation.appDirectory,
      runtimeDescriptorPath: document?.runtime.descriptorPath ?? null,
      codexhostRunning: document?.runtime.running ?? false,
      dataDirectory: options.paths.dataDirectory,
      ...resolveConsoleRestartTarget(document),
    };
  };

  async function collect() {
    const [inspectResult, startup, controller] = await Promise.all([
      loadInspect().then(
        (value) => ({ value, error: null as string | null }),
        (error: unknown) => ({
          value: null,
          error: error instanceof Error ? error.message : String(error),
        }),
      ),
      readStartupRecords(options.paths.startupRecordFile),
      readControllerStatus(options.paths.controllerStatusFile),
    ]);
    const inspectDocument = inspectResult.value;
    const controllerAlive = controller !== null && processIsAlive(controller.pid);
    const summary = summarize({
      running: inspectDocument?.runtime.running ?? false,
      desktopError: inspectDocument?.desktopError ?? null,
      latestStartup: startup[0] ?? null,
      launcherAlive: startup[0]?.outcome === "starting" && processIsAlive(startup[0].pid),
      controller,
      controllerAlive,
    });
    return {
      inspectDocument,
      inspectError: inspectResult.error,
      startup,
      controller,
      controllerAlive,
      summary,
    };
  }

  async function overview(): Promise<unknown> {
    const collected = await collect();
    const { inspectDocument, startup, controller, summary } = collected;
    // A plain link opens reliably; a window opened after a request can be blocked.
    const reportIssueUrl = issueUrl(await diagnosticReport(collected, false));
    return {
      console: {
        version: options.version,
        distribution: options.installation.distribution,
      },
      inspect: inspectDocument,
      startup,
      controller,
      launchAvailable: launchCommand(options.installation, environment) !== null,
      summary,
      issueUrl: reportIssueUrl,
      ...(await options.host.status()),
    };
  }

  async function diagnosticReport(
    collected?: Awaited<ReturnType<typeof collect>>,
    withLogs = true,
  ) {
    collected ??= await collect();
    return buildDiagnosticReport(
      {
        consoleVersion: options.version,
        distribution: options.installation.distribution,
        summary: collected.summary,
        inspect: collected.inspectDocument,
        inspectError: collected.inspectError,
        startup: collected.startup,
        controller: collected.controller,
        controllerAlive: collected.controllerAlive,
        logs: withLogs ? await listLogFiles(options.paths.logsDirectory) : [],
      },
      (name, maxBytes) => readLogTail(options.paths.logsDirectory, name, maxBytes),
    );
  }

  function exit(): void {
    if (exiting) return;
    exiting = true;
    options.onExit();
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!allowedHost(request.headers.host, port)) {
      sendJson(response, 421, { error: "Unexpected Host" });
      return;
    }
    scheduleIdleExit();
    // A malformed request target (such as "//%%", read as an invalid authority) is the client's error.
    const url = URL.parse(request.url ?? "/", `http://127.0.0.1:${port}`);
    if (!url) {
      sendJson(response, 400, { error: "Bad Request" });
      return;
    }
    const method = request.method ?? "GET";
    const route = `${method} ${url.pathname}`;

    if (route === "GET /api/host/display-capabilities") {
      sendJson(response, 200, { events: typeof options.host.displayEvents === "function" });
      return;
    }
    if (route === "GET /api/host/display-events" && options.host.displayEvents) {
      const controller = new AbortController();
      response.on("close", () => controller.abort());
      // A reconnect may land between Hosts. An empty SSE response retries,
      // while a 200 with a missing MIME type permanently closes EventSource.
      response.setHeader("content-type", "text/event-stream");
      response.setHeader("cache-control", "no-store");
      try {
        const upstream = await options.host.displayEvents(controller.signal);
        if (!upstream.ok || !upstream.body) {
          sendJson(response, upstream.status, {});
          return;
        }
        for await (const chunk of upstream.body) {
          if (!response.write(chunk)) {
            controller.abort();
            break;
          }
        }
      } catch {
        /* EventSource reconnects through current Host discovery. */
      }
      response.end();
      return;
    }
    if (route === "GET /api/health") {
      sendJson(response, 200, {
        service: shutdownRequested ? `${CONSOLE_SERVICE}-stopping` : CONSOLE_SERVICE,
        schemaVersion: 1,
        version: options.version,
        pid: process.pid,
        appDirectory: options.installation.appDirectory,
        buildId: options.buildId ?? null,
      });
      return;
    }

    if (method === "GET" && url.pathname === "/") {
      send(response, 200, "text/html; charset=utf-8", CONSOLE_PAGE_HTML);
      return;
    }
    if (route === "GET /app.js") {
      send(response, 200, "text/javascript; charset=utf-8", options.pageScript);
      return;
    }
    if (route === "GET /app.css") {
      send(response, 200, "text/css; charset=utf-8", CONSOLE_PAGE_CSS);
      return;
    }

    let body: Record<string, unknown> = {};
    if (method !== "GET") {
      if (
        !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress ?? "") ||
        request.headers.forwarded !== undefined ||
        Object.keys(request.headers).some((name) => name.startsWith("x-forwarded-")) ||
        request.headers["sec-fetch-site"] === "cross-site" ||
        !allowedChange(
          request.headers.origin,
          headerValue(request.headers[CONSOLE_REQUEST_HEADER]),
          port,
        )
      ) {
        sendJson(response, 403, { error: "Forbidden" });
        return;
      }
      try {
        body = await readJsonBody(
          request,
          isExtensionUploadRoute(route) ? MAX_EXTENSION_INSTALL_BODY_BYTES : MAX_BODY_BYTES,
        );
      } catch (error) {
        if (!request.complete) response.setHeader("connection", "close");
        sendJson(response, 400, { error: (error as Error).message });
        return;
      }
    }

    const extensions = await extensionsRoute(
      route,
      body,
      options.paths.dataDirectory,
      url.searchParams,
      options.host,
    );
    if (extensions) {
      sendJson(response, extensions.status, extensions.body);
      return;
    }

    if (route === "POST /api/shutdown") {
      sendJson(response, 200, { ok: true });
      // stop_all waits for Console to stop answering health probes. Keep the
      // initiating request alive to report its real result before this process exits.
      if (stopping) shutdownRequested = true;
      else setImmediate(exit);
      return;
    }
    if (route === "POST /api/stop") {
      if (stopping) {
        sendJson(response, 409, { error: "正在停止 codexhost" });
        return;
      }
      const command = serviceCommand(options.installation, "stop");
      stopping = true;
      try {
        await service(command.command, command.args, serviceEnvironment());
        response.once("finish", () => setImmediate(exit));
        sendJson(response, 200, { stopped: true });
      } catch (error) {
        stopping = false;
        shutdownRequested = false;
        sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    if (route === "POST /api/web/open") {
      const command = serviceCommand(options.installation, "web", {
        connectDevices: body.connectDevices === true,
      });
      await service(command.command, command.args, serviceEnvironment());
      sendJson(response, 200, { opened: true });
      return;
    }
    if (route === "POST /api/web/request") {
      if (
        typeof body.method !== "string" ||
        !(WEB_CONNECTION_METHODS as readonly string[]).includes(body.method)
      ) {
        sendJson(response, 400, { error: "Web method is not available" });
        return;
      }
      const args = body.params ?? {};
      if (typeof args !== "object" || args === null || Array.isArray(args)) {
        sendJson(response, 400, { error: "Expected params object" });
        return;
      }
      sendJson(
        response,
        200,
        await webConnectionRequest(
          options.paths.dataDirectory,
          body.method,
          args as Record<string, unknown>,
        ),
      );
      return;
    }
    if (route === "GET /api/announcement") {
      sendJson(response, 200, await loadAnnouncement().catch(() => null));
      return;
    }
    if (route === "GET /api/overview") {
      sendJson(response, 200, await overview());
      return;
    }
    if (
      route === "POST /api/update/check" ||
      route === "POST /api/update/releases" ||
      route === "GET /api/update/releases" ||
      route === "GET /api/update/status" ||
      route === "POST /api/update/start" ||
      route === "POST /api/update/restart-when-idle" ||
      route === "POST /api/update/cancel-restart-when-idle" ||
      route === "GET /api/update/preferences" ||
      route === "POST /api/update/preferences" ||
      route === "GET /api/update/recovery" ||
      route === "POST /api/update/recovery/dismiss"
    ) {
      let validatedStartParams: { autoResume?: boolean | undefined } | undefined;
      let validatedRestartWhenIdleParams: { autoResume?: boolean | undefined } | undefined;
      if (route === "POST /api/update/start") {
        const parsed = updateStartParamsSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(response, 400, { error: "Invalid update start payload" });
          return;
        }
        validatedStartParams = parsed.data;
      }
      if (route === "POST /api/update/restart-when-idle") {
        const parsed = updateRestartWhenIdleParamsSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(response, 400, { error: "Invalid restartWhenIdle payload" });
          return;
        }
        validatedRestartWhenIdleParams = parsed.data;
      }
      if (route === "POST /api/update/cancel-restart-when-idle") {
        const parsed = updateCancelRestartWhenIdleParamsSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(response, 400, { error: "Invalid cancelRestartWhenIdle payload" });
          return;
        }
      }
      if (route === "POST /api/update/preferences") {
        const parsed = updatePreferencesSetParamsSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(response, 400, { error: "Invalid update preferences payload" });
          return;
        }
      }
      if (route === "POST /api/update/recovery/dismiss") {
        const parsed = updateEmptyParamsSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(response, 400, { error: "Invalid update recovery dismiss payload" });
          return;
        }
      }
      // The independent Host owns one update operation for all connected clients.
      if ((await options.host.status()).hostAvailable) {
        const method =
          route === "POST /api/update/check"
            ? "codexhost/update/check"
            : route === "POST /api/update/releases" || route === "GET /api/update/releases"
              ? "codexhost/update/releases"
              : route === "POST /api/update/start"
                ? "codexhost/update/start"
                : route === "POST /api/update/restart-when-idle"
                  ? UPDATE_RESTART_WHEN_IDLE_METHOD
                  : route === "POST /api/update/cancel-restart-when-idle"
                    ? UPDATE_CANCEL_RESTART_WHEN_IDLE_METHOD
                    : route === "GET /api/update/preferences"
                      ? UPDATE_PREFERENCES_GET_METHOD
                      : route === "POST /api/update/preferences"
                        ? UPDATE_PREFERENCES_SET_METHOD
                        : route === "GET /api/update/recovery"
                          ? UPDATE_RECOVERY_GET_METHOD
                          : route === "POST /api/update/recovery/dismiss"
                            ? UPDATE_RECOVERY_DISMISS_METHOD
                            : "codexhost/update/status";
        const hostParams =
          method === "codexhost/update/check"
            ? body.force === true
              ? { force: true }
              : {}
            : method === "codexhost/update/releases"
              ? {
                  ...(body.force === true ? { force: true } : {}),
                  ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
                }
              : method === "codexhost/update/start"
                ? {
                    ...(validatedStartParams?.autoResume !== undefined
                      ? { autoResume: validatedStartParams.autoResume }
                      : {}),
                    restartTarget: "web" as const,
                  }
                : method === UPDATE_RESTART_WHEN_IDLE_METHOD
                  ? {
                      ...(validatedRestartWhenIdleParams?.autoResume !== undefined
                        ? { autoResume: validatedRestartWhenIdleParams.autoResume }
                        : {}),
                      restartTarget: "web" as const,
                    }
                  : method === UPDATE_PREFERENCES_SET_METHOD
                    ? { backgroundStagingEnabled: body.backgroundStagingEnabled }
                    : {};
        const reply = await options.host.request(method, hostParams).catch((error: unknown) => ({
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          },
        }));
        if ("error" in reply) sendJson(response, 500, { error: reply.error.message });
        else sendJson(response, 200, sanitizeUpdateResult(method, reply.result));
        return;
      }
    }
    if (
      route === "GET /api/update/preferences" ||
      route === "POST /api/update/preferences" ||
      route === "POST /api/update/restart-when-idle" ||
      route === "POST /api/update/cancel-restart-when-idle" ||
      route === "GET /api/update/recovery" ||
      route === "POST /api/update/recovery/dismiss"
    ) {
      sendJson(response, 503, { error: "Codex Desktop with codexhost is not running" });
      return;
    }
    if (route === "POST /api/update/check") {
      sendJson(
        response,
        200,
        await options.updates.check(await updateTarget(), { force: body.force === true }),
      );
      return;
    }
    if (route === "POST /api/update/releases" || route === "GET /api/update/releases") {
      const releases = options.updates.releases
        ? await options.updates.releases({
            ...(body.force === true ? { force: true } : {}),
            ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
          })
        : { releases: [], fetchedAt: null, degraded: true };
      sendJson(response, 200, releases);
      return;
    }
    if (route === "GET /api/update/status") {
      sendJson(response, 200, await options.updates.status());
      return;
    }
    if (route === "POST /api/update/start") {
      try {
        sendJson(response, 200, await options.updates.start(await updateTarget()));
      } catch (error) {
        const status =
          error instanceof ConsoleUpdateError && error.code === "codex-running" ? 409 : 500;
        sendJson(response, status, {
          error: formatUpdateError(error, { fallback: "Update operation failed" }),
        });
      }
      return;
    }
    if (route === "POST /api/host/request") {
      const method = body.method;
      if (typeof method !== "string" || !isConsoleHostMethod(method)) {
        sendJson(response, 400, { error: { code: -32601, message: "Method is not available" } });
        return;
      }
      try {
        const scope = body.codexHomeScope;
        const reply =
          typeof scope === "string" || scope === null
            ? await options.host.request(method, body.params ?? {}, scope)
            : await options.host.request(method, body.params ?? {});
        sendJson(
          response,
          200,
          typeof reply === "object" && reply !== null && "result" in reply
            ? { ...reply, result: sanitizeUpdateResult(method, reply.result) }
            : reply,
        );
      } catch (error) {
        sendJson(response, error instanceof HostUnavailableError ? 503 : 502, {
          error: {
            code: error instanceof HostUnavailableError ? -32090 : -32603,
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
      return;
    }
    if (route === "GET /api/diagnostics/export") {
      const report = await diagnosticReport();
      const stamp = report.generatedAt.replace(/[:.]/gu, "-");
      send(response, 200, "application/json; charset=utf-8", serializeDiagnosticReport(report), {
        "content-disposition": `attachment; filename="codexhost-diagnostics-${stamp}.json"`,
      });
      return;
    }
    if (route === "GET /api/harnesses") {
      sendJson(response, 200, { harnesses: await options.harnesses.list() });
      return;
    }
    if (route === "POST /api/harnesses/launch-path") {
      const id = body.id;
      const value = body.path;
      if (typeof id !== "string" || !(value === null || typeof value === "string")) {
        sendJson(response, 400, { error: "Expected { id, path }" });
        return;
      }
      try {
        const harness = await options.harnesses.setLaunchPath(id, value === "" ? null : value);
        sendJson(response, 200, { harness });
      } catch (error) {
        sendJson(response, error instanceof ConsoleHarnessError ? error.status : 500, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    if (route === "POST /api/launch") {
      const command = launchCommand(options.installation, environment);
      if (!command) {
        sendJson(response, 409, { error: "This installation cannot be started from the console" });
        return;
      }
      launch(command.command, command.args);
      inspectCache = null;
      sendJson(response, 202, { started: true });
      return;
    }
    sendJson(response, 404, { error: "Not found" });
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (!response.headersSent) {
        sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
      } else {
        response.destroy();
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => {
      server.off("error", reject);
      scheduleIdleExit();
      const address = server.address();
      port = typeof address === "object" && address ? address.port : options.port;
      resolve({
        server,
        port,
        close: () =>
          new Promise<void>((done) => {
            if (idleTimer) clearTimeout(idleTimer);
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
