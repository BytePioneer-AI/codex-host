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
export const PEER_COMPUTER_BODY_BYTES = 256 * 1024;
export const PEER_COMPUTER_TIMEOUT_MS = 90_000;
export const PEER_COMPUTER_MAX_HOPS = 1;

/** Owner opt-in file in the controlled computer's codexhost data directory. */
export const PEER_COMPUTER_SETTINGS_FILE = "peer-computer-use-v1.json";

export const PEER_COMPUTER_OPERATIONS = ["status", "tools", "call", "exec", "files"] as const;
export const PEER_COMPUTER_SHELLS = ["pwsh", "powershell", "cmd", "zsh", "bash", "sh"] as const;
export const peerComputerShellSchema = z.enum(PEER_COMPUTER_SHELLS);
export type PeerComputerShell = z.infer<typeof peerComputerShellSchema>;
export const peerComputerFileEncodings = ["utf8", "base64"] as const;
export const peerComputerFileEncodingSchema = z.enum(peerComputerFileEncodings);
export type PeerComputerFileEncoding = z.infer<typeof peerComputerFileEncodingSchema>;
export const peerComputerOperationSchema = z.enum(PEER_COMPUTER_OPERATIONS);
export type PeerComputerOperation = z.infer<typeof peerComputerOperationSchema>;

export const PEER_COMPUTER_ERROR_CODES = [
  "disabled",
  "unsupported",
  "driverMissing",
  "driverFailed",
  "fileNotFound",
  "accessDenied",
  "fileFailed",
  "shellFailed",
  "protocolError",
  "requestTooLarge",
  "observationRequired",
  "busy",
  "invalidRequest",
  "toolNotFound",
  "policyDenied",
  "timeout",
  "offline",
  "unauthorizedPeer",
  "capabilityDisabled",
] as const;
export const peerComputerErrorCodeSchema = z.enum(PEER_COMPUTER_ERROR_CODES);
export type PeerComputerErrorCode = z.infer<typeof peerComputerErrorCodeSchema>;

const toolNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.-]+$/u);
const computerPathSchema = z.string().min(1).max(4096);
const computerFileActionSchema = z.enum(["list", "read", "write", "move", "mkdir", "delete"]);

const peerComputerCapabilitiesSchema = z.object({
  gui: z.boolean(),
  terminal: z.boolean(),
  files: z.boolean(),
  clipboard: z.boolean().optional(),
});

export const computerPublicKeySchema = z.string().regex(/^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/u);
export const peerComputerGrantSchema = z.strictObject({
  grantId: z.string().uuid(),
  nodeId: remotePeerIdSchema,
  label: z.string().max(256),
  publicKey: computerPublicKeySchema,
  manual: z.boolean(),
  capabilities: peerComputerCapabilitiesSchema.extend({ clipboard: z.boolean() }),
  allowedRoots: z.array(computerPathSchema).max(256),
  updatedAt: z.number().int().nonnegative(),
  driverPath: computerPathSchema.optional(),
});
export type PeerComputerGrant = z.infer<typeof peerComputerGrantSchema>;
export const peerComputerSettingsSchema = z
  .strictObject({
    version: z.literal(2),
    peers: z.record(remotePeerIdSchema, peerComputerGrantSchema.partial({ grantId: true })),
    pendingReauthorization: z.boolean().optional(),
  })
  .refine(({ peers }) => Object.keys(peers).length <= 128)
  .transform((settings) => {
    const peers: Record<string, PeerComputerGrant> = Object.create(null);
    let pending = settings.pendingReauthorization;
    for (const [id, grant] of Object.entries(settings.peers)) {
      if (!grant.grantId) {
        pending = true;
        continue;
      }
      peers[id] = { ...grant, grantId: grant.grantId };
    }
    return {
      version: settings.version,
      peers,
      ...(pending ? { pendingReauthorization: true } : {}),
    };
  });
export const PEER_COMPUTER_OWNER_ROUTE = "/v1/peer/computer/identity";
export const peerComputerOwnerSchema = z.object({
  directory: z.string(),
  nodeId: remotePeerIdSchema,
  publicKey: computerPublicKeySchema,
  workspaceRoots: z.array(computerPathSchema),
  peer: z
    .object({ nodeId: remotePeerIdSchema, publicKey: computerPublicKeySchema, label: z.string() })
    .optional(),
});
export type PeerComputerSettings = z.infer<typeof peerComputerSettingsSchema>;

/** Body of `POST /api/peer/v1/computer` sent by the controlling computer. */
export const peerComputerRequestSchema = z
  .strictObject({
    operation: peerComputerOperationSchema,
    hopCount: z.number().int().min(0).max(16),
    /** Opaque controlling-side pairing identifier; scopes the driver session per Peer. */
    sourceId: remotePeerIdSchema.optional(),
    discovery: z.boolean().optional(),
    timeoutMs: z.number().int().min(1).max(120_000).optional(),
    tool: toolNameSchema.optional(),
    arguments: jsonObjectSchema.optional(),
    command: z.string().min(1).max(16_384).optional(),
    cwd: computerPathSchema.optional(),
    shell: peerComputerShellSchema.optional(),
    fileAction: computerFileActionSchema.optional(),
    path: computerPathSchema.optional(),
    destination: computerPathSchema.optional(),
    data: z.string().max(PEER_COMPUTER_BODY_BYTES).optional(),
    text: z.string().max(PEER_COMPUTER_BODY_BYTES).optional(),
    encoding: peerComputerFileEncodingSchema.optional(),
    recursive: z.boolean().optional(),
    lineStart: z.number().int().min(1).optional(),
    lineEnd: z.number().int().min(1).optional(),
    maxBytes: z.number().int().min(1).max(PEER_COMPUTER_BODY_BYTES).optional(),
  })
  .refine((value) => (value.operation === "call") === (value.tool !== undefined), {
    message: "tool is required for call and not allowed otherwise",
  })
  .refine((value) => value.operation !== "exec" || value.command !== undefined, {
    message: "command is required for exec",
  })
  .refine((value) => value.operation !== "files" || value.fileAction !== undefined, {
    message: "fileAction is required for files",
  });
export type PeerComputerRequest = z.infer<typeof peerComputerRequestSchema>;

export const peerComputerErrorSchema = z.strictObject({
  code: peerComputerErrorCodeSchema,
  message: z.string().max(4096),
});
export type PeerComputerError = z.infer<typeof peerComputerErrorSchema>;

export const peerComputerStatusSchema = z.strictObject({
  enabled: z.boolean(),
  capabilities: peerComputerCapabilitiesSchema,
  protocolSupported: z.boolean().optional(),
  driverReady: z.boolean().optional(),
  shells: z
    .array(z.object({ name: peerComputerShellSchema, version: z.string().nullable() }))
    .optional(),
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
    command: z.string().min(1).max(16_384).optional(),
    cwd: computerPathSchema.optional(),
    shell: peerComputerShellSchema.optional(),
    fileAction: computerFileActionSchema.optional(),
    path: computerPathSchema.optional(),
    destination: computerPathSchema.optional(),
    data: z.string().max(PEER_COMPUTER_BODY_BYTES).optional(),
    text: z.string().max(PEER_COMPUTER_BODY_BYTES).optional(),
    encoding: peerComputerFileEncodingSchema.optional(),
    recursive: z.boolean().optional(),
    lineStart: z.number().int().min(1).optional(),
    lineEnd: z.number().int().min(1).optional(),
    maxBytes: z.number().int().min(1).max(PEER_COMPUTER_BODY_BYTES).optional(),
    arguments: jsonObjectSchema.optional(),
    timeoutMs: z.number().int().min(1).max(120_000).optional(),
  })
  .refine((value) => (value.operation === "call") === (value.tool !== undefined), {
    message: "tool is required for call and not allowed otherwise",
  });
export type PeerComputerBridgeRequest = z.infer<typeof peerComputerBridgeRequestSchema>;
