/** Raw audio transport; main.ts applies the shared Web auth and same-origin gates. */
import { randomUUID } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  VOICE_AUDIO_MAX_BYTES,
  VOICE_CONFIG_GET_METHOD,
  VOICE_CONFIG_SET_METHOD,
  VOICE_PREPARE_METHOD,
  VOICE_INPUT_BUTTON_SET_METHOD,
  VOICE_LOCAL_MODEL_STATUS_METHOD,
  VOICE_LOCAL_MODEL_DOWNLOAD_METHOD,
  VOICE_LOCAL_MODEL_CANCEL_METHOD,
  VOICE_LOCAL_MODEL_REMOVE_METHOD,
  voiceInputButtonSetParamsSchema,
  voiceLocalModelStatusSchema,
  voiceAudioMimeTypeSchema,
  voiceConfigSnapshotSchema,
  voiceConfigUpdateParamsSchema,
  voiceFailure,
  voiceTranscribeResultSchema,
  voiceStatusResultSchema,
  type VoiceTranscribeResult,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";

type VoiceHost = Pick<ChHostClient, "request">;

export function registerVoiceStatus(rpc: RpcRegistry, host: VoiceHost): void {
  rpc.register("codexhost/voice/status", async (args) => {
    const includeAudioFormat = args.includeAudioFormat === true;
    try {
      const parsed = voiceStatusResultSchema.parse(
        await host.request(
          "codexhost/voice/status",
          includeAudioFormat ? { includeAudioFormat: true } : {},
        ),
      );
      if (includeAudioFormat) return parsed;
      return { available: parsed.audioFormat === "wav" ? false : parsed.available };
    } catch (error) {
      if (hostIncompatible(error) || !includeAudioFormat) {
        return { available: false };
      }
      throw new RpcError("voice/unavailable", "Could not check voice availability.");
    }
  });
  rpc.register(VOICE_PREPARE_METHOD, async () => {
    // An older Host lacks this method; transcription then opens its own connection.
    await host.request(VOICE_PREPARE_METHOD, {}).catch(() => undefined);
    return {};
  });
  rpc.register(VOICE_CONFIG_GET_METHOD, async () => {
    try {
      return voiceConfigSnapshotSchema.parse(await host.request(VOICE_CONFIG_GET_METHOD, {}));
    } catch (error) {
      if (hostIncompatible(error)) {
        throw new RpcError(
          "voice/host-incompatible",
          "The current Host does not support voice settings.",
        );
      }
      throw new RpcError("voice/unavailable", "Could not read voice settings.");
    }
  });
  rpc.register(VOICE_CONFIG_SET_METHOD, async (args) => {
    const parsed = voiceConfigUpdateParamsSchema.safeParse(args);
    if (!parsed.success) {
      throw new RpcError(
        "voice/invalid-config",
        parsed.error.issues[0]?.message ?? "Invalid voice settings.",
      );
    }
    try {
      return voiceConfigSnapshotSchema.parse(
        await host.request(VOICE_CONFIG_SET_METHOD, parsed.data),
      );
    } catch (error) {
      if (
        error instanceof RpcError &&
        error.code === "host/rejected" &&
        (error.details as { hostCode?: unknown }).hostCode === -32062
      ) {
        throw new RpcError("voice/invalid-config", error.message);
      }
      if (hostIncompatible(error)) {
        throw new RpcError(
          "voice/host-incompatible",
          "The current Host does not support voice settings.",
        );
      }
      throw new RpcError("voice/save-failed", "Could not save voice settings.");
    }
  });
  rpc.register(VOICE_INPUT_BUTTON_SET_METHOD, async (args) => {
    const parsed = voiceInputButtonSetParamsSchema.safeParse(args);
    if (!parsed.success) {
      throw new RpcError("voice/invalid-config", "Invalid voice input button settings.");
    }
    try {
      return voiceConfigSnapshotSchema.parse(
        await host.request(VOICE_INPUT_BUTTON_SET_METHOD, parsed.data),
      );
    } catch (error) {
      if (hostIncompatible(error)) {
        throw new RpcError(
          "voice/host-incompatible",
          "The current Host does not support voice settings.",
        );
      }
      throw new RpcError("voice/save-failed", "Could not save voice settings.");
    }
  });
  rpc.register(VOICE_LOCAL_MODEL_STATUS_METHOD, async () => {
    try {
      return voiceLocalModelStatusSchema.parse(
        await host.request(VOICE_LOCAL_MODEL_STATUS_METHOD, {}),
      );
    } catch (error) {
      if (hostIncompatible(error)) {
        throw new RpcError(
          "voice/host-incompatible",
          "The current Host does not support local voice models.",
        );
      }
      throw new RpcError("voice/unavailable", "Could not read the local voice model status.");
    }
  });
  for (const method of [
    VOICE_LOCAL_MODEL_DOWNLOAD_METHOD,
    VOICE_LOCAL_MODEL_CANCEL_METHOD,
    VOICE_LOCAL_MODEL_REMOVE_METHOD,
  ] as const) {
    rpc.register(method, async () => {
      try {
        return voiceLocalModelStatusSchema.parse(await host.request(method, {}));
      } catch (error) {
        if (hostIncompatible(error)) {
          throw new RpcError(
            "voice/host-incompatible",
            "The current Host does not support local voice models.",
          );
        }
        throw new RpcError("voice/unavailable", "Could not update the local voice model.");
      }
    });
  }
}

/** An unknown method or parameters means an older Host; any other failure is reported as network. */
function hostIncompatible(error: unknown): boolean {
  if (!(error instanceof RpcError)) return false;
  if (error.code === "host/method-unavailable") return true;
  const code = (error.details as { hostCode?: unknown }).hostCode;
  return error.code === "host/rejected" && (code === -32601 || code === -32602);
}

export async function serveVoiceTranscription(
  host: VoiceHost,
  dataRoot: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  // The Host call cannot be cancelled; a gone client only skips the reply.
  const send = (status: number, result: VoiceTranscribeResult) => {
    if (!response.destroyed)
      response
        .writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        })
        .end(JSON.stringify(result));
  };
  let path: string | undefined;
  try {
    const mimeType = request.headers["content-type"] ?? "";
    if (!voiceAudioMimeTypeSchema.safeParse(mimeType).success) {
      send(415, voiceFailure("audio-format"));
      return;
    }
    if (Number(request.headers["content-length"]) > VOICE_AUDIO_MAX_BYTES) {
      send(413, voiceFailure("audio-too-large"));
      return;
    }
    const directory = join(dataRoot, "voice");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    path = join(directory, randomUUID());
    const file = await open(path, "wx", 0o600);
    let size = 0;
    try {
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > VOICE_AUDIO_MAX_BYTES) {
          send(413, voiceFailure("audio-too-large"));
          return;
        }
        await file.writeFile(chunk);
      }
    } finally {
      await file.close();
    }
    if (!size) {
      send(400, voiceFailure("audio-empty"));
      return;
    }
    let result: unknown;
    try {
      result = await host.request("codexhost/voice/transcribe", { path, mimeType });
    } catch (error) {
      send(200, voiceFailure(hostIncompatible(error) ? "host-incompatible" : "network"));
      return;
    }
    const parsed = voiceTranscribeResultSchema.safeParse(result);
    send(200, parsed.success ? parsed.data : voiceFailure("host-incompatible"));
  } catch {
    send(200, voiceFailure("network"));
  } finally {
    if (path) await rm(path, { force: true });
    request.resume();
  }
}
