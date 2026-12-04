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
  type VoiceConfigSnapshot,
  type VoiceConfigUpdateParams,
  type VoiceProviderMode,
  type VoiceStatusResult,
  type VoiceTranscribeResult,
} from "@codexhost/shared-contracts";
import { readCodexCredentialFile } from "./account/codex-credential-export.js";

const VOICE_CONFIG_FILENAME = "voice-config.json";
const DEFAULT_OPENAI_VOICE_MODEL = "whisper-1";

const CODEX_VOICE_CLIENT = {
  originator: "Codex Desktop",
  "User-Agent": "Codex Desktop/26.1013.40934 (Mac OS; arm64)",
} as const;

interface StoredVoiceConfig {
  readonly mode: VoiceProviderMode;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string;
}

const DEFAULT_STORED_VOICE_CONFIG: StoredVoiceConfig = {
  mode: "codex",
  baseUrl: "",
  model: "",
  apiKey: "",
};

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

function maskVoiceApiKey(apiKey: string): string | undefined {
  const trimmed = apiKey.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 4) return "••••";
  if (trimmed.length <= 8) return `••••${trimmed.slice(-2)}`;
  if (trimmed.startsWith("sk-") && trimmed.length >= 10) return `sk-...${trimmed.slice(-4)}`;
  return `••••${trimmed.slice(-4)}`;
}

async function readStoredVoiceConfig(environment: NodeJS.ProcessEnv): Promise<StoredVoiceConfig> {
  const file = voiceConfigFilePath(environment);
  if (!existsSync(file)) return DEFAULT_STORED_VOICE_CONFIG;
  try {
    const raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return DEFAULT_STORED_VOICE_CONFIG;
    const modeParsed = voiceProviderModeSchema.safeParse(raw.mode);
    const mode: VoiceProviderMode = modeParsed.success ? modeParsed.data : "codex";
    const rawBaseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
    const baseUrl = isValidVoiceBaseUrl(rawBaseUrl) ? rawBaseUrl : "";
    const model = typeof raw.model === "string" ? raw.model.trim() : "";
    const apiKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
    return { mode, baseUrl, model, apiKey };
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
  const serialized = `${JSON.stringify(
    {
      mode: config.mode,
      baseUrl: config.baseUrl,
      model: config.model,
      apiKey: config.apiKey,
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

async function buildVoiceConfigSnapshot(
  config: StoredVoiceConfig,
  environment: NodeJS.ProcessEnv,
): Promise<VoiceConfigSnapshot> {
  const codexAvailable = (await readLogin(environment)) !== undefined;
  const available =
    config.mode === "openai-compatible" ? isValidVoiceBaseUrl(config.baseUrl) : codexAvailable;
  const apiKeyHint = maskVoiceApiKey(config.apiKey);
  return voiceConfigSnapshotSchema.parse({
    mode: config.mode,
    baseUrl: config.baseUrl,
    model: config.model,
    hasApiKey: config.apiKey.length > 0,
    ...(apiKeyHint !== undefined ? { apiKeyHint } : {}),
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
  const next: StoredVoiceConfig = {
    mode: parsed.mode,
    baseUrl: parsed.baseUrl !== undefined ? parsed.baseUrl.trim() : existing.baseUrl,
    model: parsed.model !== undefined ? parsed.model.trim() : existing.model,
    apiKey:
      parsed.apiKey === undefined
        ? existing.apiKey
        : parsed.apiKey === null || parsed.apiKey.trim() === ""
          ? ""
          : parsed.apiKey.trim(),
  };
  await writeStoredVoiceConfig(environment, next);
  return buildVoiceConfigSnapshot(next, environment);
}

export async function voiceStatus(environment: NodeJS.ProcessEnv): Promise<VoiceStatusResult> {
  const config = await readStoredVoiceConfig(environment);
  if (config.mode === "openai-compatible") {
    return { available: isValidVoiceBaseUrl(config.baseUrl) };
  }
  return { available: (await readLogin(environment)) !== undefined };
}

function audioExtensionForMimeType(mimeType: string): string {
  return mimeType.startsWith("audio/mp4") ? "m4a" : mimeType.split(/[\/;]/)[1] || "webm";
}

async function transcribeWithOpenAiCompatible(
  audio: Buffer,
  mimeType: string,
  config: StoredVoiceConfig,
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
      if (response.status === 401 || response.status === 403)
        return voiceFailure("credentials-unavailable");
      if (response.status === 429) return voiceFailure("rate-limited");
      if ([400, 415, 422].includes(response.status)) return voiceFailure("audio-format");
      return voiceFailure("service-rejected");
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
    return transcribeWithOpenAiCompatible(audio, mimeType, config);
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
