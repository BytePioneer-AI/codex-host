import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import { managedAccessTokens } from "../access-token-rpc.ts";
import type { AccessTokenStore } from "../access-tokens.ts";
import { LOCAL_CREDENTIAL } from "../auth.ts";
import { RpcError, type RpcRegistry } from "../transport.ts";
import {
  RELAY_MIGRATE_TO_V2_METHOD,
  relayMigrateToV2ParamsSchema,
  webRelayHostSchema,
  webRelayKindSchema,
  webRelayNameSchema,
  webRelayPinSchema,
  webRelayProtocolSchema,
  webRelayUrlSchema,
} from "@codexhost/shared-contracts";
import { peerManagerForRpc, type PeerHostManager } from "../peer-host-manager.ts";
import { runRelayV2Migration, type RelayV2MigrationRunOptions } from "./migration.ts";
import type { RemoteRelay } from "./state.ts";
import { relayHost, relayV2Url } from "./settings.ts";
import { parseRelayV2SetupLink } from "../remote-relay-v2/links.ts";

export const RELAY_PAIR_METHOD = "codexhost/relayPair";
export const RELAY_PAIR_TIMEOUT_MS = 60_000;

function resolveRelayV2Inputs(value: {
  relayUrl?: string | undefined;
  link?: string | undefined;
  accessKey?: string | undefined;
  pin?: string | undefined;
}): {
  relayUrl?: string | undefined;
  accessKey?: string | undefined;
  pin?: string | undefined;
} {
  const rawSource = value.link ?? value.relayUrl;
  const parsed = rawSource !== undefined ? parseRelayV2SetupLink(rawSource) : undefined;
  const relayUrl = parsed?.relayUrl;
  const accessKey = value.accessKey !== undefined ? value.accessKey : parsed?.accessKey;
  const pin = value.pin !== undefined ? value.pin : parsed?.pin;
  return {
    ...(relayUrl === undefined ? {} : { relayUrl }),
    ...(accessKey === undefined ? {} : { accessKey }),
    ...(pin === undefined ? {} : { pin }),
  };
}

export function registerRelayRpc(
  rpc: RpcRegistry,
  tokens: AccessTokenStore | undefined,
  relay: RemoteRelay,
  options?: {
    peerManager?: PeerHostManager | undefined;
    migrationOptions?: Omit<RelayV2MigrationRunOptions, "signal" | "fromRelay"> | undefined;
  },
): void {
  rpc.register("codexhost/relaySet", (args) => {
    managedAccessTokens(tokens);
    const parsed = z
      .object({
        enabled: z.boolean(),
        kind: webRelayKindSchema.optional(),
        host: webRelayHostSchema.optional(),
        name: webRelayNameSchema.optional(),
        invite: z.string().optional(),
        protocol: webRelayProtocolSchema.optional(),
        relayUrl: webRelayUrlSchema.optional(),
        link: webRelayUrlSchema.optional(),
        accessKey: z.string().max(1024).optional(),
        pin: z.union([webRelayPinSchema, z.literal("")]).optional(),
        webEntryUrl: webRelayUrlSchema.optional(),
      })
      .strict()
      .refine((value) => value.host === undefined || value.kind === "self-hosted", {
        message: "A control hostname can only be set for the self-hosted relay",
      })
      .refine(
        (value) =>
          (value.relayUrl === undefined && value.link === undefined) || value.kind !== "official",
        {
          message: "A Relay v2 URL or setup link can only be set for the self-hosted relay",
        },
      )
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

    const hasV2Inputs =
      parsed.relayUrl !== undefined ||
      parsed.link !== undefined ||
      parsed.accessKey !== undefined ||
      parsed.pin !== undefined ||
      parsed.webEntryUrl !== undefined;
    const v2 = resolveRelayV2Inputs(parsed);
    const effectiveProtocol = parsed.protocol ?? (hasV2Inputs ? "v2" : undefined);
    const effectiveKind = parsed.kind ?? (v2.relayUrl !== undefined ? "self-hosted" : undefined);

    relay.setEnabled(
      parsed.enabled,
      parsed.name === undefined && parsed.invite === undefined
        ? undefined
        : { name: parsed.name ?? "", invite: parsed.invite ?? "" },
      {
        kind: effectiveKind,
        host: parsed.host,
        protocol: effectiveProtocol,
        relayUrl: v2.relayUrl,
        accessKey: v2.accessKey,
        pin: v2.pin,
        webEntryUrl: parsed.webEntryUrl,
      },
    );
    return relay.state;
  });

  rpc.register("codexhost/relayProbeV2Nodes", async (args) => {
    managedAccessTokens(tokens);
    const parsed = z
      .object({ force: z.boolean().optional() })
      .strict()
      .optional()
      .parse(args ?? {});
    return relay.probeV2Nodes({ force: parsed?.force === true });
  });

  rpc.register("codexhost/relayUpdateSelfHosted", async () => {
    managedAccessTokens(tokens);
    return relay.updateSelfHostedV2();
  });

  rpc.register(RELAY_MIGRATE_TO_V2_METHOD, async (args, context) => {
    const store = managedAccessTokens(tokens);
    const parsed = relayMigrateToV2ParamsSchema
      .refine(
        (value) =>
          (value.relayUrl === undefined && value.link === undefined) || value.kind !== "official",
        {
          message: "A Relay v2 URL or setup link can only be set for the self-hosted relay",
        },
      )
      .parse(args ?? {});
    const peerManager = options?.peerManager ?? peerManagerForRpc(rpc);
    return runRelayV2Migration(relay, store, peerManager, parsed, {
      ...options?.migrationOptions,
      signal: context.signal,
      fromRelay: context.relay === true,
    });
  });
}

export function registerRelayPairRpc(
  rpc: RpcRegistry,
  tokens: AccessTokenStore | undefined,
  relay: RemoteRelay,
): void {
  const input = z.strictObject({
    host: webRelayHostSchema.optional(),
    protocol: webRelayProtocolSchema.optional(),
    relayUrl: webRelayUrlSchema.optional(),
    link: webRelayUrlSchema.optional(),
    accessKey: z.string().max(1024).optional(),
    pin: webRelayPinSchema.optional(),
  });
  rpc.register(RELAY_PAIR_METHOD, async (args, context) => {
    if (context.auth?.credential !== LOCAL_CREDENTIAL || !context.auth.local || context.relay)
      throw new RpcError("auth/local-required", "Web pairing requires direct local access", {});
    const store = managedAccessTokens(tokens);
    const parsed = input.safeParse(args);
    if (!parsed.success)
      throw new RpcError(
        "relay/invalid-host",
        "--relay requires a valid hostname or Relay v2 URL",
        {},
      );

    const data = parsed.data;
    const wantsV2 =
      data.protocol === "v2" ||
      data.relayUrl !== undefined ||
      data.link !== undefined ||
      data.accessKey !== undefined ||
      data.pin !== undefined ||
      (data.host === undefined && data.protocol === undefined && relay.access.protocol === "v2");

    if (wantsV2) {
      let v2: ReturnType<typeof resolveRelayV2Inputs>;
      try {
        v2 = resolveRelayV2Inputs(data);
      } catch {
        throw new RpcError("relay/invalid-host", "Invalid Relay v2 URL or setup link", {});
      }
      const selectedUrl = relay.ensureForPairingV2(v2);
      const deadline = performance.now() + RELAY_PAIR_TIMEOUT_MS;
      while (!context.signal?.aborted) {
        const { state, enabled, kind, protocol, v2CustomUrl } = relay.access;
        if (state.status === "off" || state.status === "stopped")
          throw new RpcError(
            "relay/unavailable",
            `Relay is ${state.status}${state.reason ? ` (${state.reason})` : ""}. Check Connect Devices.`,
            state.reason ? { reason: state.reason } : {},
          );
        if (
          !enabled ||
          protocol !== "v2" ||
          relayV2Url({ relayKind: kind, relayV2Url: v2CustomUrl }) !== selectedUrl
        )
          throw new RpcError(
            "relay/changed",
            "Relay settings changed during pairing. Try again.",
            {},
          );
        if (state.status === "connected") {
          const secret = store.current().secret;
          return { url: relay.pairingUrl(secret) ?? state.url, token: secret };
        }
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
      return;
    }

    const selectedHost = relay.ensureForPairing(data.host);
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
