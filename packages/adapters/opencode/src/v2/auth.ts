import type {
  FormField,
  IntegrationInfo,
  IntegrationKeyMethod,
  IntegrationOAuthMethod,
  OpenCodeClient,
} from "@opencode/client";
import {
  authErrorFields,
  SanitizedAuthError,
  type HarnessAuthCapability,
} from "@codexhost/harness-adapter";
import {
  harnessAdapterAuthStatusSchema,
  type HarnessAuthAccount,
  type HarnessAuthActiveLogin,
  type HarnessAuthField,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import type { OpenCodeServerOptions } from "../server-connection.js";
import { waitForConfigPlugins } from "./catalog.js";
import { V2Connection } from "./connection.js";
import { harnessId } from "./state.js";

const MAX_ACCOUNTS = 64;
const MAX_METHODS = 32;
const MAX_FIELDS = 16;
const MAX_OPTIONS = 64;
const DEFAULT_STARTUP_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_LOGIN_LIFETIME_MS = 10 * 60_000;
const KEY_METHOD_PREFIX = "key:";
const OAUTH_METHOD_PREFIX = "oauth:";
const GENERIC_API_KEY_METHOD_ID = "api-key";

const POPULAR_INTEGRATION_ORDER = [
  "anthropic",
  "openai",
  "google",
  "openrouter",
  "xai",
  "deepseek",
  "github-copilot",
  "groq",
  "mistral",
  "opencode",
];

export interface V2AuthConnection {
  client(): Promise<OpenCodeClient>;
  close(): Promise<void>;
  readonly stderrTail?: string;
}

export interface OpenCodeV2AuthOptions {
  serverOptions: OpenCodeServerOptions;
  cwd?: string;
  onMutated?: () => void;
  createConnection?: (options: OpenCodeServerOptions, cwd: string) => V2AuthConnection;
  waitForPlugins?: (client: OpenCodeClient, cwd: string, timeoutMs: number) => Promise<void>;
  maxLoginLifetimeMs?: number;
}

interface ActiveOAuthLogin {
  loginId: string;
  redactionSecrets: string[];
  integrationID: string;
  methodId: string;
  primitive: "browser-oauth" | "device-code";
  mode: "auto" | "code";
  verificationUri?: string;
  userCode?: string;
  instructions?: string;
  expiresAt?: string;
  connection: V2AuthConnection;
  client: OpenCodeClient;
  timer: ReturnType<typeof setTimeout>;
}

function clampString(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function safeHttpUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function normalizeEpochMs(raw: number | undefined): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return raw > 1e12 ? raw : raw * 1000;
}

function extractUserCode(instructions: string | undefined): string | undefined {
  if (!instructions) return undefined;
  const patterns = [
    /(?:enter|use|user|verification)\s+code[:\s]+([A-Z0-9][A-Z0-9-]{3,24})/iu,
    /\bcode[:\s]+([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\b/u,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(instructions);
    if (match?.[1]) return clampString(match[1], 128);
  }
  return undefined;
}

function loginError(
  error: unknown,
  fallback: string,
  params?: HarnessAuthParams,
  extraSecrets: readonly string[] = [],
): SanitizedAuthError {
  return new SanitizedAuthError(error, { fallback, params, extraSecrets, maxLength: 1024 });
}

function integrationPriority(integration: IntegrationInfo): number {
  const connectedBoost = integration.connections.length > 0 ? 0 : 100;
  const popularIndex = POPULAR_INTEGRATION_ORDER.indexOf(integration.id.toLowerCase());
  return connectedBoost + (popularIndex >= 0 ? popularIndex : 50);
}

function sortIntegrations(integrations: readonly IntegrationInfo[]): IntegrationInfo[] {
  return [...integrations].sort((left, right) => {
    const priorityDiff = integrationPriority(left) - integrationPriority(right);
    if (priorityDiff !== 0) return priorityDiff;
    return left.name.localeCompare(right.name);
  });
}

function mapFormFields(
  fields: readonly FormField[] | undefined,
  reservedIds: ReadonlySet<string>,
): HarnessAuthField[] {
  if (!fields || fields.length === 0) return [];
  const mapped: HarnessAuthField[] = [];
  for (const field of fields) {
    if (mapped.length >= MAX_FIELDS) break;
    if (field.type === "external" || field.hidden) continue;
    const id = clampString(field.key, 128);
    if (!id || reservedIds.has(id)) continue;
    const label = clampString(field.title || field.key, 256);
    if (field.type === "string") {
      if (field.options && field.options.length > 0) {
        mapped.push({
          id,
          label,
          type: "select",
          ...(field.required !== undefined ? { required: field.required } : {}),
          ...(field.default ? { defaultValue: clampString(field.default, 1024) } : {}),
          options: field.options.slice(0, MAX_OPTIONS).map((option) => ({
            value: clampString(option.value, 256),
            label: clampString(option.label, 256),
            ...(option.description ? { description: clampString(option.description, 512) } : {}),
          })),
        });
      } else {
        const isSecret = /secret|token|password|api[_-]?key/iu.test(id);
        mapped.push({
          id,
          label,
          type: isSecret ? "secret" : "text",
          ...(field.required !== undefined ? { required: field.required } : {}),
          ...(field.placeholder ? { placeholder: clampString(field.placeholder, 256) } : {}),
          ...(field.default && !isSecret ? { defaultValue: clampString(field.default, 1024) } : {}),
        });
      }
    } else if (field.type === "boolean") {
      mapped.push({
        id,
        label,
        type: "select",
        ...(field.required !== undefined ? { required: field.required } : {}),
        ...(field.default !== undefined ? { defaultValue: String(field.default) } : {}),
        options: [
          { value: "true", label: "Yes" },
          { value: "false", label: "No" },
        ],
      });
    } else if (field.type === "number" || field.type === "integer") {
      mapped.push({
        id,
        label,
        type: "text",
        ...(field.required !== undefined ? { required: field.required } : {}),
        ...(typeof field.default === "number" ? { defaultValue: String(field.default) } : {}),
      });
    }
  }
  return mapped;
}

function mapKeyMethod(
  integration: IntegrationInfo,
  method: IntegrationKeyMethod,
): HarnessAuthMethod {
  const id = clampString(`${KEY_METHOD_PREFIX}${integration.id}`, 128);
  const label = clampString(
    method.label ? `${integration.name} (${method.label})` : `${integration.name} API Key`,
    256,
  );
  const baseFields: HarnessAuthField[] = [
    {
      id: "key",
      label: "API Key",
      type: "secret",
      required: true,
    },
    {
      id: "label",
      label: "Label",
      type: "text",
      required: false,
      placeholder: integration.name,
    },
  ];
  const extra = mapFormFields(method.form, new Set(["key", "label"]));
  return {
    id,
    label,
    primitive: "secret-form",
    fields: [...baseFields, ...extra].slice(0, MAX_FIELDS),
    supportsAddSlot: true,
    remoteSupported: true,
  };
}

function mapOAuthMethod(
  integration: IntegrationInfo,
  method: IntegrationOAuthMethod,
): HarnessAuthMethod {
  const id = clampString(`${OAUTH_METHOD_PREFIX}${integration.id}:${method.id}`, 128);
  const label = clampString(
    method.label && method.label.toLowerCase() !== integration.name.toLowerCase()
      ? `${integration.name} — ${method.label}`
      : integration.name,
    256,
  );
  const extra = mapFormFields(method.form, new Set(["label"]));
  const fields: HarnessAuthField[] = [
    ...extra,
    {
      id: "label",
      label: "Label",
      type: "text" as const,
      required: false,
      placeholder: integration.name,
    },
  ].slice(0, MAX_FIELDS);
  return {
    id,
    label,
    primitive: "browser-oauth",
    ...(fields.length > 0 ? { fields } : {}),
    supportsAddSlot: true,
    remoteSupported: true,
  };
}

export function mapOpenCodeIntegrationsToStatus(
  integrations: readonly IntegrationInfo[],
  activatedByIntegration: ReadonlyMap<string, string>,
  activeLogin?: HarnessAuthActiveLogin,
  error?: string | SanitizedAuthError,
): HarnessAuthStatus {
  const sorted = sortIntegrations(integrations);
  const accounts: HarnessAuthAccount[] = [];
  const oauthMethods: HarnessAuthMethod[] = [];
  const keyMethods: HarnessAuthMethod[] = [];
  const keyIntegrationOptions: Array<{ value: string; label: string }> = [];

  for (const integration of sorted) {
    const credentialConnections = integration.connections.filter(
      (connection) => connection.type === "credential",
    );
    const preferredId = activatedByIntegration.get(integration.id);
    const hasPreferred =
      preferredId !== undefined &&
      credentialConnections.some((connection) => connection.id === preferredId);

    for (const connection of integration.connections) {
      if (accounts.length >= MAX_ACCOUNTS) break;
      if (connection.type === "credential") {
        const isFirst = credentialConnections[0]?.id === connection.id;
        const active = hasPreferred ? connection.id === preferredId : isFirst;
        accounts.push({
          id: clampString(connection.id, 256),
          label: clampString(connection.label || integration.name || integration.id, 320),
          provider: clampString(integration.id, 128),
          authKind: connection.method === "oauth" ? "oauth" : "api_key",
          active,
          removable: true,
          switchable: credentialConnections.length > 1,
        });
      } else if (connection.type === "env") {
        accounts.push({
          id: clampString(`env:${integration.id}:${connection.name}`, 256),
          label: clampString(`${integration.name} (${connection.name})`, 320),
          provider: clampString(integration.id, 128),
          authKind: "env",
          active: true,
          removable: false,
          switchable: false,
        });
      }
    }

    let addedKeyForIntegration = false;
    for (const method of integration.methods) {
      if (method.type === "oauth") {
        oauthMethods.push(mapOAuthMethod(integration, method));
      } else if (method.type === "key" && !addedKeyForIntegration) {
        addedKeyForIntegration = true;
        keyMethods.push(mapKeyMethod(integration, method));
        if (keyIntegrationOptions.length < MAX_OPTIONS) {
          keyIntegrationOptions.push({
            value: clampString(integration.id, 256),
            label: clampString(integration.name || integration.id, 256),
          });
        }
      }
    }
  }

  let methods: HarnessAuthMethod[];
  if (oauthMethods.length + keyMethods.length <= MAX_METHODS) {
    methods = [...oauthMethods, ...keyMethods];
  } else {
    const genericKeyMethod: HarnessAuthMethod | undefined =
      keyIntegrationOptions.length > 0
        ? {
            id: GENERIC_API_KEY_METHOD_ID,
            label: "API Key",
            description: "Connect an OpenCode provider with an API key",
            primitive: "secret-form",
            fields: [
              {
                id: "integrationID",
                label: "Provider",
                type: "select",
                required: true,
                options: keyIntegrationOptions,
              },
              {
                id: "key",
                label: "API Key",
                type: "secret",
                required: true,
              },
              {
                id: "label",
                label: "Label",
                type: "text",
                required: false,
              },
            ],
            supportsAddSlot: true,
            remoteSupported: true,
          }
        : undefined;
    const oauthBudget = genericKeyMethod ? MAX_METHODS - 1 : MAX_METHODS;
    methods = [
      ...oauthMethods.slice(0, oauthBudget),
      ...(genericKeyMethod ? [genericKeyMethod] : []),
    ];
  }

  const activeAccount = accounts.find((account) => account.active) ?? accounts[0];

  return harnessAdapterAuthStatusSchema.parse({
    harnessId,
    mode: "coexistence",
    authenticated: accounts.length > 0,
    ...(activeAccount ? { activeAccountId: activeAccount.id } : {}),
    accounts,
    methods,
    ...(activeLogin ? { activeLogin } : {}),
    ...authErrorFields(error),
  });
}

function extractAnswerPayload(
  options: Record<string, string> | undefined,
  secrets: Record<string, string> | undefined,
  excludedKeys: ReadonlySet<string>,
): Record<string, string> | undefined {
  const answer: Record<string, string> = {};
  for (const [key, value] of Object.entries(options ?? {})) {
    if (excludedKeys.has(key) || value.length === 0) continue;
    answer[key] = value;
  }
  for (const [key, value] of Object.entries(secrets ?? {})) {
    if (excludedKeys.has(key) || value.length === 0) continue;
    answer[key] = value;
  }
  return Object.keys(answer).length > 0 ? answer : undefined;
}

function buildActiveLoginSnapshot(
  active: ActiveOAuthLogin,
  state: HarnessAuthActiveLogin["state"],
  error?: string | SanitizedAuthError,
): HarnessAuthActiveLogin {
  return {
    loginId: active.loginId,
    methodId: active.methodId,
    primitive: active.primitive,
    state,
    ...(active.verificationUri ? { verificationUri: active.verificationUri } : {}),
    ...(active.userCode ? { userCode: active.userCode } : {}),
    ...(active.mode === "code" ? { canSubmitCode: true } : {}),
    ...(active.instructions ? { instructions: active.instructions } : {}),
    ...(active.expiresAt ? { expiresAt: active.expiresAt } : {}),
    ...(error ? { error: typeof error === "string" ? error : error.message } : {}),
  };
}

export function createOpenCodeV2Auth(config: OpenCodeV2AuthOptions): HarnessAuthCapability {
  const cwd = config.cwd ?? process.cwd();
  const location = { directory: cwd };
  const startupTimeoutMs = config.serverOptions.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const maxLoginLifetimeMs = config.maxLoginLifetimeMs ?? DEFAULT_MAX_LOGIN_LIFETIME_MS;
  const createConnection =
    config.createConnection ?? ((options, directory) => new V2Connection(options, directory));
  const waitPlugins = config.waitForPlugins ?? waitForConfigPlugins;

  let activeLogin: ActiveOAuthLogin | null = null;
  let disposed = false;
  let oauthStartGeneration = 0;
  const pendingConnections = new Set<V2AuthConnection>();
  const activatedByIntegration = new Map<string, string>();
  const credentialToIntegration = new Map<string, string>();

  const releaseLogin = async (
    current: ActiveOAuthLogin | null,
    options?: { cancelRemote?: boolean },
  ): Promise<void> => {
    if (!current || current !== activeLogin) return;
    activeLogin = null;
    current.redactionSecrets = [];
    clearTimeout(current.timer);
    if (options?.cancelRemote) {
      await current.client.integration.oauth
        .cancel({
          integrationID: current.integrationID,
          attemptID: current.loginId,
          location,
        })
        .catch(() => undefined);
    }
    await current.connection.close().catch(() => undefined);
  };

  const openReadyConnection = async (): Promise<{
    connection: V2AuthConnection;
    client: OpenCodeClient;
  }> => {
    if (disposed) throw new Error("OpenCode auth capability is closed");
    const connection = createConnection(config.serverOptions, cwd);
    pendingConnections.add(connection);
    try {
      const client = await connection.client();
      await waitPlugins(client, cwd, startupTimeoutMs);
      if (disposed) throw new Error("OpenCode auth capability closed during startup");
      return { connection, client };
    } catch (error) {
      pendingConnections.delete(connection);
      await connection.close().catch(() => undefined);
      throw error;
    }
  };

  /** Uses the kept-alive OAuth connection when present, otherwise a transient connection. */
  const withClient = async <T>(run: (client: OpenCodeClient) => Promise<T>): Promise<T> => {
    if (activeLogin) {
      const { client, redactionSecrets } = activeLogin;
      try {
        return await run(client);
      } catch (error) {
        throw new SanitizedAuthError(error, { extraSecrets: redactionSecrets });
      }
    }
    const { connection, client } = await openReadyConnection();
    try {
      return await run(client);
    } finally {
      pendingConnections.delete(connection);
      await connection.close().catch(() => undefined);
    }
  };

  const readStatusWithClient = async (
    client: OpenCodeClient,
    loginSnapshot?: HarnessAuthActiveLogin,
    error?: string | SanitizedAuthError,
  ): Promise<HarnessAuthStatus> => {
    const { data: integrations } = await client.integration.list({ location });
    credentialToIntegration.clear();
    for (const integration of integrations) {
      for (const connection of integration.connections) {
        if (connection.type === "credential") {
          credentialToIntegration.set(connection.id, integration.id);
        }
      }
    }
    return mapOpenCodeIntegrationsToStatus(
      integrations,
      activatedByIntegration,
      loginSnapshot,
      error,
    );
  };

  const fallbackStatus = (error: string | SanitizedAuthError): HarnessAuthStatus =>
    harnessAdapterAuthStatusSchema.parse({
      harnessId,
      mode: "coexistence",
      authenticated: false,
      accounts: [],
      methods: [],
      ...authErrorFields(error),
    });

  return {
    async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
      if (disposed) return fallbackStatus("OpenCode Adapter is closed");

      if (params.action === "status") {
        return withClient((client) =>
          readStatusWithClient(
            client,
            activeLogin ? buildActiveLoginSnapshot(activeLogin, "waiting") : undefined,
          ),
        );
      }

      if (params.action === "loginStart") {
        const methodId = params.methodId.trim();
        const label = params.options?.label?.trim() || undefined;

        if (methodId === GENERIC_API_KEY_METHOD_ID || methodId.startsWith(KEY_METHOD_PREFIX)) {
          const integrationID =
            methodId === GENERIC_API_KEY_METHOD_ID
              ? (params.options?.integrationID ?? params.options?.provider ?? "").trim()
              : methodId.slice(KEY_METHOD_PREFIX.length).trim();
          const key = (params.secrets?.key ?? params.secrets?.apiKey ?? "").trim();
          if (!integrationID) {
            return withClient((client) =>
              readStatusWithClient(client, undefined, "Provider selection is required."),
            );
          }
          if (!key) {
            return withClient((client) =>
              readStatusWithClient(client, undefined, "API key is required."),
            );
          }
          const answer = extractAnswerPayload(
            params.options,
            params.secrets,
            new Set(["integrationID", "provider", "key", "apiKey", "label"]),
          );
          return withClient(async (client) => {
            try {
              await client.integration.connect.key({
                integrationID,
                key,
                location,
                ...(label ? { label } : {}),
                ...(answer ? { answer } : {}),
              });
              config.onMutated?.();
              return await readStatusWithClient(client);
            } catch (error) {
              return readStatusWithClient(
                client,
                undefined,
                loginError(error, "Failed to save OpenCode API key", params),
              );
            }
          });
        }

        if (methodId.startsWith(OAUTH_METHOD_PREFIX)) {
          const rest = methodId.slice(OAUTH_METHOD_PREFIX.length);
          const separator = rest.indexOf(":");
          const integrationID = separator > 0 ? rest.slice(0, separator).trim() : "";
          const oauthMethodID = separator > 0 ? rest.slice(separator + 1).trim() : "";
          if (!integrationID || !oauthMethodID) {
            return withClient((client) =>
              readStatusWithClient(
                client,
                undefined,
                `Invalid OpenCode OAuth method '${methodId}'.`,
              ),
            );
          }

          const startGen = ++oauthStartGeneration;
          await releaseLogin(activeLogin, { cancelRemote: true });
          if (disposed) return fallbackStatus("OpenCode Adapter is closed");
          if (startGen !== oauthStartGeneration) {
            return withClient((client) =>
              readStatusWithClient(
                client,
                activeLogin ? buildActiveLoginSnapshot(activeLogin, "waiting") : undefined,
              ),
            ).catch(() => fallbackStatus("OpenCode OAuth sign-in was superseded"));
          }

          let connection: V2AuthConnection;
          let client: OpenCodeClient;
          try {
            ({ connection, client } = await openReadyConnection());
          } catch (error) {
            return fallbackStatus(
              loginError(error, "Failed to start OpenCode OAuth sign-in", params),
            );
          }

          const releaseUnadopted = async (attemptID?: string) => {
            if (attemptID) {
              await client.integration.oauth
                .cancel({ integrationID, attemptID, location })
                .catch(() => undefined);
            }
            pendingConnections.delete(connection);
            await connection.close().catch(() => undefined);
          };

          if (disposed || startGen !== oauthStartGeneration) {
            await releaseUnadopted();
            if (disposed) return fallbackStatus("OpenCode Adapter is closed");
            return withClient((activeClient) =>
              readStatusWithClient(
                activeClient,
                activeLogin ? buildActiveLoginSnapshot(activeLogin, "waiting") : undefined,
              ),
            ).catch(() => fallbackStatus("OpenCode OAuth sign-in was superseded"));
          }

          let createdSession: ActiveOAuthLogin | undefined;
          try {
            const answer = extractAnswerPayload(params.options, params.secrets, new Set(["label"]));
            const { data: attempt } = await client.integration.oauth.connect({
              integrationID,
              methodID: oauthMethodID,
              location,
              ...(label ? { label } : {}),
              ...(answer ? { answer } : {}),
            });
            if (disposed || startGen !== oauthStartGeneration) {
              await releaseUnadopted(attempt.attemptID);
              if (disposed) return fallbackStatus("OpenCode Adapter is closed");
              return withClient((activeClient) =>
                readStatusWithClient(
                  activeClient,
                  activeLogin ? buildActiveLoginSnapshot(activeLogin, "waiting") : undefined,
                ),
              ).catch(() => fallbackStatus("OpenCode OAuth sign-in was superseded"));
            }

            const verificationUri = safeHttpUrl(attempt.url);
            const instructions = attempt.instructions
              ? clampString(attempt.instructions, 2048)
              : undefined;
            const userCode = extractUserCode(instructions);
            const expiresMs = normalizeEpochMs(attempt.time?.expires);
            const remainingMs =
              expiresMs !== undefined
                ? Math.min(Math.max(expiresMs - Date.now(), 1_000), maxLoginLifetimeMs)
                : maxLoginLifetimeMs;
            const expiresAt =
              expiresMs !== undefined ? new Date(expiresMs).toISOString() : undefined;

            const session: ActiveOAuthLogin = {
              loginId: clampString(attempt.attemptID, 256),
              redactionSecrets: Object.values(params.secrets ?? {}),
              integrationID,
              methodId,
              primitive: userCode && attempt.mode === "auto" ? "device-code" : "browser-oauth",
              mode: attempt.mode,
              ...(verificationUri ? { verificationUri } : {}),
              ...(userCode ? { userCode } : {}),
              ...(instructions ? { instructions } : {}),
              ...(expiresAt ? { expiresAt } : {}),
              connection,
              client,
              timer: setTimeout(() => {
                if (activeLogin === session) {
                  void releaseLogin(activeLogin, { cancelRemote: true });
                } else {
                  void session.connection.close().catch(() => undefined);
                }
              }, remainingMs),
            };
            session.timer.unref?.();
            createdSession = session;
            pendingConnections.delete(connection);
            activeLogin = session;

            return await readStatusWithClient(client, buildActiveLoginSnapshot(session, "waiting"));
          } catch (error) {
            if (createdSession) {
              createdSession.redactionSecrets = [];
              clearTimeout(createdSession.timer);
              if (activeLogin === createdSession) activeLogin = null;
            }
            const message = loginError(error, "Failed to start OpenCode OAuth sign-in", params);
            const status = disposed
              ? fallbackStatus("OpenCode Adapter is closed")
              : await readStatusWithClient(client, undefined, message).catch(() =>
                  fallbackStatus(message),
                );
            pendingConnections.delete(connection);
            await connection.close().catch(() => undefined);
            return status;
          }
        }

        return withClient((client) =>
          readStatusWithClient(
            client,
            undefined,
            `Unsupported OpenCode auth method '${methodId}'.`,
          ),
        );
      }

      if (params.action === "loginStatus") {
        const current = activeLogin;
        if (!current || current.loginId !== params.loginId) {
          return withClient((client) =>
            readStatusWithClient(
              client,
              current ? buildActiveLoginSnapshot(current, "waiting") : undefined,
              "OpenCode sign-in session is no longer active.",
            ),
          );
        }

        const secrets = current.redactionSecrets;
        try {
          const { data: attemptStatus } = await current.client.integration.oauth.status({
            integrationID: current.integrationID,
            attemptID: current.loginId,
            location,
          });

          if (attemptStatus.status === "pending") {
            return await readStatusWithClient(
              current.client,
              buildActiveLoginSnapshot(current, "waiting"),
            );
          }

          if (attemptStatus.status === "complete") {
            config.onMutated?.();
            const status = await readStatusWithClient(
              current.client,
              buildActiveLoginSnapshot(current, "succeeded"),
            );
            await releaseLogin(current);
            return status;
          }

          const failureMessage =
            attemptStatus.status === "failed"
              ? loginError(attemptStatus.message, "OpenCode OAuth sign-in failed", params, secrets)
              : "OpenCode OAuth sign-in expired";
          const status = await readStatusWithClient(
            current.client,
            buildActiveLoginSnapshot(current, "failed", failureMessage),
            failureMessage,
          );
          await releaseLogin(current);
          return status;
        } catch (error) {
          const message = loginError(
            error,
            "Failed to check OpenCode OAuth status",
            params,
            secrets,
          );
          const status = await readStatusWithClient(
            current.client,
            buildActiveLoginSnapshot(current, "failed", message),
            message,
          ).catch(() => fallbackStatus(message));
          await releaseLogin(current);
          return status;
        }
      }

      if (params.action === "loginSubmit") {
        const current = activeLogin;
        if (!current || current.loginId !== params.loginId) {
          return withClient((client) =>
            readStatusWithClient(
              client,
              current ? buildActiveLoginSnapshot(current, "waiting") : undefined,
              "No active OpenCode OAuth session to submit this code to.",
            ),
          );
        }

        const secrets = current.redactionSecrets;
        secrets.push(params.input);
        try {
          await current.client.integration.oauth.complete({
            integrationID: current.integrationID,
            attemptID: current.loginId,
            code: params.input,
            location,
          });
          config.onMutated?.();
          const status = await readStatusWithClient(
            current.client,
            buildActiveLoginSnapshot(current, "succeeded"),
          );
          await releaseLogin(current);
          return status;
        } catch (error) {
          const message = loginError(
            error,
            "Failed to complete OpenCode OAuth sign-in",
            params,
            secrets,
          );
          return readStatusWithClient(
            current.client,
            buildActiveLoginSnapshot(current, "waiting", message),
            message,
          ).catch(() => fallbackStatus(message));
        }
      }

      if (params.action === "loginCancel") {
        const current = activeLogin;
        if (current && current.loginId === params.loginId) {
          await current.client.integration.oauth
            .cancel({
              integrationID: current.integrationID,
              attemptID: current.loginId,
              location,
            })
            .catch(() => undefined);
          const status = await readStatusWithClient(current.client).catch(() => undefined);
          await releaseLogin(current);
          if (status) return status;
        }
        return withClient((client) =>
          readStatusWithClient(
            client,
            activeLogin ? buildActiveLoginSnapshot(activeLogin, "waiting") : undefined,
          ),
        );
      }

      if (params.action === "logout") {
        const accountId = params.accountId?.trim();
        if (!accountId) {
          return withClient((client) =>
            readStatusWithClient(
              client,
              activeLogin ? buildActiveLoginSnapshot(activeLogin, "waiting") : undefined,
              "Specify an OpenCode credential to remove.",
            ),
          );
        }
        if (accountId.startsWith("env:")) {
          return withClient((client) =>
            readStatusWithClient(
              client,
              activeLogin ? buildActiveLoginSnapshot(activeLogin, "waiting") : undefined,
              "Environment-variable credentials cannot be removed here; unset the environment variable instead.",
            ),
          );
        }
        return withClient(async (client) => {
          try {
            await client.credential.remove({ credentialID: accountId });
            const integrationID = credentialToIntegration.get(accountId);
            if (integrationID && activatedByIntegration.get(integrationID) === accountId) {
              activatedByIntegration.delete(integrationID);
            }
            config.onMutated?.();
            return await readStatusWithClient(
              client,
              activeLogin ? buildActiveLoginSnapshot(activeLogin, "waiting") : undefined,
            );
          } catch (error) {
            return readStatusWithClient(
              client,
              activeLogin ? buildActiveLoginSnapshot(activeLogin, "waiting") : undefined,
              loginError(error, "Failed to remove OpenCode credential"),
            );
          }
        });
      }

      // params.action === "switchAccount"
      const accountId = params.accountId.trim();
      if (accountId.startsWith("env:")) {
        return withClient((client) =>
          readStatusWithClient(
            client,
            activeLogin ? buildActiveLoginSnapshot(activeLogin, "waiting") : undefined,
            "Environment-variable credentials cannot be activated manually.",
          ),
        );
      }
      return withClient(async (client) => {
        try {
          await client.credential.activate({ credentialID: accountId });
          const integrationID = credentialToIntegration.get(accountId);
          if (integrationID) {
            activatedByIntegration.set(integrationID, accountId);
          }
          config.onMutated?.();
          return await readStatusWithClient(
            client,
            activeLogin ? buildActiveLoginSnapshot(activeLogin, "waiting") : undefined,
          );
        } catch (error) {
          return readStatusWithClient(
            client,
            activeLogin ? buildActiveLoginSnapshot(activeLogin, "waiting") : undefined,
            loginError(error, "Failed to activate OpenCode credential"),
          );
        }
      });
    },

    async dispose(): Promise<void> {
      disposed = true;
      oauthStartGeneration += 1;
      await releaseLogin(activeLogin, { cancelRemote: true });
      const inFlight = [...pendingConnections];
      pendingConnections.clear();
      await Promise.all(inFlight.map((conn) => conn.close().catch(() => undefined)));
    },
  };
}
