import { z } from "zod";
import { jsonObjectSchema, jsonValueSchema } from "./json-value.js";
import { remotePeerHostIdSchema, remotePeerIdSchema } from "./remote-peers.js";

/**
 * Cross-host Computer Use: an Agent on one paired computer drives the desktop of another through
 * the controlled computer's Computer Use driver. The controlled computer forwards the driver's own
 * MCP tool list and tool calls; CodexHost does not define its own click or type contract.
 */

/** Loopback bridge route on the controlling computer's Web server. */
export const PEER_COMPUTER_BRIDGE_ROUTE = "/v1/peer/computer";

/** Only direct pairs are supported, the same single hop as peer delegation. */
export const PEER_COMPUTER_MAX_HOPS = 1;

/** Owner opt-in file in the controlled computer's codexhost data directory. */
export const PEER_COMPUTER_SETTINGS_FILE = "peer-computer-use-v1.json";

export const PEER_COMPUTER_OPERATIONS = ["status", "tools", "call"] as const;
export const peerComputerOperationSchema = z.enum(PEER_COMPUTER_OPERATIONS);
export type PeerComputerOperation = z.infer<typeof peerComputerOperationSchema>;

export const PEER_COMPUTER_ERROR_CODES = [
  "disabled",
  "unsupported",
  "driverMissing",
  "driverFailed",
  "busy",
  "invalidRequest",
  "toolNotFound",
  "policyDenied",
  "timeout",
  "offline",
] as const;
export const peerComputerErrorCodeSchema = z.enum(PEER_COMPUTER_ERROR_CODES);
export type PeerComputerErrorCode = z.infer<typeof peerComputerErrorCodeSchema>;

const toolNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.-]+$/u);

export const peerComputerSettingsSchema = z.object({
  version: z.literal(1),
  enabled: z.boolean(),
  updatedAt: z.number().int().nonnegative(),
  /** Absolute path of the `cua-driver` program; omitted to use the driver's default install location. */
  driverPath: z.string().min(1).max(4096).optional(),
});
export type PeerComputerSettings = z.infer<typeof peerComputerSettingsSchema>;

/** Body of `POST /api/peer/v1/computer` sent by the controlling computer. */
export const peerComputerRequestSchema = z
  .strictObject({
    operation: peerComputerOperationSchema,
    hopCount: z.number().int().min(0).max(16),
    /** Opaque controlling-side pairing identifier; scopes the driver session per Peer. */
    sourceId: remotePeerIdSchema.optional(),
    tool: toolNameSchema.optional(),
    arguments: jsonObjectSchema.optional(),
  })
  .refine((value) => (value.operation === "call") === (value.tool !== undefined), {
    message: "tool is required for call and not allowed otherwise",
  });
export type PeerComputerRequest = z.infer<typeof peerComputerRequestSchema>;

export const peerComputerErrorSchema = z.strictObject({
  code: peerComputerErrorCodeSchema,
  message: z.string().max(4096),
});
export type PeerComputerError = z.infer<typeof peerComputerErrorSchema>;

export const peerComputerStatusSchema = z.strictObject({
  enabled: z.boolean(),
  driverVersion: z.string().max(128).nullable(),
  platform: z.string().max(64),
});
export type PeerComputerStatus = z.infer<typeof peerComputerStatusSchema>;

export const peerComputerToolSchema = z.object({
  name: toolNameSchema,
  description: z.string().max(65_536).optional(),
  inputSchema: jsonObjectSchema,
});
export type PeerComputerTool = z.infer<typeof peerComputerToolSchema>;

/** MCP `CallToolResult` as returned by the driver; content items keep their native shape. */
export const peerComputerCallResultSchema = z.object({
  content: z.array(jsonObjectSchema).max(64),
  isError: z.boolean().optional(),
  structuredContent: jsonObjectSchema.optional(),
});
export type PeerComputerCallResult = z.infer<typeof peerComputerCallResultSchema>;

export const peerComputerResponseSchema = z.union([
  z.strictObject({ ok: z.literal(true), value: jsonValueSchema }),
  z.strictObject({ ok: z.literal(false), error: peerComputerErrorSchema }),
]);
export type PeerComputerResponse = z.infer<typeof peerComputerResponseSchema>;

/** Body accepted by the controlling computer's loopback bridge from its Host Runtime. */
export const peerComputerBridgeRequestSchema = z
  .strictObject({
    hostId: remotePeerHostIdSchema,
    operation: peerComputerOperationSchema,
    tool: toolNameSchema.optional(),
    arguments: jsonObjectSchema.optional(),
    timeoutMs: z.number().int().min(1).max(120_000).optional(),
  })
  .refine((value) => (value.operation === "call") === (value.tool !== undefined), {
    message: "tool is required for call and not allowed otherwise",
  });
export type PeerComputerBridgeRequest = z.infer<typeof peerComputerBridgeRequestSchema>;
