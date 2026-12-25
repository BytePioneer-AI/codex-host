import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { isMap, parseDocument } from "yaml";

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

import {
  dshHome,
  parseInlineYamlMapping,
  readCredentialRef,
  readDshDotEnvApiKey,
} from "./account-balance.js";

const DEEPSEEK_HARNESS_ID = harnessIdSchema.parse("deepseek-harness");
export const DSH_API_KEY_METHOD_ID = "dsh-api-key";
const DEEPSEEK_API_KEY_REF = "DEEPSEEK_API_KEY";
const CREDENTIALS_FILE_NAME = ".credentials.yaml";

interface DeepSeekSlotPayload {
  apiKey: string;
}

const DSH_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: DSH_API_KEY_METHOD_ID,
    label: "DeepSeek API Key",
    description:
      "配置 DEEPSEEK_API_KEY，切槽时原子更新 ~/.dsh/.credentials.yaml（保留其他 refs 键）",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "apiKey",
        label: "DeepSeek API Key",
        type: "secret",
        required: true,
        placeholder: "sk-...",
      },
      {
        id: "label",
        label: "账号标签（可选）",
        type: "text",
        required: false,
        placeholder: "例如：工作 DeepSeek Key",
      },
    ],
  },
];

function validateApiKey(raw: string | undefined): string {
  const value = raw?.trim() ?? "";
  if (!value) throw new Error("DeepSeek API Key is required");
  if (/[\r\n\0]/u.test(value)) {
    throw new Error("DeepSeek API Key contains invalid control characters");
  }
  return value;
}

function sanitizeDeepSeekAuthError(
  error: unknown,
  secrets: readonly (string | undefined)[] = [],
): Error {
  let message = error instanceof Error ? error.message : "DeepSeek authentication failed";
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 4) {
      message = message.replaceAll(trimmed, "[redacted]");
    }
  }
  message = message
    .replace(/\b(?:Bearer|Token)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "[redacted]")
    .replace(/\bDEEPSEEK_API_KEY\s*[:=]\s*\S+/giu, "DEEPSEEK_API_KEY=[redacted]")
    .replace(/\bsk-[A-Za-z0-9._-]{6,}/giu, "[redacted]")
    .replace(/[\r\n\u0000-\u001f\u007f]+/gu, " ")
    .trim();
  return new Error(message.slice(0, 512) || "DeepSeek authentication failed");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Surgically updates or removes `refs.<refName>` in a DSH `.credentials.yaml` document while
 * preserving `version: 1`, all other `refs.*` entries, `records:`, comments, and formatting.
 */
export function updateDshCredentialsYaml(
  existingText: string | undefined,
  refName: string,
  value: string | undefined,
): string | undefined {
  const encodedValue = value !== undefined ? JSON.stringify(value) : undefined;
  const entryPattern = new RegExp(`^\\s*${escapeRegExp(refName)}\\s*:`, "u");

  if (!existingText || !existingText.trim()) {
    if (encodedValue === undefined) return undefined;
    return `version: 1\nrefs:\n  ${refName}: ${encodedValue}\n`;
  }

  const normalized = existingText.replace(/\r\n/gu, "\n");
  const lines = normalized.endsWith("\n")
    ? normalized.slice(0, -1).split("\n")
    : normalized.split("\n");
  const versionLineIndex = lines.findIndex((line) => /^version\s*:/u.test(line));
  const refsHeaderIndex = lines.findIndex((line) => /^refs\s*:/u.test(line));

  // File without `version:` or `refs:`: preserve non-refs block sections (e.g. `records:`)
  // at top level while normalizing any legacy flat scalar entries into `refs:`.
  if (versionLineIndex === -1 && refsHeaderIndex === -1) {
    const preservedRefs: string[] = [];
    const preservedSections: string[] = [];
    let inSection = false;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        if (inSection) preservedSections.push(line);
        continue;
      }
      const indent = line.length - line.trimStart().length;
      if (indent > 0) {
        inSection = true;
        preservedSections.push(line);
        continue;
      }
      const kvMatch = /^([^:#][^:]*):(.*)$/u.exec(line);
      const restWithoutComment = kvMatch
        ? (kvMatch[2] ?? "").replace(/(?:^|\s+)#.*$/u, "").trim()
        : "";
      const nextMeaningful = lines
        .slice(index + 1)
        .find((candidate) => candidate.trim().length > 0 && !candidate.trimStart().startsWith("#"));
      const nextIsIndented = Boolean(
        nextMeaningful && nextMeaningful.length - nextMeaningful.trimStart().length > 0,
      );
      if (!kvMatch || (!restWithoutComment && nextIsIndented)) {
        inSection = true;
        preservedSections.push(line);
        continue;
      }
      inSection = false;
      if (entryPattern.test(line)) continue;
      preservedRefs.push(`  ${trimmed}`);
    }
    if (encodedValue !== undefined) {
      preservedRefs.push(`  ${refName}: ${encodedValue}`);
    }
    const header =
      preservedRefs.length === 0
        ? ["version: 1", "refs: {}"]
        : ["version: 1", "refs:", ...preservedRefs];
    return `${[...header, ...preservedSections].join("\n")}\n`;
  }

  const out = [...lines];

  // Has `version:` but no top-level `refs:` block yet.
  if (refsHeaderIndex === -1) {
    if (encodedValue === undefined) {
      return `${out.join("\n")}\n`;
    }
    const insertAt = versionLineIndex >= 0 ? versionLineIndex + 1 : 0;
    out.splice(insertAt, 0, "refs:", `  ${refName}: ${encodedValue}`);
    return `${out.join("\n")}\n`;
  }

  const headerLine = out[refsHeaderIndex]!;
  const inlineRest = headerLine.replace(/^refs\s*:\s*/u, "");
  const inlineMapping = parseInlineYamlMapping(inlineRest);
  if (inlineMapping !== undefined) {
    const nextEntries = inlineMapping.filter((entry) => entry.key !== refName);
    if (encodedValue !== undefined) {
      nextEntries.push({ key: refName, rawValue: encodedValue });
    }
    if (nextEntries.length === 0) {
      out[refsHeaderIndex] = "refs: {}";
    } else {
      out.splice(
        refsHeaderIndex,
        1,
        "refs:",
        ...nextEntries.map((entry) => `  ${entry.key}: ${entry.rawValue}`),
      );
    }
    if (versionLineIndex === -1) {
      out.unshift("version: 1");
    }
    return `${out.join("\n")}\n`;
  }

  // Locate extent of the top-level `refs:` block.
  let blockEnd = out.length;
  let refsIndent = -1;
  let existingIndex = -1;
  let lastKeyLineIndex = refsHeaderIndex;
  const keyLineIndices: number[] = [];

  for (let index = refsHeaderIndex + 1; index < out.length; index++) {
    const line = out[index]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      blockEnd = index;
      break;
    }
    if (refsIndent === -1) refsIndent = indent;
    if (indent === refsIndent) {
      keyLineIndices.push(index);
      lastKeyLineIndex = index;
      if (existingIndex === -1 && entryPattern.test(line)) {
        existingIndex = index;
      }
    }
  }

  const indentStr = " ".repeat(refsIndent > 0 ? refsIndent : 2);
  if (existingIndex >= 0) {
    if (encodedValue !== undefined) {
      out[existingIndex] = `${indentStr}${refName}: ${encodedValue}`;
    } else {
      out.splice(existingIndex, 1);
      if (keyLineIndices.length <= 1) {
        out[refsHeaderIndex] = "refs: {}";
      }
    }
  } else if (encodedValue !== undefined) {
    const insertAt =
      lastKeyLineIndex > refsHeaderIndex
        ? lastKeyLineIndex + 1
        : Math.min(refsHeaderIndex + 1, blockEnd);
    out.splice(insertAt, 0, `${indentStr}${refName}: ${encodedValue}`);
  }

  // Ensure `version: 1` is present when updating an existing `refs:`-only file.
  if (versionLineIndex === -1) {
    out.unshift("version: 1");
  }

  return `${out.join("\n")}\n`;
}

async function readCredentialsFileIfRegular(filePath: string): Promise<string | undefined> {
  try {
    const stats = await lstat(filePath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error("DSH credentials file must be a regular file");
    }
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function atomicWritePrivateCredentials(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const dirStats = await lstat(dir);
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      throw new Error("DSH home directory must be a real directory");
    }
    try {
      const targetStats = await lstat(filePath);
      if (targetStats.isSymbolicLink() || !targetStats.isFile()) {
        throw new Error("DSH credentials file must be a regular file");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
  try {
    await rename(temporary, filePath);
    if (process.platform !== "win32") {
      await chmod(filePath, 0o600);
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function writeDeepSeekCredentialKey(
  environment: NodeJS.ProcessEnv,
  apiKey: string | undefined,
): Promise<void> {
  const filePath = path.join(dshHome(environment), CREDENTIALS_FILE_NAME);
  const existing = await readCredentialsFileIfRegular(filePath);
  const updated = updateDshCredentialsYaml(existing, DEEPSEEK_API_KEY_REF, apiKey);
  if (updated === undefined) return;
  await atomicWritePrivateCredentials(filePath, updated);
}

async function captureLiveDeepSeekKey(
  environment: NodeJS.ProcessEnv,
): Promise<DeepSeekSlotPayload | null> {
  const filePath = path.join(dshHome(environment), CREDENTIALS_FILE_NAME);
  const existing = await readCredentialsFileIfRegular(filePath);
  if (!existing) return null;
  const key = readCredentialRef(existing, DEEPSEEK_API_KEY_REF);
  return key ? { apiKey: key } : null;
}

/** DSH owns the browser grant. Check its presence locally without using it as an API key. */
function hasDshAccountGrant(text: string): boolean {
  const document = parseDocument(text, { logLevel: "silent", prettyErrors: false });
  if (document.errors.length || document.get("version") !== 1) return false;
  const account = document.getIn(["records", "deepseek-account-platform/default"]);
  if (!isMap(account) || account.get("kind") !== "grant") return false;
  const payload = account.get("payload");
  if (!isMap(payload) || payload.get("version") !== 1) return false;
  const token = payload.get("token");
  return (
    payload.get("issuer") === "https://platform.deepseek.com" &&
    typeof token === "string" &&
    token.trim().length > 0
  );
}

async function readExternalAccount(
  environment: NodeJS.ProcessEnv,
): Promise<HarnessAuthAccount | undefined> {
  const filePath = path.join(dshHome(environment), CREDENTIALS_FILE_NAME);
  const credentials = await readCredentialsFileIfRegular(filePath).catch(() => undefined);
  const external = { provider: "DeepSeek", active: true, removable: false, switchable: false };
  if (credentials && readCredentialRef(credentials, DEEPSEEK_API_KEY_REF)) {
    return {
      ...external,
      id: "native",
      label: "DeepSeek API Key (DSH Credentials)",
      authKind: "native-file",
    };
  }
  if (environment[DEEPSEEK_API_KEY_REF]?.trim()) {
    return { ...external, id: "env", label: "DeepSeek API Key (Environment)", authKind: "env" };
  }
  if (await readDshDotEnvApiKey(environment).catch(() => undefined)) {
    return { ...external, id: "native-env", label: "DeepSeek API Key (DSH .env)", authKind: "env" };
  }
  if (credentials && hasDshAccountGrant(credentials)) {
    return {
      ...external,
      id: "dsh-account",
      label: "DeepSeek Account (DSH)",
      authKind: "native-file",
    };
  }
  return undefined;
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

export interface DeepSeekAuthOptions {
  readonly authSlotsDir?: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly onAuthChanged?: () => Promise<void> | void;
  readonly now?: () => Date;
}

export function createDeepSeekAuth(options: DeepSeekAuthOptions): HarnessAuthCapability {
  const now = options.now ?? (() => new Date());
  const store: AuthSlotStore | undefined = options.authSlotsDir
    ? createAuthSlotStore({
        harnessId: DEEPSEEK_HARNESS_ID,
        authSlotsDir: options.authSlotsDir,
        now,
      })
    : undefined;

  const requireStore = (): AuthSlotStore => {
    if (!store) {
      throw new Error("DeepSeek Harness auth slot storage directory is not configured");
    }
    return store;
  };

  const buildStatus = async (): Promise<HarnessAuthStatus> => {
    const index = store ? await store.readIndex() : { schemaVersion: 1 as const, slots: [] };
    const activeSlot = index.activeSlotId
      ? index.slots.find((slot) => slot.id === index.activeSlotId)
      : undefined;
    const accounts = index.slots.map((slot) => slotToAccount(slot, activeSlot?.id));
    const external = activeSlot ? undefined : await readExternalAccount(options.environment);
    const activeAccountId = activeSlot?.id ?? external?.id;
    return harnessAuthStatusSchema.parse({
      harnessId: DEEPSEEK_HARNESS_ID,
      mode: "single-slot",
      authenticated: Boolean(activeAccountId),
      ...(activeAccountId ? { activeAccountId } : {}),
      accounts: external ? [external, ...accounts] : accounts,
      methods: [...DSH_AUTH_METHODS],
    });
  };

  const preserveUnslottedLiveKey = async (
    activeStore: AuthSlotStore,
    slots: AuthSlotMetadata[],
  ): Promise<void> => {
    const live = await captureLiveDeepSeekKey(options.environment);
    if (!live) return;
    for (const slot of slots) {
      const existing = await activeStore
        .readSlotJson<DeepSeekSlotPayload>(slot.id)
        .catch(() => null);
      if (existing?.apiKey === live.apiKey) {
        return;
      }
    }
    const preservedId = `slot-${randomUUID().slice(0, 12)}`;
    await activeStore.writeSlotJson(preservedId, live);
    slots.push({
      id: preservedId,
      label: "Existing DeepSeek API Key",
      provider: "DeepSeek",
      authKind: "api-key",
      updatedAt: now().toISOString(),
    });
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
        throw new Error("DeepSeek API key login does not accept interactive callback submissions");
      }
      if (params.action === "loginStart") {
        if (params.methodId !== DSH_API_KEY_METHOD_ID) {
          throw new Error(`Unsupported DeepSeek auth method: '${params.methodId}'`);
        }
        const activeStore = requireStore();
        const apiKey = validateApiKey(params.secrets?.apiKey);
        const customLabel = params.options?.label?.trim();

        await activeStore.withLock(async () => {
          const index = await activeStore.readIndex();
          const nextSlots = [...index.slots];

          // Preserve current live key before overwriting when adding a new slot.
          if (params.addAsNewSlot) {
            const live = await captureLiveDeepSeekKey(options.environment);
            if (live) {
              if (index.activeSlotId && nextSlots.some((slot) => slot.id === index.activeSlotId)) {
                await activeStore.writeSlotJson(index.activeSlotId, live);
              } else {
                await preserveUnslottedLiveKey(activeStore, nextSlots);
              }
            }
          }

          const reuseActive =
            !params.addAsNewSlot &&
            index.activeSlotId &&
            nextSlots.some((slot) => slot.id === index.activeSlotId);
          const slotId = reuseActive ? index.activeSlotId! : `slot-${randomUUID().slice(0, 12)}`;
          const existing = nextSlots.find((slot) => slot.id === slotId);
          const label = customLabel || existing?.label || "DeepSeek API Key";

          await activeStore.writeSlotJson(slotId, { apiKey } satisfies DeepSeekSlotPayload);
          await writeDeepSeekCredentialKey(options.environment, apiKey);

          const slotMeta: AuthSlotMetadata = {
            id: slotId,
            label,
            provider: "DeepSeek",
            authKind: "api-key",
            updatedAt: now().toISOString(),
          };
          const position = nextSlots.findIndex((entry) => entry.id === slotId);
          if (position >= 0) nextSlots[position] = slotMeta;
          else nextSlots.push(slotMeta);
          await activeStore.writeIndex({
            schemaVersion: 1,
            activeSlotId: slotId,
            slots: nextSlots,
          });
        });

        await options.onAuthChanged?.();
        return await buildStatus();
      }
      if (params.action === "switchAccount") {
        const activeStore = requireStore();
        await activeStore.withLock(async () => {
          const index = await activeStore.readIndex();
          if (!index.slots.some((slot) => slot.id === params.accountId)) {
            throw new Error(`Auth slot '${params.accountId}' does not exist`);
          }
          const hasValidActive = Boolean(
            index.activeSlotId && index.slots.some((slot) => slot.id === index.activeSlotId),
          );
          if (!hasValidActive) {
            const nextSlots = [...index.slots];
            await preserveUnslottedLiveKey(activeStore, nextSlots);
            if (nextSlots.length !== index.slots.length) {
              await activeStore.writeIndex({
                schemaVersion: 1,
                slots: nextSlots,
              });
            }
          }
        });
        await activeStore.saveBeforeSwitch<DeepSeekSlotPayload>({
          targetSlotId: params.accountId,
          captureCurrent: () => captureLiveDeepSeekKey(options.environment),
          saveSlotPayload: (slotId, payload) => activeStore.writeSlotJson(slotId, payload),
          loadSlotPayload: (slotId) => activeStore.readSlotJson<DeepSeekSlotPayload>(slotId),
          installTarget: (payload) =>
            writeDeepSeekCredentialKey(options.environment, payload.apiKey),
        });
        await options.onAuthChanged?.();
        return await buildStatus();
      }
      if (params.action === "logout") {
        const activeStore = requireStore();
        await activeStore.withLock(async () => {
          const index = await activeStore.readIndex();
          const targetId = params.accountId ?? index.activeSlotId;
          const deletingActive = !params.accountId || targetId === index.activeSlotId;
          if (targetId && index.slots.some((slot) => slot.id === targetId)) {
            await rm(path.join(activeStore.rootDir, "slots", targetId), {
              recursive: true,
              force: true,
            });
            const nextSlots = index.slots.filter((slot) => slot.id !== targetId);
            await activeStore.writeIndex({
              schemaVersion: 1,
              ...(index.activeSlotId && index.activeSlotId !== targetId
                ? { activeSlotId: index.activeSlotId }
                : {}),
              slots: nextSlots,
            });
          } else if (!params.accountId && index.activeSlotId) {
            await activeStore.writeIndex({
              schemaVersion: 1,
              slots: index.slots,
            });
          }
          if (deletingActive) {
            await writeDeepSeekCredentialKey(options.environment, undefined);
          }
        });
        await options.onAuthChanged?.();
        return await buildStatus();
      }
      return await buildStatus();
    } catch (error) {
      throw sanitizeDeepSeekAuthError(error, submittedSecrets);
    }
  };

  return { handle };
}
