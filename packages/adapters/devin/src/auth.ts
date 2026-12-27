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
  harnessIdSchema,
  type HarnessAuthAccount,
  type HarnessAuthMethod,
} from "@codexhost/shared-contracts";

import { devinApiKey } from "./credentials.js";

const DEVIN_HARNESS_ID = harnessIdSchema.parse("devin");
export const DEVIN_API_KEY_METHOD_ID = "devin-api-key";

interface DevinSlotSecretPayload {
  apiKey: string;
}

const DEVIN_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: DEVIN_API_KEY_METHOD_ID,
    label: "Devin API Key / PAT",
    description: "配置 Devin API Key / PAT（cog_...），通过 DEVIN_API_KEY 环境变量按活跃槽位注入",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "apiKey",
        label: "Devin API Key / PAT",
        type: "secret",
        required: true,
        placeholder: "cog_...",
      },
      {
        id: "label",
        label: "账号标签（可选）",
        type: "text",
        required: false,
        placeholder: "例如：工作 Devin 账号",
      },
    ],
  },
];

function validateSecret(raw: string | undefined): string {
  const value = raw?.trim() ?? "";
  if (!value) throw new Error("Devin API Key is required");
  if (/[\r\n\0]/u.test(value)) {
    throw new Error("Devin API Key contains invalid control characters");
  }
  return value;
}

function sanitizeDevinAuthError(
  error: unknown,
  secrets: readonly (string | undefined)[] = [],
): Error {
  let message = error instanceof Error ? error.message : "Devin authentication failed";
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 4) {
      message = message.replaceAll(trimmed, "[redacted]");
    }
  }
  message = message
    .replace(/\bcog_[A-Za-z0-9._-]{6,}/giu, "[redacted]")
    .replace(/\b(?:Bearer|Token)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "[redacted]")
    .replace(/\b(?:CODEXHOST_)?DEVIN_API_KEY\s*=\s*\S+/giu, "[redacted]")
    .replace(/[\r\n\u0000-\u001f\u007f]+/gu, " ")
    .trim();
  return new Error(message.slice(0, 512) || "Devin authentication failed");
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

export interface DevinAuthOptions {
  readonly authSlotsDir?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly onAuthChanged?: () => void;
  readonly now?: () => Date;
}

export interface DevinAuthController extends HarnessAuthCapability {
  resolveEnvironment(
    baseEnvironment: NodeJS.ProcessEnv,
    overrideEnvironment?: Record<string, string | undefined>,
  ): Promise<NodeJS.ProcessEnv>;
}

export function createDevinAuth(options: DevinAuthOptions): DevinAuthController {
  const now = options.now ?? (() => new Date());
  const store: AuthSlotStore | undefined = options.authSlotsDir
    ? createAuthSlotStore({
        harnessId: DEVIN_HARNESS_ID,
        authSlotsDir: options.authSlotsDir,
        now,
      })
    : undefined;

  const requireStore = (): AuthSlotStore => {
    if (!store) {
      throw new Error("Devin auth slot storage directory is not configured");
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
        harnessId: DEVIN_HARNESS_ID,
        mode: "single-slot",
        authenticated: true,
        activeAccountId: activeSlot.id,
        accounts,
        methods: [...DEVIN_AUTH_METHODS],
      });
    }
    const baseEnv = options.environment ?? {};
    const existing = await devinApiKey(baseEnv);
    if (existing) {
      const fromEnv = Boolean(
        baseEnv.CODEXHOST_DEVIN_API_KEY?.trim() ||
        baseEnv.DEVIN_API_KEY?.trim() ||
        baseEnv.WINDSURF_API_KEY?.trim(),
      );
      const externalAccount: HarnessAuthAccount = {
        id: fromEnv ? "env" : "native",
        label: fromEnv ? "Devin API Key (Environment)" : "Devin CLI Credentials",
        provider: "Devin",
        authKind: fromEnv ? "env" : "native-file",
        active: true,
        removable: false,
        switchable: false,
      };
      return harnessAuthStatusSchema.parse({
        harnessId: DEVIN_HARNESS_ID,
        mode: "single-slot",
        authenticated: true,
        activeAccountId: externalAccount.id,
        accounts: [externalAccount, ...accounts],
        methods: [...DEVIN_AUTH_METHODS],
      });
    }
    return harnessAuthStatusSchema.parse({
      harnessId: DEVIN_HARNESS_ID,
      mode: "single-slot",
      authenticated: false,
      accounts,
      methods: [...DEVIN_AUTH_METHODS],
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
    const explicitCodexhostKey = overrideEnvironment?.CODEXHOST_DEVIN_API_KEY?.trim();
    const explicitDevinKey = overrideEnvironment?.DEVIN_API_KEY?.trim();
    const overrideWindsurfKey = overrideEnvironment?.WINDSURF_API_KEY?.trim();
    const explicitWindsurfKey =
      overrideWindsurfKey && overrideWindsurfKey !== baseEnvironment.WINDSURF_API_KEY?.trim()
        ? overrideWindsurfKey
        : undefined;
    if (explicitCodexhostKey || explicitDevinKey || explicitWindsurfKey) {
      if (explicitWindsurfKey && !explicitCodexhostKey && !explicitDevinKey) {
        delete merged.CODEXHOST_DEVIN_API_KEY;
        delete merged.DEVIN_API_KEY;
      }
      return merged;
    }
    const payload = await store.readSlotJson<DevinSlotSecretPayload>(activeSlot.id);
    if (payload.apiKey) {
      delete merged.CODEXHOST_DEVIN_API_KEY;
      delete merged.WINDSURF_API_KEY;
      merged.DEVIN_API_KEY = payload.apiKey;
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
        throw new Error("Devin API key login does not accept interactive callback submissions");
      }
      if (params.action === "loginStart") {
        if (params.methodId !== DEVIN_API_KEY_METHOD_ID) {
          throw new Error(`Unsupported Devin auth method: '${params.methodId}'`);
        }
        const activeStore = requireStore();
        const apiKey = validateSecret(params.secrets?.apiKey);
        const customLabel = params.options?.label?.trim();

        await activeStore.withLock(async () => {
          const index = await activeStore.readIndex();
          const reuseActive =
            !params.addAsNewSlot &&
            index.activeSlotId &&
            index.slots.some((slot) => slot.id === index.activeSlotId);
          const slotId = reuseActive ? index.activeSlotId! : `slot-${randomUUID().slice(0, 12)}`;
          const existing = index.slots.find((slot) => slot.id === slotId);
          const label = customLabel || existing?.label || "Devin API Key";
          await activeStore.writeSlotJson(slotId, { apiKey } satisfies DevinSlotSecretPayload);
          const slotMeta: AuthSlotMetadata = {
            id: slotId,
            label,
            provider: "Devin",
            authKind: "api-key",
            updatedAt: now().toISOString(),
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
      throw sanitizeDevinAuthError(error, submittedSecrets);
    }
  };

  return {
    handle,
    resolveEnvironment,
  };
}
