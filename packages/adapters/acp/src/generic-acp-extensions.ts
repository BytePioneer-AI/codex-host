import type { AgentCapabilities, PromptResponse } from "@agentclientprotocol/sdk";
import type { HostEvent } from "@codexhost/harness-adapter";
import type { HostTurnId } from "@codexhost/shared-contracts";

export const ACP_EXTENSION_API_VERSION = 1 as const;

export const ACP_EXTENSION_NAMESPACES = ["codexhost"] as const;
export type AcpExtensionNamespace = (typeof ACP_EXTENSION_NAMESPACES)[number];

export const ACP_STEER_ALLOWED_METHODS = ["session/steer", "codexhost/session/steer"] as const;
export type AcpSteerMethod = (typeof ACP_STEER_ALLOWED_METHODS)[number];

const ALLOWED_STEER_METHOD_SET: ReadonlySet<string> = new Set(ACP_STEER_ALLOWED_METHODS);
const STABLE_TURN_ID_MAX_LENGTH = 256;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

export interface NegotiatedStableTurnIdExtension {
  readonly enabled: boolean;
  readonly version?: typeof ACP_EXTENSION_API_VERSION;
  readonly namespace?: AcpExtensionNamespace;
}

export interface NegotiatedSteerExtension {
  readonly enabled: boolean;
  readonly method?: AcpSteerMethod;
  readonly version?: typeof ACP_EXTENSION_API_VERSION;
  readonly namespace?: AcpExtensionNamespace;
}

export interface AcpExtensionNegotiation {
  readonly apiVersion: typeof ACP_EXTENSION_API_VERSION;
  readonly stableTurnId: NegotiatedStableTurnIdExtension;
  readonly steer: NegotiatedSteerExtension;
  readonly activeExtensionIds: readonly string[];
}

export type AcpExtensionEmit = (event: HostEvent) => void;

export interface AcpExtensionPromptResultContext {
  readonly turnId: HostTurnId;
  readonly response: PromptResponse;
  readonly emit: AcpExtensionEmit;
}

/**
 * Pluggable observation/extension handler for versioned ACP `_meta` extensions.
 * Extensions cannot alter execution authorization, approval callbacks, or process environments.
 */
export interface AcpExtensionHandler {
  readonly id: string;
  /** Optional explicit allowlist of extension RPC methods this handler may invoke via `extMethod`. */
  readonly allowedMethods?: readonly string[];
  negotiate(meta: Readonly<Record<string, unknown>> | undefined): boolean;
  onExtNotification?(
    method: string,
    params: Readonly<Record<string, unknown>>,
    emit: AcpExtensionEmit,
  ): void | Promise<void>;
  onPromptResult?(response: PromptResponse, context?: AcpExtensionPromptResultContext): void;
}

export interface AcpExtensionNegotiationResult {
  readonly negotiation: AcpExtensionNegotiation;
  readonly activeHandlers: readonly AcpExtensionHandler[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return (proto === Object.prototype || proto === null) && !Object.hasOwn(value, "__proto__");
}

function isAllowedSteerMethod(value: unknown): value is AcpSteerMethod {
  return typeof value === "string" && ALLOWED_STEER_METHOD_SET.has(value);
}

function isValidStableTurnId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= STABLE_TURN_ID_MAX_LENGTH &&
    value.trim().length > 0 &&
    !CONTROL_CHAR_PATTERN.test(value)
  );
}

export function createEmptyAcpExtensionNegotiation(): AcpExtensionNegotiation {
  return {
    apiVersion: ACP_EXTENSION_API_VERSION,
    stableTurnId: { enabled: false },
    steer: { enabled: false },
    activeExtensionIds: [],
  };
}

interface ParsedNamespaceEntry {
  readonly namespace: AcpExtensionNamespace;
  readonly namespaceVersion: number | undefined;
  readonly container: Record<string, unknown>;
}

function readNamespaceEntries(meta: Record<string, unknown>): readonly ParsedNamespaceEntry[] {
  const entries: ParsedNamespaceEntry[] = [];
  for (const namespace of ACP_EXTENSION_NAMESPACES) {
    const rawNs = meta[namespace];
    if (!isPlainRecord(rawNs)) continue;

    // If a namespace explicitly declares a version, it must strictly match ACP_EXTENSION_API_VERSION.
    const rawVersion = rawNs.version;
    let namespaceVersion: number | undefined;
    if (rawVersion !== undefined) {
      if (rawVersion !== ACP_EXTENSION_API_VERSION) continue;
      namespaceVersion = ACP_EXTENSION_API_VERSION;
    }

    const capabilities = isPlainRecord(rawNs.capabilities) ? rawNs.capabilities : undefined;
    // Prefer an explicit `capabilities` sub-object when present, falling back to top-level keys in the namespace.
    const container: Record<string, unknown> = capabilities ? { ...rawNs, ...capabilities } : rawNs;
    entries.push({ namespace, namespaceVersion, container });
  }
  return entries;
}

function parseStableTurnIdFromEntry(
  entry: ParsedNamespaceEntry,
): NegotiatedStableTurnIdExtension | undefined {
  const raw = entry.container.stableTurnId;
  if (raw === undefined || raw === false || raw === null) return undefined;
  if (raw === true) {
    if (entry.namespaceVersion !== ACP_EXTENSION_API_VERSION) return undefined;
    return {
      enabled: true,
      version: ACP_EXTENSION_API_VERSION,
      namespace: entry.namespace,
    };
  }
  if (!isPlainRecord(raw)) return undefined;
  if (raw.enabled === false) return undefined;
  if (raw.enabled !== undefined && raw.enabled !== true) return undefined;

  const effectiveVersion = raw.version ?? entry.namespaceVersion;
  if (effectiveVersion !== ACP_EXTENSION_API_VERSION) return undefined;
  return {
    enabled: true,
    version: ACP_EXTENSION_API_VERSION,
    namespace: entry.namespace,
  };
}

function parseSteerFromEntry(entry: ParsedNamespaceEntry): NegotiatedSteerExtension | undefined {
  const raw = entry.container.steer;
  if (raw === undefined || raw === false || raw === null) return undefined;
  if (typeof raw === "string") {
    if (entry.namespaceVersion !== ACP_EXTENSION_API_VERSION) return undefined;
    if (!isAllowedSteerMethod(raw)) return undefined;
    return {
      enabled: true,
      method: raw,
      version: ACP_EXTENSION_API_VERSION,
      namespace: entry.namespace,
    };
  }
  if (!isPlainRecord(raw)) return undefined;
  if (raw.enabled === false) return undefined;
  if (raw.enabled !== undefined && raw.enabled !== true) return undefined;

  const effectiveVersion = raw.version ?? entry.namespaceVersion;
  if (effectiveVersion !== ACP_EXTENSION_API_VERSION) return undefined;
  if (!isAllowedSteerMethod(raw.method)) return undefined;
  return {
    enabled: true,
    method: raw.method,
    version: ACP_EXTENSION_API_VERSION,
    namespace: entry.namespace,
  };
}

/**
 * Negotiates versioned allowlisted ACP `_meta` extensions from `InitializeResponse.agentCapabilities`.
 * Unknown namespaces, mismatched versions, malformed payloads, or handler errors are silently ignored
 * so standard ACP v1 handshakes never fail.
 */
export function negotiateAcpExtensions(
  agentCapabilities: AgentCapabilities | undefined,
  handlers: readonly AcpExtensionHandler[] = [],
): AcpExtensionNegotiationResult {
  const rawMeta = agentCapabilities?._meta;
  const meta = isPlainRecord(rawMeta) ? rawMeta : undefined;

  let stableTurnId: NegotiatedStableTurnIdExtension = { enabled: false };
  let steer: NegotiatedSteerExtension = { enabled: false };

  if (meta) {
    const entries = readNamespaceEntries(meta);
    for (const entry of entries) {
      if (!stableTurnId.enabled) {
        const parsed = parseStableTurnIdFromEntry(entry);
        if (parsed) stableTurnId = parsed;
      }
      if (!steer.enabled) {
        const parsed = parseSteerFromEntry(entry);
        if (parsed) steer = parsed;
      }
    }
  }

  const activeHandlers: AcpExtensionHandler[] = [];
  const activeExtensionIds: string[] = [];
  const seenIds = new Set<string>();
  for (const handler of handlers) {
    const id = typeof handler.id === "string" ? handler.id.trim() : "";
    if (!id || seenIds.has(id)) continue;
    let activated = false;
    try {
      activated = handler.negotiate(meta) === true;
    } catch {
      activated = false;
    }
    if (activated) {
      seenIds.add(id);
      activeHandlers.push(handler);
      activeExtensionIds.push(id);
    }
  }

  return {
    negotiation: {
      apiVersion: ACP_EXTENSION_API_VERSION,
      stableTurnId,
      steer,
      activeExtensionIds,
    },
    activeHandlers,
  };
}

/**
 * Extracts a validated native turn ID from `PromptResponse._meta` when `stableTurnId`
 * has been negotiated. Returns `undefined` when unnegotiated, absent, or malformed;
 * never fabricates a random ID.
 */
export function extractStableTurnId(
  response: PromptResponse,
  negotiation: AcpExtensionNegotiation,
): string | undefined {
  if (!negotiation.stableTurnId.enabled) return undefined;
  const meta = isPlainRecord(response._meta) ? response._meta : undefined;
  if (!meta) return undefined;

  const namespace = negotiation.stableTurnId.namespace;
  const namespaced = namespace && isPlainRecord(meta[namespace]) ? meta[namespace] : undefined;
  const candidate = namespaced?.turnId ?? meta.turnId;
  return isValidStableTurnId(candidate) ? candidate : undefined;
}
