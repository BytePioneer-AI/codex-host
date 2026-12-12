import { z } from "zod";
import { jsonObjectSchema, jsonValueSchema } from "./json-value.js";
import {
  remotePeerHostIdSchema,
  remotePeerIdSchema,
  remotePeerNodeIdSchema,
  remotePeerStateSchema,
} from "./remote-peers.js";

/** Internal loopback Client Channel method between B-side Web server and its local Host Runtime. */
export const PEER_DELEGATION_CHANNEL_METHOD = "codexhost/peer/delegation";

/** Internal loopback Client Channel method from A-side Web server to wake remote Peer watches. */
export const PEER_WATCH_NUDGE_METHOD = "codexhost/peer/watch-nudge";

export const peerWatchNudgeEventSchema = z.enum([
  "changed",
  "compacted",
  "deleted",
  "online",
  "offline",
]);
export type PeerWatchNudgeEvent = z.infer<typeof peerWatchNudgeEventSchema>;

export const peerWatchNudgeParamsSchema = z.strictObject({
  hostId: remotePeerHostIdSchema,
  threadId: z.string().min(1).max(1024).optional(),
  event: peerWatchNudgeEventSchema.optional(),
  method: z.string().min(1).max(128).optional(),
});
export type PeerWatchNudgeParams = z.infer<typeof peerWatchNudgeParamsSchema>;

/** Local loopback bridge route exposed by Web server for Host Runtime mixed group member operations. */
export const PEER_GROUP_MEMBER_BRIDGE_ROUTE = "/v1/peer/group-member";

/** Internal marker from the receiving Web server to its Host. It can only restrict injection. */
export const PEER_INPUT_ORIGIN_PARAM = "codexhostPeerInput";

const groupWakeUuid = z.uuidv4();
export function isPeerGroupWakeId(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.startsWith("group-wake:") &&
    groupWakeUuid.safeParse(value.slice("group-wake:".length)).success
  );
}

/** Only a definite pre-dispatch rejection authorizes retrying a claimed group wake. */
export function confirmedBusyTurnRejection(value: unknown) {
  if (
    typeof value === "object" &&
    value !== null &&
    "code" in value &&
    value.code === "THREAD_BUSY" &&
    "notStarted" in value &&
    value.notStarted === true
  )
    return { code: "THREAD_BUSY", notStarted: true } as const;
  return undefined;
}

export const PEER_GROUP_MEMBER_OPERATIONS = [
  "hostStatus",
  "getRole",
  "getThread",
  "createThread",
  "inspectCwd",
  "inspectMemberConfig",
  "updateMemberConfig",
  "readTurnState",
  "startTurn",
] as const;

export const peerGroupMemberOperationSchema = z.enum(PEER_GROUP_MEMBER_OPERATIONS);
export type PeerGroupMemberOperation = z.infer<typeof peerGroupMemberOperationSchema>;

export const peerGroupMemberBridgeRequestSchema = z.strictObject({
  operation: peerGroupMemberOperationSchema,
  hostId: remotePeerHostIdSchema,
  timeoutMs: z.number().int().min(1).max(120_000).optional(),
  input: jsonObjectSchema,
});
export type PeerGroupMemberBridgeRequest = z.infer<typeof peerGroupMemberBridgeRequestSchema>;

/** Subdirectory under the codexhost data directory holding per-instance bridge descriptors. */
export const PEER_DELEGATION_BRIDGE_DIR = "peer-delegation-bridges";
export const PEER_DELEGATION_BRIDGE_VERSION = 1;

/** Maximum hop count allowed for cross-host peer delegation in Phase 1. */
export const PEER_DELEGATION_MAX_HOPS = 1;

export const PEER_DELEGATION_OPERATIONS = [
  "listHarnesses",
  "inspect",
  "start",
  "send",
  "cancel",
  "read",
  "answer",
  "list",
] as const;

export const peerDelegationOperationSchema = z.enum(PEER_DELEGATION_OPERATIONS);
export type PeerDelegationOperation = z.infer<typeof peerDelegationOperationSchema>;

export const peerDelegationRequestSchema = z.strictObject({
  operation: peerDelegationOperationSchema,
  hopCount: z.number().int().min(0).max(16),
  /** Opaque A-side peer pairing identifier used by B to scope implicit deduplication per Peer. */
  sourceId: remotePeerIdSchema.optional(),
  input: jsonObjectSchema,
});
export type PeerDelegationRequest = z.infer<typeof peerDelegationRequestSchema>;

export const peerDelegationErrorSchema = z.strictObject({
  code: z.string().min(1).max(128),
  message: z.string().max(4096),
  details: jsonObjectSchema.optional(),
});
export type PeerDelegationError = z.infer<typeof peerDelegationErrorSchema>;

export const peerDelegationResponseSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    value: jsonValueSchema,
  }),
  z.strictObject({
    ok: z.literal(false),
    error: peerDelegationErrorSchema,
  }),
]);
export type PeerDelegationResponse = z.infer<typeof peerDelegationResponseSchema>;

export const peerGroupMemberBridgeResponseSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    value: jsonValueSchema,
  }),
  z.strictObject({
    ok: z.literal(false),
    error: peerDelegationErrorSchema,
  }),
]);
export type PeerGroupMemberBridgeResponse = z.infer<typeof peerGroupMemberBridgeResponseSchema>;

export const peerDelegationHostProjectSchema = z.strictObject({
  id: z.string().min(1).max(1024),
  name: z.string().min(1).max(512),
  path: z.string().min(1).max(8192),
});
export type PeerDelegationHostProject = z.infer<typeof peerDelegationHostProjectSchema>;

/** Agent-safe summary of a paired remote peer; never exposes tokens or origin URLs. */
export const peerDelegationHostSummarySchema = z.strictObject({
  hostId: remotePeerHostIdSchema,
  nodeId: remotePeerNodeIdSchema.optional(),
  displayName: z.string().min(1).max(120),
  online: z.boolean(),
  state: remotePeerStateSchema,
  delegation: z.boolean(),
  projects: z.array(peerDelegationHostProjectSchema),
  platform: z.string().max(64).optional(),
  hostname: z.string().max(255).optional(),
  homeDir: z.string().max(4096).optional(),
});
export type PeerDelegationHostSummary = z.infer<typeof peerDelegationHostSummarySchema>;

export const peerDelegationHostsResultSchema = z.strictObject({
  hosts: z.array(peerDelegationHostSummarySchema),
});
export type PeerDelegationHostsResult = z.infer<typeof peerDelegationHostsResultSchema>;

export const peerDelegationBridgeDescriptorSchema = z.strictObject({
  version: z.literal(PEER_DELEGATION_BRIDGE_VERSION),
  instanceId: z.string().min(1).max(128),
  pid: z.number().int().positive(),
  endpoint: z.string().min(1).max(256),
  token: z.string().regex(/^[0-9a-f]{64}$/u),
  startedAt: z.number().int().nonnegative(),
});
export type PeerDelegationBridgeDescriptor = z.infer<typeof peerDelegationBridgeDescriptorSchema>;

export const peerDelegationBridgeRequestSchema = z.union([
  z.strictObject({
    operation: z.literal("hosts"),
  }),
  z.strictObject({
    operation: peerDelegationOperationSchema,
    hostId: remotePeerHostIdSchema,
    hopCount: z.number().int().min(0).max(16),
    timeoutMs: z.number().int().min(1).max(120_000).optional(),
    input: jsonObjectSchema,
  }),
]);
export type PeerDelegationBridgeRequest = z.infer<typeof peerDelegationBridgeRequestSchema>;
