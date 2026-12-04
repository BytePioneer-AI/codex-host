import { z } from "zod";

export const VOICE_AUDIO_MAX_BYTES = 10 * 1024 * 1024;
export const VOICE_CONFIG_GET_METHOD = "codexhost/voice/config/get";
export const VOICE_CONFIG_SET_METHOD = "codexhost/voice/config/set";

export const voiceProviderModeSchema = z.enum([
  "codex",
  "openai-compatible",
  "deepseek-asr",
  "openai-chat-audio",
]);
export type VoiceProviderMode = z.infer<typeof voiceProviderModeSchema>;

export const voiceAudioFormatSchema = z.enum(["native", "wav"]);
export type VoiceAudioFormat = z.infer<typeof voiceAudioFormatSchema>;

export function isValidVoiceBaseUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

const voiceBaseUrlSchema = z
  .string()
  .max(2048)
  .refine((value) => value === "" || isValidVoiceBaseUrl(value), {
    message: "Base URL must be empty or a valid http:// or https:// URL",
  });

export const voiceProviderConfigSnapshotSchema = z
  .object({
    baseUrl: voiceBaseUrlSchema,
    model: z.string().max(256),
    hasApiKey: z.boolean(),
    apiKeyHint: z.string().max(64).optional(),
  })
  .strict();

export type VoiceProviderConfigSnapshot = z.infer<typeof voiceProviderConfigSnapshotSchema>;

/** Public voice configuration snapshot: never carries plaintext `apiKey`. */
export const voiceConfigSnapshotSchema = z
  .object({
    mode: voiceProviderModeSchema,
    baseUrl: voiceBaseUrlSchema,
    model: z.string().max(256),
    hasApiKey: z.boolean(),
    apiKeyHint: z.string().max(64).optional(),
    providers: z
      .object({
        "openai-compatible": voiceProviderConfigSnapshotSchema,
        "deepseek-asr": voiceProviderConfigSnapshotSchema,
        "openai-chat-audio": voiceProviderConfigSnapshotSchema,
      })
      .strict()
      .optional(),
    codexAvailable: z.boolean(),
    available: z.boolean(),
  })
  .strict();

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
          message: "OpenAI-compatible mode requires a valid http:// or https:// base URL",
        });
      }
      return;
    }
    if (value.mode === "openai-chat-audio") {
      if (!isValidVoiceBaseUrl(trimmedBaseUrl)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["baseUrl"],
          message: "Multimodal Chat Audio mode requires a valid http:// or https:// base URL",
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
        message: "Base URL must be empty or a valid http:// or https:// URL",
      });
    }
  });

export const voiceAudioMimeTypeSchema = z.string().regex(/^audio\/[a-z0-9.+-]+(?:\s*;[^\r\n]*)?$/i);
export const voiceStatusResultSchema = z
  .object({
    available: z.boolean(),
    audioFormat: voiceAudioFormatSchema.optional(),
  })
  .strict();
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
