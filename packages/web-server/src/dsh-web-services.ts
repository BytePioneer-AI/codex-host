/**
 * The right Sidebar's DSH backend inside the Web server.
 *
 * Web owns the listener, authentication, the same-origin gate, and the
 * WebSocket mux. This class forwards the Remote namespaces the embedded DSH
 * gateway claims and leaves every other `/api` request with the Web server's
 * own registries.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ProjectAccess } from "./project-access.ts";

import {
  createDshWebBackend,
  type DshWebBackend,
  type OfficeToPdfRequest,
  type OfficeToPdfResult,
  type WebPluginRuntime,
  type WebPluginRuntimeOptions,
} from "@codexhost/dsh-web-backend";
export {
  OfficeToPdfError,
  type OfficeExtension,
  type OfficeToPdfPriority,
  type OfficeToPdfRequest,
  type OfficeToPdfResult,
  type WebPluginRuntime,
} from "@codexhost/dsh-web-backend";

import type { StreamSink } from "./transport.ts";

export interface DshWebServicesOptions {
  /** Release-only Office engine preparation, independent of request cancellation. */
  readonly ensureOfficeEngine?: () => boolean;
  /** Absolute workspace root the DSH sandbox policy reports. */
  readonly workspaceRoot: string;
  /** Terminal cwd for a known local Session: saved directory or Web user's home. */
  readonly threadWorkspace: (sessionId: string) => string | undefined;
  /** File access root for a local Thread or a workspace-bound draft. */
  readonly fileWorkspace?: (sessionId: string) => string | undefined;
  /** Lazily warm a Host-confirmed local Thread workspace before DSH reads its files. */
  readonly ensureFileWorkspace?: (
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<string | undefined>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function workspaceFileScopeIdFromBody(method: string, parsed: unknown): string | undefined {
  if (!method.startsWith("workspaceFiles/") && !method.startsWith("officeToPdf/")) return undefined;
  if (!isPlainObject(parsed)) return undefined;
  const payload = isPlainObject(parsed.payload) ? parsed.payload : undefined;
  const args = payload && isPlainObject(payload.args) ? payload.args : undefined;
  return typeof args?.workspaceFileScopeId === "string" && args.workspaceFileScopeId.length > 0
    ? args.workspaceFileScopeId
    : undefined;
}

export class DshWebServices {
  private constructor(
    private readonly backend: DshWebBackend,
    private readonly fileWorkspace?: (sessionId: string) => string | undefined,
    private readonly ensureFileWorkspace?: (
      sessionId: string,
      signal?: AbortSignal,
    ) => Promise<string | undefined>,
  ) {}

  /**
   * Mount the DSH services used by the right Sidebar.
   * @param options - workspace root and the local Session directory seam.
   * @returns the forwarding facade.
   */
  static async open(options: DshWebServicesOptions): Promise<DshWebServices> {
    return new DshWebServices(
      await createDshWebBackend(options),
      options.fileWorkspace,
      options.ensureFileWorkspace,
    );
  }

  /**
   * Forward one unary DSH Remote request.
   * @param request - the authenticated Web request.
   * @param body - its complete JSON envelope.
   * @param response - the response owned when the gateway claims the endpoint.
   * @returns true when DSH answered; false when the endpoint belongs to Web.
   */
  async handleApiRequest(
    request: IncomingMessage,
    body: string,
    response: ServerResponse,
    project?: ProjectAccess,
  ): Promise<boolean> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return false;
    }
    const method = isPlainObject(parsed) ? parsed.method : undefined;
    if (typeof method !== "string" || !this.backend.handles(method)) return false;
    if (project) {
      const payload = isPlainObject(parsed) ? parsed.payload : undefined;
      const args = isPlainObject(payload) ? payload.args : undefined;
      if (!isPlainObject(args) || !project.allowsBackend(method, args)) return false;
    }
    // A browser that navigates away must cancel the DSH read or conversion it
    // started instead of leaving it running to completion.
    const lifetime = new AbortController();
    const abort = (): void => {
      if (!response.writableEnded) lifetime.abort(new Error("Web request closed"));
    };
    const abortRequestClose = (): void => {
      if (!request.complete) abort();
    };
    request.once("close", abortRequestClose);
    response.once("close", abort);
    try {
      const scopeId = workspaceFileScopeIdFromBody(method, parsed);
      if (
        scopeId !== undefined &&
        this.ensureFileWorkspace !== undefined &&
        this.fileWorkspace?.(scopeId) === undefined
      ) {
        try {
          await this.ensureFileWorkspace(scopeId, lifetime.signal);
        } catch {
          // Fall through so DSH returns its standard structured error response.
        }
        if (lifetime.signal.aborted || response.destroyed) return true;
      }
      const url = new URL(request.url ?? "/", "http://localhost");
      const answered = await this.backend.fetch(
        new Request(url, {
          method: "POST",
          headers: {
            "content-type":
              typeof request.headers["content-type"] === "string"
                ? request.headers["content-type"]
                : "application/json",
          },
          body,
          signal: lifetime.signal,
        }),
      );
      const bytes = Buffer.from(await answered.arrayBuffer());
      if (lifetime.signal.aborted || response.destroyed) return true;
      const headers: Record<string, string> = { "cache-control": "no-store" };
      answered.headers.forEach((value, name) => {
        if (name !== "content-length" && name !== "cache-control") headers[name] = value;
      });
      headers["content-length"] = String(bytes.length);
      response.writeHead(answered.status, headers).end(bytes);
      return true;
    } finally {
      request.off("close", abortRequestClose);
      response.off("close", abort);
    }
  }

  /**
   * Forward one DSH Remote stream into the Web mux.
   * @param endpoint - canonical `<namespace>/<method>` endpoint.
   * @param args - named wire arguments.
   * @param sink - the mux stream to fill.
   * @returns true when DSH owns the endpoint and the stream was opened.
   */
  stream(endpoint: string, args: Record<string, unknown>, sink: StreamSink): boolean {
    if (!this.backend.handles(endpoint)) return false;
    const lifetime = new AbortController();
    sink.onClose(() => lifetime.abort(new Error("Remote stream closed")));
    void (async () => {
      try {
        const scopeId =
          endpoint.startsWith("workspaceFiles/") &&
          typeof args.workspaceFileScopeId === "string" &&
          args.workspaceFileScopeId.length > 0
            ? args.workspaceFileScopeId
            : undefined;
        if (
          scopeId !== undefined &&
          this.ensureFileWorkspace !== undefined &&
          this.fileWorkspace?.(scopeId) === undefined
        ) {
          try {
            await this.ensureFileWorkspace(scopeId, lifetime.signal);
          } catch {
            // Fall through so DSH fails the stream with its standard error code.
          }
          if (sink.closed || lifetime.signal.aborted) return;
        }
        const source = await this.backend.openStream(endpoint, args, lifetime.signal, sink.input);
        for await (const value of source) {
          if (sink.closed || lifetime.signal.aborted) break;
          sink.push(value);
        }
        if (!sink.closed) sink.end();
      } catch (error) {
        if (sink.closed || lifetime.signal.aborted) return;
        const failure = this.backend.failure(error);
        sink.fail(failure.code, failure.message, failure.details);
      }
    })();
    return true;
  }

  convertOffice(request: OfficeToPdfRequest, signal: AbortSignal): Promise<OfficeToPdfResult> {
    return this.backend.convertOffice(request, signal);
  }

  loadPlugins(options: WebPluginRuntimeOptions): Promise<WebPluginRuntime> {
    return this.backend.loadPlugins(options);
  }

  async close(): Promise<void> {
    await this.backend.close();
  }
}
