import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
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

const VOICE_CONFIG_FILENAME = "voice-config.json";
const DEFAULT_OPENAI_VOICE_MODEL = "whisper-1";
export const DEFAULT_DEEPSEEK_ASR_URL = "https://api.deepseek.com/v1/tools/asr";
const CHAT_AUDIO_PROMPT =
  "Transcribe this audio verbatim. Return only the transcribed text with no extra commentary.";

const CODEX_VOICE_CLIENT = {
  originator: "Codex Desktop",
  "User-Agent": "Codex Desktop/26.1013.40934 (Mac OS; arm64)",
} as const;

type CustomVoiceProviderMode = Exclude<VoiceProviderMode, "codex">;

interface StoredVoiceProviderSlot {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
}

interface StoredVoiceConfig {
  readonly mode: VoiceProviderMode;
  readonly providers: Readonly<Record<CustomVoiceProviderMode, StoredVoiceProviderSlot>>;
}

const EMPTY_PROVIDER_SLOT: StoredVoiceProviderSlot = {
  baseUrl: "",
  model: "",
  apiKey: "",
};

const DEFAULT_STORED_VOICE_CONFIG: StoredVoiceConfig = {
  mode: "codex",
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

export function voiceConfigFilePath(environment: NodeJS.ProcessEnv): string {
  const dataDirectory = environment.CODEXHOST_DATA_DIR
    ? path.resolve(environment.CODEXHOST_DATA_DIR)
    : path.join(environment.HOME || os.homedir(), ".codexhost");
  return path.join(dataDirectory, VOICE_CONFIG_FILENAME);
}

export function normalizeOpenAiTranscriptionUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, "");
  if (trimmed.endsWith("/audio/transcriptions")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/audio/transcriptions`;
  return `${trimmed}/v1/audio/transcriptions`;
}

export function normalizeDeepSeekAsrUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, "");
  if (!trimmed) return DEFAULT_DEEPSEEK_ASR_URL;
  if (trimmed.endsWith("/tools/asr")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/tools/asr`;
  return `${trimmed}/v1/tools/asr`;
}

export function normalizeOpenAiChatUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, "");
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const cleanPath = parsed.pathname.replace(/\/+$/u, "");
    if (cleanPath === "") {
      return `${trimmed}/v1/chat/completions`;
    }
  } catch {
    // Fall through to appending /chat/completions.
  }
  return `${trimmed}/chat/completions`;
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
  const baseUrl = isValidVoiceBaseUrl(rawBaseUrl) ? rawBaseUrl : "";
  const model = typeof record.model === "string" ? record.model.trim() : "";
  const apiKey = typeof record.apiKey === "string" ? record.apiKey.trim() : "";
  return { baseUrl, model, apiKey };
}

async function readStoredVoiceConfig(environment: NodeJS.ProcessEnv): Promise<StoredVoiceConfig> {
  const file = voiceConfigFilePath(environment);
  if (!existsSync(file)) return DEFAULT_STORED_VOICE_CONFIG;
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return DEFAULT_STORED_VOICE_CONFIG;
    const modeParsed = voiceProviderModeSchema.safeParse(raw.mode);
    const mode: VoiceProviderMode = modeParsed.success ? modeParsed.data : "codex";

    const rawProviders =
      raw.providers && typeof raw.providers === "object" && !Array.isArray(raw.providers)
        ? (raw.providers as Record<string, unknown>)
        : undefined;

    if (rawProviders) {
      return {
        mode,
        providers: {
          "openai-compatible": parseStoredSlot(rawProviders["openai-compatible"]),
          "deepseek-asr": parseStoredSlot(rawProviders["deepseek-asr"]),
          "openai-chat-audio": parseStoredSlot(rawProviders["openai-chat-audio"]),
        },
      };
    }

    // Legacy v1 flat format ({ mode, baseUrl, model, apiKey }): migrate into the active slot.
    const legacySlot = parseStoredSlot(raw);
    const legacyTarget: CustomVoiceProviderMode = mode === "codex" ? "openai-compatible" : mode;
    return {
      mode,
      providers: {
        "openai-compatible":
          legacyTarget === "openai-compatible" ? legacySlot : EMPTY_PROVIDER_SLOT,
        "deepseek-asr": legacyTarget === "deepseek-asr" ? legacySlot : EMPTY_PROVIDER_SLOT,
        "openai-chat-audio":
          legacyTarget === "openai-chat-audio" ? legacySlot : EMPTY_PROVIDER_SLOT,
      },
    };
  } catch {
    return DEFAULT_STORED_VOICE_CONFIG;
  }
}

async function writeStoredVoiceConfig(
  environment: NodeJS.ProcessEnv,
  config: StoredVoiceConfig,
): Promise<void> {
  const file = voiceConfigFilePath(environment);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const activeSlot = config.mode === "codex" ? EMPTY_PROVIDER_SLOT : config.providers[config.mode];
  const serialized = `${JSON.stringify(
    {
      mode: config.mode,
      baseUrl: activeSlot.baseUrl,
      model: activeSlot.model,
      apiKey: activeSlot.apiKey,
      providers: {
        "openai-compatible": { ...config.providers["openai-compatible"] },
        "deepseek-asr": { ...config.providers["deepseek-asr"] },
        "openai-chat-audio": { ...config.providers["openai-chat-audio"] },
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
  return mode === "deepseek-asr" || mode === "openai-chat-audio" ? "wav" : "native";
}

function isCustomConfigAvailable(
  mode: CustomVoiceProviderMode,
  slot: StoredVoiceProviderSlot,
): boolean {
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
      : isCustomConfigAvailable(config.mode, config.providers[config.mode]);
  const providers = {
    "openai-compatible": buildProviderSnapshot(config.providers["openai-compatible"]),
    "deepseek-asr": buildProviderSnapshot(config.providers["deepseek-asr"]),
    "openai-chat-audio": buildProviderSnapshot(config.providers["openai-chat-audio"]),
  };
  const active = config.mode === "codex" ? providers["openai-compatible"] : providers[config.mode];
  return voiceConfigSnapshotSchema.parse({
    mode: config.mode,
    baseUrl: active.baseUrl,
    model: active.model,
    hasApiKey: active.hasApiKey,
    ...(active.apiKeyHint !== undefined ? { apiKeyHint: active.apiKeyHint } : {}),
    providers,
    codexAvailable,
    available,
  });
}

export async function getVoiceConfig(environment: NodeJS.ProcessEnv): Promise<VoiceConfigSnapshot> {
  const config = await readStoredVoiceConfig(environment);
  return buildVoiceConfigSnapshot(config, environment);
}

export async function setVoiceConfig(
  input: VoiceConfigUpdateParams,
  environment: NodeJS.ProcessEnv,
): Promise<VoiceConfigSnapshot> {
  const parsed = voiceConfigUpdateParamsSchema.parse(input);
  const existing = await readStoredVoiceConfig(environment);
  const providers: Record<CustomVoiceProviderMode, StoredVoiceProviderSlot> = {
    "openai-compatible": existing.providers["openai-compatible"],
    "deepseek-asr": existing.providers["deepseek-asr"],
    "openai-chat-audio": existing.providers["openai-chat-audio"],
  };

  if (parsed.mode !== "codex") {
    const previous = providers[parsed.mode];
    const nextSlot: StoredVoiceProviderSlot = {
      baseUrl: parsed.baseUrl !== undefined ? parsed.baseUrl.trim() : previous.baseUrl,
      model:
        parsed.mode === "deepseek-asr"
          ? ""
          : parsed.model !== undefined
            ? parsed.model.trim()
            : previous.model,
      apiKey:
        parsed.apiKey === undefined
          ? previous.apiKey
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
  };
  await writeStoredVoiceConfig(environment, next);
  return buildVoiceConfigSnapshot(next, environment);
}

export async function voiceStatus(environment: NodeJS.ProcessEnv): Promise<VoiceStatusResult> {
  const config = await readStoredVoiceConfig(environment);
  const audioFormat = audioFormatForMode(config.mode);
  if (config.mode === "codex") {
    return { available: (await readLogin(environment)) !== undefined, audioFormat };
  }
  return {
    available: isCustomConfigAvailable(config.mode, config.providers[config.mode]),
    audioFormat,
  };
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
  if (status === 429) return voiceFailure("rate-limited");
  if ([400, 415, 422].includes(status)) return voiceFailure("audio-format");
  return voiceFailure("service-rejected");
}

async function transcribeWithOpenAiCompatible(
  audio: Buffer,
  mimeType: string,
  config: StoredVoiceProviderSlot,
): Promise<VoiceTranscribeResult> {
  if (!isValidVoiceBaseUrl(config.baseUrl)) return voiceFailure("credentials-unavailable");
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
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    let text: unknown;
    if (contentType.includes("text/plain")) {
      text = await response.text();
    } else {
      const raw = await response.text();
      try {
        const body = JSON.parse(raw) as { text?: unknown } | null;
        text = body?.text;
      } catch {
        text = contentType === "" || contentType.startsWith("text/") ? raw : undefined;
      }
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
  if (!config.apiKey.trim()) return voiceFailure("credentials-unavailable");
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
    const body: unknown = await response.json();
    const text = (body as { text?: unknown } | null)?.text;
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
  if (!isValidVoiceBaseUrl(config.baseUrl) || !config.model.trim()) {
    return voiceFailure("credentials-unavailable");
  }
  const endpoint = normalizeOpenAiChatUrl(config.baseUrl);
  const baseMime = mimeType.split(";")[0]?.trim().toLowerCase() || "audio/wav";
  const format = audioExtensionForMimeType(mimeType);
  const base64 = audio.toString("base64");
  const audioPart = isAliyunDashscopeHost(endpoint)
    ? { type: "input_audio", input_audio: { data: `data:${baseMime};base64,${base64}` } }
    : { type: "input_audio", input_audio: { data: base64, format } };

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
            content: [audioPart, { type: "text", text: CHAT_AUDIO_PROMPT }],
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
    const body: unknown = await response.json();
    const extracted = extractChatCompletionText(body);
    if (typeof extracted !== "string") return voiceFailure("service-rejected");
    const trimmed = extracted.trim();
    if (!trimmed) return voiceFailure("audio-empty");
    return { ok: true, text: trimmed };
  } catch {
    return voiceFailure(signal.aborted ? "timeout" : "network");
  }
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
  const config = await readStoredVoiceConfig(environment);
  if (config.mode === "openai-compatible") {
    return transcribeWithOpenAiCompatible(audio, mimeType, config.providers["openai-compatible"]);
  }
  if (config.mode === "deepseek-asr") {
    return transcribeWithDeepSeekAsr(audio, mimeType, config.providers["deepseek-asr"]);
  }
  if (config.mode === "openai-chat-audio") {
    return transcribeWithOpenAiChatAudio(audio, mimeType, config.providers["openai-chat-audio"]);
  }
  const login = await readLogin(environment);
  if (!login?.accountId) return voiceFailure("credentials-unavailable");
  if (login.expires <= Date.now()) return voiceFailure("login-expired");
  const form = new FormData();
  const extension = audioExtensionForMimeType(mimeType);
  form.append("file", new Blob([new Uint8Array(audio)], { type: mimeType }), `voice.${extension}`);
  const signal = AbortSignal.timeout(90_000);
  try {
    const response = await fetch("https://chatgpt.com/backend-api/transcribe", {
      method: "POST",
      headers: {
        ...CODEX_VOICE_CLIENT,
        Authorization: `Bearer ${login.access}`,
        "ChatGPT-Account-Id": login.accountId,
        Accept: "application/json",
      },
      body: form,
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401) return voiceFailure("login-expired");
      if (response.status === 429) return voiceFailure("rate-limited");
      if ([400, 415, 422].includes(response.status)) return voiceFailure("audio-format");
      return voiceFailure("service-rejected");
    }
    const body: unknown = await response.json();
    const text = (body as { text?: unknown } | null)?.text;
    if (typeof text !== "string") return voiceFailure("service-rejected");
    if (!text.trim()) return voiceFailure("audio-empty");
    return { ok: true, text };
  } catch {
    return voiceFailure(signal.aborted ? "timeout" : "network");
  }
}
