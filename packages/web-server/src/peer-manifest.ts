import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { mkdir, readdir, realpath, stat } from "node:fs/promises";
import { resolve, dirname, join, isAbsolute } from "node:path";
import { ZodError } from "zod";
import * as c from "@codexhost/shared-contracts";
import type { Workspaces } from "./workspaces.ts";
import type { RpcRegistry } from "./transport.ts";
import { listWindowsDrives } from "./windows-drives.ts";

/** Structured client-safe error raised by `/api/peer/v1/*` handlers. */
export class PeerEndpointError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function isRealServerVersion(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed !== "0.0.0";
}

/** Resolve the advertised server version, preferring an injected release version and skipping placeholder `0.0.0`. */
export function resolveServerVersion(
  injected: string | undefined,
  candidateFiles: readonly string[],
): string {
  if (isRealServerVersion(injected)) return injected.trim();
  for (const candidate of candidateFiles) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { version?: unknown };
      if (isRealServerVersion(parsed.version)) return parsed.version.trim();
    } catch {
      /* Try next metadata candidate. */
    }
  }
  return "0.0.0";
}

function mapFsError(error: unknown, fallback: string): PeerEndpointError {
  if (error instanceof PeerEndpointError) return error;
  if (error instanceof ZodError)
    return new PeerEndpointError(400, "Invalid peer request parameters");
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return new PeerEndpointError(404, "Directory not found");
  if (code === "ENOTDIR") return new PeerEndpointError(400, "Path is not a directory");
  if (code === "EACCES" || code === "EPERM") return new PeerEndpointError(403, "Permission denied");
  if (code === "EEXIST") return new PeerEndpointError(409, "Directory already exists");
  return new PeerEndpointError(400, fallback);
}

export const DEFAULT_PEER_CAPABILITIES = {
  extensionUpdateTracking: true,
  groupMemberSidebarVisibility: true,
  groupSharedMemory: true,
  groupLeaderMode: true,
  groupLightweightMode: true,
  groupSharedMemoryMaxBytes: true,
  groupRoomAvatar: true,
  schedules: true,
  projectlessWorkspaces: true,
} satisfies Partial<PeerEndpointOptions>;

export interface PeerEndpointOptions {
  attachments?: boolean;
  groupAttachments?: boolean;
  workspaceFiles?: boolean;
  gitReadonly?: boolean;
  officePreview?: boolean;
  terminals?: boolean;
  delegation?: boolean;
  peerPairing?: boolean;
  sshAccountBinding?: boolean;
  extensionUpdateTracking?: boolean;
  groupMemberSidebarVisibility?: boolean;
  groupSharedMemory?: boolean;
  groupLeaderMode?: boolean;
  groupLightweightMode?: boolean;
  groupSharedMemoryMaxBytes?: boolean;
  groupRoomAvatar?: boolean;
  schedules?: boolean;
  selfUpdate?: boolean;
  projectlessWorkspaces?: boolean;
  portForward?: boolean;
  sidebarBrowser?: boolean;
  computerUse?: boolean;
  computerPublicKey?: string | undefined;
  relayV2?: boolean;
  nodeId?: string | undefined;
  /** Effective local computer display name (falls back to OS hostname when unset). */
  hostname?: string | undefined;
  peerNodes?: Record<string, string> | undefined;
  getShareOrigins?: () => Promise<readonly c.RemotePeerShareOrigin[]>;
}

export async function peerEndpoint(
  method: string,
  url: URL,
  body: unknown,
  workspaces: Workspaces,
  rpc: RpcRegistry,
  epoch: string | undefined,
  version: string,
  options?: PeerEndpointOptions,
) {
  const manifest = (shareOrigins?: readonly c.RemotePeerShareOrigin[]) => {
    if (!epoch) throw new PeerEndpointError(503, "Host realtime channel is not ready");
    const advertiseRelayV2 =
      options?.relayV2 === true ||
      (options?.relayV2 !== false &&
        (options?.getShareOrigins !== undefined || options?.peerPairing === true));
    const capabilities: c.RemotePeerCapabilities = {
      ...(options?.attachments ? { attachments: 1 } : {}),
      ...(options?.groupAttachments ? { groupAttachments: 1 } : {}),
      ...(options?.workspaceFiles ? { workspaceFiles: 1 } : {}),
      ...(options?.gitReadonly ? { gitReadonly: 1 } : {}),
      ...(options?.officePreview ? { officePreview: 1 } : {}),
      ...(options?.terminals ? { terminals: 1 } : {}),
      ...(options?.delegation ? { delegation: 1 } : {}),
      ...(options?.peerPairing ? { peerPairing: 1, sshPeerPairing: 1 } : {}),
      ...(options?.extensionUpdateTracking ? { extensionUpdateTracking: 1 } : {}),
      ...(options?.groupMemberSidebarVisibility ? { groupMemberSidebarVisibility: 1 } : {}),
      ...(options?.groupSharedMemory ? { groupSharedMemory: 1 } : {}),
      ...(options?.groupLeaderMode ? { groupLeaderMode: 1 } : {}),
      ...(options?.groupLightweightMode ? { groupLightweightMode: 1 } : {}),
      ...(options?.groupSharedMemoryMaxBytes ? { groupSharedMemoryMaxBytes: 1 } : {}),
      ...(options?.groupRoomAvatar ? { groupRoomAvatar: 1 } : {}),
      ...(options?.schedules ? { schedules: 1 } : {}),
      ...(options?.selfUpdate ? { selfUpdate: 1 } : {}),
      ...(options?.projectlessWorkspaces ? { projectlessWorkspaces: 1 } : {}),
      ...(options?.portForward ? { portForward: 1 } : {}),
      ...(options?.sidebarBrowser ? { sidebarBrowser: 1 } : {}),
      ...(options?.computerUse ? { computerUse: 1 } : {}),
      ...(advertiseRelayV2 ? { relayV2: 1 } : {}),
      ...(options?.sshAccountBinding ? { sshAccountBinding: 1 } : {}),
    };
    const osHostname = hostname();
    const effectiveHostname = options?.hostname?.trim().slice(0, 255) || osHostname;
    return c.remotePeerManifestSchema.parse({
      version,
      epoch,
      platform: process.platform,
      hostname: effectiveHostname,
      ...(effectiveHostname !== osHostname ? { defaultHostname: osHostname } : {}),
      homeDir: homedir(),
      ...(options?.computerPublicKey ? { computerPublicKey: options.computerPublicKey } : {}),
      ...(options?.nodeId !== undefined ? { nodeId: options.nodeId } : {}),
      ...(options?.peerNodes !== undefined ? { peerNodes: options.peerNodes } : {}),
      ...(shareOrigins !== undefined ? { shareOrigins } : {}),
      projects: workspaces
        .list()
        .filter((w) => !w.remote)
        .map((w) => ({ id: w.workspaceId, name: w.title, path: w.path, threadIds: w.sessionIds })),
      ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
    });
  };
  const route = url.pathname.slice("/api/peer/v1/".length);
  if (method === "GET" && route === "manifest") {
    return manifest(await options?.getShareOrigins?.());
  }
  if (route === "dirs" && method === "GET") {
    const rawPath = url.searchParams.get("path");
    if (rawPath !== null && rawPath.length > 0 && !isAbsolute(rawPath)) {
      throw new PeerEndpointError(400, "Directory path must be absolute");
    }
    const path = resolve(rawPath !== null && rawPath.length > 0 ? rawPath : homedir());
    try {
      const dirents = await readdir(path, { withFileTypes: true });
      const entries: { name: string; path: string; kind: "directory" }[] = [];
      for (const dirent of dirents) {
        const child = join(path, dirent.name);
        const isDir =
          dirent.isDirectory() ||
          (dirent.isSymbolicLink() &&
            (await stat(child).then(
              (stats) => stats.isDirectory(),
              () => false,
            )));
        if (isDir) entries.push({ name: dirent.name, path: child, kind: "directory" });
      }
      entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
      const candidateParent = dirname(path);
      const parentPath = candidateParent !== path ? candidateParent : null;
      const drives = await listWindowsDrives();
      return {
        path,
        parentPath,
        homeDir: homedir(),
        entries,
        ...(drives !== undefined ? { drives } : {}),
      };
    } catch (error) {
      throw mapFsError(error, "Unable to list directory");
    }
  }
  if (route === "dirs" && method === "POST") {
    let parentPath: string;
    let name: string;
    try {
      ({ parentPath, name } = c.remotePeerCreateDirParamsSchema.omit({ peerId: true }).parse(body));
    } catch (error) {
      throw mapFsError(error, "Invalid directory parameters");
    }
    if (name === "." || name === ".." || /[\\/\0]/u.test(name)) {
      throw new PeerEndpointError(400, "Invalid directory name");
    }
    if (!isAbsolute(parentPath)) {
      throw new PeerEndpointError(400, "Parent directory path must be absolute");
    }
    try {
      const resolvedParent = resolve(parentPath);
      const canonicalParent = await realpath(resolvedParent);
      const parentStats = await stat(canonicalParent);
      if (!parentStats.isDirectory())
        throw new PeerEndpointError(400, "Parent path is not a directory");
      await mkdir(join(canonicalParent, name));
      return { path: join(resolvedParent, name), name };
    } catch (error) {
      throw mapFsError(error, "Unable to create directory");
    }
  }
  if (route === "workspaces") {
    let workspaceId: string;
    let title: string | undefined;
    try {
      if (method === "POST") {
        const p = c.remotePeerCreateWorkspaceParamsSchema.omit({ peerId: true }).parse(body);
        if (!isAbsolute(p.path)) {
          throw new PeerEndpointError(400, "Workspace path must be absolute");
        }
        const canonicalPath = await realpath(resolve(p.path));
        const created = await rpc.dispatch("workspace/create", { args: { path: canonicalPath } });
        if (!created.ok) throw new PeerEndpointError(400, "Workspace mutation failed");
        const workspace = workspaces.byPath(canonicalPath);
        if (!workspace) throw new PeerEndpointError(404, "Unknown workspace");
        workspaceId = workspace.workspaceId;
        title = p.title;
      } else if (method === "PATCH") {
        ({ workspaceId, title } = c.remotePeerRenameWorkspaceParamsSchema
          .omit({ peerId: true })
          .parse(body));
      } else if (method === "DELETE") {
        ({ workspaceId } = c.remotePeerDeleteWorkspaceParamsSchema
          .omit({ peerId: true })
          .parse(body));
      } else {
        throw new PeerEndpointError(405, "Method not allowed");
      }
    } catch (error) {
      throw mapFsError(error, "Invalid workspace request");
    }
    if (!workspaces.get(workspaceId)) throw new PeerEndpointError(404, "Unknown workspace");
    if (title || method === "DELETE") {
      const reply = await rpc.dispatch(title ? "workspace/rename" : "workspace/delete", {
        args: { workspaceId, title },
      });
      if (!reply.ok) throw new PeerEndpointError(400, "Workspace mutation failed");
    }
    return { workspaceId, manifest: manifest() };
  }
  throw new PeerEndpointError(404, "Unknown peer endpoint");
}
