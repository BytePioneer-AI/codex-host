import { z } from "zod";

export const webNetworkAccessUrlSchema = z
  .object({
    /**
     * `tailscale-https` is a Tailscale Serve address already forwarding to this server. `virtual` marks a
     * VM or container bridge, which other devices usually cannot reach.
     */
    kind: z.enum([
      "public",
      "relay",
      "tailscale-funnel",
      "tailscale-https",
      "tailscale",
      "lan",
      "virtual",
    ]),
    url: z.string().min(1),
  })
  .strict();

/** The two relay cards share one network URL kind but track separate connections. */
export const webAccessRouteKindSchema = webNetworkAccessUrlSchema.shape.kind.or(
  z.literal("self-hosted-relay"),
);
export type WebAccessRouteKind = z.infer<typeof webAccessRouteKindSchema>;
export function webAccessRouteKind(
  kind: WebNetworkAccessUrl["kind"],
  relayKind: NonNullable<WebAccessState["relay"]>["kind"] | undefined,
): WebAccessRouteKind {
  return kind === "relay" && relayKind === "self-hosted" ? "self-hosted-relay" : kind;
}
export const webActiveRoutesSchema = z.array(webAccessRouteKindSchema);

export const webTailscaleStateSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("not-installed") }),
  z.object({ status: z.literal("not-running") }),
  z.object({ status: z.literal("not-logged-in") }),
  z.object({ status: z.literal("https-disabled") }),
  z.object({ status: z.literal("not-serving"), command: z.string() }),
  z.object({ status: z.literal("occupied"), target: z.string() }),
  z.object({ status: z.literal("serving"), url: z.string(), funnel: z.boolean() }),
  z.object({ status: z.literal("error"), message: z.string() }),
]);

export type WebTailscaleState = z.infer<typeof webTailscaleStateSchema>;

export const webServeResultSchema = z
  .object({
    state: webTailscaleStateSchema,
    error: z.string().optional(),
  })
  .strict();

export const webAutostartStateSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("on") }),
  z.object({ status: z.literal("off") }),
  z.object({ status: z.literal("invalid"), reason: z.string() }),
]);

export const webBackgroundStateSchema = z
  .object({
    lan: z.boolean(),
    autostart: webAutostartStateSchema,
  })
  .strict();

export type WebBackgroundState = z.infer<typeof webBackgroundStateSchema>;

export const webRelayCertificateSchema = z.object({
  expiresAt: z.string().optional(),
  issuing: z.boolean(),
  failure: z
    .object({
      /** The certificate authority's explanation; absent when it could not be reached. */
      detail: z.string().optional(),
      retryAt: z.string(),
      paused: z.boolean(),
    })
    .optional(),
});
export type WebRelayCertificate = z.infer<typeof webRelayCertificateSchema>;

export const webRelayProtocolSchema = z.enum(["v1", "v2"]);
export type WebRelayProtocol = z.infer<typeof webRelayProtocolSchema>;

export const webRelayConnectionErrorCodeSchema = z.enum([
  "timeout",
  "refused",
  "dns",
  "tls-cert",
  "tls-pin",
  "http-status",
  "network",
]);
export type WebRelayConnectionErrorCode = z.infer<typeof webRelayConnectionErrorCodeSchema>;

export const webRelayV2NodeTierSchema = z.enum(["official"]);
export type WebRelayV2NodeTier = z.infer<typeof webRelayV2NodeTierSchema>;

export const webRelayV2NodeStatusSchema = z.enum(["healthy", "busy", "unavailable"]);
export type WebRelayV2NodeStatus = z.infer<typeof webRelayV2NodeStatusSchema>;

export const webRelayV2NodeSchema = z.object({
  id: z.string().min(1).max(64),
  url: z.string().min(1).max(1024),
  region: z.string().max(64).optional(),
  label: z.string().max(128).optional(),
  tier: webRelayV2NodeTierSchema.optional(),
  healthy: z.boolean().optional(),
  accepting: z.boolean().optional(),
  status: webRelayV2NodeStatusSchema.optional(),
  rttMs: z.number().nonnegative().optional(),
});
export type WebRelayV2Node = z.infer<typeof webRelayV2NodeSchema>;

export const webRelayStateSchema = z
  .discriminatedUnion("status", [
    z.object({
      status: z.literal("off"),
      protocol: webRelayProtocolSchema.optional(),
      reason: z.enum(["invite", "name-taken", "banned", "unauthorized"]).optional(),
    }),
    z.object({
      status: z.literal("connecting"),
      protocol: webRelayProtocolSchema.optional(),
      reason: z.enum(["full", "unreachable", "draining", "quota-draining"]).optional(),
      errorCode: webRelayConnectionErrorCodeSchema.optional(),
      httpStatus: z.number().int().min(100).max(599).optional(),
    }),
    z.object({
      status: z.literal("connected"),
      protocol: webRelayProtocolSchema.optional(),
      url: z.string(),
      hostId: z.string().optional(),
      relayUrl: z.string().optional(),
      nodeId: z.string().optional(),
      nodeLabel: z.string().optional(),
      certificate: webRelayCertificateSchema.optional(),
    }),
    z.object({
      status: z.literal("missing-certificate"),
      protocol: webRelayProtocolSchema.optional(),
      url: z.string(),
      certificate: webRelayCertificateSchema,
    }),
    z.object({
      status: z.literal("stopped"),
      protocol: webRelayProtocolSchema.optional(),
      reason: z.enum(["replaced", "rejected", "unsupported-version"]),
    }),
  ])
  .superRefine((value, ctx) => {
    if (value.status === "connected" && value.protocol !== "v2" && !value.certificate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["certificate"],
        message: "Relay v1 connected state requires certificate details",
      });
    }
  });
export type WebRelayState = z.infer<typeof webRelayStateSchema>;

/** A DNS hostname only: no scheme, port, path, whitespace, or IP literal (Relay v1). */
export const webRelayHostSchema = z
  .string()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i)
  .transform((host) => host.toLowerCase());

/** Relay v2 base URL: http(s):// or ws(s):// with arbitrary port, optional path, and optional IP literal. */
export const webRelayUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine((raw) => {
    try {
      const parsed = new URL(raw);
      return (
        (parsed.protocol === "https:" ||
          parsed.protocol === "http:" ||
          parsed.protocol === "wss:" ||
          parsed.protocol === "ws:") &&
        parsed.hostname.length > 0 &&
        !parsed.username &&
        !parsed.password
      );
    } catch {
      return false;
    }
  }, "Invalid Relay v2 URL");

/** Optional SPKI SHA-256 certificate pin in base64url (43 chars) for self-signed IP relays. */
export const webRelayPinSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** Optional single-label address name; the empty value requests a derived address. */
export const webRelayNameSchema = z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)?$/);

export const webRelayKindSchema = z.enum(["official", "self-hosted"]);
export type WebRelayKind = z.infer<typeof webRelayKindSchema>;

/** Owner-visible metadata. A settings refresh must never return a project credential. */
const webProjectLinkSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  title: z.string(),
  lastConnectedAt: z.number().nullable(),
  lastIp: z.string().nullable(),
});
export type WebProjectLink = z.infer<typeof webProjectLinkSchema>;

/** What the connection page shows. */
export const webAccessStateSchema = z
  .object({
    /** The access token other devices sign in with. */
    secret: z.string().min(1),
    lastUsedAt: z.number().nullable(),
    /** Only the local owner can manage single-project links. */
    projectSharing: z.boolean().optional(),
    /** Requested by clients that support channel selection; null preserves automatic priority. */
    projectLinkRoute: webAccessRouteKindSchema.nullable().optional(),
    projectLinks: z.array(webProjectLinkSchema).optional(),
    /** Addresses for other devices; empty when Web listens only on this computer. */
    networkUrls: z.array(webNetworkAccessUrlSchema),
    /** Preview addresses for managed direct access; not usable until present in networkUrls. */
    directCandidates: z.array(webNetworkAccessUrlSchema).optional(),
    tailscale: webTailscaleStateSchema,
    background: webBackgroundStateSchema.optional(),
    relay: z
      .object({
        state: webRelayStateSchema,
        enabled: z.boolean(),
        kind: webRelayKindSchema,
        protocol: webRelayProtocolSchema.optional(),
        officialHost: z.string(),
        customHost: z.string().optional(),
        officialHostname: z.string().optional(),
        customHostname: z.string().optional(),
        v2OfficialUrl: z.string().optional(),
        v2OfficialWebEntryUrl: z.string().optional(),
        v2CustomUrl: z.string().optional(),
        v2CustomPin: z.string().optional(),
        v2CustomServerVersion: z.string().optional(),
        v2CustomRemoteSelfUpdateSupported: z.boolean().optional(),
        v2LatestVersion: z.string().optional(),
        v2AccessKeyConfigured: z.boolean().optional(),
        v2Nodes: z.array(webRelayV2NodeSchema).optional(),
        quotaUntil: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type WebNetworkAccessUrl = z.infer<typeof webNetworkAccessUrlSchema>;
export type WebAccessState = z.infer<typeof webAccessStateSchema>;

export const webRelaySelfUpdateResultSchema = z
  .object({
    status: z.enum(["updating", "up-to-date"]),
    currentVersion: z.string().optional(),
    targetVersion: z.string().optional(),
  })
  .strict();

export type WebRelaySelfUpdateResult = z.infer<typeof webRelaySelfUpdateResultSchema>;
