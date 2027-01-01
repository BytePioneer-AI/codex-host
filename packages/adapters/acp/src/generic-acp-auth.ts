import { randomUUID } from "node:crypto";
import type { AuthMethod, AuthMethodEnvVar, AuthMethodTerminal } from "@agentclientprotocol/sdk";
import type { HarnessAuthCapability } from "@codexhost/harness-adapter";
import {
  CUSTOM_ACP_ENV_KEY_PATTERN,
  harnessAuthStatusSchema,
  harnessIdSchema,
  isForbiddenCustomAcpEnvKey,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthField,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
  type HarnessId,
} from "@codexhost/shared-contracts";
import type { GenericAcpConnection } from "./generic-acp-connection.js";
import { GenericAcpError, genericAcpError } from "./generic-acp-errors.js";

const DEFAULT_LOGOUT_TIMEOUT_MS = 15_000;
const DEFAULT_TERMINAL_LOGIN_TIMEOUT_MS = 5 * 60_000;
const MAX_AUTH_METHODS = 32;
const MAX_AUTH_FIELDS = 16;

export interface GenericAcpAuthSessionState {
  readonly activeMethodId?: string;
  readonly loggedOut: boolean;
  readonly envOverrides?: Readonly<Record<string, string>>;
}

export interface GenericAcpAuthController extends HarnessAuthCapability {
  /** Synchronizes runtime auth state after an adapter-initiated authenticate call succeeds. */
  recordAuthenticated?(methodId: string): void;
}

export interface GenericAcpAuthOptions {
  readonly harnessId: HarnessId | string;
  /**
   * Creates a fresh short-lived connection for one auth operation; always closed in `finally`.
   * Receives optional environment overrides collected from `env_var` auth fields.
   */
  readonly createConnection: (
    environmentOverrides?: Readonly<Record<string, string>>,
  ) => Promise<GenericAcpConnection> | GenericAcpConnection;
  /** Optional display name or CLI command used to build terminal-login guidance. */
  readonly displayName?: string;
  readonly command?: string;
  /** Optional preconfigured ACP auth method ID when already configured on the instance. */
  readonly configuredAuthMethodId?: string;
  /** Timeout in milliseconds for `logout` RPC calls (defaults to 15000). */
  readonly timeoutMs?: number;
  /** Maximum duration a terminal handoff login remains in `waiting` before settling (defaults to 5m). */
  readonly terminalLoginTimeoutMs?: number;
  /** Optional callback invoked after a successful `authenticate` or `logout`. */
  readonly onAuthChanged?: (state: GenericAcpAuthSessionState) => void;
}

export interface GenericAcpAuthProbe {
  readonly authMethods: readonly AuthMethod[];
  readonly supportsLogout: boolean;
  readonly agentName?: string;
}

function isTerminalMethod(method: AuthMethod): method is AuthMethodTerminal & { type: "terminal" } {
  return "type" in method && method.type === "terminal";
}

function isEnvVarMethod(method: AuthMethod): method is AuthMethodEnvVar & { type: "env_var" } {
  return "type" in method && method.type === "env_var";
}

function isHttpUrl(value: string | null | undefined): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048 || !/^https?:\/\//iu.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function sanitizeAuthText(
  text: string,
  maxLength: number,
  secrets: readonly string[] = [],
): string {
  let clean = text;
  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      clean = clean.replaceAll(trimmed, "[redacted]");
    }
  }
  clean = clean
    .replace(/\b(?:Bearer|Token)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "[redacted]")
    .replace(/[\r\n\u0000-\u001f\u007f]+/gu, " ")
    .trim();
  return clean.slice(0, maxLength);
}

function sanitizeAuthError(error: unknown, secrets: readonly string[] = []): GenericAcpError {
  const mapped = genericAcpError(error);
  const cleanMessage =
    sanitizeAuthText(mapped.message, 512, secrets) || "Generic ACP authentication failed";
  return new GenericAcpError(mapped.code, cleanMessage, mapped.retryable, mapped.stderrTail);
}

function terminalGuidance(method: AuthMethodTerminal, command?: string): string {
  const args = Array.isArray(method.args) && method.args.length > 0 ? method.args.join(" ") : "";
  const binary = command?.trim();
  const cmdHint = binary ? (args ? `${binary} ${args}` : binary) : args ? `<agent> ${args}` : "";
  const base = method.description?.trim();
  const suffix = cmdHint
    ? `Run "${cmdHint}" in a local terminal to complete "${method.name}", then refresh status.`
    : `Complete terminal authentication for "${method.name}" in a local terminal, then refresh status.`;
  return sanitizeAuthText(base ? `${base} ${suffix}` : suffix, 2048);
}

function mapAcpAuthMethod(method: AuthMethod, command?: string): HarnessAuthMethod | null {
  const id = method.id.trim().slice(0, 128);
  if (!id) return null;
  const label = (method.name.trim() || id).slice(0, 256);

  if (isEnvVarMethod(method)) {
    const helpUrl = isHttpUrl(method.link) ? method.link.trim() : undefined;
    const fields: HarnessAuthField[] = [];
    for (const variable of method.vars.slice(0, MAX_AUTH_FIELDS)) {
      const fieldId = variable.name.trim().slice(0, 128);
      if (!fieldId) continue;
      fields.push({
        id: fieldId,
        label: (variable.label?.trim() || fieldId).slice(0, 256),
        type: variable.secret === false ? "text" : "secret",
        required: variable.optional !== true,
        ...(helpUrl ? { helpUrl } : {}),
      });
    }
    const description = method.description?.trim()
      ? sanitizeAuthText(method.description, 1024)
      : undefined;
    return {
      id,
      label,
      ...(description ? { description } : {}),
      primitive: "secret-form",
      ...(fields.length > 0 ? { fields } : {}),
      supportsAddSlot: false,
      remoteSupported: true,
    };
  }

  if (isTerminalMethod(method)) {
    const description = sanitizeAuthText(terminalGuidance(method, command), 1024);
    return {
      id,
      label,
      ...(description ? { description } : {}),
      primitive: "external-app-handoff",
      supportsAddSlot: false,
      remoteSupported: false,
    };
  }

  const description = method.description?.trim()
    ? sanitizeAuthText(method.description, 1024)
    : undefined;
  return {
    id,
    label,
    ...(description ? { description } : {}),
    primitive: "external-app-handoff",
    supportsAddSlot: false,
    remoteSupported: true,
  };
}

function authKindFor(method: AuthMethod | undefined): string {
  if (!method) return "native";
  if (isEnvVarMethod(method)) return "env-var";
  if (isTerminalMethod(method)) return "terminal";
  return "acp-authenticate";
}

function collectEnvOverrides(
  method: AuthMethodEnvVar,
  params: Extract<HarnessAuthParams, { action: "loginStart" }>,
): Record<string, string> {
  const overrides: Record<string, string> = {};
  for (const variable of method.vars) {
    const key = variable.name.trim();
    if (!key) continue;
    if (!CUSTOM_ACP_ENV_KEY_PATTERN.test(key) || isForbiddenCustomAcpEnvKey(key)) {
      throw new GenericAcpError(
        "invalidRequest",
        `Authentication environment variable "${key}" is restricted or invalid`,
      );
    }
    const raw =
      variable.secret === false
        ? (params.options?.[key] ?? params.secrets?.[key])
        : (params.secrets?.[key] ?? params.options?.[key]);
    const trimmed = raw?.trim() ?? "";
    if (!trimmed) {
      if (variable.optional !== true) {
        throw new GenericAcpError(
          "invalidRequest",
          `Required authentication field "${key}" is missing`,
        );
      }
      continue;
    }
    if (/[\r\n\0]/u.test(trimmed)) {
      throw new GenericAcpError(
        "invalidRequest",
        `Authentication field "${key}" contains invalid control characters`,
      );
    }
    overrides[key] = trimmed;
  }
  return overrides;
}

/** Extracts read-only authentication metadata from an initialized `GenericAcpConnection`. */
export function probeGenericAcpAuth(connection: GenericAcpConnection): GenericAcpAuthProbe {
  const agentInfo = connection.agent?.agentInfo;
  const agentName = agentInfo?.title?.trim() || agentInfo?.name?.trim() || undefined;
  return {
    authMethods: connection.authMethods,
    supportsLogout: connection.agentCapabilities?.auth?.logout != null,
    ...(agentName ? { agentName } : {}),
  };
}

/**
 * Creates a standard `HarnessAuthCapability` backed by ACP `initialize` (`authMethods`),
 * `authenticate`, and `logout` (`agentCapabilities.auth?.logout`).
 */
export function createGenericAcpAuth(options: GenericAcpAuthOptions): GenericAcpAuthController {
  const harnessId = harnessIdSchema.parse(options.harnessId);
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGOUT_TIMEOUT_MS;
  const terminalLoginTimeoutMs =
    options.terminalLoginTimeoutMs ?? DEFAULT_TERMINAL_LOGIN_TIMEOUT_MS;
  let activeMethodId: string | undefined = options.configuredAuthMethodId?.trim() || undefined;
  let confirmedAuthenticated = false;
  let loggedOut = false;
  let activeEnvOverrides: Record<string, string> | undefined;
  let activeLogin: HarnessAuthActiveLogin | null = null;
  let activeLoginExpiresAtMs: number | undefined;

  const notifyAuthChanged = (): void => {
    options.onAuthChanged?.({
      ...(activeMethodId ? { activeMethodId } : {}),
      loggedOut,
      ...(activeEnvOverrides && Object.keys(activeEnvOverrides).length > 0
        ? { envOverrides: { ...activeEnvOverrides } }
        : {}),
    });
  };

  const buildStatus = (
    probe: GenericAcpAuthProbe,
    login?: HarnessAuthActiveLogin,
    errorMessage?: string,
  ): HarnessAuthStatus => {
    const methods: HarnessAuthMethod[] = [];
    for (const rawMethod of probe.authMethods.slice(0, MAX_AUTH_METHODS)) {
      const mapped = mapAcpAuthMethod(rawMethod, options.command);
      if (mapped) methods.push(mapped);
    }

    const provider = (options.displayName?.trim() || probe.agentName)?.slice(0, 128);
    const matchedActive = activeMethodId
      ? probe.authMethods.find((method) => method.id === activeMethodId)
      : undefined;

    let authenticated = false;
    let activeAccountId: string | undefined;
    const accounts: HarnessAuthAccount[] = [];

    if (!loggedOut && confirmedAuthenticated) {
      authenticated = true;
      if (activeMethodId || probe.supportsLogout) {
        activeAccountId = (activeMethodId ?? "native").slice(0, 256);
        accounts.push({
          id: activeAccountId,
          label: (matchedActive?.name.trim() || provider || activeAccountId).slice(0, 320),
          ...(provider ? { provider } : {}),
          authKind: authKindFor(matchedActive),
          active: true,
          removable: probe.supportsLogout,
          switchable: false,
        });
      }
    } else if (!loggedOut && probe.authMethods.length === 0 && !errorMessage) {
      authenticated = true;
      if (probe.supportsLogout) {
        activeAccountId = activeMethodId?.slice(0, 256) ?? "native";
        accounts.push({
          id: activeAccountId,
          label: (provider || "ACP Agent").slice(0, 320),
          ...(provider ? { provider } : {}),
          authKind: "native",
          active: true,
          removable: true,
          switchable: false,
        });
      }
    }

    return harnessAuthStatusSchema.parse({
      harnessId,
      mode: "single-slot",
      authenticated,
      ...(activeAccountId ? { activeAccountId } : {}),
      accounts,
      methods,
      ...(login ? { activeLogin: login } : {}),
      ...(errorMessage ? { error: sanitizeAuthText(errorMessage, 1024) } : {}),
    });
  };

  const inspectStatus = async (login?: HarnessAuthActiveLogin): Promise<HarnessAuthStatus> => {
    let connection: GenericAcpConnection | undefined;
    try {
      connection = await options.createConnection(activeEnvOverrides);
      await connection.initialize();
      const probe = probeGenericAcpAuth(connection);
      let effectiveLogin = login;
      if (
        effectiveLogin &&
        effectiveLogin.state === "waiting" &&
        effectiveLogin.primitive === "external-app-handoff"
      ) {
        const stillNeedsMethod = probe.authMethods.some(
          (method) => method.id === effectiveLogin!.methodId,
        );
        if (probe.authMethods.length === 0 || !stillNeedsMethod) {
          confirmedAuthenticated = true;
          // The terminal auth method vanished because external login completed; do not retain
          // a disappeared methodId as activeMethodId for future authenticate() calls.
          if (activeMethodId === effectiveLogin.methodId) {
            activeMethodId = undefined;
          }
          loggedOut = false;
          effectiveLogin = {
            ...effectiveLogin,
            state: "succeeded",
          };
          activeLogin = effectiveLogin;
          activeLoginExpiresAtMs = undefined;
          notifyAuthChanged();
        } else if (activeLoginExpiresAtMs !== undefined && Date.now() >= activeLoginExpiresAtMs) {
          effectiveLogin = {
            ...effectiveLogin,
            state: "failed",
            error:
              "Terminal login timed out; finish signing in from a terminal and refresh status.",
          };
          activeLogin = effectiveLogin;
          activeLoginExpiresAtMs = undefined;
        }
      }
      return buildStatus(probe, effectiveLogin);
    } catch (error) {
      const mapped = genericAcpError(error);
      return buildStatus({ authMethods: [], supportsLogout: false }, login, mapped.message);
    } finally {
      await connection?.close().catch(() => undefined);
    }
  };

  const handleLoginStart = async (
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> => {
    if (params.addAsNewSlot) {
      throw new GenericAcpError(
        "unsupported",
        "Generic ACP does not support multi-account slots; sign in directly to authenticate the agent",
      );
    }
    const secrets = params.secrets ? Object.values(params.secrets) : [];
    let probeConnection: GenericAcpConnection | undefined;
    let authConnection: GenericAcpConnection | undefined;
    try {
      probeConnection = await options.createConnection(activeEnvOverrides);
      await probeConnection.initialize();
      const probe = probeGenericAcpAuth(probeConnection);
      const targetMethod = probe.authMethods.find((method) => method.id === params.methodId);
      if (!targetMethod) {
        throw new GenericAcpError(
          "invalidRequest",
          `Unsupported ACP auth method: "${params.methodId}"`,
        );
      }

      if (isTerminalMethod(targetMethod)) {
        const expiresAtMs = Date.now() + terminalLoginTimeoutMs;
        const guidanceLogin: HarnessAuthActiveLogin = {
          loginId: randomUUID(),
          methodId: targetMethod.id.slice(0, 128),
          primitive: "external-app-handoff",
          state: "waiting",
          instructions: terminalGuidance(targetMethod, options.command),
          expiresAt: new Date(expiresAtMs).toISOString(),
        };
        activeLogin = guidanceLogin;
        activeLoginExpiresAtMs = expiresAtMs;
        return buildStatus(probe, guidanceLogin);
      }

      let targetConnection = probeConnection;
      let submittedEnvOverrides: Record<string, string> | undefined;
      if (isEnvVarMethod(targetMethod)) {
        const envOverrides = collectEnvOverrides(targetMethod, params);
        if (Object.keys(envOverrides).length > 0) {
          submittedEnvOverrides = envOverrides;
          await probeConnection.close().catch(() => undefined);
          probeConnection = undefined;
          authConnection = await options.createConnection(envOverrides);
          await authConnection.initialize();
          targetConnection = authConnection;
        }
      }

      await targetConnection.authenticate(targetMethod.id);
      activeMethodId = targetMethod.id;
      confirmedAuthenticated = true;
      loggedOut = false;
      activeLoginExpiresAtMs = undefined;
      if (submittedEnvOverrides) {
        activeEnvOverrides = { ...(activeEnvOverrides ?? {}), ...submittedEnvOverrides };
      }
      const completedLogin: HarnessAuthActiveLogin = {
        loginId: randomUUID(),
        methodId: targetMethod.id.slice(0, 128),
        primitive: isEnvVarMethod(targetMethod) ? "secret-form" : "external-app-handoff",
        state: "succeeded",
        instructions: sanitizeAuthText(
          `Authenticated via "${targetMethod.name || targetMethod.id}".`,
          2048,
        ),
      };
      activeLogin = completedLogin;
      notifyAuthChanged();
      return buildStatus(probeGenericAcpAuth(targetConnection), completedLogin);
    } catch (error) {
      throw sanitizeAuthError(error, secrets);
    } finally {
      await Promise.allSettled([
        probeConnection?.close().catch(() => undefined),
        authConnection?.close().catch(() => undefined),
      ]);
    }
  };

  const handleLogout = async (
    params: Extract<HarnessAuthParams, { action: "logout" }>,
  ): Promise<HarnessAuthStatus> => {
    let connection: GenericAcpConnection | undefined;
    try {
      connection = await options.createConnection(activeEnvOverrides);
      await connection.initialize();
      const probe = probeGenericAcpAuth(connection);
      if (!probe.supportsLogout) {
        throw new GenericAcpError(
          "unsupported",
          "ACP agent does not advertise auth.logout capability",
        );
      }
      if (
        params.accountId &&
        activeMethodId &&
        params.accountId !== activeMethodId &&
        params.accountId !== "native"
      ) {
        throw new GenericAcpError(
          "unsupported",
          `Generic ACP does not manage multi-account slot "${params.accountId}"`,
        );
      }
      await connection.acp.bounded(connection.acp.connection.logout({}), timeoutMs);
      activeMethodId = undefined;
      confirmedAuthenticated = false;
      loggedOut = true;
      activeEnvOverrides = undefined;
      activeLogin = null;
      activeLoginExpiresAtMs = undefined;
      notifyAuthChanged();
      return buildStatus(probe);
    } catch (error) {
      throw sanitizeAuthError(error);
    } finally {
      await connection?.close().catch(() => undefined);
    }
  };

  return {
    recordAuthenticated(methodId: string): void {
      const trimmed = methodId.trim();
      if (!trimmed) return;
      activeMethodId = trimmed;
      confirmedAuthenticated = true;
      loggedOut = false;
    },

    async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
      switch (params.action) {
        case "status":
          return inspectStatus(
            activeLogin && (activeLogin.state === "starting" || activeLogin.state === "waiting")
              ? activeLogin
              : undefined,
          );
        case "loginStart":
          return handleLoginStart(params);
        case "loginStatus":
          if (!activeLogin || activeLogin.loginId !== params.loginId) {
            throw new GenericAcpError(
              "invalidRequest",
              `ACP login session "${params.loginId}" was not found`,
            );
          }
          return inspectStatus(activeLogin);
        case "loginSubmit":
          throw new GenericAcpError(
            "unsupported",
            "Generic ACP authentication does not accept interactive callback submissions",
          );
        case "loginCancel":
          if (activeLogin?.loginId === params.loginId) {
            activeLogin = null;
            activeLoginExpiresAtMs = undefined;
          }
          return inspectStatus();
        case "switchAccount":
          throw new GenericAcpError(
            "unsupported",
            "Generic ACP does not support saved multi-account slots",
          );
        case "logout":
          return handleLogout(params);
      }
    },

    dispose(): void {
      activeLogin = null;
      activeLoginExpiresAtMs = undefined;
      activeEnvOverrides = undefined;
    },
  };
}
