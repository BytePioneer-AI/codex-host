import { randomUUID } from "node:crypto";

import {
  createAuthSlotStore,
  type AuthSlotMetadata,
  type AuthSlotStore,
  type HarnessAuthCapability,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/harness-adapter";
import {
  harnessAuthStatusSchema,
  type HarnessAuthAccount,
  type HarnessAuthMethod,
} from "@codexhost/shared-contracts";

import { CODEBUDDY_ID } from "./common.js";

export const CODEBUDDY_API_KEY_METHOD_ID = "codebuddy-api-key";

interface CodeBuddySlotSecretPayload {
  apiKey: string;
  baseUrl?: string;
}

const CODEBUDDY_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: CODEBUDDY_API_KEY_METHOD_ID,
    label: "CodeBuddy API Key",
    description:
      "配置 CODEBUDDY_API_KEY（及可选 CODEBUDDY_BASE_URL），按活跃槽位注入子进程环境变量",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "apiKey",
        label: "CodeBuddy API Key",
        type: "secret",
        required: true,
        placeholder: "CODEBUDDY_API_KEY",
      },
      {
        id: "baseUrl",
        label: "Base URL（可选）",
        type: "text",
        required: false,
        placeholder: "https://...",
      },
      {
        id: "label",
        label: "账号标签（可选）",
        type: "text",
        required: false,
        placeholder: "例如：工作 CodeBuddy",
      },
    ],
  },
];

function validateSecret(raw: string | undefined): string {
  const value = raw?.trim() ?? "";
  if (!value) throw new Error("CodeBuddy API Key is required");
  if (/[\r\n\0]/u.test(value)) {
    throw new Error("CodeBuddy API Key contains invalid control characters");
  }
  return value;
}

function validateOptionalBaseUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (/[\r\n\0]/u.test(trimmed)) {
    throw new Error("CODEBUDDY_BASE_URL contains invalid control characters");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("CODEBUDDY_BASE_URL must be a valid http or https URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("CODEBUDDY_BASE_URL must use http or https");
  }
  if (parsed.username || parsed.password) {
    throw new Error("CODEBUDDY_BASE_URL must not embed credentials");
  }
  return parsed.toString();
}

/**
 * Strips submitted secrets and credential-shaped tokens from error text.
 * CodeBuddy native stderr is never forwarded here.
 */
export function sanitizeCodeBuddyAuthError(
  error: unknown,
  secrets: readonly (string | undefined)[] = [],
): Error {
  let message = error instanceof Error ? error.message : "CodeBuddy authentication failed";
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 4) {
      message = message.replaceAll(trimmed, "[redacted]");
    }
  }
  message = message
    .replace(/\b(?:Bearer|Token)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "[redacted]")
    .replace(/\bCODEBUDDY_API_KEY\s*=\s*\S+/giu, "CODEBUDDY_API_KEY=[redacted]")
    .replace(/\b(?:sk|cb|pat|cog)_[A-Za-z0-9._-]{6,}/giu, "[redacted]")
    .replace(/[\r\n\u0000-\u001f\u007f]+/gu, " ")
    .trim();
  return new Error(message.slice(0, 512) || "CodeBuddy authentication failed");
}

function slotToAccount(
  slot: AuthSlotMetadata,
  activeSlotId: string | undefined,
): HarnessAuthAccount {
  const active = slot.id === activeSlotId;
  return {
    id: slot.id,
    label: slot.label,
    ...(slot.email ? { email: slot.email } : {}),
    ...(slot.plan ? { plan: slot.plan } : {}),
    ...(slot.provider ? { provider: slot.provider } : {}),
    authKind: slot.authKind,
    active,
    removable: true,
    switchable: !active,
    ...(slot.cachedQuotaSummary ? { cachedQuotaSummary: slot.cachedQuotaSummary } : {}),
    updatedAt: slot.updatedAt,
  };
}

export interface CodeBuddyAuthOptions {
  readonly authSlotsDir?: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly onAuthChanged?: () => void;
  readonly now?: () => Date;
}

export interface CodeBuddyAuthController extends HarnessAuthCapability {
  resolveEnvironment(
    baseEnvironment: NodeJS.ProcessEnv,
    overrideEnvironment?: Record<string, string | undefined>,
  ): Promise<NodeJS.ProcessEnv>;
}

export function createCodeBuddyAuth(options: CodeBuddyAuthOptions): CodeBuddyAuthController {
  const now = options.now ?? (() => new Date());
  const store: AuthSlotStore | undefined = options.authSlotsDir
    ? createAuthSlotStore({
        harnessId: CODEBUDDY_ID,
        authSlotsDir: options.authSlotsDir,
        now,
      })
    : undefined;

  const requireStore = (): AuthSlotStore => {
    if (!store) {
      throw new Error("CodeBuddy auth slot storage directory is not configured");
    }
    return store;
  };

  const buildStatus = async (): Promise<HarnessAuthStatus> => {
    const index = store ? await store.readIndex() : { schemaVersion: 1 as const, slots: [] };
    const activeSlot = index.activeSlotId
      ? index.slots.find((slot) => slot.id === index.activeSlotId)
      : undefined;
    const accounts = index.slots.map((slot) => slotToAccount(slot, activeSlot?.id));
    if (activeSlot) {
      return harnessAuthStatusSchema.parse({
        harnessId: CODEBUDDY_ID,
        mode: "single-slot",
        authenticated: true,
        activeAccountId: activeSlot.id,
        accounts,
        methods: [...CODEBUDDY_AUTH_METHODS],
      });
    }
    if (options.environment.CODEBUDDY_API_KEY?.trim()) {
      const envAccount: HarnessAuthAccount = {
        id: "env",
        label: "CodeBuddy API Key (Environment)",
        provider: "CodeBuddy",
        authKind: "env",
        active: true,
        removable: false,
        switchable: false,
      };
      return harnessAuthStatusSchema.parse({
        harnessId: CODEBUDDY_ID,
        mode: "single-slot",
        authenticated: true,
        activeAccountId: envAccount.id,
        accounts: [envAccount, ...accounts],
        methods: [...CODEBUDDY_AUTH_METHODS],
      });
    }
    return harnessAuthStatusSchema.parse({
      harnessId: CODEBUDDY_ID,
      mode: "single-slot",
      authenticated: false,
      accounts,
      methods: [...CODEBUDDY_AUTH_METHODS],
    });
  };

  const resolveEnvironment = async (
    baseEnvironment: NodeJS.ProcessEnv,
    overrideEnvironment?: Record<string, string | undefined>,
  ): Promise<NodeJS.ProcessEnv> => {
    const merged: NodeJS.ProcessEnv = overrideEnvironment
      ? { ...baseEnvironment, ...overrideEnvironment }
      : { ...baseEnvironment };
    if (!store) return merged;
    const index = await store.readIndex();
    const activeSlot = index.activeSlotId
      ? index.slots.find((slot) => slot.id === index.activeSlotId)
      : undefined;
    if (!activeSlot) return merged;
    if (overrideEnvironment?.CODEBUDDY_API_KEY?.trim()) {
      return merged;
    }
    const payload = await store.readSlotJson<CodeBuddySlotSecretPayload>(activeSlot.id);
    if (payload.apiKey) {
      merged.CODEBUDDY_API_KEY = payload.apiKey;
      if (payload.baseUrl) {
        merged.CODEBUDDY_BASE_URL = payload.baseUrl;
      } else if (!overrideEnvironment?.CODEBUDDY_BASE_URL) {
        delete merged.CODEBUDDY_BASE_URL;
      }
    }
    return merged;
  };

  const handle = async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
    const submittedSecrets =
      params.action === "loginStart" && params.secrets ? Object.values(params.secrets) : [];
    try {
      if (
        params.action === "status" ||
        params.action === "loginStatus" ||
        params.action === "loginCancel"
      ) {
        return await buildStatus();
      }
      if (params.action === "loginSubmit") {
        throw new Error("CodeBuddy API key login does not accept interactive callback submissions");
      }
      if (params.action === "loginStart") {
        if (params.methodId !== CODEBUDDY_API_KEY_METHOD_ID) {
          throw new Error(`Unsupported CodeBuddy auth method: '${params.methodId}'`);
        }
        const activeStore = requireStore();
        const apiKey = validateSecret(params.secrets?.apiKey);
        const baseUrl = validateOptionalBaseUrl(params.options?.baseUrl);
        const customLabel = params.options?.label?.trim();

        await activeStore.withLock(async () => {
          const index = await activeStore.readIndex();
          const reuseActive =
            !params.addAsNewSlot &&
            index.activeSlotId &&
            index.slots.some((slot) => slot.id === index.activeSlotId);
          const slotId = reuseActive ? index.activeSlotId! : `slot-${randomUUID().slice(0, 12)}`;
          const existing = index.slots.find((slot) => slot.id === slotId);
          const label = customLabel || existing?.label || "CodeBuddy API Key";
          const payload: CodeBuddySlotSecretPayload = {
            apiKey,
            ...(baseUrl ? { baseUrl } : {}),
          };
          await activeStore.writeSlotJson(slotId, payload);
          const slotMeta: AuthSlotMetadata = {
            id: slotId,
            label,
            provider: "CodeBuddy",
            authKind: "api-key",
            updatedAt: now().toISOString(),
            ...(baseUrl ? { extra: { baseUrl } } : {}),
          };
          const nextSlots = [...index.slots];
          const position = nextSlots.findIndex((entry) => entry.id === slotId);
          if (position >= 0) nextSlots[position] = slotMeta;
          else nextSlots.push(slotMeta);
          await activeStore.writeIndex({
            schemaVersion: 1,
            activeSlotId: slotId,
            slots: nextSlots,
          });
        });
        options.onAuthChanged?.();
        return await buildStatus();
      }
      if (params.action === "switchAccount") {
        const activeStore = requireStore();
        await activeStore.setActiveSlot(params.accountId);
        options.onAuthChanged?.();
        return await buildStatus();
      }
      if (params.action === "logout") {
        const activeStore = requireStore();
        const index = await activeStore.readIndex();
        const targetId = params.accountId ?? index.activeSlotId;
        if (targetId && index.slots.some((slot) => slot.id === targetId)) {
          await activeStore.deleteSlot(targetId);
        } else if (!params.accountId && index.activeSlotId) {
          await activeStore.setActiveSlot(undefined);
        }
        options.onAuthChanged?.();
        return await buildStatus();
      }
      return await buildStatus();
    } catch (error) {
      throw sanitizeCodeBuddyAuthError(error, submittedSecrets);
    }
  };

  return {
    handle,
    resolveEnvironment,
  };
}
