/** Authenticated original-file downloads and local desktop handoff. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, isAbsolute, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { workspaceRootPathKey } from "@codexhost/shared-contracts";
import { requestOf } from "./store.ts";
import { RpcError, type RpcContext, type RpcRegistry } from "./transport.ts";
import type { ProjectAccess } from "./project-access.ts";
import type { AccessTokenStore } from "./access-tokens.ts";
import type { CredentialConnections } from "./auth.ts";
import type { ChSessions } from "./ch-sessions.ts";

const DOWNLOAD_TICKET_TTL_MS = 60_000;
const MAX_DOWNLOAD_TICKETS_PER_OWNER = 256;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const UNC_OR_DEVICE_PATH_PATTERN = /^[\\/]{2}/u;

export interface WorkspaceDownloadGrant {
  readonly sessionId: string;
  readonly path: string;
  readonly owner?: string;
}

interface StoredDownloadTicket extends WorkspaceDownloadGrant {
  readonly expiresAt: number;
}

/**
 * Short-lived, file-scoped download tickets for browsers (such as iOS standalone PWA modal sheets)
 * that open file downloads in an isolated view without sharing the app's session cookies.
 */
export class WorkspaceDownloadTickets {
  private readonly tickets = new Map<string, StoredDownloadTicket>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(input: WorkspaceDownloadGrant): string {
    const current = this.now();
    this.prune(current, input.owner);
    const token = randomBytes(32).toString("base64url");
    this.tickets.set(token, {
      ...input,
      expiresAt: current + DOWNLOAD_TICKET_TTL_MS,
    });
    return token;
  }

  resolve(token: string): WorkspaceDownloadGrant | undefined {
    const entry = this.tickets.get(token);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.tickets.delete(token);
      return undefined;
    }
    return {
      sessionId: entry.sessionId,
      path: entry.path,
      ...(entry.owner !== undefined ? { owner: entry.owner } : {}),
    };
  }

  /** Ticket-only requests bypass the normal auth gate, including its revocation tracking. */
  redeem(
    token: string,
    response: ServerResponse,
    tokens: AccessTokenStore | undefined,
    connections: CredentialConnections,
  ): WorkspaceDownloadGrant | undefined {
    // Sync before lookup. A different Web process may even have reissued the same project.
    if (this.tickets.has(token)) tokens?.sync();
    const grant = this.resolve(token);
    if (grant === undefined) {
      response
        .writeHead(401, { "content-type": "text/plain", "cache-control": "no-store" })
        .end("download link expired");
    } else if (grant.owner) connections.track(grant.owner, response);
    return grant;
  }

  revokeOwner(owner: string): void {
    for (const [token, entry] of this.tickets) {
      if (entry.owner === owner) this.tickets.delete(token);
    }
  }

  private prune(current: number, owner?: string): void {
    let oldest: string | undefined;
    let count = 0;
    for (const [token, entry] of this.tickets) {
      if (entry.expiresAt <= current) this.tickets.delete(token);
      else if (entry.owner === owner) {
        oldest ??= token;
        count++;
      }
    }
    if (oldest && count >= MAX_DOWNLOAD_TICKETS_PER_OWNER) this.tickets.delete(oldest);
  }
}

/** One handler the Host desktop registers for a file, as the native launcher reports it. */
export interface WorkspaceFileApplication {
  readonly id: string;
  readonly name: string;
  readonly default: boolean;
  readonly icon: string | null;
}

const NATIVE_COMMAND_TIMEOUT_MS = 10_000;
const MAX_APPLICATION_LIST_BYTES = 4 * 1024 * 1024;
const ICON_DATA_URL_PATTERN = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/u;

/** Resolve a client-supplied absolute path to the real path the native launcher receives. */
async function nativeTarget(launcher: string, path: unknown): Promise<string> {
  if (!launcher || !isAbsolute(launcher))
    throw new RpcError("session/open-unavailable", "The native launcher is unavailable.");
  if (typeof path !== "string" || CONTROL_CHAR_PATTERN.test(path))
    throw new RpcError("gateway/bad-request", "An absolute path is required.");
  if (UNC_OR_DEVICE_PATH_PATTERN.test(path))
    throw new RpcError("gateway/bad-request", "UNC and device paths are not supported.");
  // Markdown links can spell Windows drive paths with a leading slash.
  const nativePath = process.platform === "win32" ? path.replace(/^\/(?=[a-z]:[/\\])/iu, "") : path;
  if (UNC_OR_DEVICE_PATH_PATTERN.test(nativePath) || !isAbsolute(nativePath))
    throw new RpcError("gateway/bad-request", "An absolute path is required.");
  return realpath(nativePath);
}

async function requireRegularFile(target: string): Promise<void> {
  const file = await open(target, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile())
      throw new RpcError("gateway/bad-request", "Only regular files can be opened.");
  } finally {
    await file.close();
  }
}

/** Run one launcher command; resolves with its stdout when it exits successfully in time. */
function runLauncher(
  launcher: string,
  args: readonly string[],
  options: { readonly detached?: boolean; readonly stdout?: boolean } = {},
): Promise<string | undefined> {
  const detached = options.detached === true;
  const child = spawn(launcher, args, {
    stdio: ["ignore", options.stdout ? "pipe" : "ignore", "ignore"],
    detached,
    windowsHide: !detached,
  });
  const chunks: Buffer[] = [];
  let size = 0;
  let overflow = false;
  child.stdout?.on("data", (chunk: Buffer) => {
    if (overflow) return;
    size += chunk.length;
    if (size > MAX_APPLICATION_LIST_BYTES) {
      overflow = true;
      child.kill("SIGKILL");
    } else {
      chunks.push(chunk);
    }
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  return new Promise<string | undefined>((resolve) => {
    let timedOut = false;
    child.on("error", () => resolve(undefined));
    child.once("close", (code) =>
      resolve(
        !timedOut && code === 0 && size <= MAX_APPLICATION_LIST_BYTES
          ? Buffer.concat(chunks).toString("utf8")
          : undefined,
      ),
    );
    timeout = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        resolve(undefined);
      }
    }, NATIVE_COMMAND_TIMEOUT_MS);
  }).finally(() => clearTimeout(timeout));
}

export type WorkspaceFileOpener = (
  path: unknown,
  action?: "reveal",
  application?: unknown,
) => Promise<{ opened: true }>;

export function isRemoteHostCaller(
  context: Pick<RpcContext, "relay" | "auth" | "loopback">,
): boolean {
  return (
    context.relay || (context.auth !== undefined ? !context.auth.local : context.loopback === false)
  );
}

export interface LocalWorkspaceRootLookup {
  get(workspaceId: string): { readonly remote?: unknown } | undefined;
  rootPathsOf(workspaceId: string): readonly string[];
}

/**
 * Open a registered local workspace root directory in the Host OS file manager.
 * Rejects remote/relayed callers, remote or unknown workspaces, and any path
 * that does not exactly match one of the workspace's registered root folders.
 */
export async function openRegisteredWorkspaceDirectory(
  workspaces: LocalWorkspaceRootLookup,
  args: Record<string, unknown>,
  context: Pick<RpcContext, "relay" | "auth" | "loopback">,
  openFile?: WorkspaceFileOpener,
): Promise<{ opened: true }> {
  if (isRemoteHostCaller(context)) {
    throw new RpcError(
      "workspace/open-unavailable",
      "Remote connections cannot open Host folders.",
    );
  }
  const request = requestOf<{ workspaceId?: unknown; path?: unknown }>(args);
  if (typeof request.workspaceId !== "string" || request.workspaceId.trim().length === 0) {
    throw new RpcError("gateway/bad-request", "A workspaceId is required.");
  }
  const workspaceId = request.workspaceId;
  if (workspaceId.startsWith("remote-workspace:")) {
    throw new RpcError(
      "workspace/open-unavailable",
      "Remote workspaces cannot be opened on the local Host.",
    );
  }
  const workspace = workspaces.get(workspaceId);
  if (!workspace) {
    throw new RpcError("workspace/not-found", `Unknown local workspace ${workspaceId}`, {
      workspaceId,
    });
  }
  if (workspace.remote) {
    throw new RpcError(
      "workspace/open-unavailable",
      "Remote workspaces cannot be opened on the local Host.",
    );
  }
  const roots = workspaces.rootPathsOf(workspaceId);
  if (roots.length === 0) {
    throw new RpcError("workspace/open-unavailable", "Workspace has no registered local folder.");
  }
  let targetRoot: string;
  if (request.path === undefined) {
    targetRoot = roots[0]!;
  } else {
    if (typeof request.path !== "string") {
      throw new RpcError("gateway/bad-request", "Invalid workspace folder path.");
    }
    const trimmed = request.path.trim();
    if (
      trimmed.length === 0 ||
      CONTROL_CHAR_PATTERN.test(trimmed) ||
      UNC_OR_DEVICE_PATH_PATTERN.test(trimmed)
    ) {
      throw new RpcError("gateway/bad-request", "Invalid workspace folder path.");
    }
    const normalizedInput =
      process.platform === "win32" ? trimmed.replace(/^\/(?=[a-z]:[/\\])/iu, "") : trimmed;
    if (UNC_OR_DEVICE_PATH_PATTERN.test(normalizedInput) || !isAbsolute(normalizedInput)) {
      throw new RpcError("gateway/bad-request", "Invalid workspace folder path.");
    }
    const requestedKey = workspaceRootPathKey(resolve(normalizedInput));
    const matched = roots.find((root) => workspaceRootPathKey(resolve(root)) === requestedKey);
    if (matched === undefined) {
      throw new RpcError(
        "workspace/open-unavailable",
        "Path is not a registered folder of this workspace.",
      );
    }
    targetRoot = matched;
  }
  if (!openFile) {
    throw new RpcError("workspace/open-unavailable", "The native launcher is unavailable.");
  }
  const resolvedRoot = resolve(targetRoot);
  const info = await stat(resolvedRoot).catch(() => undefined);
  if (!info?.isDirectory()) {
    throw new RpcError(
      "workspace/invalid-path",
      "The workspace folder does not exist or is not a directory.",
      { path: resolvedRoot },
    );
  }
  return openFile(resolvedRoot, undefined, undefined);
}

export function registerWorkspaceDirectoryOpen(
  rpc: Pick<RpcRegistry, "register">,
  workspaces: LocalWorkspaceRootLookup,
  openFile?: WorkspaceFileOpener,
): void {
  rpc.register("workspace/openDirectory", (args, context) =>
    openRegisteredWorkspaceDirectory(workspaces, args, context, openFile),
  );
}

export async function openWorkspaceFile(
  launcher: string,
  path: unknown,
  action?: "reveal",
  application?: unknown,
): Promise<{ opened: true }> {
  const target = await nativeTarget(launcher, path);
  if (
    application !== undefined &&
    (typeof application !== "string" ||
      application.length === 0 ||
      CONTROL_CHAR_PATTERN.test(application))
  )
    throw new RpcError("gateway/bad-request", "Invalid application identifier.");
  const info = await stat(target);
  if (action === "reveal" || application === undefined) {
    if (!info.isFile() && !info.isDirectory())
      throw new RpcError(
        "gateway/bad-request",
        action === "reveal"
          ? "Only regular files and directories can be revealed."
          : "Only regular files and directories can be opened.",
      );
  } else if (!info.isFile()) {
    throw new RpcError(
      "gateway/bad-request",
      "Only regular files can be opened with a selected application.",
    );
  }
  const args =
    action === "reveal"
      ? ["reveal-file", target]
      : application !== undefined
        ? ["open-file-with", application, target]
        : ["open-file", target];
  // DETACHED_PROCESS skips the console without passing SW_HIDE to Explorer.
  const opened =
    (await runLauncher(launcher, args, {
      detached:
        process.platform === "win32" &&
        (action === "reveal" || (application === undefined && info.isDirectory())),
    })) !== undefined;
  if (!opened)
    throw new RpcError(
      "session/open-failed",
      action === "reveal"
        ? "The system could not open the containing folder."
        : application !== undefined
          ? "The selected application could not open this file."
          : "The system could not open this file.",
    );
  return { opened: true };
}

/** List the applications the Host desktop registers for one regular file, default marked. */
export async function listWorkspaceFileApplications(
  launcher: string,
  path: unknown,
): Promise<WorkspaceFileApplication[]> {
  const target = await nativeTarget(launcher, path);
  await requireRegularFile(target);
  const stdout = await runLauncher(launcher, ["file-applications", target], { stdout: true });
  if (stdout === undefined)
    throw new RpcError(
      "session/open-failed",
      "The system could not list applications for this file.",
    );
  try {
    return parseFileApplications(JSON.parse(stdout));
  } catch {
    throw new RpcError(
      "session/open-failed",
      "The system returned an invalid application list for this file.",
    );
  }
}

/** Validate the launcher's application list; malformed entries reject the whole answer. */
export function parseFileApplications(value: unknown): WorkspaceFileApplication[] {
  if (!Array.isArray(value)) throw new Error("Invalid native application list");
  return value.map((entry: unknown) => {
    const app = entry as Partial<Record<keyof WorkspaceFileApplication, unknown>> | null;
    if (
      typeof app !== "object" ||
      app === null ||
      typeof app.id !== "string" ||
      app.id.length === 0 ||
      typeof app.name !== "string" ||
      typeof app.default !== "boolean" ||
      !(app.icon === null || (typeof app.icon === "string" && ICON_DATA_URL_PATTERN.test(app.icon)))
    )
      throw new Error("Invalid native application entry");
    return { id: app.id, name: app.name, default: app.default, icon: app.icon };
  });
}

export async function resolveLocalWorkspaceRoot(
  sessions: Pick<ChSessions, "fileWorkspaceRoot" | "ensureLocalWorkspaceRoot">,
  response: ServerResponse,
  sessionId: string,
): Promise<string | undefined> {
  if (!sessionId) return undefined;
  const cached = sessions.fileWorkspaceRoot(sessionId);
  if (cached !== undefined) return cached;
  const abort = new AbortController();
  const abortOnClose = () => {
    if (!response.writableEnded) abort.abort();
  };
  response.once("close", abortOnClose);
  try {
    await sessions.ensureLocalWorkspaceRoot(sessionId, abort.signal).catch(() => {});
  } finally {
    response.off("close", abortOnClose);
  }
  return sessions.fileWorkspaceRoot(sessionId);
}

export interface RemoteWorkspaceDownloadDelegate {
  issueDownloadTicket(
    response: ServerResponse,
    sessionId: string,
    path: string,
    tickets: WorkspaceDownloadTickets,
    owner?: string,
    request?: IncomingMessage,
  ): Promise<boolean>;
  downloadFile(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    grant?: WorkspaceDownloadGrant,
  ): Promise<boolean>;
}

function resolveLocalDownloadPath(
  root: string | undefined,
  path: string | null,
): string | undefined {
  if (
    root === undefined ||
    !path ||
    CONTROL_CHAR_PATTERN.test(path) ||
    UNC_OR_DEVICE_PATH_PATTERN.test(path)
  ) {
    return undefined;
  }
  const nativePath = process.platform === "win32" ? path.replace(/^\/(?=[a-z]:[/\\])/iu, "") : path;
  if (UNC_OR_DEVICE_PATH_PATTERN.test(nativePath)) return undefined;
  if (isAbsolute(nativePath)) return resolve(nativePath);
  if (!root) return undefined;
  return resolve(root, nativePath);
}

/** Verify the current target at issuance and redemption, even if a link changed in between. */
async function localDownloadTarget(
  response: ServerResponse,
  workspace: (sessionId: string) => string | undefined | Promise<string | undefined>,
  sessionId: string,
  path: string | null,
  project?: ProjectAccess,
): Promise<string | undefined> {
  const root = await workspace(sessionId);
  if (response.destroyed || response.writableEnded) return;
  const target = resolveLocalDownloadPath(root, path);
  if (!target) {
    response.writeHead(404).end();
    return;
  }
  if (!project) return target;
  const scoped = await project.resolveFile(sessionId, root, target);
  if (!scoped) response.writeHead(403).end();
  return scoped;
}

/** Issue a short-lived ticket scoped to one verified workspace file. */
export async function issueWorkspaceDownloadTicket(
  response: ServerResponse,
  body: string,
  workspace: (sessionId: string) => string | undefined | Promise<string | undefined>,
  tickets: WorkspaceDownloadTickets,
  owner?: string,
  remote?: RemoteWorkspaceDownloadDelegate,
  request?: IncomingMessage,
  project?: ProjectAccess,
): Promise<void> {
  response.setHeader("Cache-Control", "private, no-store");
  let sessionId = "";
  let path = "";
  try {
    const parsed = JSON.parse(body) as { sessionId?: unknown; path?: unknown };
    if (typeof parsed.sessionId === "string") sessionId = parsed.sessionId;
    if (typeof parsed.path === "string") path = parsed.path;
  } catch {
    response.writeHead(400, { "content-type": "text/plain" }).end("invalid json");
    return;
  }
  if (project && !project.includes(sessionId)) {
    response.writeHead(403).end();
    return;
  }
  if (
    remote &&
    (await remote.issueDownloadTicket(response, sessionId, path, tickets, owner, request))
  ) {
    return;
  }
  const target = await localDownloadTarget(response, workspace, sessionId, path, project);
  if (!target) return;
  let file;
  try {
    file = await open(target, constants.O_RDONLY | constants.O_NONBLOCK);
    const meta = await file.stat();
    if (!meta.isFile()) throw new Error("not a regular file");
    if (response.destroyed || response.writableEnded) return;
    const ticket = tickets.issue({
      sessionId,
      path,
      ...(owner !== undefined ? { owner } : {}),
    });
    response
      .writeHead(200, { "content-type": "application/json; charset=utf-8" })
      .end(JSON.stringify({ ticket, name: basename(path), size: meta.size }));
  } catch {
    if (!response.headersSent) response.writeHead(404).end();
    else response.destroy();
  } finally {
    await file?.close();
  }
}

function sanitizeAsciiFallbackFilename(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) {
    const stem = name
      .slice(0, dot)
      .replace(/[^\x20-\x7e]/gu, "")
      .replace(/["\\/;]/gu, "_")
      .replace(/^[.\s_]+|[.\s_]+$/gu, "");
    const ext = name.slice(dot + 1).replace(/[^A-Za-z0-9_-]/gu, "");
    const safeStem = stem && !/^\.+$/u.test(stem) ? stem : "download";
    return ext ? `${safeStem}.${ext}` : safeStem;
  }
  const safe = name
    .replace(/[^\x20-\x7e]/gu, "")
    .replace(/["\\/;]/gu, "_")
    .trim();
  return safe && !/^\.+$/u.test(safe) ? safe : "download";
}

/** Build an attachment Content-Disposition with both an ASCII fallback and RFC 5987 UTF-8 name. */
export function formatAttachmentContentDisposition(fileName: string): string {
  const clean = fileName.replace(/[\u0000-\u001f\u007f/\\]/gu, "").trim() || "download";
  const asciiFallback = sanitizeAsciiFallbackFilename(clean);
  const encoded = encodeURIComponent(clean).replace(
    /[!'()*]/gu,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

/** Download bytes without preview conversion or application-level size limits. */
export async function downloadWorkspaceFile(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  workspace: (sessionId: string) => string | undefined | Promise<string | undefined>,
  grant?: WorkspaceDownloadGrant,
  remote?: RemoteWorkspaceDownloadDelegate,
  project?: ProjectAccess,
): Promise<void> {
  response.setHeader("Cache-Control", "private, no-store");
  const sessionId = grant ? grant.sessionId : (url.searchParams.get("sessionId") ?? "");
  if (project && !project.includes(sessionId)) {
    response.writeHead(403).end();
    return;
  }
  if (remote && (await remote.downloadFile(request, response, url, grant))) {
    return;
  }
  const path = grant ? grant.path : url.searchParams.get("path");
  const target = await localDownloadTarget(response, workspace, sessionId, path, project);
  if (!target) return;
  let file;
  try {
    // Unscoped workspace previews also support absolute paths outside the cwd.
    file = await open(target, constants.O_RDONLY | constants.O_NONBLOCK);
    const meta = await file.stat();
    if (!meta.isFile()) throw new Error("not a regular file");
    const name = basename(target);
    response.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": formatAttachmentContentDisposition(name),
      "Content-Length": String(meta.size),
      "X-Content-Type-Options": "nosniff",
    });
    if (request.method === "HEAD" || meta.size === 0) response.end();
    else
      await pipeline(
        file.createReadStream({ autoClose: false, end: Math.max(0, meta.size - 1) }),
        response,
      );
  } catch {
    if (!response.headersSent) response.writeHead(404).end();
    else response.destroy();
  } finally {
    await file?.close();
  }
}
