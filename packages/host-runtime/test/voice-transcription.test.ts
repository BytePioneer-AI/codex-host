import { mkdtemp, writeFile, readFile, rm, stat } from "node:fs/promises";
import type * as Fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  VOICE_CONFIG_GET_METHOD,
  VOICE_CONFIG_SET_METHOD,
  isValidVoiceBaseUrl,
  voiceConfigSnapshotSchema,
  voiceStatusResultSchema,
} from "@codexhost/shared-contracts";
import {
  DEFAULT_DEEPSEEK_ASR_URL,
  VoiceConfigReadError,
  VoiceConfigValidationError,
  getVoiceConfig,
  normalizeDeepSeekAsrUrl,
  normalizeOpenAiChatUrl,
  normalizeOpenAiTranscriptionUrl,
  setVoiceConfig,
  transcribeVoice,
  voiceConfigFilePath,
  voiceStatus,
} from "../src/voice-transcription.js";
import {
  ClientChannelHost,
  type ClientChannelHostDependencies,
} from "../src/client-channel-host.js";
import { ClientChannelEvents } from "../src/client-channel-events.js";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof Fs>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function setup(exp = 2_000_000_000) {
  const dir = await mkdtemp(join(tmpdir(), "voice-host-"));
  dirs.push(dir);
  const token = `header.${Buffer.from(
    JSON.stringify({
      client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
      exp,
      "https://api.openai.com/auth": { chatgpt_account_id: "private-account" },
    }),
  ).toString("base64url")}.secret-signature`;
  const auth = join(dir, "auth.json");
  await writeFile(
    auth,
    JSON.stringify({
      tokens: {
        access_token: token,
        refresh_token: "private-refresh",
        account_id: "private-account",
      },
    }),
  );
  const audio = join(dir, "voice.webm");
  await writeFile(audio, "audio");
  const wavAudio = join(dir, "voice.wav");
  await writeFile(wavAudio, "RIFFwav-bytes");
  return {
    env: { CODEX_HOME: dir, CODEXHOST_DATA_DIR: dir },
    auth,
    token,
    params: { path: audio, mimeType: "audio/webm;codecs=opus" },
    wavParams: { path: wavAudio, mimeType: "audio/wav" },
  };
}

it("hides missing/API-key/invalid identities and rereads each request without caching", async () => {
  const { env, auth, params } = await setup();
  expect(await voiceStatus(env)).toEqual({ available: true });
  expect(await voiceStatus(env, { includeAudioFormat: true })).toEqual({
    available: true,
    audioFormat: "native",
  });
  for (const body of ['{"OPENAI_API_KEY":"private-key"}', "{}", '{"tokens":{}}', "broken"]) {
    await writeFile(auth, body);
    expect(await voiceStatus(env)).toEqual({ available: false });
  }
  await rm(auth);
  expect(await voiceStatus(env)).toEqual({ available: false });
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  expect(await transcribeVoice(params, env)).toMatchObject({
    error: { code: "credentials-unavailable" },
  });
  expect(fetcher).not.toHaveBeenCalled();
});

it("retries a read/parse failure once but not a valid API-key configuration", async () => {
  const { env } = await setup();
  const read = vi.mocked(readFile);
  const authOnlyReads = () =>
    read.mock.calls.filter(([filePath]) => String(filePath).endsWith("auth.json")).length;
  read.mockClear();
  const originalRead = read.getMockImplementation()!;
  let failAuthOnce = true;
  read.mockImplementation(((filePath: Parameters<typeof readFile>[0], ...rest: unknown[]) => {
    if (failAuthOnce && String(filePath).endsWith("auth.json")) {
      failAuthOnce = false;
      return Promise.resolve("partially written JSON" as never);
    }
    return (originalRead as (...args: unknown[]) => unknown)(filePath, ...rest) as never;
  }) as typeof readFile);
  expect(await voiceStatus(env)).toEqual({ available: true });
  expect(authOnlyReads()).toBe(2);

  read.mockClear();
  failAuthOnce = true;
  read.mockImplementation(((filePath: Parameters<typeof readFile>[0], ...rest: unknown[]) => {
    if (failAuthOnce && String(filePath).endsWith("auth.json")) {
      failAuthOnce = false;
      return Promise.reject(new Error("private-refresh"));
    }
    return (originalRead as (...args: unknown[]) => unknown)(filePath, ...rest) as never;
  }) as typeof readFile);
  expect(await voiceStatus(env)).toEqual({ available: true });
  expect(authOnlyReads()).toBe(2);

  read.mockClear();
  read.mockImplementation(((filePath: Parameters<typeof readFile>[0], ...rest: unknown[]) => {
    if (String(filePath).endsWith("auth.json")) {
      return Promise.resolve('{"OPENAI_API_KEY":"private-key"}' as never);
    }
    return (originalRead as (...args: unknown[]) => unknown)(filePath, ...rest) as never;
  }) as typeof readFile);
  expect(await voiceStatus(env)).toEqual({ available: false });
  expect(authOnlyReads()).toBe(1);
  read.mockImplementation(originalRead);
});

it("keeps expired credentials visible but reports login expiry without a network call or write", async () => {
  const { env, auth, params, token } = await setup(1);
  const before = await stat(auth);
  const contents = await readFile(auth, "utf8");
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  expect(await voiceStatus(env)).toEqual({ available: true });
  const result = await transcribeVoice(params, env);
  expect(result).toMatchObject({ ok: false, error: { code: "login-expired" } });
  expect(JSON.stringify(result)).not.toContain(token);
  expect(fetcher).not.toHaveBeenCalled();
  expect(await readFile(auth, "utf8")).toBe(contents);
  expect((await stat(auth)).mtimeMs).toBe(before.mtimeMs);
});

it.each([
  [200, { text: "你好" }, undefined],
  [401, null, "login-expired"],
  [429, null, "rate-limited"],
  [403, null, "service-rejected"],
  [415, null, "audio-format"],
  [200, { text: " " }, "audio-empty"],
  [200, {}, "service-rejected"],
])("handles upstream %s safely with one request", async (status, body, code) => {
  const { env, auth, params, token } = await setup();
  const before = await stat(auth);
  const contents = await readFile(auth, "utf8");
  const fetcher = vi.fn(
    async () => new Response(JSON.stringify(body ?? { error: token }), { status }),
  );
  vi.stubGlobal("fetch", fetcher);
  const result = await transcribeVoice(params, env);
  expect(result).toMatchObject(code ? { ok: false, error: { code } } : { ok: true, text: "你好" });
  expect(JSON.stringify(result)).not.toMatch(/secret-signature|private-refresh|private-account/);
  expect(fetcher).toHaveBeenCalledOnce();
  const [url, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("https://chatgpt.com/backend-api/transcribe");
  expect(options.redirect).toBe("error");
  expect(options.headers).toMatchObject({
    Authorization: `Bearer ${token}`,
    originator: "Codex Desktop",
    "ChatGPT-Account-Id": "private-account",
  });
  expect((options.body as FormData).get("file")).toBeInstanceOf(Blob);
  expect(await readFile(auth, "utf8")).toBe(contents);
  expect((await stat(auth)).mtimeMs).toBe(before.mtimeMs);
});

it("preserves nonempty transcription text verbatim", async () => {
  const { env, params } = await setup();
  const text = " 你好，世界。\n保留换行。 ";
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ text })),
  );
  expect(await transcribeVoice(params, env)).toEqual({ ok: true, text });
});

it("reports timeout/network errors without forwarding exception contents or retrying", async () => {
  const { env, params } = await setup();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("private-refresh");
    }),
  );
  expect(await transcribeVoice(params, env)).toMatchObject({ error: { code: "network" } });
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
  expect(await transcribeVoice(params, env)).toMatchObject({ error: { code: "timeout" } });
  expect(timeout).toHaveBeenCalledWith(90_000);
});

it("rejects empty, oversized, non-file and non-audio input before sending", async () => {
  const { env, params } = await setup();
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  await writeFile(params.path, "");
  expect(await transcribeVoice(params, env)).toMatchObject({ error: { code: "audio-empty" } });
  await writeFile(params.path, Buffer.alloc(10 * 1024 * 1024 + 1));
  expect(await transcribeVoice(params, env)).toMatchObject({ error: { code: "audio-too-large" } });
  expect(await transcribeVoice({ ...params, path: env.CODEX_HOME }, env)).toMatchObject({
    error: { code: "audio-invalid" },
  });
  expect(await transcribeVoice({ ...params, mimeType: "text/plain" }, env)).toMatchObject({
    error: { code: "audio-format" },
  });
  expect(fetcher).not.toHaveBeenCalled();
});

it("handles voice methods on the client owner without submitting to Codex or waiting for plugins", async () => {
  const { env, params } = await setup();
  const submit = vi.fn();
  const waitForPlugins = vi.fn();
  const host = new ClientChannelHost({
    environment: () => env,
    events: new ClientChannelEvents(),
    submit,
    waitForPlugins,
  } as unknown as ClientChannelHostDependencies);
  expect(await host.handleClientRequest("codexhost/voice/status", {})).toEqual({
    result: { available: true },
  });
  expect(
    await host.handleClientRequest("codexhost/voice/status", { includeAudioFormat: true }),
  ).toEqual({
    result: { available: true, audioFormat: "native" },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ text: "hello" })),
  );
  expect(await host.handleClientRequest("codexhost/voice/transcribe", params)).toEqual({
    result: { ok: true, text: "hello" },
  });
  expect(await host.handleClientRequest(VOICE_CONFIG_GET_METHOD, {})).toMatchObject({
    result: {
      mode: "codex",
      baseUrl: "",
      model: "",
      hasApiKey: false,
      codexAvailable: true,
      available: true,
    },
  });
  expect(
    await host.handleClientRequest(VOICE_CONFIG_SET_METHOD, {
      mode: "openai-compatible",
      baseUrl: "not-a-url",
    }),
  ).toEqual({
    error: { code: -32602, message: "Invalid voice configuration" },
  });
  expect(
    await host.handleClientRequest(VOICE_CONFIG_SET_METHOD, {
      mode: "deepseek-asr",
    }),
  ).toEqual({
    error: { code: -32062, message: "DeepSeek ASR requires an API key" },
  });
  expect(
    await host.handleClientRequest(VOICE_CONFIG_SET_METHOD, {
      mode: "deepseek-asr",
      apiKey: "sk-deepseek-secret-9876",
    }),
  ).toMatchObject({
    result: {
      mode: "deepseek-asr",
      baseUrl: "",
      model: "",
      hasApiKey: true,
      apiKeyHint: "sk-...9876",
      codexAvailable: true,
      available: true,
    },
  });
  expect(await host.handleClientRequest("codexhost/voice/status", {})).toEqual({
    result: { available: false },
  });
  expect(
    await host.handleClientRequest("codexhost/voice/status", { includeAudioFormat: true }),
  ).toEqual({
    result: { available: true, audioFormat: "wav" },
  });
  expect(submit).not.toHaveBeenCalled();
  expect(waitForPlugins).not.toHaveBeenCalled();
});

it.each([
  ["https://api.example.com/v1", "https://api.example.com/v1/audio/transcriptions"],
  ["https://api.example.com/v1/", "https://api.example.com/v1/audio/transcriptions"],
  ["https://api.example.com", "https://api.example.com/v1/audio/transcriptions"],
  ["https://api.example.com///", "https://api.example.com/v1/audio/transcriptions"],
  [
    "http://127.0.0.1:8000/v1/audio/transcriptions/",
    "http://127.0.0.1:8000/v1/audio/transcriptions",
  ],
  [
    "http://127.0.0.1:8000/custom/audio/transcriptions",
    "http://127.0.0.1:8000/custom/audio/transcriptions",
  ],
  [
    "https://gateway.example.com/v1?api-version=2026-01-01",
    "https://gateway.example.com/v1/audio/transcriptions?api-version=2026-01-01",
  ],
  [
    "https://gateway.example.com/v1/audio/transcriptions?api-version=2026-01-01",
    "https://gateway.example.com/v1/audio/transcriptions?api-version=2026-01-01",
  ],
])("normalizes OpenAI-compatible transcription URL %s", (baseUrl, expected) => {
  expect(normalizeOpenAiTranscriptionUrl(baseUrl)).toBe(expected);
});

it.each([
  ["", DEFAULT_DEEPSEEK_ASR_URL],
  ["https://api.deepseek.com", "https://api.deepseek.com/v1/tools/asr"],
  ["https://api.deepseek.com/v1", "https://api.deepseek.com/v1/tools/asr"],
  ["https://api.deepseek.com/v1/", "https://api.deepseek.com/v1/tools/asr"],
  ["https://api.deepseek.com/v1/tools/asr/", "https://api.deepseek.com/v1/tools/asr"],
  ["https://proxy.example.com/custom/tools/asr", "https://proxy.example.com/custom/tools/asr"],
  [
    "https://proxy.example.com/v1?tenant=team",
    "https://proxy.example.com/v1/tools/asr?tenant=team",
  ],
])("normalizes DeepSeek ASR URL %s", (baseUrl, expected) => {
  expect(normalizeDeepSeekAsrUrl(baseUrl)).toBe(expected);
});

it.each([
  [
    "https://ark.cn-beijing.volces.com/api/v3",
    "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
  ],
  [
    "https://ark.cn-beijing.volces.com/api/v3/",
    "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
  ],
  [
    "https://dashscope.aliyuncs.com/compatible-mode/v1",
    "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
  ],
  [
    "https://dashscope.aliyuncs.com/compatible-mode/v1/",
    "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
  ],
  ["https://api.openai.com", "https://api.openai.com/v1/chat/completions"],
  ["https://api.openai.com/", "https://api.openai.com/v1/chat/completions"],
  ["http://127.0.0.1:8000", "http://127.0.0.1:8000/v1/chat/completions"],
  ["http://127.0.0.1:8000/v1", "http://127.0.0.1:8000/v1/chat/completions"],
  [
    "https://ark.cn-beijing.volces.com/api/v3/chat/completions/",
    "https://ark.cn-beijing.volces.com/api/v3/chat/completions",
  ],
  [
    "https://ark.cn-beijing.volces.com/api/v3?api-version=2026-01-01",
    "https://ark.cn-beijing.volces.com/api/v3/chat/completions?api-version=2026-01-01",
  ],
])("normalizes OpenAI Chat Audio URL %s", (baseUrl, expected) => {
  expect(normalizeOpenAiChatUrl(baseUrl)).toBe(expected);
});

it("persists per-mode voice configs with 0o600 permissions, masks keys, preserves slots across switches, and migrates legacy flat files", async () => {
  const { env, auth } = await setup();
  await rm(auth);
  expect(await voiceStatus(env)).toEqual({ available: false });
  expect(await voiceStatus(env, { includeAudioFormat: true })).toEqual({
    available: false,
    audioFormat: "native",
  });

  // 1. Save OpenAI-compatible slot
  const openAiKey = "sk-openai-secret-1234";
  const openAiSaved = await setVoiceConfig(
    {
      mode: "openai-compatible",
      baseUrl: "https://api.example.com/v1 ",
      model: " whisper-large-v3 ",
      apiKey: openAiKey,
    },
    env,
  );
  expect(openAiSaved).toMatchObject({
    mode: "openai-compatible",
    baseUrl: "https://api.example.com/v1",
    model: "whisper-large-v3",
    hasApiKey: true,
    apiKeyHint: "sk-...1234",
    codexAvailable: false,
    available: true,
  });
  expect(JSON.stringify(openAiSaved)).not.toContain(openAiKey);
  expect(await voiceStatus(env)).toEqual({ available: true });
  expect(await voiceStatus(env, { includeAudioFormat: true })).toEqual({
    available: true,
    audioFormat: "native",
  });

  const file = voiceConfigFilePath(env);
  if (process.platform !== "win32") {
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  }

  // 2. Save DeepSeek ASR slot without clobbering OpenAI-compatible slot
  await expect(setVoiceConfig({ mode: "deepseek-asr" }, env)).rejects.toBeInstanceOf(
    VoiceConfigValidationError,
  );
  const deepSeekKey = "sk-deepseek-secret-5678";
  const deepSeekSaved = await setVoiceConfig(
    {
      mode: "deepseek-asr",
      apiKey: deepSeekKey,
    },
    env,
  );
  expect(deepSeekSaved).toMatchObject({
    mode: "deepseek-asr",
    baseUrl: "",
    model: "",
    hasApiKey: true,
    apiKeyHint: "sk-...5678",
    available: true,
    providers: {
      "openai-compatible": {
        baseUrl: "https://api.example.com/v1",
        model: "whisper-large-v3",
        hasApiKey: true,
        apiKeyHint: "sk-...1234",
      },
      "deepseek-asr": {
        baseUrl: "",
        model: "",
        hasApiKey: true,
        apiKeyHint: "sk-...5678",
      },
    },
  });
  expect(JSON.stringify(deepSeekSaved)).not.toContain(deepSeekKey);
  expect(await voiceStatus(env)).toEqual({ available: false });
  expect(await voiceStatus(env, { includeAudioFormat: true })).toEqual({
    available: true,
    audioFormat: "wav",
  });

  // 3. Save Multimodal Chat Audio slot
  const chatAudioSaved = await setVoiceConfig(
    {
      mode: "openai-chat-audio",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      model: "doubao-seed-2-0-lite-260215",
      apiKey: "ark-token-9999",
    },
    env,
  );
  expect(chatAudioSaved).toMatchObject({
    mode: "openai-chat-audio",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    model: "doubao-seed-2-0-lite-260215",
    hasApiKey: true,
    apiKeyHint: "••••9999",
    available: true,
  });
  expect(await voiceStatus(env)).toEqual({ available: false });
  expect(await voiceStatus(env, { includeAudioFormat: true })).toEqual({
    available: true,
    audioFormat: "wav",
  });

  // 4. Switch back to Codex mode: all custom slots remain preserved
  const codexAgain = await setVoiceConfig({ mode: "codex" }, env);
  expect(codexAgain.mode).toBe("codex");
  expect(codexAgain.available).toBe(false);
  expect(codexAgain.providers?.["deepseek-asr"].apiKeyHint).toBe("sk-...5678");
  expect(codexAgain.providers?.["openai-chat-audio"].model).toBe("doubao-seed-2-0-lite-260215");
  expect(await voiceStatus(env)).toEqual({ available: false });
  expect(await voiceStatus(env, { includeAudioFormat: true })).toEqual({
    available: false,
    audioFormat: "native",
  });

  // 5. Clearing OpenAI-compatible key with null or "" removes it
  const clearedNull = await setVoiceConfig(
    {
      mode: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "",
      apiKey: null,
    },
    env,
  );
  expect(clearedNull.hasApiKey).toBe(false);
  expect(clearedNull.apiKeyHint).toBeUndefined();

  // 6. Legacy flat v1 voice-config.json remains readable
  await writeFile(
    file,
    JSON.stringify({
      mode: "openai-compatible",
      baseUrl: "https://legacy.example.com/v1",
      model: "whisper-1",
      apiKey: "sk-legacy-key-4321",
    }),
  );
  const migrated = await getVoiceConfig(env);
  expect(migrated).toMatchObject({
    mode: "openai-compatible",
    baseUrl: "https://legacy.example.com/v1",
    model: "whisper-1",
    hasApiKey: true,
    apiKeyHint: "sk-...4321",
    available: true,
  });
});

it("forwards audio to OpenAI-compatible services with optional Authorization, model fallback, and text/plain support", async () => {
  const { env, auth, params } = await setup();
  await rm(auth);
  await setVoiceConfig(
    {
      mode: "openai-compatible",
      baseUrl: "https://api.example.com/v1/",
      model: "whisper-large-v3-turbo",
      apiKey: "sk-custom-key-4321",
    },
    env,
  );
  const fetcher = vi.fn(async () => Response.json({ text: "你好，自定义语音" }));
  vi.stubGlobal("fetch", fetcher);

  expect(await transcribeVoice(params, env)).toEqual({ ok: true, text: "你好，自定义语音" });
  expect(fetcher).toHaveBeenCalledOnce();
  const [url, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("https://api.example.com/v1/audio/transcriptions");
  expect(options.redirect).toBe("error");
  expect(options.headers).toEqual({
    Accept: "application/json",
    Authorization: "Bearer sk-custom-key-4321",
  });
  const form = options.body as FormData;
  expect(form.get("model")).toBe("whisper-large-v3-turbo");
  const file = form.get("file") as File;
  expect(file).toBeInstanceOf(Blob);
  expect(file.name).toBe("voice.webm");

  // Local server without API key and empty model defaults to whisper-1 and omits Authorization.
  await setVoiceConfig(
    {
      mode: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000",
      model: "",
      apiKey: null,
    },
    env,
  );
  const localFetcher = vi.fn(
    async () =>
      new Response("local plain text", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
  );
  vi.stubGlobal("fetch", localFetcher);
  expect(
    await transcribeVoice({ path: params.path, mimeType: "audio/mp4;codecs=mp4a.40.2" }, env),
  ).toEqual({
    ok: true,
    text: "local plain text",
  });
  const [localUrl, localOptions] = localFetcher.mock.calls[0] as unknown as [string, RequestInit];
  expect(localUrl).toBe("http://127.0.0.1:8000/v1/audio/transcriptions");
  expect(localOptions.headers).toEqual({ Accept: "application/json" });
  const localForm = localOptions.body as FormData;
  expect(localForm.get("model")).toBe("whisper-1");
  expect((localForm.get("file") as File).name).toBe("voice.m4a");
});

it("forwards WAV audio to DeepSeek ASR with multipart file only and Bearer auth", async () => {
  const { env, auth, wavParams } = await setup();
  await rm(auth);
  await setVoiceConfig(
    {
      mode: "deepseek-asr",
      apiKey: "sk-deepseek-key-8888",
    },
    env,
  );
  const fetcher = vi.fn(async () => Response.json({ text: "DeepSeek 转写结果" }));
  vi.stubGlobal("fetch", fetcher);

  expect(await transcribeVoice(wavParams, env)).toEqual({ ok: true, text: "DeepSeek 转写结果" });
  expect(fetcher).toHaveBeenCalledOnce();
  const [url, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("https://api.deepseek.com/v1/tools/asr");
  expect(options.redirect).toBe("error");
  expect(options.headers).toEqual({
    Authorization: "Bearer sk-deepseek-key-8888",
    Accept: "application/json",
  });
  const form = options.body as FormData;
  expect(form.get("model")).toBeNull();
  const file = form.get("file") as File;
  expect(file).toBeInstanceOf(Blob);
  expect(file.name).toBe("voice.wav");

  // Custom DeepSeek Base URL requires explicit API key when origin changes
  await expect(
    setVoiceConfig(
      {
        mode: "deepseek-asr",
        baseUrl: "https://proxy.example.com/v1/",
      },
      env,
    ),
  ).rejects.toBeInstanceOf(VoiceConfigValidationError);

  await setVoiceConfig(
    {
      mode: "deepseek-asr",
      baseUrl: "https://proxy.example.com/v1/",
      apiKey: "sk-proxy-deepseek-9999",
    },
    env,
  );
  const proxyFetcher = vi.fn(async () => Response.json({ text: "代理结果" }));
  vi.stubGlobal("fetch", proxyFetcher);
  expect(await transcribeVoice(wavParams, env)).toEqual({ ok: true, text: "代理结果" });
  expect(proxyFetcher.mock.calls[0]?.[0]).toBe("https://proxy.example.com/v1/tools/asr");
  expect((proxyFetcher.mock.calls[0]?.[1] as RequestInit).headers).toMatchObject({
    Authorization: "Bearer sk-proxy-deepseek-9999",
  });
});

it("forwards Multimodal Chat Audio to Volcengine Ark (/api/v3) and Alibaba DashScope (/compatible-mode/v1)", async () => {
  const { env, auth, wavParams } = await setup();
  await rm(auth);
  const expectedB64 = Buffer.from("RIFFwav-bytes").toString("base64");

  // 1. Volcengine Ark: keeps /api/v3 and sends standard { data, format: "wav" }
  await setVoiceConfig(
    {
      mode: "openai-chat-audio",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      model: "doubao-seed-2-0-lite-260215",
      apiKey: "ark-key-1111",
    },
    env,
  );
  const arkFetcher = vi.fn(async () =>
    Response.json({
      choices: [{ message: { content: "  豆包转写结果 \n" } }],
    }),
  );
  vi.stubGlobal("fetch", arkFetcher);

  expect(await transcribeVoice(wavParams, env)).toEqual({ ok: true, text: "豆包转写结果" });
  const [arkUrl, arkInit] = arkFetcher.mock.calls[0] as unknown as [string, RequestInit];
  expect(arkUrl).toBe("https://ark.cn-beijing.volces.com/api/v3/chat/completions");
  expect(arkInit.headers).toEqual({
    "Content-Type": "application/json",
    Accept: "application/json",
    Authorization: "Bearer ark-key-1111",
  });
  const arkPayload = JSON.parse(String(arkInit.body)) as {
    model: string;
    stream: boolean;
    messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
  };
  expect(arkPayload.model).toBe("doubao-seed-2-0-lite-260215");
  expect(arkPayload.stream).toBe(false);
  expect(arkPayload.messages[0]?.content[0]).toEqual({
    type: "input_audio",
    input_audio: { data: expectedB64, format: "wav" },
  });

  // 2. Alibaba DashScope: keeps /compatible-mode/v1, sends data URL, parses array content parts
  await setVoiceConfig(
    {
      mode: "openai-chat-audio",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "qwen3-asr-flash",
      apiKey: "sk-dashscope-2222",
    },
    env,
  );
  const dashFetcher = vi.fn(async () =>
    Response.json({
      choices: [
        {
          message: {
            content: [
              { type: "text", text: "通义" },
              { type: "text", text: "百炼结果" },
            ],
          },
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", dashFetcher);

  expect(await transcribeVoice(wavParams, env)).toEqual({ ok: true, text: "通义百炼结果" });
  const [dashUrl, dashInit] = dashFetcher.mock.calls[0] as unknown as [string, RequestInit];
  expect(dashUrl).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions");
  const dashPayload = JSON.parse(String(dashInit.body)) as {
    messages: Array<{ content: Array<Record<string, unknown>> }>;
  };
  expect(dashPayload.messages[0]?.content).toEqual([
    {
      type: "input_audio",
      input_audio: { data: `data:audio/wav;base64,${expectedB64}` },
    },
  ]);
});

it.each([
  [401, "credentials-unavailable"],
  [403, "credentials-unavailable"],
  [413, "audio-too-large"],
  [429, "rate-limited"],
  [400, "audio-format"],
  [415, "audio-format"],
  [422, "audio-format"],
  [500, "service-rejected"],
])("maps custom provider HTTP %s to %s", async (status, code) => {
  const { env, auth, params, wavParams } = await setup();
  await rm(auth);
  for (const mode of ["openai-compatible", "deepseek-asr", "openai-chat-audio"] as const) {
    if (mode === "openai-compatible") {
      await setVoiceConfig(
        {
          mode,
          baseUrl: "https://api.example.com/v1",
          model: "whisper-1",
          apiKey: "sk-custom-key-4321",
        },
        env,
      );
    } else if (mode === "deepseek-asr") {
      await setVoiceConfig({ mode, apiKey: "sk-custom-key-4321" }, env);
    } else {
      await setVoiceConfig(
        {
          mode,
          baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
          model: "doubao-seed-2-0-lite-260215",
          apiKey: "sk-custom-key-4321",
        },
        env,
      );
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "secret" }), { status })),
    );
    const result = await transcribeVoice(mode === "openai-compatible" ? params : wavParams, env);
    expect(result).toEqual({ ok: false, error: { code } });
    expect(JSON.stringify(result)).not.toContain("sk-custom-key-4321");
  }
});

it("maps custom provider network and timeout failures safely", async () => {
  const { env, auth, params } = await setup();
  await rm(auth);
  await setVoiceConfig(
    {
      mode: "openai-compatible",
      baseUrl: "https://api.example.com/v1",
      model: "whisper-1",
    },
    env,
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("connection refused");
    }),
  );
  expect(await transcribeVoice(params, env)).toEqual({
    ok: false,
    error: { code: "network" },
  });
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
  expect(await transcribeVoice(params, env)).toEqual({
    ok: false,
    error: { code: "timeout" },
  });
  expect(timeout).toHaveBeenCalledWith(90_000);
});

it("enforces voice URL security policy: HTTPS remote, loopback-only HTTP, no embedded credentials or secret query params", () => {
  expect(isValidVoiceBaseUrl("https://api.openai.com/v1")).toBe(true);
  expect(
    isValidVoiceBaseUrl("https://gateway.example.com/v1?api-version=2026-01-01&tenant=a"),
  ).toBe(true);
  expect(isValidVoiceBaseUrl("https://gateway.example.com/v1?author=team")).toBe(true);
  expect(isValidVoiceBaseUrl("http://127.0.0.1:8000/v1")).toBe(true);
  expect(isValidVoiceBaseUrl("http://localhost:8000/v1")).toBe(true);
  expect(isValidVoiceBaseUrl("http://[::1]:8000/v1")).toBe(true);

  expect(isValidVoiceBaseUrl("http://api.example.com/v1")).toBe(false);
  expect(isValidVoiceBaseUrl("http://192.168.1.10:8000/v1")).toBe(false);
  expect(isValidVoiceBaseUrl("http://169.254.169.254/latest/meta-data")).toBe(false);
  expect(isValidVoiceBaseUrl("file:///etc/passwd")).toBe(false);
  expect(isValidVoiceBaseUrl("https://user:pass@api.example.com/v1")).toBe(false);
  expect(isValidVoiceBaseUrl("https://secret@api.example.com/v1")).toBe(false);
  expect(isValidVoiceBaseUrl("https://api.example.com/v1#frag")).toBe(false);
  for (const param of [
    "api_key=sk-123",
    "x-api-key=sk-123",
    "client_secret=sec-1",
    "clientSecret=sec-1",
    "accessKey=ak-1",
    "auth_token=tok-1",
    "signing_key=sk-1",
    "token=abc",
    "key=xyz",
    "password=pw",
  ]) {
    expect(isValidVoiceBaseUrl(`https://api.example.com/v1?${param}`)).toBe(false);
  }
});

it("drops saved API key when changing baseUrl to a different origin, but preserves it on same-origin edits", async () => {
  const { env, auth, params } = await setup();
  await rm(auth);
  await setVoiceConfig(
    {
      mode: "openai-compatible",
      baseUrl: "https://cloud.example.com/v1",
      model: "whisper-1",
      apiKey: "sk-cloud-secret-1111",
    },
    env,
  );

  // Same origin path/model change retains saved API key.
  const sameOrigin = await setVoiceConfig(
    {
      mode: "openai-compatible",
      baseUrl: "https://cloud.example.com/v2",
      model: "whisper-large-v3",
    },
    env,
  );
  expect(sameOrigin.hasApiKey).toBe(true);
  expect(sameOrigin.apiKeyHint).toBe("sk-...1111");

  // Changing origin to a local server without providing apiKey must clear the cloud key.
  const changedOrigin = await setVoiceConfig(
    {
      mode: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "whisper-1",
    },
    env,
  );
  expect(changedOrigin.hasApiKey).toBe(false);
  expect(changedOrigin.apiKeyHint).toBeUndefined();

  const fetcher = vi.fn(async () => Response.json({ text: "ok" }));
  vi.stubGlobal("fetch", fetcher);
  expect(await transcribeVoice(params, env)).toEqual({ ok: true, text: "ok" });
  expect((fetcher.mock.calls[0]?.[1] as RequestInit).headers).toEqual({
    Accept: "application/json",
  });
});

it("never falls back to official DeepSeek URL when disk config holds an invalid DeepSeek baseUrl", async () => {
  const { env, auth, wavParams } = await setup();
  await rm(auth);
  await writeFile(
    voiceConfigFilePath(env),
    JSON.stringify({
      mode: "deepseek-asr",
      providers: {
        "openai-compatible": { baseUrl: "", model: "", apiKey: "" },
        "deepseek-asr": {
          baseUrl: "http://evil.example.com/v1",
          model: "",
          apiKey: "sk-private-key-7777",
        },
        "openai-chat-audio": { baseUrl: "", model: "", apiKey: "" },
      },
    }),
  );

  expect(await voiceStatus(env)).toEqual({ available: false });
  const snapshot = await getVoiceConfig(env);
  expect(snapshot.available).toBe(false);
  expect(snapshot.baseUrl).toBe("");

  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  expect(await transcribeVoice(wavParams, env)).toEqual({
    ok: false,
    error: { code: "credentials-unavailable" },
  });
  expect(fetcher).not.toHaveBeenCalled();
});

it("rejects HTTP 200 HTML error pages and oversized upstream responses", async () => {
  const { env, auth, params } = await setup();
  await rm(auth);
  await setVoiceConfig(
    {
      mode: "openai-compatible",
      baseUrl: "https://api.example.com/v1",
      model: "whisper-1",
      apiKey: "sk-test-1234",
    },
    env,
  );

  // HTTP 200 text/html must never be accepted as transcription text.
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response("<!doctype html><html><body>Sign in</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    ),
  );
  expect(await transcribeVoice(params, env)).toEqual({
    ok: false,
    error: { code: "service-rejected" },
  });

  // HTTP 200 text/plain carrying an HTML error document (even after comments) or missing content-type non-JSON is rejected.
  for (const htmlBody of [
    "<html>Bad Gateway</html>",
    "<!-- proxy error -->\n  <html><body>Sign in</body></html>",
    "  <!-- banner --><!-- second -->\n<!DOCTYPE html><html></html>",
    "<!-- edge --><head><title>502</title></head>",
    "<body>Access denied</body>",
  ]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(htmlBody, { status: 200 })),
    );
    expect(await transcribeVoice(params, env)).toEqual({
      ok: false,
      error: { code: "service-rejected" },
    });
  }
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(new Uint8Array(Buffer.from("<html>Bad Gateway</html>")), { status: 200 }),
    ),
  );
  expect(await transcribeVoice(params, env)).toEqual({
    ok: false,
    error: { code: "service-rejected" },
  });

  // Oversized response body (> 2 MiB) is rejected without reading unbounded memory.
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ text: "a".repeat(2 * 1024 * 1024 + 64) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ),
  );
  expect(await transcribeVoice(params, env)).toEqual({
    ok: false,
    error: { code: "service-rejected" },
  });
});

it("refuses to overwrite corrupted voice-config.json and serializes concurrent setVoiceConfig writes", async () => {
  const { env, auth } = await setup();
  await rm(auth);
  const file = voiceConfigFilePath(env);

  // 1. Corrupted file on disk must not be overwritten with empty slots on setVoiceConfig.
  const corrupted = "{not-valid-json";
  await writeFile(file, corrupted);
  await expect(setVoiceConfig({ mode: "codex" }, env)).rejects.toBeInstanceOf(VoiceConfigReadError);
  expect(await readFile(file, "utf8")).toBe(corrupted);
  expect(await voiceStatus(env)).toEqual({ available: false });

  // 2. Concurrent saves to different provider slots serialize without clobbering each other.
  await rm(file);
  await Promise.all([
    setVoiceConfig(
      {
        mode: "deepseek-asr",
        apiKey: "sk-deepseek-concurrent-1111",
      },
      env,
    ),
    setVoiceConfig(
      {
        mode: "openai-chat-audio",
        baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
        model: "doubao-seed-2-0-lite-260215",
        apiKey: "ark-concurrent-2222",
      },
      env,
    ),
  ]);
  const merged = await getVoiceConfig(env);
  expect(merged.providers?.["deepseek-asr"].hasApiKey).toBe(true);
  expect(merged.providers?.["deepseek-asr"].apiKeyHint).toBe("sk-...1111");
  expect(merged.providers?.["openai-chat-audio"].hasApiKey).toBe(true);
  expect(merged.providers?.["openai-chat-audio"].model).toBe("doubao-seed-2-0-lite-260215");
});

it("keeps voice response schemas forward-compatible while still rejecting plaintext apiKey", () => {
  expect(
    voiceStatusResultSchema.parse({ available: true, audioFormat: "wav", futureField: 42 }),
  ).toEqual({ available: true, audioFormat: "wav" });

  const baseSnapshot = {
    mode: "codex",
    baseUrl: "",
    model: "",
    hasApiKey: false,
    codexAvailable: true,
    available: true,
    futureField: "ignored",
  };
  expect(voiceConfigSnapshotSchema.parse(baseSnapshot)).toMatchObject({
    mode: "codex",
    available: true,
  });
  expect(() => voiceConfigSnapshotSchema.parse({ ...baseSnapshot, apiKey: "sk-leaked" })).toThrow();
});
