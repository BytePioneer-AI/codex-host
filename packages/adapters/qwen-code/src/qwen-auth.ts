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
  type HarnessAccountSnapshot,
  type HarnessAuthAccount,
  type HarnessAuthMethod,
} from "@codexhost/shared-contracts";

import { createQwenSubscriptionReader } from "./qwen-account.js";

const QWEN_HARNESS_ID = harnessIdSchema.parse("qwen-code");
export const QWEN_API_KEY_METHOD_ID = "qwen-api-key";

export type QwenAuthPresetId =
  | "bailian-coding-plan-cn"
  | "bailian-coding-plan-intl"
  | "bailian-token-plan"
  | "dashscope"
  | "openai-compatible";

interface QwenPresetDefinition {
  readonly id: QwenAuthPresetId;
  readonly label: string;
  readonly provider: string;
  readonly plan?: string;
  readonly envKey:
    | "BAILIAN_CODING_PLAN_API_KEY"
    | "BAILIAN_TOKEN_PLAN_API_KEY"
    | "DASHSCOPE_API_KEY"
    | "OPENAI_API_KEY";
  readonly defaultBaseUrl?: string;
}

const QWEN_PRESETS: readonly QwenPresetDefinition[] = [
  {
    id: "bailian-coding-plan-cn",
    label: "百炼国内 Coding Plan",
    provider: "Alibaba Cloud Bailian (CN)",
    plan: "Coding Plan",
    envKey: "BAILIAN_CODING_PLAN_API_KEY",
    defaultBaseUrl: "https://coding.dashscope.aliyuncs.com/v1",
  },
  {
    id: "bailian-coding-plan-intl",
    label: "百炼国际 Coding Plan",
    provider: "Alibaba Cloud Bailian (Intl)",
    plan: "Coding Plan",
    envKey: "BAILIAN_CODING_PLAN_API_KEY",
    defaultBaseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
  },
  {
    id: "bailian-token-plan",
    label: "百炼 Token Plan",
    provider: "Alibaba Cloud Bailian",
    plan: "Token Plan",
    envKey: "BAILIAN_TOKEN_PLAN_API_KEY",
  },
  {
    id: "dashscope",
    label: "DashScope API Key",
    provider: "DashScope",
    envKey: "DASHSCOPE_API_KEY",
  },
  {
    id: "openai-compatible",
    label: "自定义 OpenAI 兼容",
    provider: "OpenAI Compatible",
    envKey: "OPENAI_API_KEY",
  },
] as const;

const PRESET_MAP = new Map<string, QwenPresetDefinition>(
  QWEN_PRESETS.map((preset) => [preset.id, preset]),
);

const MANAGED_ENV_KEYS = [
  "BAILIAN_CODING_PLAN_API_KEY",
  "BAILIAN_TOKEN_PLAN_API_KEY",
  "DASHSCOPE_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
] as const;

interface QwenSlotSecretPayload {
  preset: QwenAuthPresetId;
  apiKey: string;
  baseUrl?: string;
}

const QWEN_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: QWEN_API_KEY_METHOD_ID,
    label: "API Key / Coding Plan",
    description: "配置百炼 Coding Plan、Token Plan、DashScope 或自定义 OpenAI 兼容 API Key",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "preset",
        label: "预设方案",
        type: "select",
        required: true,
        defaultValue: "bailian-coding-plan-cn",
        options: QWEN_PRESETS.map((preset) => ({
          value: preset.id,
          label: preset.label,
          ...(preset.defaultBaseUrl ? { description: preset.defaultBaseUrl } : {}),
        })),
      },
      {
        id: "apiKey",
        label: "API Key",
        type: "secret",
        required: true,
        placeholder: "sk-...",
      },
      {
        id: "baseUrl",
        label: "Base URL（可选）",
        type: "text",
        required: false,
        placeholder: "https://coding.dashscope.aliyuncs.com/v1",
      },
      {
        id: "label",
        label: "账号标签（可选）",
        type: "text",
        required: false,
        placeholder: "例如：工作百炼账号",
      },
    ],
  },
];

function validateOptionalHttpUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  if (/[\r\n\0]/u.test(trimmed)) {
    throw new Error("Base URL contains invalid control characters");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Base URL must be a valid http or https URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Base URL must use http or https");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Base URL must not embed credentials");
  }
  return parsed.toString();
}

function validateSecret(raw: string | undefined, fieldLabel: string): string {
  const value = raw?.trim() ?? "";
  if (!value) throw new Error(`${fieldLabel} is required`);
  if (/[\r\n\0]/u.test(value)) throw new Error(`${fieldLabel} contains invalid control characters`);
  return value;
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

function detectAmbientQwenAuth(
  environment: NodeJS.ProcessEnv | undefined,
): HarnessAuthAccount | null {
  if (!environment) return null;
  for (const preset of QWEN_PRESETS) {
    if (environment[preset.envKey]?.trim()) {
      return {
        id: "env",
        label: `${preset.label} (Environment)`,
        provider: preset.provider,
        ...(preset.plan ? { plan: preset.plan } : {}),
        authKind: "env",
        active: true,
        removable: false,
        switchable: false,
      };
    }
  }
  return null;
}

export interface QwenCodeAuthOptions {
  readonly authSlotsDir?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly onAuthChanged?: () => void;
  readonly now?: () => Date;
}

export interface QwenCodeAuthController extends HarnessAuthCapability {
  inspectAccount(): Promise<HarnessAccountSnapshot | null>;
  accountCacheVersion(): string;
  dispose(): void;
  resolveEnvironment(
    baseEnvironment: NodeJS.ProcessEnv | undefined,
    sessionEnvironment?: Record<string, string | undefined>,
  ): Promise<NodeJS.ProcessEnv | undefined>;
}

export function createQwenCodeAuth(options: QwenCodeAuthOptions): QwenCodeAuthController {
  const now = options.now ?? (() => new Date());
  const subscriptionReader = createQwenSubscriptionReader(options.environment);
  const authChanged = () => {
    subscriptionReader.invalidate();
    options.onAuthChanged?.();
  };
  const store: AuthSlotStore | undefined = options.authSlotsDir
    ? createAuthSlotStore({
        harnessId: QWEN_HARNESS_ID,
        authSlotsDir: options.authSlotsDir,
        now,
      })
    : undefined;

  const requireStore = (): AuthSlotStore => {
    if (!store) {
      throw new Error("Qwen Code auth slot storage directory is not configured");
    }
    return store;
  };

  const buildStatus = async (): Promise<HarnessAuthStatus> => {
    const index = store ? await store.readIndex() : { schemaVersion: 1 as const, slots: [] };
    const activeSlot = index.activeSlotId
      ? index.slots.find((slot) => slot.id === index.activeSlotId)
      : undefined;
    const accounts: HarnessAuthAccount[] = index.slots.map((slot) =>
      slotToAccount(slot, activeSlot?.id),
    );
    if (activeSlot) {
      return harnessAuthStatusSchema.parse({
        harnessId: QWEN_HARNESS_ID,
        mode: "single-slot",
        authenticated: true,
        activeAccountId: activeSlot.id,
        accounts,
        methods: [...QWEN_AUTH_METHODS],
      });
    }
    const subscription = await subscriptionReader.read(false);
    const ambient: HarnessAuthAccount | null = subscription
      ? {
          id: subscription.id,
          ...subscription.identity,
          label: subscription.identity.email ?? subscription.identity.label ?? "Qwen Subscription",
          provider: "Qwen",
          authKind: "oauth",
          active: true,
          removable: false,
          switchable: false,
        }
      : detectAmbientQwenAuth(options.environment);
    if (ambient) {
      return harnessAuthStatusSchema.parse({
        harnessId: QWEN_HARNESS_ID,
        mode: "single-slot",
        authenticated: true,
        activeAccountId: ambient.id,
        accounts: [ambient, ...accounts],
        methods: [...QWEN_AUTH_METHODS],
      });
    }
    return harnessAuthStatusSchema.parse({
      harnessId: QWEN_HARNESS_ID,
      mode: "single-slot",
      authenticated: false,
      accounts,
      methods: [...QWEN_AUTH_METHODS],
    });
  };

  const resolveEnvironment = async (
    baseEnvironment: NodeJS.ProcessEnv | undefined,
    sessionEnvironment?: Record<string, string | undefined>,
  ): Promise<NodeJS.ProcessEnv | undefined> => {
    if (!store) {
      if (!baseEnvironment && !sessionEnvironment) return undefined;
      return { ...baseEnvironment, ...sessionEnvironment };
    }
    const index = await store.readIndex();
    const activeSlot = index.activeSlotId
      ? index.slots.find((slot) => slot.id === index.activeSlotId)
      : undefined;
    if (!activeSlot) {
      if (!baseEnvironment && !sessionEnvironment) return undefined;
      return { ...baseEnvironment, ...sessionEnvironment };
    }
    const payload = await store.readSlotJson<QwenSlotSecretPayload>(activeSlot.id);
    const preset = PRESET_MAP.get(payload.preset);
    if (!preset || !payload.apiKey) {
      if (!baseEnvironment && !sessionEnvironment) return undefined;
      return { ...baseEnvironment, ...sessionEnvironment };
    }
    const injected: NodeJS.ProcessEnv = { ...baseEnvironment };
    for (const key of MANAGED_ENV_KEYS) {
      // Set explicit empty string so `@qwen-code/sdk` overrides host `process.env`
      // instead of resurrecting stale keys from the parent environment.
      injected[key] = "";
    }
    injected[preset.envKey] = payload.apiKey;
    const effectiveBaseUrl = payload.baseUrl || preset.defaultBaseUrl;
    if (effectiveBaseUrl) {
      injected.OPENAI_BASE_URL = effectiveBaseUrl;
    }
    return { ...injected, ...sessionEnvironment };
  };

  const handle = async (params: HarnessAuthParams): Promise<HarnessAuthStatus> => {
    if (params.action === "status" || params.action === "loginStatus") {
      return buildStatus();
    }
    if (params.action === "loginCancel") {
      return buildStatus();
    }
    if (params.action === "loginSubmit") {
      throw new Error("Qwen Code API key login does not accept interactive callback submissions");
    }
    if (params.action === "loginStart") {
      if (params.methodId !== QWEN_API_KEY_METHOD_ID) {
        throw new Error(`Unsupported Qwen Code auth method: '${params.methodId}'`);
      }
      const activeStore = requireStore();
      const presetId = params.options?.preset?.trim() || "bailian-coding-plan-cn";
      const preset = PRESET_MAP.get(presetId);
      if (!preset) {
        throw new Error(`Unsupported Qwen Code preset: '${presetId}'`);
      }
      const apiKey = validateSecret(params.secrets?.apiKey, "API Key");
      const baseUrl = validateOptionalHttpUrl(params.options?.baseUrl);
      const customLabel = params.options?.label?.trim();

      await activeStore.withLock(async () => {
        const index = await activeStore.readIndex();
        const reuseActive =
          !params.addAsNewSlot &&
          index.activeSlotId &&
          index.slots.some((slot) => slot.id === index.activeSlotId);
        const slotId = reuseActive ? index.activeSlotId! : `slot-${randomUUID().slice(0, 12)}`;
        const existing = index.slots.find((slot) => slot.id === slotId);
        const label = customLabel || existing?.label || preset.label;
        const payload: QwenSlotSecretPayload = {
          preset: preset.id,
          apiKey,
          ...(baseUrl ? { baseUrl } : {}),
        };
        await activeStore.writeSlotJson(slotId, payload);
        const slotMeta: AuthSlotMetadata = {
          id: slotId,
          label,
          provider: preset.provider,
          ...(preset.plan ? { plan: preset.plan } : {}),
          authKind: preset.id,
          updatedAt: now().toISOString(),
          extra: {
            preset: preset.id,
            ...(baseUrl ? { baseUrl } : {}),
          },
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
      authChanged();
      return buildStatus();
    }
    if (params.action === "switchAccount") {
      const activeStore = requireStore();
      await activeStore.setActiveSlot(params.accountId);
      authChanged();
      return buildStatus();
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
      authChanged();
      return buildStatus();
    }
    return buildStatus();
  };

  return {
    handle,
    accountCacheVersion: subscriptionReader.version,
    dispose: subscriptionReader.dispose,
    async inspectAccount() {
      // A managed API key takes precedence over any native subscription on disk.
      if ((await store?.readIndex())?.activeSlotId) return null;
      const subscription = await subscriptionReader.read(true);
      if (!subscription?.credits || (await store?.readIndex())?.activeSlotId) return null;
      return { ...subscription.identity, credits: subscription.credits };
    },
    resolveEnvironment,
  };
}
