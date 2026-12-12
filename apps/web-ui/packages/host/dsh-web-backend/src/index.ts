/**
 * Host-side DSH backend for the CodexHost Web right Sidebar.
 *
 * The Web server owns the HTTP listener, authentication, and the WebSocket mux.
 * This module mounts the DSH services those routes forward to: the Typert
 * registry, the local filesystem, DSH Connection, the Typert gateway, the
 * workspace file service, Office conversion, the subprocess provider, and the
 * terminal controller. Only the seams DSH lacks here are supplied: a local
 * Thread's working directory, the sandbox policy's workspace root, and the four
 * Agent fields the terminal controller reads.
 */
import { stat } from "node:fs/promises";
import { mountWebPlugins } from "./plugin-runtime.ts";
import type { WebPluginRuntime, WebPluginRuntimeOptions } from "./plugin-types.ts";
export type { WebPluginRuntime, WebPluginRuntimeOptions, WebPluginResult } from "./plugin-types.ts";
import { Context } from "@deepseek-ai/cordis";
import TypertGateway from "@deepseek-ai/dsh-api-gateway";
import type { DshStreamInput } from "./stream-input.ts";
import WorkspaceFiles from "@deepseek-ai/dsh-api-workspace-files";
import { TYPERT as WorkspaceFilesTypert } from "@deepseek-ai/dsh-api-workspace-files/typert";
import { HostConnectionService } from "@deepseek-ai/dsh-client-connection/src/rpc-host.ts";
import { LocalFileSystem } from "@deepseek-ai/dsh-fs-local";
import OfficeToPdf, {
  OfficeToPdfError as DshOfficeToPdfError,
  type OfficeToPdfService,
} from "@deepseek-ai/dsh-office-to-pdf";

export type OfficeExtension = "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx";
export type OfficeToPdfPriority = "foreground" | "background";
export type OfficeToPdfErrorCode =
  | "downloading"
  | "input-too-large"
  | "output-too-large"
  | "invalid-document"
  | "unsupported-format"
  | "invalid-output"
  | "timeout"
  | "unavailable"
  | "failed"
  | "busy"
  | "source-changed";

export interface OfficeToPdfErrorInstance extends Error {
  readonly code: OfficeToPdfErrorCode;
}

export const OfficeToPdfError: new (
  code: OfficeToPdfErrorCode,
  message: string,
  options?: ErrorOptions,
) => OfficeToPdfErrorInstance = DshOfficeToPdfError;

export interface OfficeToPdfRequest {
  readonly extension: OfficeExtension;
  readonly priority: OfficeToPdfPriority;
  readonly source: {
    readonly key: string;
    readonly version: string;
    readonly bytes?: number;
    read(
      signal: AbortSignal,
      maxBytes: number,
    ): Promise<{ readonly bytes: Uint8Array; readonly version: string }>;
  };
}

export interface OfficeToPdfResult {
  readonly pdf: Uint8Array;
  readonly missingFonts: string[];
  readonly cacheKey: string;
  readonly generation: string;
}
import { TYPERT as OfficeToPdfTypert } from "@deepseek-ai/dsh-office-to-pdf/typert";
import TerminalController from "@deepseek-ai/dsh-api-terminal-controller";
import { TYPERT as TerminalTypert } from "@deepseek-ai/dsh-api-terminal-controller/typert";
import type { SandboxPolicyService } from "@deepseek-ai/dsh-sandbox-policy";
import LocalSubprocess from "@deepseek-ai/dsh-subprocess-local";
import TypertRegistry from "@deepseek-ai/dsh-typert-registry";
import type { GatewayService } from "./gateway-service.ts";

/** Minimal host facts the DSH services consume. */
export interface DshWebBackendOptions {
  /** Release-only Office engine preparation, independent of request cancellation. */
  readonly ensureOfficeEngine?: () => boolean;
  /** Absolute fallback root the DSH sandbox policy reports. */
  readonly workspaceRoot: string;
  /**
   * Resolve the terminal directory for a known local Session, including drafts.
   * @param sessionId - DSH Session identity received from the browser.
   * @returns the saved directory or Web user's home, or undefined for an unknown Session.
   */
  readonly threadWorkspace: (sessionId: string) => string | undefined;
  /** File access root for a local Thread or a workspace-bound draft; defaults to threadWorkspace. */
  readonly fileWorkspace?: (sessionId: string) => string | undefined;
}

/** One Remote failure in the DSH wire vocabulary. */
export interface DshRemoteFailure {
  readonly code: string;
  readonly message: string;
  readonly details: object;
}

/** The embedded DSH backend. */
export interface DshWebBackend {
  /**
   * Whether this backend owns a Remote endpoint.
   * @param endpoint - canonical `<namespace>/<method>` endpoint.
   * @returns true when the DSH gateway mounted the namespace.
   */
  handles(endpoint: string): boolean;
  /**
   * Dispatch one unary Remote request through DSH Connection and the gateway.
   * @param request - Fetch request carrying the Connection `client-request` envelope.
   * @returns the DSH response, including binary attachment responses.
   */
  fetch(request: Request): Promise<Response>;
  /**
   * Open one DSH Remote stream.
   * @param endpoint - canonical `<namespace>/<method>` endpoint.
   * @param args - named wire arguments.
   * @param signal - stream cancellation.
   * @param input - physical mux input and its encoded-frame capacity; absent for output-only callers.
   * @returns the stream's decoded values.
   */
  openStream(
    endpoint: string,
    args: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    input?: DshStreamInput,
  ): Promise<AsyncIterable<unknown>>;
  /**
   * Convert one stream failure into the DSH wire vocabulary.
   * @param error - failure raised while opening or consuming a stream.
   * @returns the carrier-safe failure.
   */
  failure(error: unknown): DshRemoteFailure;
  /** Convert pre-authorized Office bytes supplied by a caller-owned confined reader. */
  convertOffice(request: OfficeToPdfRequest, signal: AbortSignal): Promise<OfficeToPdfResult>;
  /** Mount selected trusted Web plugins below this backend's lifecycle. */
  loadPlugins(options: WebPluginRuntimeOptions): Promise<WebPluginRuntime>;
  /** Dispose the DSH context and every service it mounted. */
  close(): Promise<void>;
}

/** Remote namespaces this context mounts; every other `/api` route stays with Web. */
const NAMESPACES: readonly string[] = ["workspaceFiles", "officeToPdf", "terminal"];
/** Upper bound on cached per-Session terminal contexts to prevent unbounded growth. */
const MAX_AGENT_LIFETIMES = 64;
/**
 * Eviction grace for a just-resolved Session context: the Gateway resolves the `agent` lookup a few
 * awaits before the Remote method (e.g. `terminal/create`) registers its pending allocation, so a
 * concurrent burst of other Sessions must not dispose the context inside that window.
 */
const AGENT_RESOLVE_GRACE_MS = 5_000;

/** An ended uplink for output-only in-process callers. */
function emptyUplink(): AsyncIterable<unknown> {
  return (async function* () {})();
}

/** The subprocess methods the terminal controller reads through its Agent. */
interface SubprocessPort {
  terminalEnvironment(signal?: AbortSignal): Promise<unknown>;
  resolveExecutable(path: string, environment: undefined, signal: AbortSignal): Promise<unknown>;
  spawnTerminal(spec: unknown): Promise<unknown>;
}

/** One Session header as the DSH file lookup reads it. */
function sessionHeader(sessionId: string, cwd: string): { id: string; header: { cwd: string } } {
  return { id: sessionId, header: { cwd } };
}

/** The four Agent fields the terminal controller reads. */
interface SessionAgent {
  readonly id: string;
  readonly session: { readonly id: string; readonly header: { readonly cwd: string } };
  readonly ctx: Context;
}

/**
 * Mount the DSH backend for the right Sidebar.
 * @param options - local Thread lookup and fallback workspace root.
 * @returns the embedded backend.
 */
export async function createDshWebBackend(options: DshWebBackendOptions): Promise<DshWebBackend> {
  const ctx = new Context();
  const agentLifetimes = new Map<string, Context>();
  try {
    await ctx.plugin(TypertRegistry);
    await ctx.plugin(LocalFileSystem, { cwd: options.workspaceRoot });
    // File scopes use Web's local Thread or draft workspace. Agent-bound
    // services below still require a Host-recorded Thread.
    ctx.provide("sessions", {
      get(sessionId: string): { id: string; header: { cwd: string } } | undefined {
        const cwd = (options.fileWorkspace ?? options.threadWorkspace)(sessionId);
        return cwd === undefined ? undefined : sessionHeader(sessionId, cwd);
      },
    });
    // The sandbox-policy seam reads only this root when no Session cwd applies.
    const sandboxPolicy: Pick<SandboxPolicyService, "workspaceRoot"> = {
      workspaceRoot: options.workspaceRoot,
    };
    ctx.provide("sandboxPolicy", sandboxPolicy);
    // Web resolves Session directories server-side. A configured but invalid
    // directory fails validation rather than silently switching to another root.
    const workingDirectory = {
      get(session: { readonly id: string }): string {
        const cwd = options.threadWorkspace(session.id);
        if (cwd === undefined) throw new Error("Terminal requires a known local Session");
        return cwd;
      },
      async ensure(agent: SessionAgent, signal: AbortSignal): Promise<string> {
        signal.throwIfAborted();
        const cwd = this.get(agent.session);
        if (!(await stat(cwd)).isDirectory())
          throw new Error("Terminal working directory is not a directory");
        signal.throwIfAborted();
        return cwd;
      },
    };
    ctx.provide("workingDirectory", workingDirectory);
    // Web authenticates every request before forwarding it, so Connection is
    // mounted for its shared Fetch handler and Peer, not for its own auth.
    // Passing undefined keeps extension-visible requestRejection() working:
    // trusted requests are admitted (already authenticated upstream) and the
    // Host/Origin fence still refuses untrusted origins.
    await ctx.plugin((scope: Context) => {
      new HostConnectionService(scope, [], undefined);
    });
    await ctx.plugin(TypertGateway);
    await ctx.plugin(WorkspaceFiles);
    // Office conversion reads the mounted workspace files and local filesystem.
    await ctx.plugin(OfficeToPdf, { ensureEngine: options.ensureOfficeEngine });
    await ctx.plugin(LocalSubprocess);
    const subprocess = ctx.get("subprocess") as SubprocessPort | undefined;
    if (subprocess === undefined) throw new Error("dsh-web-backend: subprocess is unavailable");
    // Terminal methods take a DSH Agent, but use only its identity, session
    // directory, execution providers, and lifetime. One small adapter per local
    // Session supplies exactly those; no Agent runtime is mounted.
    let terminalController:
      | {
          list(sessionId: string): readonly unknown[];
          hasActiveTerminals?(sessionId: string): boolean;
        }
      | undefined;
    const spawningTerminals = new Map<string, number>();
    const hasLiveTerminals = (id: string): boolean =>
      (terminalController?.hasActiveTerminals
        ? terminalController.hasActiveTerminals(id)
        : (terminalController?.list(id).length ?? 0) > 0) || (spawningTerminals.get(id) ?? 0) > 0;
    const resolvedAt = new Map<string, number>();
    const isEvictionProtected = (id: string): boolean =>
      hasLiveTerminals(id) || Date.now() - (resolvedAt.get(id) ?? 0) < AGENT_RESOLVE_GRACE_MS;
    const disposeAgentLifetime = (id: string, lifetime: Context): void => {
      agentLifetimes.delete(id);
      resolvedAt.delete(id);
      void lifetime.fiber.dispose().catch(() => undefined);
    };
    const agentFor = (sessionId: string): SessionAgent | undefined => {
      const cwd = options.threadWorkspace(sessionId);
      if (cwd === undefined) {
        const stale = agentLifetimes.get(sessionId);
        if (stale !== undefined && !hasLiveTerminals(sessionId)) {
          disposeAgentLifetime(sessionId, stale);
        }
        return undefined;
      }
      let lifetime = agentLifetimes.get(sessionId);
      if (lifetime !== undefined) {
        agentLifetimes.delete(sessionId);
        agentLifetimes.set(sessionId, lifetime);
      } else {
        if (agentLifetimes.size >= MAX_AGENT_LIFETIMES) {
          for (const [candidateId, candidate] of [...agentLifetimes]) {
            if (
              options.threadWorkspace(candidateId) === undefined &&
              !hasLiveTerminals(candidateId)
            ) {
              disposeAgentLifetime(candidateId, candidate);
            }
          }
          for (const [candidateId, candidate] of [...agentLifetimes]) {
            if (agentLifetimes.size < MAX_AGENT_LIFETIMES) break;
            // Protected contexts may keep the cache briefly above its soft bound.
            if (isEvictionProtected(candidateId)) continue;
            disposeAgentLifetime(candidateId, candidate);
          }
        }
        lifetime = new Context();
        const port: SubprocessPort = {
          terminalEnvironment: (signal) => subprocess.terminalEnvironment(signal),
          resolveExecutable: (path, environment, signal) =>
            subprocess.resolveExecutable(path, environment, signal),
          spawnTerminal: async (spec) => {
            spawningTerminals.set(sessionId, (spawningTerminals.get(sessionId) ?? 0) + 1);
            try {
              return await subprocess.spawnTerminal(spec);
            } finally {
              const remaining = (spawningTerminals.get(sessionId) ?? 1) - 1;
              if (remaining <= 0) spawningTerminals.delete(sessionId);
              else spawningTerminals.set(sessionId, remaining);
            }
          },
        };
        lifetime.provide("subprocess", port);
        lifetime.provide("sandboxPolicy", sandboxPolicy);
        lifetime.provide("workingDirectory", workingDirectory);
        agentLifetimes.set(sessionId, lifetime);
      }
      resolvedAt.set(sessionId, Date.now());
      return { id: sessionId, session: { id: sessionId, header: { cwd } }, ctx: lifetime };
    };
    ctx.typert.lookups.register("agent", {
      parameter: "agent",
      wire: "agentId",
      hostTypeSymbol: "@deepseek-ai/dsh-agent#Agent",
      wireTypeSymbol: "@deepseek-ai/dsh-session/types#SessionId",
      resolve: agentFor,
    });
    await ctx.plugin(TerminalController);
    terminalController = ctx.get("terminalController") as
      | {
          list(sessionId: string): readonly unknown[];
          hasActiveTerminals?(sessionId: string): boolean;
        }
      | undefined;
    // Register the generated Host descriptors so the gateway never derives wire
    // field names from bundled JavaScript parameter names.
    ctx.typert.register(WorkspaceFilesTypert);
    ctx.typert.register(OfficeToPdfTypert);
    ctx.typert.register(TerminalTypert);
  } catch (error) {
    await ctx.fiber.dispose().catch(() => undefined);
    throw error;
  }
  const connection = ctx.get("connection") as HostConnectionService | undefined;
  const gateway = ctx.get("typertGateway") as GatewayService | undefined;
  const officeToPdf = ctx.get("officeToPdf") as OfficeToPdfService | undefined;
  if (connection === undefined || gateway === undefined || officeToPdf === undefined) {
    await ctx.fiber.dispose();
    throw new Error("dsh-web-backend: the gateway mounted without required services");
  }
  const handler = connection.createSharedFetchHandler("/api");
  return {
    handles: (endpoint: string): boolean =>
      NAMESPACES.some((name) => endpoint.startsWith(`${name}/`)),
    fetch: (request: Request): Promise<Response> => handler.fetch(request),
    openStream: (
      endpoint: string,
      args: Readonly<Record<string, unknown>>,
      signal: AbortSignal,
      input?: DshStreamInput,
    ): Promise<AsyncIterable<unknown>> =>
      gateway.wireStream.open(
        endpoint,
        { args },
        input?.items ?? emptyUplink(),
        undefined,
        signal,
        input?.window,
      ),
    failure: (error: unknown): DshRemoteFailure => gateway.wireStream.failure(error),
    convertOffice: (request: OfficeToPdfRequest, signal: AbortSignal): Promise<OfficeToPdfResult> =>
      officeToPdf.convert(request, signal),
    loadPlugins: (options) => mountWebPlugins(ctx, options),
    close: async (): Promise<void> => {
      await ctx.fiber.dispose().catch(() => undefined);
      const lifetimes = [...agentLifetimes.values()];
      agentLifetimes.clear();
      for (const lifetime of lifetimes) await lifetime.fiber.dispose().catch(() => undefined);
    },
  };
}
