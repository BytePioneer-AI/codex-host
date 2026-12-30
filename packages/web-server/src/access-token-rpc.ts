/** Access token RPCs, available when authentication is enabled. */
import {
  webAccessRouteKind,
  webAccessRouteKindSchema,
  type WebAccessRouteKind,
  type WebAccessState,
  type WebTailscaleState,
} from "@codexhost/shared-contracts";
import { z } from "zod";
import { setTailscaleServe } from "./tailscale-serve.ts";

import type { AccessTokenStore } from "./access-tokens.ts";
import { RpcError, type RpcContext, type RpcRegistry } from "./transport.ts";
import type { Workspaces } from "./workspaces.ts";

function requireOwner(context: RpcContext): void {
  if (!context.auth?.local || context.relay)
    throw new RpcError("auth/local-required", "Project sharing requires local access.");
}

export function managedAccessTokens(tokens: AccessTokenStore | undefined): AccessTokenStore {
  if (tokens === undefined)
    throw new RpcError("auth/disabled", "Authentication is not enabled", {});
  return tokens;
}

/**
 * @param rpc - the registry to extend.
 * @param tokens - the token store; undefined when the server runs with `--no-auth`.
 * @param listener - the listening port and the addresses other devices can use.
 */
export function registerAccessTokenRpc(
  rpc: RpcRegistry,
  tokens: AccessTokenStore | undefined,
  listener: {
    port(): number;
    projects?: { workspaces: Workspaces; pairingUrl(secret: string): string | undefined };
    activeRoutes?(): WebAccessRouteKind[];
    routeAccess?(
      preferred?: WebAccessRouteKind | null,
    ): Promise<Pick<WebAccessState, "networkUrls" | "relay">>;
    access(): Promise<
      Pick<
        WebAccessState,
        "networkUrls" | "directCandidates" | "tailscale" | "background" | "relay"
      >
    >;
    onTailscaleState?: (state: WebTailscaleState) => void;
    setTailscaleServe?: (
      port: number,
      enabled: boolean,
    ) => Promise<{ state: WebTailscaleState; error?: string }>;
  },
): void {
  tokens?.onProjectSharingChanged((enabled) =>
    listener.projects?.workspaces.setProjectSharing(enabled),
  );
  rpc.register("codexhost/tailscaleServeSet", async (args) => {
    managedAccessTokens(tokens);
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(args);
    const result = await (listener.setTailscaleServe ?? setTailscaleServe)(
      listener.port(),
      enabled,
    );
    if (result.error === undefined || result.state.status !== "error") {
      listener.onTailscaleState?.(result.state);
    }
    return result;
  });
  // Keep the strict token replies compatible with older clients. A route refresh needs
  // neither the secret nor the network and autostart probes performed by access().
  rpc.register("codexhost/accessRoutesGet", () => {
    managedAccessTokens(tokens);
    return listener.activeRoutes?.() ?? [];
  });
  async function projectAddress(preferred: WebAccessRouteKind | null) {
    const { networkUrls, relay } = await (listener.routeAccess ?? listener.access)(preferred);
    if (!preferred) return { address: networkUrls[0], relay };
    const address = networkUrls.find(
      ({ kind }) => webAccessRouteKind(kind, relay?.kind) === preferred,
    );
    if (!address)
      throw new RpcError(
        "project-share/route-unavailable",
        "The selected project link channel is unavailable. Choose another in Remote Access.",
      );
    return { address, relay };
  }
  rpc.register("codexhost/projectSharingSet", async (args, context) => {
    requireOwner(context);
    const store = managedAccessTokens(tokens);
    if ("route" in args) {
      const { route } = z
        .object({ route: webAccessRouteKindSchema.nullable() })
        .strict()
        .parse(args);
      if (route) await projectAddress(route);
      store.projectLinkRoute = route;
      return { enabled: store.projectSharing };
    }
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(args);
    if (enabled && !(await (listener.routeAccess ?? listener.access)()).networkUrls.length)
      throw new RpcError("project-share/unavailable", "Enable remote access first.");
    store.setProjectSharing(enabled);
    return { enabled: store.projectSharing };
  });
  rpc.register("codexhost/projectLinkRevoke", async (args, context) => {
    requireOwner(context);
    const { id } = z.object({ id: z.string().uuid() }).strict().parse(args);
    if (!managedAccessTokens(tokens).revokeProjectLink(id))
      throw new RpcError("project-share/not-found", "This project link no longer exists.");
    return { revoked: true };
  });
  rpc.register("codexhost/projectLink", async (args, context) => {
    requireOwner(context);
    const store = managedAccessTokens(tokens);
    const { workspaceId, id } = z
      .object({ workspaceId: z.string().min(1), id: z.string().uuid().optional() })
      .strict()
      .parse(args);
    const { address, relay } = await projectAddress(store.projectLinkRoute);
    const workspace = listener.projects?.workspaces
      .list()
      .find((item) => item.workspaceId === workspaceId);
    if (!workspace || workspace.remote || !workspace.path || !address)
      throw new RpcError(
        "project-share/unavailable",
        "A local project and an active route are required.",
      );
    const secret = store.projectSecret(workspaceId, workspace.title, id);
    if (!secret) throw new RpcError("project-share/disabled", "Project sharing is disabled.");
    if (address.kind === "relay" && (relay?.state.protocol === "v2" || relay?.protocol === "v2")) {
      const url = listener.projects?.pairingUrl(secret);
      if (!url) throw new RpcError("project-share/unavailable", "Relay is not connected.");
      return { url };
    }
    const url = new URL(address.url);
    url.hash = new URLSearchParams({ token: secret }).toString();
    return { url: url.href };
  });
  function projectState(store: AccessTokenStore, context: RpcContext, includeRoute: unknown) {
    if (!context.auth?.local || context.relay) return {};
    const links = store.projectLinks();
    const titles = new Map(
      links.length
        ? listener.projects?.workspaces.list().map((w) => [w.workspaceId, w.title] as const)
        : [],
    );
    return {
      projectSharing: store.projectSharing,
      ...(includeRoute === true ? { projectLinkRoute: store.projectLinkRoute } : {}),
      projectLinks: links.map((link) => ({
        ...link,
        title: titles.get(link.workspaceId) ?? link.title,
      })),
    };
  }
  rpc.register("codexhost/accessTokenGet", async (args, context): Promise<WebAccessState> => {
    const store = managedAccessTokens(tokens);
    return {
      ...store.current(),
      ...(await listener.access()),
      ...projectState(store, context, args.includeProjectLinkRoute),
    };
  });
  rpc.register(
    "codexhost/accessTokenRegenerate",
    async (args, context): Promise<WebAccessState> => {
      const store = managedAccessTokens(tokens);
      // A browser may be signed in with the token it replaces; keep its response open and rotate
      // its cookie so the caller stays signed in while every other session is revoked.
      context.auth?.release();
      const next = store.regenerate(
        context.afterResponse ? { afterResponse: context.afterResponse } : undefined,
      );
      context.auth?.renewCookie?.(next.secret);
      return {
        ...next,
        ...(await listener.access()),
        ...projectState(store, context, args.includeProjectLinkRoute),
      };
    },
  );
}
