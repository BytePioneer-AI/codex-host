import { z } from "zod";

export const VOICE_AUDIO_MAX_BYTES = 10 * 1024 * 1024;
export const VOICE_CONFIG_GET_METHOD = "codexhost/voice/config/get";
export const VOICE_CONFIG_SET_METHOD = "codexhost/voice/config/set";
/** Sent when recording starts, so the transcription connection is ready when it ends. */
export const VOICE_PREPARE_METHOD = "codexhost/voice/prepare";
export const VOICE_INPUT_BUTTON_SET_METHOD = "codexhost/voice/input-button/set";
export const VOICE_LOCAL_MODEL_STATUS_METHOD = "codexhost/voice/local-model/status";
export const VOICE_LOCAL_MODEL_DOWNLOAD_METHOD = "codexhost/voice/local-model/download";
export const VOICE_LOCAL_MODEL_CANCEL_METHOD = "codexhost/voice/local-model/cancel";
export const VOICE_LOCAL_MODEL_REMOVE_METHOD = "codexhost/voice/local-model/remove";

export const voiceProviderModeSchema = z.enum([
  "codex",
  "openai-compatible",
  "deepseek-asr",
  "openai-chat-audio",
  "local",
]);
export const VOICE_LOCAL_MODEL_ID = "sense-voice-int8";
export type VoiceProviderMode = z.infer<typeof voiceProviderModeSchema>;

export const voiceAudioFormatSchema = z.enum(["native", "wav"]);
export type VoiceAudioFormat = z.infer<typeof voiceAudioFormatSchema>;

const SENSITIVE_VOICE_QUERY_PARAM =
  /(?:^|[_-])(?:key|token|secret|password|passwd|pwd|auth|authorization|credential|signature|sig)(?:$|[_-])|(?:api|access|auth|client|app|private|bearer)[_-]?(?:key|token|secret)/i;

export function isLoopbackVoiceHost(hostname: string): boolean {
  const bare = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (bare === "localhost" || bare.endsWith(".localhost") || bare === "::1") return true;
  return /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(bare);
}

export function isValidVoiceBaseUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname) return false;
    if (parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") return false;
    if (parsed.protocol === "https:") {
      // Allowed for any remote or local endpoint.
    } else if (parsed.protocol === "http:") {
      if (!isLoopbackVoiceHost(parsed.hostname)) return false;
    } else {
      return false;
    }
    for (const key of parsed.searchParams.keys()) {
      if (SENSITIVE_VOICE_QUERY_PARAM.test(key)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const voiceBaseUrlSchema = z
  .string()
  .max(2048)
  .refine((value) => value === "" || isValidVoiceBaseUrl(value), {
    message:
      "Base URL must be empty or a valid https:// URL (http:// is allowed only for localhost/127.0.0.1/[::1]) without embedded credentials",
  });

export const voiceProviderConfigSnapshotSchema = z.object({
  baseUrl: voiceBaseUrlSchema,
  model: z.string().max(256),
  hasApiKey: z.boolean(),
  apiKeyHint: z.string().max(64).optional(),
  apiKey: z.never().optional(),
});

export type VoiceProviderConfigSnapshot = z.infer<typeof voiceProviderConfigSnapshotSchema>;

/** Public voice configuration snapshot: never carries plaintext `apiKey`. */
export const voiceConfigSnapshotSchema = z.object({
  mode: voiceProviderModeSchema,
  baseUrl: voiceBaseUrlSchema,
  model: z.string().max(256),
  hasApiKey: z.boolean(),
  apiKeyHint: z.string().max(64).optional(),
  apiKey: z.never().optional(),
  audioFormat: voiceAudioFormatSchema.optional(),
  providers: z
    .object({
      "openai-compatible": voiceProviderConfigSnapshotSchema,
      "deepseek-asr": voiceProviderConfigSnapshotSchema,
      "openai-chat-audio": voiceProviderConfigSnapshotSchema,
    })
    .optional(),
  codexAvailable: z.boolean(),
  available: z.boolean(),
  hideInputButton: z.boolean().optional(),
});

export const voiceConfigUpdateParamsSchema = z
  .object({
    mode: voiceProviderModeSchema,
    baseUrl: z.string().max(2048).optional(),
    model: z.string().max(256).optional(),
    apiKey: z.string().max(4096).nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const trimmedBaseUrl = value.baseUrl?.trim() ?? "";
    const trimmedModel = value.model?.trim() ?? "";
    if (value.mode === "openai-compatible") {
      if (!isValidVoiceBaseUrl(trimmedBaseUrl)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["baseUrl"],
          message:
            "OpenAI-compatible mode requires a valid https:// base URL (http:// is allowed only for loopback hosts)",
        });
      }
      return;
    }
    if (value.mode === "openai-chat-audio") {
      if (!isValidVoiceBaseUrl(trimmedBaseUrl)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["baseUrl"],
          message:
            "Multimodal Chat Audio mode requires a valid https:// base URL (http:// is allowed only for loopback hosts)",
        });
      }
      if (!trimmedModel) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["model"],
          message: "Multimodal Chat Audio mode requires a model name",
        });
      }
      return;
    }
    if (trimmedBaseUrl !== "" && !isValidVoiceBaseUrl(trimmedBaseUrl)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["baseUrl"],
        message:
          "Base URL must be empty or a valid https:// URL (http:// is allowed only for loopback hosts)",
      });
    }
  });

export const voiceAudioMimeTypeSchema = z.string().regex(/^audio\/[a-z0-9.+-]+(?:\s*;[^\r\n]*)?$/i);
export const voiceStatusResultSchema = z.object({
  available: z.boolean(),
  audioFormat: voiceAudioFormatSchema.optional(),
  hideInputButton: z.boolean().optional(),
});
export const voiceInputButtonSetParamsSchema = z.object({ hidden: z.boolean() }).strict();
export const voiceLocalModelStateSchema = z.enum([
  "not-downloaded",
  "downloading",
  "cancelling",
  "cancelled",
  "ready",
  "error",
  "removing",
]);
export const voiceLocalModelStatusSchema = z.object({
  modelId: z.literal(VOICE_LOCAL_MODEL_ID),
  name: z.string(),
  approxSizeBytes: z.number().int().positive(),
  downloadedBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().positive(),
  state: voiceLocalModelStateSchema,
  ready: z.boolean(),
  runtimeActive: z.boolean(),
  idleTimeoutMs: z.number().int().positive(),
  errorCode: z.string().max(128).optional(),
});
export type VoiceLocalModelState = z.infer<typeof voiceLocalModelStateSchema>;
export type VoiceLocalModelStatus = z.infer<typeof voiceLocalModelStatusSchema>;
export type VoiceInputButtonSetParams = z.infer<typeof voiceInputButtonSetParamsSchema>;
export const voiceTranscribeParamsSchema = z
  .object({ path: z.string().min(1), mimeType: voiceAudioMimeTypeSchema })
  .strict();
export const voiceErrorCodeSchema = z.enum([
  "credentials-unavailable",
  "login-expired",
  "rate-limited",
  "service-rejected",
  "host-incompatible",
  "network",
  "timeout",
  "audio-empty",
  "audio-too-large",
  "audio-format",
  "audio-invalid",
  "local-model-not-ready",
  "local-model-failed",
]);
/** Codes only: user-facing copy belongs to the client's locale dictionaries. */
export const voiceTranscribeResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), text: z.string() }).strict(),
  z
    .object({ ok: z.literal(false), error: z.object({ code: voiceErrorCodeSchema }).strict() })
    .strict(),
]);
export type VoiceConfigSnapshot = z.infer<typeof voiceConfigSnapshotSchema>;
export type VoiceConfigUpdateParams = z.infer<typeof voiceConfigUpdateParamsSchema>;
export type VoiceStatusResult = z.infer<typeof voiceStatusResultSchema>;
export type VoiceTranscribeParams = z.infer<typeof voiceTranscribeParamsSchema>;
export type VoiceTranscribeResult = z.infer<typeof voiceTranscribeResultSchema>;
export type VoiceErrorCode = z.infer<typeof voiceErrorCodeSchema>;

export function voiceFailure(code: VoiceErrorCode): Extract<VoiceTranscribeResult, { ok: false }> {
  return { ok: false, error: { code } };
}
