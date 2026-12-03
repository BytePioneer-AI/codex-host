import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import { managedAccessTokens } from "../access-token-rpc.ts";
import type { AccessTokenStore } from "../access-tokens.ts";
import { LOCAL_CREDENTIAL } from "../auth.ts";
import { RpcError, type RpcRegistry } from "../transport.ts";
import {
  webRelayHostSchema,
  webRelayKindSchema,
  webRelayNameSchema,
} from "@codexhost/shared-contracts";
import type { RemoteRelay } from "./state.ts";
import { relayHost } from "./settings.ts";

export const RELAY_PAIR_METHOD = "codexhost/relayPair";
export const RELAY_PAIR_TIMEOUT_MS = 60_000;

export function registerRelayRpc(
  rpc: RpcRegistry,
  tokens: AccessTokenStore | undefined,
  relay: RemoteRelay,
): void {
  rpc.register("codexhost/relaySet", (args) => {
    managedAccessTokens(tokens);
    const { enabled, name, invite, kind, host } = z
      .object({
        enabled: z.boolean(),
        kind: webRelayKindSchema.optional(),
        host: webRelayHostSchema.optional(),
        name: webRelayNameSchema.optional(),
        invite: z.string().optional(),
      })
      .strict()
      .refine((value) => value.host === undefined || value.kind === "self-hosted", {
        message: "A control hostname can only be set for the self-hosted relay",
      })
      .refine(
        (value) =>
          (value.kind ?? relay.access.kind) === "self-hosted" ||
          value.name === undefined ||
          /^(?:[a-z0-9]{4,20})?$/.test(value.name),
        {
          path: ["name"],
          message: "Official address names must be 4–20 lowercase letters or digits",
        },
      )
      .parse(args);
    relay.setEnabled(
      enabled,
      name === undefined && invite === undefined
        ? undefined
        : { name: name ?? "", invite: invite ?? "" },
      { kind, host },
    );
    return relay.state;
  });
}

export function registerRelayPairRpc(
  rpc: RpcRegistry,
  tokens: AccessTokenStore | undefined,
  relay: RemoteRelay,
): void {
  const input = z.strictObject({ host: webRelayHostSchema.optional() });
  rpc.register(RELAY_PAIR_METHOD, async (args, context) => {
    if (context.auth?.credential !== LOCAL_CREDENTIAL || !context.auth.local || context.relay)
      throw new RpcError("auth/local-required", "Web pairing requires direct local access", {});
    const store = managedAccessTokens(tokens);
    const parsed = input.safeParse(args);
    if (!parsed.success)
      throw new RpcError("relay/invalid-host", "--relay requires a DNS hostname", {});

    const selectedHost = relay.ensureForPairing(parsed.data.host);
    const deadline = performance.now() + RELAY_PAIR_TIMEOUT_MS;
    while (!context.signal?.aborted) {
      const { state, enabled, kind, customHost } = relay.access;
      if (state.status === "off" || state.status === "stopped")
        throw new RpcError(
          "relay/unavailable",
          `Relay is ${state.status}${state.reason ? ` (${state.reason})` : ""}. Check Connect Devices.`,
          state.reason ? { reason: state.reason } : {},
        );
      if (!enabled || relayHost({ relayKind: kind, relayHost: customHost }) !== selectedHost)
        throw new RpcError(
          "relay/changed",
          "Relay settings changed during pairing. Try again.",
          {},
        );
      if (state.status === "connected") return { url: state.url, token: store.current().secret };
      if (state.status === "missing-certificate" && state.certificate.failure)
        throw new RpcError(
          "relay/certificate",
          `Relay TLS certificate is not ready. Check Connect Devices (retry time: ${state.certificate.failure.retryAt}).`,
          {},
        );
      if (performance.now() >= deadline)
        throw new RpcError(
          "relay/timeout",
          `Relay did not become ready within 60 seconds (${state.status}). Check Connect Devices or try again.`,
          {},
        );
      await delay(500, undefined, { signal: context.signal }).catch((error: unknown) => {
        if (!context.signal?.aborted) throw error;
      });
    }
  });
}
