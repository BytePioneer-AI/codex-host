/** `/api/peer/v1/*` HTTP route dispatcher extracted from `main.ts`. */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebNetworkAccessUrl } from "@codexhost/shared-contracts";
import type { PeerQuotaTarget } from "./device-quota.ts";
import { LOCAL_CREDENTIAL } from "./auth.ts";
import {
  bindingRequest,
  summarizeBindingError,
  type PeerAccountTarget,
} from "./peer-account-target.ts";
import { isDirectLoopbackSocket } from "./request-trust.ts";
import { compressResponse } from "./compression.ts";
import { servePeerAttachments, type PeerAttachmentsDeps } from "./peer-attachments-http.ts";
import { servePeerDelegation, type PeerDelegationHttpDeps } from "./peer-delegation-http.ts";
import { servePeerComputer, type PeerComputerService } from "./peer-computer-http.ts";
import { DEFAULT_PEER_CAPABILITIES, peerEndpoint, PeerEndpointError } from "./peer-manifest.ts";
import { servePeerPairing } from "./peer-pairing-http.ts";
import { collectPeerShareOrigins } from "./peer-pairing.ts";
import type { PeerHostManager } from "./peer-host-manager.ts";
import { isPeerSidebarBrowserEnabled } from "./peer-sidebar-browser-server.ts";
import {
  isPeerTerminalsEnabled,
  servePeerTerminalsRpc,
  type PeerTerminalsDsh,
} from "./peer-terminals-http.ts";
import type { createPeerUpdateController } from "./peer-update-http.ts";
import {
  servePeerWorkspaceFiles,
  type PeerWorkspaceFilesDeps,
} from "./peer-workspace-files-http.ts";
import { servePeerGitReadonly, type PeerGitReadonlyBackend } from "./peer-git-readonly-http.ts";
import type { Workspaces } from "./workspaces.ts";
import type { RpcRegistry } from "./transport.ts";

export interface PeerV1HandlerDeps {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly url: string;
  readonly pathname: string;
  readonly credential: string | undefined;
  readonly hasAuth: boolean;
  readonly sameOrigin: boolean;
  readonly serverVersion: string;
  readonly localHostname?: (() => string) | undefined;
  readonly peerManager: PeerHostManager;
  readonly accountTarget?: PeerAccountTarget | undefined;
  readonly peerQuotaTarget?: PeerQuotaTarget | undefined;
  readonly peerUpdateController: ReturnType<typeof createPeerUpdateController>;
  readonly peerPairingEnabled: boolean;
  readonly peerDelegationSupported: boolean;
  /** Controlled-side Computer Use; absent where the platform or build has none. */
  readonly peerComputer?: PeerComputerService | undefined;
  readonly chHost: NonNullable<PeerDelegationHttpDeps["chHost"]>;
  readonly sessions: PeerAttachmentsDeps["sessions"] & {
    ensureLocalWorkspaceRoot(threadId: string, signal?: AbortSignal): Promise<string | undefined>;
  };
  readonly files: PeerAttachmentsDeps["files"];
  readonly images: PeerAttachmentsDeps["images"];
  readonly rpc: RpcRegistry;
  readonly workspaces: Workspaces;
  readonly webGit?: PeerGitReadonlyBackend | undefined;
  readonly dsh: (NonNullable<PeerWorkspaceFilesDeps["dsh"]> & PeerTerminalsDsh) | undefined;
  readonly searchCache: NonNullable<PeerWorkspaceFilesDeps["searchCache"]>;
  readonly resolveTerminalWorkspaceRoot: (
    scopeId: string,
    signal?: AbortSignal,
  ) => Promise<string | undefined>;
  readonly resolvePeerEpoch: () => Promise<string | undefined>;
  readonly readNetworkUrls: () => Promise<readonly WebNetworkAccessUrl[]>;
  readonly readBody: (
    request: IncomingMessage,
    response: ServerResponse,
  ) => Promise<string | undefined>;
}

export async function servePeerV1Request(deps: PeerV1HandlerDeps): Promise<void> {
  const { request, response, url, pathname, peerManager } = deps;
  if (deps.credential === undefined) {
    response.writeHead(401).end();
    return;
  }
  if (!deps.sameOrigin) {
    response.writeHead(403).end();
    return;
  }
  const peerRoute = pathname.slice("/api/peer/v1/".length);
  if (peerRoute === "peers" || peerRoute === "peers/ssh-prepare") {
    await servePeerPairing(request, response, peerManager, peerRoute, deps.credential);
    return;
  }
  if (peerRoute === "update") {
    await deps.peerUpdateController.serve(request, response);
    return;
  }
  const sendPeerJson = async (status: number, value: unknown): Promise<void> => {
    const contentType = "application/json; charset=utf-8";
    const compressed = await compressResponse(
      Buffer.from(JSON.stringify(value)),
      contentType,
      request.headers["accept-encoding"],
    );
    if (response.destroyed || response.writableEnded || response.headersSent) return;
    response
      .writeHead(status, {
        "content-type": contentType,
        "cache-control": "no-store",
        ...compressed.headers,
      })
      .end(compressed.body);
  };
  const peerAttachmentsAvailable = Boolean(deps.files && deps.images);
  const peerWorkspaceFilesAvailable = Boolean(deps.dsh);
  const peerGitReadonlyAvailable = Boolean(deps.webGit);
  const peerTerminalsAvailable = isPeerTerminalsEnabled(deps.dsh);
  const peerDelegationAvailable =
    process.env.CODEXHOST_DISABLE_PEER_DELEGATION !== "1" && deps.peerDelegationSupported;
  if (peerRoute === "terminals/rpc") {
    await servePeerTerminalsRpc(request, response, {
      enabled: peerTerminalsAvailable,
      ...(deps.dsh ? { dsh: deps.dsh } : {}),
      resolveTerminalWorkspaceRoot: deps.resolveTerminalWorkspaceRoot,
    });
    return;
  }
  if (peerRoute === "computer") {
    if (
      !deps.hasAuth ||
      deps.credential === LOCAL_CREDENTIAL ||
      deps.credential.startsWith("project:")
    ) {
      request.resume();
      response.writeHead(403).end();
      return;
    }
    if (!deps.peerComputer) {
      await sendPeerJson(404, { error: "Computer use is unavailable on this Host" });
      return;
    }
    await servePeerComputer(request, response, deps.peerComputer);
    return;
  }
  if (peerRoute === "delegation") {
    await servePeerDelegation(request, response, {
      enabled: peerDelegationAvailable,
      chHost: deps.chHost,
      credential: deps.credential,
    });
    return;
  }
  if (
    peerRoute === "uploads" ||
    peerRoute === "prompt" ||
    peerRoute === "file" ||
    peerRoute === "group-attachments/upload" ||
    peerRoute === "group-attachments/image" ||
    peerRoute === "group-attachments/download"
  ) {
    if (!peerAttachmentsAvailable) {
      await sendPeerJson(404, { error: "Peer attachments unavailable" });
      return;
    }
    await servePeerAttachments(request, response, peerRoute, {
      sessions: deps.sessions,
      files: deps.files,
      images: deps.images,
      rpc: deps.rpc,
    });
    return;
  }
  if (peerRoute === "git/rpc") {
    await servePeerGitReadonly(request, response, {
      enabled: peerGitReadonlyAvailable,
      webGit: deps.webGit,
      resolveWorkspaceRoot: (threadId, signal) =>
        deps.sessions.ensureLocalWorkspaceRoot(threadId, signal),
    });
    return;
  }
  if (
    peerRoute === "workspace-files/rpc" ||
    peerRoute === "workspace-files/download" ||
    peerRoute === "workspace-files/search"
  ) {
    const route =
      peerRoute === "workspace-files/rpc"
        ? "rpc"
        : peerRoute === "workspace-files/download"
          ? "download"
          : "search";
    await servePeerWorkspaceFiles(request, response, route, {
      resolveWorkspaceRoot: (threadId, signal) =>
        deps.sessions.ensureLocalWorkspaceRoot(threadId, signal),
      ...(deps.dsh ? { dsh: deps.dsh } : {}),
      searchCache: deps.searchCache,
    });
    return;
  }
  try {
    const body = request.method === "GET" ? "{}" : await deps.readBody(request, response);
    if (body === undefined) return;
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(body);
    } catch {
      throw new PeerEndpointError(400, "Invalid JSON request body");
    }
    if (peerRoute === "account/quota") {
      if (
        !deps.peerQuotaTarget ||
        request.method !== "POST" ||
        !deps.hasAuth ||
        deps.credential === LOCAL_CREDENTIAL ||
        !request.headers.authorization?.startsWith("Bearer ")
      ) {
        throw new PeerEndpointError(403, "Peer authentication required");
      }
      const snapshot = await deps.peerQuotaTarget(parsedBody).catch(() => undefined);
      if (!snapshot) throw new PeerEndpointError(403, "Device quota unavailable");
      await sendPeerJson(200, snapshot);
      return;
    }
    if (peerRoute === "account/bind") {
      if (!deps.accountTarget) throw new PeerEndpointError(404, "Unsupported account binding");
      if (
        request.method !== "POST" ||
        !deps.hasAuth ||
        deps.credential === LOCAL_CREDENTIAL ||
        !request.headers.authorization?.startsWith("Bearer ") ||
        !isDirectLoopbackSocket(request)
      )
        throw new PeerEndpointError(403, "SSH peer authentication required");
      const parsed = bindingRequest.safeParse(parsedBody);
      if (!parsed.success) throw new PeerEndpointError(400, "Invalid account binding request");
      const controller = new AbortController();
      response.once("close", () => {
        if (!response.writableFinished) controller.abort();
      });
      if (response.destroyed) return;
      const result = await deps
        .accountTarget(parsed.data, deps.credential, controller.signal)
        .catch((error: unknown) => {
          console.warn(
            "[remote-peers] /api/peer/v1/account/bind failed:",
            summarizeBindingError(error),
          );
          return { state: "error", code: "failed" };
        });
      await sendPeerJson(200, result);
      return;
    }
    const peerComputerEnabled = (await deps.peerComputer?.enabled()) === true;
    const result = await peerEndpoint(
      request.method ?? "",
      new URL(url, "http://localhost"),
      parsedBody,
      deps.workspaces,
      deps.rpc,
      await deps.resolvePeerEpoch(),
      deps.serverVersion,
      {
        attachments: peerAttachmentsAvailable,
        groupAttachments: peerAttachmentsAvailable,
        workspaceFiles: peerWorkspaceFilesAvailable,
        gitReadonly: peerGitReadonlyAvailable,
        officePreview: peerWorkspaceFilesAvailable,
        terminals: peerTerminalsAvailable,
        delegation: peerDelegationAvailable,
        peerPairing: deps.peerPairingEnabled,
        sshAccountBinding: deps.accountTarget !== undefined,
        ...DEFAULT_PEER_CAPABILITIES,
        selfUpdate: Boolean(deps.chHost.realtime),
        portForward: deps.hasAuth,
        sidebarBrowser: isPeerSidebarBrowserEnabled(deps.hasAuth),
        computerUse: peerComputerEnabled,
        computerPublicKey: (await deps.peerComputer?.identity())?.publicKey,
        hostname: deps.localHostname?.(),
        nodeId: peerManager.selfNodeId(),
        peerNodes: peerManager.peerNodes(),
        getShareOrigins: async () =>
          collectPeerShareOrigins(await deps.readNetworkUrls()).slice(0, 16),
      },
    );
    await sendPeerJson(200, result);
  } catch (error) {
    if (error instanceof PeerEndpointError) {
      await sendPeerJson(error.status, { error: error.message });
    } else {
      console.error("[remote-peers] unexpected /api/peer/v1 error:", error);
      await sendPeerJson(500, { error: "Internal peer endpoint error" });
    }
  }
}
