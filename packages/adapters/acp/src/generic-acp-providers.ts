import type {
  AgentCapabilities,
  ClientSideConnection,
  DisableProviderRequest,
  DisableProviderResponse,
  ListProvidersResponse,
  SetProviderRequest,
  SetProviderResponse,
} from "@agentclientprotocol/sdk";
import type { AcpProcess } from "./acp-process.js";
import { GenericAcpError } from "./generic-acp-errors.js";

const DEFAULT_PROVIDER_TIMEOUT_MS = 15_000;
const CONTROL_CHAR_PATTERN = /[\r\n\u0000-\u001f\u007f]/u;

export type AcpProviderTransport = Pick<AcpProcess, "bounded"> & {
  readonly connection: Pick<
    ClientSideConnection,
    "unstable_listProviders" | "unstable_setProvider" | "unstable_disableProvider"
  >;
};

export interface GenericAcpProviderClientTarget {
  readonly acp: AcpProviderTransport;
  readonly agentCapabilities?: AgentCapabilities | undefined;
}

function assertProvidersCapability(capabilities: AgentCapabilities | undefined): void {
  if (capabilities?.providers == null) {
    throw new GenericAcpError("unsupported", "ACP agent does not advertise providers capability");
  }
}

function assertNonEmptyField(value: string, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || CONTROL_CHAR_PATTERN.test(value)) {
    throw new GenericAcpError("invalidRequest", `ACP provider ${name} must be a non-empty string`);
  }
  return value.trim();
}

function validateSetProviderRequest(request: SetProviderRequest): SetProviderRequest {
  const providerId = assertNonEmptyField(request.providerId, "providerId");
  const apiType = assertNonEmptyField(request.apiType, "apiType");
  const baseUrl = assertNonEmptyField(request.baseUrl, "baseUrl");
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    throw new GenericAcpError("invalidRequest", `ACP provider baseUrl is invalid: "${baseUrl}"`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new GenericAcpError("invalidRequest", "ACP provider baseUrl must use http or https");
  }

  let headers: Record<string, string> | undefined;
  if (request.headers !== undefined) {
    headers = {};
    for (const [key, value] of Object.entries(request.headers)) {
      const trimmedKey = key.trim();
      if (!trimmedKey || CONTROL_CHAR_PATTERN.test(trimmedKey)) {
        throw new GenericAcpError("invalidRequest", "ACP provider header name is invalid");
      }
      if (typeof value !== "string" || CONTROL_CHAR_PATTERN.test(value)) {
        throw new GenericAcpError(
          "invalidRequest",
          `ACP provider header "${trimmedKey}" contains invalid characters`,
        );
      }
      headers[trimmedKey] = value;
    }
  }

  return {
    providerId,
    apiType,
    baseUrl,
    ...(headers !== undefined ? { headers } : {}),
    ...(request._meta !== undefined ? { _meta: request._meta } : {}),
  };
}

/** Lists configurable providers (`unstable_listProviders`) when advertised by the agent. */
export async function listProviders(
  acp: Pick<AcpProcess, "bounded"> & {
    readonly connection: Pick<ClientSideConnection, "unstable_listProviders">;
  },
  capabilities: AgentCapabilities | undefined,
  timeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
): Promise<ListProvidersResponse> {
  assertProvidersCapability(capabilities);
  const response = await acp.bounded(acp.connection.unstable_listProviders({}), timeoutMs);
  if (!Array.isArray(response.providers)) {
    throw new GenericAcpError("protocolError", "ACP providers/list returned no providers array");
  }
  return response;
}

/** Updates a provider configuration (`unstable_setProvider`) when advertised by the agent. */
export async function setProvider(
  acp: Pick<AcpProcess, "bounded"> & {
    readonly connection: Pick<ClientSideConnection, "unstable_setProvider">;
  },
  capabilities: AgentCapabilities | undefined,
  request: SetProviderRequest,
  timeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
): Promise<SetProviderResponse> {
  assertProvidersCapability(capabilities);
  const validated = validateSetProviderRequest(request);
  return acp.bounded(acp.connection.unstable_setProvider(validated), timeoutMs);
}

/** Disables a provider (`unstable_disableProvider`) when advertised by the agent. */
export async function disableProvider(
  acp: Pick<AcpProcess, "bounded"> & {
    readonly connection: Pick<ClientSideConnection, "unstable_disableProvider">;
  },
  capabilities: AgentCapabilities | undefined,
  request: DisableProviderRequest,
  timeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
): Promise<DisableProviderResponse> {
  assertProvidersCapability(capabilities);
  const providerId = assertNonEmptyField(request.providerId, "providerId");
  return acp.bounded(
    acp.connection.unstable_disableProvider({
      providerId,
      ...(request._meta !== undefined ? { _meta: request._meta } : {}),
    }),
    timeoutMs,
  );
}

/**
 * Wrapper for ACP provider configuration RPCs (`providers/list`, `providers/set`, `providers/disable`).
 * Supports both bound instance usage (for a `GenericAcpConnection`) and stateless static helpers.
 */
export class GenericAcpProviderClient {
  readonly #target: GenericAcpProviderClientTarget;
  readonly #defaultTimeoutMs: number;

  constructor(
    target: GenericAcpProviderClientTarget,
    defaultTimeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS,
  ) {
    this.#target = target;
    this.#defaultTimeoutMs = defaultTimeoutMs;
  }

  static listProviders = listProviders;
  static setProvider = setProvider;
  static disableProvider = disableProvider;

  listProviders(timeoutMs = this.#defaultTimeoutMs): Promise<ListProvidersResponse> {
    return listProviders(this.#target.acp, this.#target.agentCapabilities, timeoutMs);
  }

  setProvider(
    request: SetProviderRequest,
    timeoutMs = this.#defaultTimeoutMs,
  ): Promise<SetProviderResponse> {
    return setProvider(this.#target.acp, this.#target.agentCapabilities, request, timeoutMs);
  }

  disableProvider(
    request: DisableProviderRequest,
    timeoutMs = this.#defaultTimeoutMs,
  ): Promise<DisableProviderResponse> {
    return disableProvider(this.#target.acp, this.#target.agentCapabilities, request, timeoutMs);
  }
}
