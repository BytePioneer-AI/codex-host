/** Access token RPCs, available when authentication is enabled. */
import type {
  WebAccessRouteKind,
  WebAccessState,
  WebTailscaleState,
} from "@codexhost/shared-contracts";
import { z } from "zod";
import { setTailscaleServe } from "./tailscale-serve.ts";

import type { AccessTokenStore } from "./access-tokens.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";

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
    activeRoutes?(): WebAccessRouteKind[];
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
  rpc.register("codexhost/accessTokenGet", async (): Promise<WebAccessState> => {
    const store = managedAccessTokens(tokens);
    return { ...store.current(), ...(await listener.access()) };
  });
  rpc.register(
    "codexhost/accessTokenRegenerate",
    async (_args, context): Promise<WebAccessState> => {
      const store = managedAccessTokens(tokens);
      // A browser may be signed in with the token it replaces; keep its response open and rotate
      // its cookie so the caller stays signed in while every other session is revoked.
      context.auth?.release();
      const next = store.regenerate(
        context.afterResponse ? { afterResponse: context.afterResponse } : undefined,
      );
      context.auth?.renewCookie?.(next.secret);
      return { ...next, ...(await listener.access()) };
    },
  );
}
