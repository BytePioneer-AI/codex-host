import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  VOICE_AUDIO_MAX_BYTES,
  isValidVoiceBaseUrl,
  voiceConfigSnapshotSchema,
  voiceConfigUpdateParamsSchema,
  voiceFailure,
  voiceProviderModeSchema,
  voiceTranscribeParamsSchema,
  type VoiceAudioFormat,
  type VoiceConfigSnapshot,
  type VoiceConfigUpdateParams,
  type VoiceProviderConfigSnapshot,
  type VoiceProviderMode,
  type VoiceStatusResult,
  type VoiceTranscribeResult,
} from "@codexhost/shared-contracts";
import { readCodexCredentialFile } from "./account/codex-credential-export.js";
import { openVoiceConnection, postVoiceAudio } from "./voice-connection.js";
import { VoiceLocalModelError, getVoiceLocalModelManager } from "./voice-local-model.js";

const VOICE_CONFIG_FILENAME = "voice-config.json";
const DEFAULT_OPENAI_VOICE_MODEL = "whisper-1";
export const DEFAULT_DEEPSEEK_ASR_URL = "https://api.deepseek.com/v1/tools/asr";
const VOICE_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const CHAT_AUDIO_PROMPT =
  "Transcribe this audio verbatim. Return only the transcribed text with no extra commentary.";

const CODEX_VOICE_URL = "https://chatgpt.com/backend-api/transcribe";
const CODEX_VOICE_CLIENT = {
  originator: "Codex Desktop",
  "User-Agent": "Codex Desktop/26.1013.40934 (Mac OS; arm64)",
} as const;

type CustomVoiceProviderMode = Exclude<VoiceProviderMode, "codex" | "local">;

interface StoredVoiceProviderSlot {
  readonly baseUrl: string;
  readonly rawInvalidBaseUrl?: string;
  readonly model: string;
  readonly apiKey: string;
}

interface StoredVoiceConfig {
  readonly mode: VoiceProviderMode;
  readonly providers: Readonly<Record<CustomVoiceProviderMode, StoredVoiceProviderSlot>>;
  readonly hideInputButton?: boolean;
}

const EMPTY_PROVIDER_SLOT: StoredVoiceProviderSlot = {
  baseUrl: "",
  model: "",
  apiKey: "",
};

const DEFAULT_STORED_VOICE_CONFIG: StoredVoiceConfig = {
  mode: "codex",
  hideInputButton: false,
  providers: {
    "openai-compatible": EMPTY_PROVIDER_SLOT,
    "deepseek-asr": EMPTY_PROVIDER_SLOT,
    "openai-chat-audio": EMPTY_PROVIDER_SLOT,
  },
};

export class VoiceConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceConfigValidationError";
  }
}

export class VoiceConfigReadError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "VoiceConfigReadError";
  }
}

const voiceConfigWriteQueues = new Map<string, Promise<unknown>>();

async function withVoiceConfigWriteLock<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const previous = voiceConfigWriteQueues.get(file) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(operation);
  const tracked = run
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      if (voiceConfigWriteQueues.get(file) === tracked) {
        voiceConfigWriteQueues.delete(file);
      }
    });
  voiceConfigWriteQueues.set(file, tracked);
  return run;
}

export function voiceConfigFilePath(environment: NodeJS.ProcessEnv): string {
  const dataDirectory = environment.CODEXHOST_DATA_DIR
    ? path.resolve(environment.CODEXHOST_DATA_DIR)
    : path.join(environment.HOME || os.homedir(), ".codexhost");
  return path.join(dataDirectory, VOICE_CONFIG_FILENAME);
}

function normalizeVoiceEndpointUrl(
  baseUrl: string,
  resolvePathname: (cleanPath: string) => string,
): string {
  const parsed = new URL(baseUrl.trim());
  const cleanPath = parsed.pathname.replace(/\/+$/u, "");
  parsed.pathname = resolvePathname(cleanPath);
  return parsed.toString();
}

export function normalizeOpenAiTranscriptionUrl(baseUrl: string): string {
  return normalizeVoiceEndpointUrl(baseUrl, (cleanPath) => {
    if (cleanPath.endsWith("/audio/transcriptions")) return cleanPath;
    if (cleanPath.endsWith("/v1")) return `${cleanPath}/audio/transcriptions`;
    return `${cleanPath}/v1/audio/transcriptions`;
  });
}

export function normalizeDeepSeekAsrUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) return DEFAULT_DEEPSEEK_ASR_URL;
  return normalizeVoiceEndpointUrl(trimmed, (cleanPath) => {
    if (cleanPath.endsWith("/tools/asr")) return cleanPath;
    if (cleanPath.endsWith("/v1")) return `${cleanPath}/tools/asr`;
    return `${cleanPath}/v1/tools/asr`;
  });
}

export function normalizeOpenAiChatUrl(baseUrl: string): string {
  return normalizeVoiceEndpointUrl(baseUrl, (cleanPath) => {
    if (cleanPath.endsWith("/chat/completions")) return cleanPath;
    if (cleanPath === "") return "/v1/chat/completions";
    return `${cleanPath}/chat/completions`;
  });
}

function maskVoiceApiKey(apiKey: string): string | undefined {
  const trimmed = apiKey.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 4) return "••••";
  if (trimmed.length <= 8) return `••••${trimmed.slice(-2)}`;
  if (trimmed.startsWith("sk-") && trimmed.length >= 10) return `sk-...${trimmed.slice(-4)}`;
  return `••••${trimmed.slice(-4)}`;
}

function parseStoredSlot(raw: unknown): StoredVoiceProviderSlot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return EMPTY_PROVIDER_SLOT;
  const record = raw as Record<string, unknown>;
  const rawBaseUrl = typeof record.baseUrl === "string" ? record.baseUrl.trim() : "";
  const invalidBaseUrl = rawBaseUrl.length > 0 && !isValidVoiceBaseUrl(rawBaseUrl);
  const baseUrl = invalidBaseUrl ? "" : rawBaseUrl;
  const model = typeof record.model === "string" ? record.model.trim() : "";
  const apiKey = typeof record.apiKey === "string" ? record.apiKey.trim() : "";
  return {
    baseUrl,
    ...(invalidBaseUrl ? { rawInvalidBaseUrl: rawBaseUrl } : {}),
    model,
    apiKey,
  };
}

function effectiveVoiceSlotOrigin(
  mode: CustomVoiceProviderMode,
  slot: Pick<StoredVoiceProviderSlot, "baseUrl" | "rawInvalidBaseUrl">,
): string | null {
  if (slot.rawInvalidBaseUrl !== undefined) return null;
  if (mode === "deepseek-asr" && slot.baseUrl === "") {
    return new URL(DEFAULT_DEEPSEEK_ASR_URL).origin;
  }
  if (!isValidVoiceBaseUrl(slot.baseUrl)) return null;
  return new URL(slot.baseUrl.trim()).origin;
}

function parseStoredVoiceConfigJson(rawText: string): StoredVoiceConfig {
  const raw = JSON.parse(rawText) as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new VoiceConfigReadError("Voice configuration file must contain a JSON object");
  }
  const modeParsed = voiceProviderModeSchema.safeParse(raw.mode);
  const mode: VoiceProviderMode = modeParsed.success ? modeParsed.data : "codex";

  const rawProviders =
    raw.providers && typeof raw.providers === "object" && !Array.isArray(raw.providers)
      ? (raw.providers as Record<string, unknown>)
      : undefined;

  if (rawProviders) {
    return {
      mode,
      hideInputButton: raw.hideInputButton === true,
      providers: {
        "openai-compatible": parseStoredSlot(rawProviders["openai-compatible"]),
        "deepseek-asr": parseStoredSlot(rawProviders["deepseek-asr"]),
        "openai-chat-audio": parseStoredSlot(rawProviders["openai-chat-audio"]),
      },
    };
  }

  // Legacy v1 flat format ({ mode, baseUrl, model, apiKey }): migrate into the active slot.
  const legacySlot = parseStoredSlot(raw);
  const legacyTarget: CustomVoiceProviderMode =
    mode === "codex" || mode === "local" ? "openai-compatible" : mode;
  return {
    mode,
    hideInputButton: raw.hideInputButton === true,
    providers: {
      "openai-compatible": legacyTarget === "openai-compatible" ? legacySlot : EMPTY_PROVIDER_SLOT,
      "deepseek-asr": legacyTarget === "deepseek-asr" ? legacySlot : EMPTY_PROVIDER_SLOT,
      "openai-chat-audio": legacyTarget === "openai-chat-audio" ? legacySlot : EMPTY_PROVIDER_SLOT,
    },
  };
}

async function readStoredVoiceConfigStrict(
  environment: NodeJS.ProcessEnv,
): Promise<StoredVoiceConfig> {
  const file = voiceConfigFilePath(environment);
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const text = await readFile(file, "utf8");
      return parseStoredVoiceConfigJson(text);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return DEFAULT_STORED_VOICE_CONFIG;
      }
      lastError = error;
    }
  }
  throw new VoiceConfigReadError("Could not read voice configuration file", { cause: lastError });
}

async function readStoredVoiceConfigSafe(
  environment: NodeJS.ProcessEnv,
): Promise<StoredVoiceConfig | undefined> {
  try {
    return await readStoredVoiceConfigStrict(environment);
  } catch {
    return undefined;
  }
}

function serializeStoredSlot(slot: StoredVoiceProviderSlot): {
  baseUrl: string;
  model: string;
  apiKey: string;
} {
  return {
    baseUrl: slot.rawInvalidBaseUrl ?? slot.baseUrl,
    model: slot.model,
    apiKey: slot.apiKey,
  };
}

async function writeStoredVoiceConfig(
  environment: NodeJS.ProcessEnv,
  config: StoredVoiceConfig,
): Promise<void> {
  const file = voiceConfigFilePath(environment);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const activeSlot =
    config.mode === "codex" || config.mode === "local"
      ? EMPTY_PROVIDER_SLOT
      : config.providers[config.mode];
  const serializedActive = serializeStoredSlot(activeSlot);
  const serialized = `${JSON.stringify(
    {
      mode: config.mode,
      hideInputButton: config.hideInputButton === true,
      baseUrl: serializedActive.baseUrl,
      model: serializedActive.model,
      apiKey: serializedActive.apiKey,
      providers: {
        "openai-compatible": serializeStoredSlot(config.providers["openai-compatible"]),
        "deepseek-asr": serializeStoredSlot(config.providers["deepseek-asr"]),
        "openai-chat-audio": serializeStoredSlot(config.providers["openai-chat-audio"]),
      },
    },
    null,
    2,
  )}\n`;
  try {
    await writeFile(temporary, serialized, { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readLogin(environment: NodeJS.ProcessEnv) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return (await readCodexCredentialFile(environment))?.oauth;
    } catch {
      // Codex may be replacing auth.json. Retry only the read, never the HTTP request.
    }
  }
  return undefined;
}

function audioFormatForMode(mode: VoiceProviderMode): VoiceAudioFormat {
  return mode === "deepseek-asr" || mode === "openai-chat-audio" || mode === "local"
    ? "wav"
    : "native";
}

function isCustomConfigAvailable(
  mode: CustomVoiceProviderMode,
  slot: StoredVoiceProviderSlot,
): boolean {
  if (slot.rawInvalidBaseUrl !== undefined) return false;
  if (mode === "openai-compatible") {
    return isValidVoiceBaseUrl(slot.baseUrl);
  }
  if (mode === "deepseek-asr") {
    return slot.apiKey.length > 0 && (slot.baseUrl === "" || isValidVoiceBaseUrl(slot.baseUrl));
  }
  return isValidVoiceBaseUrl(slot.baseUrl) && slot.model.length > 0;
}

function buildProviderSnapshot(slot: StoredVoiceProviderSlot): VoiceProviderConfigSnapshot {
  const apiKeyHint = maskVoiceApiKey(slot.apiKey);
  return {
    baseUrl: slot.baseUrl,
    model: slot.model,
    hasApiKey: slot.apiKey.length > 0,
    ...(apiKeyHint !== undefined ? { apiKeyHint } : {}),
  };
}

async function buildVoiceConfigSnapshot(
  config: StoredVoiceConfig,
  environment: NodeJS.ProcessEnv,
): Promise<VoiceConfigSnapshot> {
  const codexAvailable = (await readLogin(environment)) !== undefined;
  const available =
    config.mode === "codex"
      ? codexAvailable
      : config.mode === "local"
        ? getVoiceLocalModelManager(environment).isReady
        : isCustomConfigAvailable(config.mode, config.providers[config.mode]);
  const providers = {
    "openai-compatible": buildProviderSnapshot(config.providers["openai-compatible"]),
    "deepseek-asr": buildProviderSnapshot(config.providers["deepseek-asr"]),
    "openai-chat-audio": buildProviderSnapshot(config.providers["openai-chat-audio"]),
  };
  const active =
    config.mode === "codex" || config.mode === "local"
      ? providers["openai-compatible"]
      : providers[config.mode];
  return voiceConfigSnapshotSchema.parse({
    mode: config.mode,
    baseUrl: active.baseUrl,
    model: active.model,
    hasApiKey: active.hasApiKey,
    ...(active.apiKeyHint !== undefined ? { apiKeyHint: active.apiKeyHint } : {}),
    audioFormat: audioFormatForMode(config.mode),
    providers,
    codexAvailable,
    available,
    ...(config.hideInputButton === true ? { hideInputButton: true } : {}),
  });
}

export async function getVoiceConfig(environment: NodeJS.ProcessEnv): Promise<VoiceConfigSnapshot> {
  const config = await readStoredVoiceConfigStrict(environment);
  return buildVoiceConfigSnapshot(config, environment);
}

export async function setVoiceConfig(
  input: VoiceConfigUpdateParams,
  environment: NodeJS.ProcessEnv,
): Promise<VoiceConfigSnapshot> {
  const parsed = voiceConfigUpdateParamsSchema.parse(input);
  const file = voiceConfigFilePath(environment);
  return withVoiceConfigWriteLock(file, async () => {
    const existing = await readStoredVoiceConfigStrict(environment);
    const providers: Record<CustomVoiceProviderMode, StoredVoiceProviderSlot> = {
      "openai-compatible": existing.providers["openai-compatible"],
      "deepseek-asr": existing.providers["deepseek-asr"],
      "openai-chat-audio": existing.providers["openai-chat-audio"],
    };

    if (parsed.mode !== "codex" && parsed.mode !== "local") {
      const previous = providers[parsed.mode];
      const nextBaseUrl = parsed.baseUrl !== undefined ? parsed.baseUrl.trim() : previous.baseUrl;
      const nextRawInvalidBaseUrl =
        parsed.baseUrl !== undefined ? undefined : previous.rawInvalidBaseUrl;
      if (nextRawInvalidBaseUrl !== undefined) {
        throw new VoiceConfigValidationError(
          "Base URL must be empty or a valid https:// URL (http:// is allowed only for loopback hosts)",
        );
      }
      const previousOrigin = effectiveVoiceSlotOrigin(parsed.mode, previous);
      const nextOrigin = effectiveVoiceSlotOrigin(parsed.mode, { baseUrl: nextBaseUrl });
      const originChanged = previousOrigin !== nextOrigin;
      const nextSlot: StoredVoiceProviderSlot = {
        baseUrl: nextBaseUrl,
        model:
          parsed.mode === "deepseek-asr"
            ? ""
            : parsed.model !== undefined
              ? parsed.model.trim()
              : previous.model,
        apiKey:
          parsed.apiKey === undefined
            ? originChanged
              ? ""
              : previous.apiKey
            : parsed.apiKey === null || parsed.apiKey.trim() === ""
              ? ""
              : parsed.apiKey.trim(),
      };
      if (parsed.mode === "deepseek-asr" && !nextSlot.apiKey) {
        throw new VoiceConfigValidationError("DeepSeek ASR requires an API key");
      }
      providers[parsed.mode] = nextSlot;
    }

    const next: StoredVoiceConfig = {
      mode: parsed.mode,
      providers,
      hideInputButton: existing.hideInputButton === true,
    };
    const snapshot = await buildVoiceConfigSnapshot(next, environment);
    await writeStoredVoiceConfig(environment, next);
    return snapshot;
  });
}

export async function setVoiceInputButtonHidden(
  hidden: boolean,
  environment: NodeJS.ProcessEnv,
): Promise<VoiceConfigSnapshot> {
  const file = voiceConfigFilePath(environment);
  return withVoiceConfigWriteLock(file, async () => {
    const existing = await readStoredVoiceConfigStrict(environment);
    const next: StoredVoiceConfig = { ...existing, hideInputButton: hidden };
    const snapshot = await buildVoiceConfigSnapshot(next, environment);
    await writeStoredVoiceConfig(environment, next);
    return snapshot;
  });
}

export async function voiceStatus(
  environment: NodeJS.ProcessEnv,
  options: { readonly includeAudioFormat?: boolean } = {},
): Promise<VoiceStatusResult> {
  const config = await readStoredVoiceConfigSafe(environment);
  if (!config) {
    return options.includeAudioFormat
      ? { available: false, audioFormat: "native" }
      : { available: false };
  }
  const audioFormat = audioFormatForMode(config.mode);
  const available =
    config.mode === "codex"
      ? (await readLogin(environment)) !== undefined
      : config.mode === "local"
        ? getVoiceLocalModelManager(environment).isReady
        : isCustomConfigAvailable(config.mode, config.providers[config.mode]);
  const hidden = config.hideInputButton === true ? { hideInputButton: true } : {};
  if (options.includeAudioFormat) {
    return { available, audioFormat, ...hidden };
  }
  // Legacy clients (v0.34.0) do not request audioFormat and cannot export 16kHz WAV.
  return { available: audioFormat === "wav" ? false : available, ...hidden };
}

function audioExtensionForMimeType(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "audio/wav" || base === "audio/wave" || base === "audio/x-wav") return "wav";
  if (base === "audio/mpeg" || base === "audio/mp3") return "mp3";
  if (base === "audio/mp4" || base === "audio/m4a" || base === "audio/x-m4a") return "m4a";
  return base.split("/")[1] || "webm";
}

function isAliyunDashscopeHost(endpoint: string): boolean {
  try {
    const hostname = new URL(endpoint).hostname.toLowerCase();
    return hostname === "aliyuncs.com" || hostname.endsWith(".aliyuncs.com");
  } catch {
    return false;
  }
}

function mapCustomHttpError(status: number): Extract<VoiceTranscribeResult, { ok: false }> {
  if (status === 401 || status === 403) return voiceFailure("credentials-unavailable");
  if (status === 413) return voiceFailure("audio-too-large");
  if (status === 429) return voiceFailure("rate-limited");
  if ([400, 415, 422].includes(status)) return voiceFailure("audio-format");
  return voiceFailure("service-rejected");
}

async function readBoundedResponseText(
  response: Response,
  maxBytes = VOICE_RESPONSE_MAX_BYTES,
): Promise<string | null> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
  }
  if (!response.body) {
    const text = await response.text();
    return Buffer.byteLength(text, "utf8") <= maxBytes ? text : null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function mediaTypeOf(response: Response): string {
  return (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

function parseJsonObjectText(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function looksLikeHtmlDocument(text: string): boolean {
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/u.test(text[index]!)) index += 1;
    if (text.startsWith("<!--", index)) {
      const end = text.indexOf("-->", index + 4);
      if (end === -1) return true;
      index = end + 3;
      continue;
    }
    break;
  }
  return /^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(text.slice(index, index + 32));
}

async function transcribeWithOpenAiCompatible(
  audio: Buffer,
  mimeType: string,
  config: StoredVoiceProviderSlot,
): Promise<VoiceTranscribeResult> {
  if (config.rawInvalidBaseUrl !== undefined || !isValidVoiceBaseUrl(config.baseUrl)) {
    return voiceFailure("credentials-unavailable");
  }
  const endpoint = normalizeOpenAiTranscriptionUrl(config.baseUrl);
  const form = new FormData();
  const extension = audioExtensionForMimeType(mimeType);
  form.append("file", new Blob([new Uint8Array(audio)], { type: mimeType }), `voice.${extension}`);
  form.append("model", config.model.trim() || DEFAULT_OPENAI_VOICE_MODEL);
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (config.apiKey.trim()) {
    headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  }
  const signal = AbortSignal.timeout(90_000);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: form,
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return mapCustomHttpError(response.status);
    }
    const mediaType = mediaTypeOf(response);
    const isPlainText = mediaType === "text/plain";
    const isJsonCandidate =
      mediaType === "" || mediaType === "application/json" || mediaType.endsWith("+json");
    if (!isPlainText && !isJsonCandidate) {
      await response.body?.cancel().catch(() => {});
      return voiceFailure("service-rejected");
    }
    const raw = await readBoundedResponseText(response);
    if (raw === null) return voiceFailure("service-rejected");
    let text: unknown;
    if (isPlainText) {
      text = looksLikeHtmlDocument(raw) ? undefined : raw;
    } else {
      const body = parseJsonObjectText(raw);
      text =
        body && typeof body === "object" && !Array.isArray(body)
          ? (body as { text?: unknown }).text
          : undefined;
    }
    if (typeof text !== "string") return voiceFailure("service-rejected");
    if (!text.trim()) return voiceFailure("audio-empty");
    return { ok: true, text };
  } catch {
    return voiceFailure(signal.aborted ? "timeout" : "network");
  }
}

async function transcribeWithDeepSeekAsr(
  audio: Buffer,
  mimeType: string,
  config: StoredVoiceProviderSlot,
): Promise<VoiceTranscribeResult> {
  if (config.rawInvalidBaseUrl !== undefined || !config.apiKey.trim()) {
    return voiceFailure("credentials-unavailable");
  }
  if (config.baseUrl && !isValidVoiceBaseUrl(config.baseUrl)) {
    return voiceFailure("credentials-unavailable");
  }
  const endpoint = normalizeDeepSeekAsrUrl(config.baseUrl);
  const form = new FormData();
  const extension = audioExtensionForMimeType(mimeType);
  form.append("file", new Blob([new Uint8Array(audio)], { type: mimeType }), `voice.${extension}`);
  const signal = AbortSignal.timeout(90_000);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey.trim()}`,
        Accept: "application/json",
      },
      body: form,
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return mapCustomHttpError(response.status);
    }
    const raw = await readBoundedResponseText(response);
    if (raw === null) return voiceFailure("service-rejected");
    const body = parseJsonObjectText(raw);
    const text =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as { text?: unknown }).text
        : undefined;
    if (typeof text !== "string") return voiceFailure("service-rejected");
    if (!text.trim()) return voiceFailure("audio-empty");
    return { ok: true, text };
  } catch {
    return voiceFailure(signal.aborted ? "timeout" : "network");
  }
}

function extractChatCompletionText(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const choices = (body as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const message = (choices[0] as { message?: unknown } | null)?.message;
  if (!message || typeof message !== "object") return undefined;
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        parts.push((part as { text: string }).text);
      }
    }
    return parts.join("");
  }
  return undefined;
}

async function transcribeWithOpenAiChatAudio(
  audio: Buffer,
  mimeType: string,
  config: StoredVoiceProviderSlot,
): Promise<VoiceTranscribeResult> {
  if (
    config.rawInvalidBaseUrl !== undefined ||
    !isValidVoiceBaseUrl(config.baseUrl) ||
    !config.model.trim()
  ) {
    return voiceFailure("credentials-unavailable");
  }
  const endpoint = normalizeOpenAiChatUrl(config.baseUrl);
  const baseMime = mimeType.split(";")[0]?.trim().toLowerCase() || "audio/wav";
  const format = audioExtensionForMimeType(mimeType);
  const base64 = audio.toString("base64");
  const isDashscope = isAliyunDashscopeHost(endpoint);
  const audioPart = isDashscope
    ? { type: "input_audio", input_audio: { data: `data:${baseMime};base64,${base64}` } }
    : { type: "input_audio", input_audio: { data: base64, format } };
  const isDashscopeQwenAsr =
    isDashscope && config.model.trim().toLowerCase().startsWith("qwen3-asr");
  const userContent = isDashscopeQwenAsr
    ? [audioPart]
    : [audioPart, { type: "text", text: CHAT_AUDIO_PROMPT }];

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (config.apiKey.trim()) {
    headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  }
  const signal = AbortSignal.timeout(90_000);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: config.model.trim(),
        stream: false,
        messages: [
          {
            role: "user",
            content: userContent,
          },
        ],
      }),
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return mapCustomHttpError(response.status);
    }
    const raw = await readBoundedResponseText(response);
    if (raw === null) return voiceFailure("service-rejected");
    const body = parseJsonObjectText(raw);
    const extracted = extractChatCompletionText(body);
    if (typeof extracted !== "string") return voiceFailure("service-rejected");
    const trimmed = extracted.trim();
    if (!trimmed) return voiceFailure("audio-empty");
    return { ok: true, text: trimmed };
  } catch {
    return voiceFailure(signal.aborted ? "timeout" : "network");
  }
}

async function usableCodexLogin(environment: NodeJS.ProcessEnv) {
  const login = await readLogin(environment);
  if (!login?.accountId) return voiceFailure("credentials-unavailable");
  if (login.expires <= Date.now()) return voiceFailure("login-expired");
  return { ok: true as const, access: login.access, accountId: login.accountId };
}

/** Warm the active voice provider while the user speaks. */
export async function prepareVoice(environment: NodeJS.ProcessEnv): Promise<void> {
  const config = await readStoredVoiceConfigSafe(environment);
  if (config?.mode === "local") {
    const manager = getVoiceLocalModelManager(environment);
    if (manager.isReady) await manager.prewarm();
    return;
  }
  if (config?.mode !== "codex" || !(await usableCodexLogin(environment)).ok) return;
  await openVoiceConnection(CODEX_VOICE_URL, CODEX_VOICE_CLIENT, environment);
}

/** Account-level input assistance; no Harness or Codex process participates. */
export async function transcribeVoice(
  input: unknown,
  environment: NodeJS.ProcessEnv,
): Promise<VoiceTranscribeResult> {
  const parsed = voiceTranscribeParamsSchema.safeParse(input);
  if (!parsed.success) return voiceFailure("audio-format");
  const { path: audioPath, mimeType } = parsed.data;
  let audio: Buffer;
  try {
    audio = await readFile(audioPath);
  } catch {
    return voiceFailure("audio-invalid");
  }
  if (!audio.length) return voiceFailure("audio-empty");
  if (audio.length > VOICE_AUDIO_MAX_BYTES) return voiceFailure("audio-too-large");
  const config = await readStoredVoiceConfigSafe(environment);
  if (!config) return voiceFailure("credentials-unavailable");
  if (config.mode === "local") {
    try {
      const text = await getVoiceLocalModelManager(environment).transcribe(audioPath, mimeType);
      return text ? { ok: true, text } : voiceFailure("audio-empty");
    } catch (error) {
      if (error instanceof VoiceLocalModelError) {
        if (error.code === "local-model-not-ready") return voiceFailure("local-model-not-ready");
        if (error.code === "audio-format") return voiceFailure("audio-format");
      }
      return voiceFailure("local-model-failed");
    }
  }
  if (config.mode === "openai-compatible") {
    return transcribeWithOpenAiCompatible(audio, mimeType, config.providers["openai-compatible"]);
  }
  if (config.mode === "deepseek-asr") {
    return transcribeWithDeepSeekAsr(audio, mimeType, config.providers["deepseek-asr"]);
  }
  if (config.mode === "openai-chat-audio") {
    return transcribeWithOpenAiChatAudio(audio, mimeType, config.providers["openai-chat-audio"]);
  }
  const login = await usableCodexLogin(environment);
  if (!login.ok) return login;
  const signal = AbortSignal.timeout(90_000);
  try {
    const response = await postVoiceAudio(
      CODEX_VOICE_URL,
      new Blob([new Uint8Array(audio)], { type: mimeType }),
      `voice.${audioExtensionForMimeType(mimeType)}`,
      {
        headers: {
          ...CODEX_VOICE_CLIENT,
          Authorization: `Bearer ${login.access}`,
          "ChatGPT-Account-Id": login.accountId,
          Accept: "application/json",
        },
        redirect: "error",
        signal,
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) return voiceFailure("login-expired");
      if (response.status === 429) return voiceFailure("rate-limited");
      if ([400, 415, 422].includes(response.status)) return voiceFailure("audio-format");
      return voiceFailure("service-rejected");
    }
    const raw = await readBoundedResponseText(response);
    if (raw === null) return voiceFailure("service-rejected");
    const body = parseJsonObjectText(raw);
    const text =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as { text?: unknown }).text
        : undefined;
    if (typeof text !== "string") return voiceFailure("service-rejected");
    if (!text.trim()) return voiceFailure("audio-empty");
    return { ok: true, text };
  } catch {
    return voiceFailure(signal.aborted ? "timeout" : "network");
  }
}
