import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  createAuthSlotStore,
  type AuthSlotMetadata,
  type AuthSlotStore,
  type HarnessAuthCapability,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/harness-adapter";
import { environmentValue } from "@codexhost/harness-discovery";
import {
  harnessAuthStatusSchema,
  type HarnessAuthAccount,
  type HarnessAuthMethod,
} from "@codexhost/shared-contracts";
import { COMMAND_CODE_HARNESS_ID, commandCodeHome } from "./command.js";

export const COMMAND_CODE_API_KEY_METHOD_ID = "command-code-api-key";
const MAX_AUTH_ACCOUNTS = 64;
const MAX_ACCOUNT_SLOTS = MAX_AUTH_ACCOUNTS - 1; // Reserve space for a later native CLI account.

interface CommandCodeSlotSecretPayload {
  apiKey: string;
}

export interface CommandCodeNativeCredential {
  apiKey: string;
  source: "environment" | "file";
  userName?: string;
  userId?: string;
  authenticatedAt?: string;
}

const COMMAND_CODE_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: COMMAND_CODE_API_KEY_METHOD_ID,
    label: "Command Code API Key",
    description:
      "Store an API key created in Command Code Studio in a Host Account slot. The active slot is passed to Command Code as COMMAND_CODE_API_KEY.",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "apiKey",
        label: "Command Code API Key",
        type: "secret",
        required: true,
        helpUrl: "https://commandcode.ai/docs/studio#api-keys",
      },
      {
        id: "label",
        label: "Account label (optional)",
        type: "text",
        required: false,
        placeholder: "e.g. Work Command Code account",
      },
    ],
  },
];

function validateSecret(raw: string | undefined): string {
  const value = raw?.trim() ?? "";
  if (!value) throw new Error("Command Code API Key is required");
  if (/[\r\n\0]/u.test(value)) {
    throw new Error("Command Code API Key contains invalid control characters");
  }
  return value;
}

function sanitizeAuthError(error: unknown, secrets: readonly (string | undefined)[] = []): Error {
  let message = error instanceof Error ? error.message : "Command Code authentication failed";
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 4) message = message.replaceAll(trimmed, "[redacted]");
  }
  message = message
    .replace(/\b(?:Bearer|Token)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "[redacted]")
    .replace(/\bCOMMAND_CODE_API_KEY\s*=\s*\S+/giu, "[redacted]")
    .replace(/[\r\n\u0000-\u001f\u007f]+/gu, " ")
    .trim();
  return new Error(message.slice(0, 512) || "Command Code authentication failed");
}

function commandCodeAuthFile(environment: NodeJS.ProcessEnv): string {
  return path.join(commandCodeHome(environment), ".commandcode", "auth.json");
}

/** Detect native sign-ins that bypass the Host's auth slot mutations. */
export function commandCodeNativeAuthVersion(environment: NodeJS.ProcessEnv): string {
  const envKey = environmentValue(environment, "COMMAND_CODE_API_KEY")?.trim();
  if (envKey) return `env:${createHash("sha256").update(envKey).digest("hex")}`;
  try {
    const auth = readFileSync(commandCodeAuthFile(environment));
    return `file:${createHash("sha256").update(auth).digest("hex")}`;
  } catch {
    return "no-native-auth";
  }
}

export async function commandCodeNativeCredential(
  environment: NodeJS.ProcessEnv,
): Promise<CommandCodeNativeCredential | undefined> {
  const envKey = environmentValue(environment, "COMMAND_CODE_API_KEY")?.trim();
  if (envKey) return { apiKey: envKey, source: "environment" };
  try {
    const parsed = JSON.parse(await readFile(commandCodeAuthFile(environment), "utf8")) as Record<
      string,
      unknown
    >;
    const apiKey = typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "";
    if (!apiKey) return undefined;
    return {
      apiKey,
      source: "file",
      ...(typeof parsed.userName === "string" && parsed.userName.trim()
        ? { userName: parsed.userName.trim().slice(0, 256) }
        : {}),
      ...(typeof parsed.userId === "string" && parsed.userId.trim()
        ? { userId: parsed.userId.trim() }
        : {}),
      ...(typeof parsed.authenticatedAt === "string" && parsed.authenticatedAt.trim()
        ? { authenticatedAt: parsed.authenticatedAt.trim() }
        : {}),
    };
  } catch {
    return undefined;
  }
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
    updatedAt: slot.updatedAt,
  };
}

function nativeAccount(native: CommandCodeNativeCredential, active: boolean): HarnessAuthAccount {
  return {
    id: native.source === "environment" ? "env" : "native",
    label:
      native.source === "environment"
        ? "Command Code API Key (Environment)"
        : native.userName
          ? `${native.userName} · Command Code`
          : "Command Code CLI Credentials",
    provider: "Command Code",
    authKind: native.source === "environment" ? "env" : "native-file",
    active,
    removable: false,
    switchable: !active,
    ...(native.authenticatedAt ? { updatedAt: native.authenticatedAt } : {}),
  };
}

export interface CommandCodeAuthOptions {
  readonly authSlotsDir?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly onAuthChanged?: () => void;
  readonly now?: () => Date;
}

export interface CommandCodeAuthController extends HarnessAuthCapability {
  resolveEnvironment(
    baseEnvironment: NodeJS.ProcessEnv,
    overrideEnvironment?: Record<string, string | undefined>,
  ): Promise<NodeJS.ProcessEnv>;
}

export function createCommandCodeAuth(options: CommandCodeAuthOptions): CommandCodeAuthController {
  const now = options.now ?? (() => new Date());
  const store: AuthSlotStore | undefined = options.authSlotsDir
    ? createAuthSlotStore({
        harnessId: COMMAND_CODE_HARNESS_ID,
        authSlotsDir: options.authSlotsDir,
        now,
      })
    : undefined;
  const requireStore = (): AuthSlotStore => {
    if (!store) throw new Error("Command Code auth slot storage directory is not configured");
    return store;
  };

  const buildStatus = async (): Promise<HarnessAuthStatus> => {
    const index = store ? await store.readIndex() : { schemaVersion: 1 as const, slots: [] };
    const activeSlot = index.activeSlotId
      ? index.slots.find((slot) => slot.id === index.activeSlotId)
      : undefined;
    const native = await commandCodeNativeCredential(options.environment ?? {});
    const accounts = [
      ...index.slots.map((slot) => slotToAccount(slot, activeSlot?.id)),
      ...(native && index.slots.length < MAX_AUTH_ACCOUNTS
        ? [nativeAccount(native, !activeSlot)]
        : []),
    ].slice(0, MAX_AUTH_ACCOUNTS);
    const activeAccountId = activeSlot?.id ?? (native ? nativeAccount(native, true).id : undefined);
    return harnessAuthStatusSchema.parse({
      harnessId: COMMAND_CODE_HARNESS_ID,
      mode: "single-slot",
      authenticated: Boolean(activeSlot || native),
      ...(activeAccountId ? { activeAccountId } : {}),
      accounts,
      methods: [...COMMAND_CODE_AUTH_METHODS],
    });
  };

  const resolveEnvironment = async (
    baseEnvironment: NodeJS.ProcessEnv,
    overrideEnvironment?: Record<string, string | undefined>,
  ): Promise<NodeJS.ProcessEnv> => {
    const merged: NodeJS.ProcessEnv = overrideEnvironment
      ? { ...baseEnvironment, ...overrideEnvironment }
      : { ...baseEnvironment };
    for (const key of Object.keys(merged)) {
      if (key.toLowerCase() === "command_code_api_key") delete merged[key];
    }
    const explicitKey = environmentValue(overrideEnvironment ?? {}, "COMMAND_CODE_API_KEY")?.trim();
    if (explicitKey) {
      merged.COMMAND_CODE_API_KEY = explicitKey;
      return merged;
    }
    const baseKey = environmentValue(baseEnvironment, "COMMAND_CODE_API_KEY")?.trim();
    if (!store) {
      if (baseKey) merged.COMMAND_CODE_API_KEY = baseKey;
      return merged;
    }
    return store.withLock(async () => {
      const index = await store.readIndex();
      const activeSlot = index.activeSlotId
        ? index.slots.find((slot) => slot.id === index.activeSlotId)
        : undefined;
      if (!activeSlot) {
        if (baseKey) merged.COMMAND_CODE_API_KEY = baseKey;
        return merged;
      }
      let payload: CommandCodeSlotSecretPayload;
      try {
        payload = await store.readSlotJson<CommandCodeSlotSecretPayload>(activeSlot.id);
      } catch {
        throw new Error("Command Code active Account slot could not be read");
      }
      const key = payload.apiKey?.trim() || baseKey;
      if (key) merged.COMMAND_CODE_API_KEY = key;
      return merged;
    });
  };

  const validateLogin = (params: Extract<HarnessAuthParams, { action: "loginStart" }>) => {
    if (params.methodId !== COMMAND_CODE_API_KEY_METHOD_ID) {
      throw new Error(`Unsupported Command Code auth method: '${params.methodId}'`);
    }
    const apiKey = validateSecret(params.secrets?.apiKey);
    const customLabel = params.options?.label?.trim();
    if (customLabel && /[\r\n\0]/u.test(customLabel)) {
      throw new Error("Command Code account label contains invalid control characters");
    }
    return { apiKey, customLabel };
  };

  const checkSlotCapacity = async (
    activeStore: AuthSlotStore,
    creatingNewSlot: boolean,
  ): Promise<void> => {
    if (!creatingNewSlot) return;
    const index = await activeStore.readIndex();
    if (index.slots.length >= MAX_ACCOUNT_SLOTS) {
      throw new Error(
        "Command Code account limit reached (64 accounts including a native account)",
      );
    }
  };

  const deleteSlotSafely = async (activeStore: AuthSlotStore, slotId: string) => {
    await activeStore.withLock(async () => {
      const slotsDirectory = path.join(activeStore.rootDir, "slots");
      const slotDirectory = path.resolve(slotsDirectory, slotId);
      const relative = path.relative(slotsDirectory, slotDirectory);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error("Command Code Account slot path is invalid");
      }
      const staged = path.join(slotsDirectory, `.deleting-${slotId}-${randomUUID().slice(0, 8)}`);
      let stagedDirectory = false;
      try {
        await rename(slotDirectory, staged);
        stagedDirectory = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      try {
        const index = await activeStore.readIndex();
        if (!index.slots.some((slot) => slot.id === slotId)) {
          if (stagedDirectory)
            await rm(staged, { recursive: true, force: true }).catch(() => undefined);
          return;
        }
        await activeStore.writeIndex({
          schemaVersion: 1,
          ...(index.activeSlotId && index.activeSlotId !== slotId
            ? { activeSlotId: index.activeSlotId }
            : {}),
          slots: index.slots.filter((slot) => slot.id !== slotId),
        });
      } catch (error) {
        if (stagedDirectory) await rename(staged, slotDirectory).catch(() => undefined);
        throw error;
      }
      if (stagedDirectory)
        await rm(staged, { recursive: true, force: true }).catch(() => undefined);
    });
  };

  const preflightMutation = async (params: HarnessAuthParams): Promise<void> => {
    if (params.action === "loginStart") {
      validateLogin(params);
      const activeStore = requireStore();
      await activeStore.withLock(async () => {
        const index = await activeStore.readIndex();
        const reuseActive =
          !params.addAsNewSlot &&
          index.activeSlotId !== undefined &&
          index.slots.some((slot) => slot.id === index.activeSlotId);
        await checkSlotCapacity(activeStore, !reuseActive);
      });
      return;
    }
    if (params.action === "loginSubmit") {
      throw new Error("Command Code API key login does not accept callback submissions");
    }
    if (params.action === "switchAccount") {
      const activeStore = requireStore();
      if (params.accountId === "native" || params.accountId === "env") {
        const native = await commandCodeNativeCredential(options.environment ?? {});
        const nativeId = native?.source === "environment" ? "env" : "native";
        if (!native || params.accountId !== nativeId) {
          throw new Error("The selected native Command Code account is not available");
        }
        return;
      }
      const index = await activeStore.readIndex();
      if (!index.slots.some((slot) => slot.id === params.accountId)) {
        throw new Error("The selected Command Code account is not available");
      }
      return;
    }
    if (params.action === "logout") {
      requireStore();
      if (params.accountId === "native" || params.accountId === "env") {
        throw new Error(
          "Command Code CLI credentials are managed by the CLI; run `command-code logout` in a terminal",
        );
      }
    }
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
        throw new Error("Command Code API key login does not accept callback submissions");
      }
      if (params.action === "loginStart") {
        const { apiKey, customLabel } = validateLogin(params);
        const activeStore = requireStore();
        await activeStore.withLock(async () => {
          const index = await activeStore.readIndex();
          const reuseActive =
            !params.addAsNewSlot &&
            index.activeSlotId !== undefined &&
            index.slots.some((slot) => slot.id === index.activeSlotId);
          await checkSlotCapacity(activeStore, !reuseActive);
          const slotId = reuseActive ? index.activeSlotId! : `slot-${randomUUID().slice(0, 12)}`;
          const existing = index.slots.find((slot) => slot.id === slotId);
          const label = customLabel?.slice(0, 128) || existing?.label || "Command Code API Key";
          await activeStore.writeSlotJson(slotId, {
            apiKey,
          } satisfies CommandCodeSlotSecretPayload);
          const slot: AuthSlotMetadata = {
            id: slotId,
            label,
            provider: "Command Code",
            authKind: "api-key",
            updatedAt: now().toISOString(),
          };
          const nextSlots = [...index.slots];
          const position = nextSlots.findIndex((entry) => entry.id === slotId);
          if (position >= 0) nextSlots[position] = slot;
          else nextSlots.push(slot);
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
        if (params.accountId === "native" || params.accountId === "env") {
          const native = await commandCodeNativeCredential(options.environment ?? {});
          const nativeId = native?.source === "environment" ? "env" : "native";
          if (!native || params.accountId !== nativeId) {
            throw new Error("The selected native Command Code account is not available");
          }
          await activeStore.setActiveSlot(undefined);
        } else {
          await activeStore.setActiveSlot(params.accountId);
        }
        options.onAuthChanged?.();
        return await buildStatus();
      }
      if (params.action === "logout") {
        const activeStore = requireStore();
        const index = await activeStore.readIndex();
        const targetId = params.accountId ?? index.activeSlotId;
        if (targetId && index.slots.some((slot) => slot.id === targetId)) {
          await deleteSlotSafely(activeStore, targetId);
        } else if (!params.accountId && index.activeSlotId) {
          await activeStore.setActiveSlot(undefined);
        } else if (params.accountId === "native" || params.accountId === "env") {
          throw new Error(
            "Command Code CLI credentials are managed by the CLI; run `command-code logout` in a terminal",
          );
        }
        options.onAuthChanged?.();
        return await buildStatus();
      }
      return await buildStatus();
    } catch (error) {
      throw sanitizeAuthError(error, submittedSecrets);
    }
  };

  return { handle, preflightMutation, resolveEnvironment };
}
