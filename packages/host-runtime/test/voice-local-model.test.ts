import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import {
  LocalVoiceModelManager,
  VoiceLocalModelError,
  resetVoiceLocalModelManagersForTest,
  voiceModelRoot,
  type LocalVoiceModelDependencies,
} from "../src/voice-local-model.js";
import {
  getVoiceConfig,
  setVoiceConfig,
  setVoiceInputButtonHidden,
  transcribeVoice,
  voiceStatus,
} from "../src/voice-transcription.js";

const dirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await resetVoiceLocalModelManagersForTest();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = join(tmpdir(), `voice-local-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  dirs.push(dir);
  return dir;
}

function byteStream(bytes: number): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
    },
  });
}

function sha256Bytes(bytes: number): string {
  return createHash("sha256").update(Buffer.alloc(bytes)).digest("hex");
}

async function fakeExtractor(archive: string, destination: string): Promise<void> {
  if (archive.includes("runtime")) {
    await mkdir(join(destination, "bin"), { recursive: true });
    await writeFile(join(destination, "bin", "sherpa-onnx-offline"), "binary");
  } else {
    await writeFile(join(destination, "model.int8.onnx"), "model");
    await writeFile(join(destination, "tokens.txt"), "tokens");
  }
}

function fakeChild(options: { stayAlive?: boolean; text?: string } = {}): PassThrough & {
  stdout: PassThrough;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
} {
  const child = new PassThrough() as PassThrough & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  if (!options.stayAlive) {
    queueMicrotask(() => {
      child.stdout.write(`${JSON.stringify({ text: options.text ?? "hello local" })}\n`);
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
    });
  }
  return child;
}

async function waitForState(
  manager: LocalVoiceModelManager,
  state: string,
  timeoutMs = 1000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (manager.getStatus().state === state) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for state ${state}; got ${manager.getStatus().state}`);
}

function dependencies(env: Record<string, string>, extra: LocalVoiceModelDependencies = {}) {
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    const bytes = url.includes("runtime") ? 11 : 13;
    return new Response(byteStream(bytes), { status: 200 });
  });
  const spawner = vi.fn(() => fakeChild() as unknown as ChildProcess);
  return {
    fetcher,
    spawner,
    deps: {
      fetcher: fetcher as unknown as typeof fetch,
      spawner: spawner as unknown as typeof import("node:child_process").spawn,
      extractor: fakeExtractor,
      platform: "darwin" as const,
      arch: "arm64",
      assetPlan: {
        runtimeUrl: "https://example.invalid/runtime.tar.bz2",
        runtimeBytes: 11,
        runtimeSha256: sha256Bytes(11),
        modelUrl: "https://example.invalid/model.tar.bz2",
        modelBytes: 13,
        modelSha256: sha256Bytes(13),
      },
      ...extra,
    },
  };
}

describe("local voice model state machine", () => {
  it("downloads, verifies, extracts, lazily transcribes, and cleans up", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    const { spawner, deps } = dependencies(env);
    const manager = new LocalVoiceModelManager(env, deps);

    expect(manager.getStatus()).toMatchObject({
      state: "not-downloaded",
      ready: false,
      downloadedBytes: 0,
      totalBytes: 24,
    });
    expect(spawner).not.toHaveBeenCalled();

    const started = await manager.download();
    expect(["downloading", "ready"]).toContain(started.state);
    await waitForState(manager, "ready");
    expect(manager.getStatus()).toMatchObject({
      state: "ready",
      ready: true,
      downloadedBytes: 24,
    });
    expect(existsSync(join(voiceModelRoot(env), "runtime", "bin", "sherpa-onnx-offline"))).toBe(
      true,
    );
    expect(existsSync(join(voiceModelRoot(env), "model", "model.int8.onnx"))).toBe(true);
    // Lazy runtime: downloading does not spawn the inference process.
    expect(spawner).not.toHaveBeenCalled();

    const audio = join(dir, "sample.wav");
    await writeFile(audio, "RIFF");
    await expect(manager.transcribe(audio, "audio/wav")).resolves.toBe("hello local");
    expect(spawner).toHaveBeenCalledTimes(1);
    expect(spawner.mock.calls[0]?.[1]).toContain("--sense-voice-language=auto");

    await expect(manager.transcribe(audio, "audio/webm")).rejects.toMatchObject({
      code: "audio-format",
    });
    await manager.remove();
    expect(manager.getStatus().state).toBe("not-downloaded");
    expect(existsSync(voiceModelRoot(env))).toBe(false);
  });

  it("cancels an in-flight download and returns to a retryable cancelled state", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    const fetcher = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) =>
        await new Promise<Response>((_resolve, reject) => {
          const abort = () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          };
          if (init?.signal?.aborted) {
            abort();
            return;
          }
          init?.signal?.addEventListener("abort", abort, { once: true });
        }),
    );
    const manager = new LocalVoiceModelManager(env, {
      fetcher: fetcher as unknown as typeof fetch,
      extractor: fakeExtractor,
      platform: "darwin",
      arch: "arm64",
      assetPlan: {
        runtimeUrl: "https://example.invalid/runtime.tar.bz2",
        runtimeBytes: 11,
        runtimeSha256: sha256Bytes(11),
        modelUrl: "https://example.invalid/model.tar.bz2",
        modelBytes: 13,
        modelSha256: sha256Bytes(13),
      },
    });
    await manager.download();
    expect(manager.getStatus().state).toBe("downloading");
    const cancelled = await manager.cancel();
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.downloadedBytes).toBe(0);
    expect(cancelled.ready).toBe(false);
  });

  it("reports download failures and removes partial files", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    const manager = new LocalVoiceModelManager(env, {
      fetcher: vi.fn(async () => new Response(null, { status: 500 })) as unknown as typeof fetch,
      extractor: fakeExtractor,
      platform: "darwin",
      arch: "arm64",
      assetPlan: {
        runtimeUrl: "https://example.invalid/runtime.tar.bz2",
        runtimeBytes: 11,
        runtimeSha256: sha256Bytes(11),
        modelUrl: "https://example.invalid/model.tar.bz2",
        modelBytes: 13,
        modelSha256: sha256Bytes(13),
      },
    });
    await manager.download();
    await waitForState(manager, "error");
    expect(manager.getStatus()).toMatchObject({ state: "error", ready: false });
    expect(existsSync(join(voiceModelRoot(env), "runtime.tar.bz2.part"))).toBe(false);
    await manager.remove();
    expect(manager.getStatus().state).toBe("not-downloaded");
  });

  it("dispose terminates an active transcription child and waits for it to exit", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    const child = fakeChild({ stayAlive: true });
    const spawner = vi.fn(() => child as unknown as ChildProcess);
    const { deps } = dependencies(env, { spawner: spawner as never });
    const manager = new LocalVoiceModelManager(env, deps);
    await manager.download();
    await waitForState(manager, "ready");
    const audio = join(dir, "sample.wav");
    await writeFile(audio, "RIFF");
    const pending = manager.transcribe(audio, "audio/wav");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(child.kill).not.toHaveBeenCalled();
    let disposed = false;
    const disposal = manager.dispose().then(() => {
      disposed = true;
    });
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    // Dispose waits for the child to exit rather than resolving immediately.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(disposed).toBe(false);
    child.emit("exit", null, "SIGTERM");
    child.emit("close", null, "SIGTERM");
    await disposal;
    expect(disposed).toBe(true);
    await expect(pending).rejects.toBeInstanceOf(VoiceLocalModelError);
  });

  it("waits for stdio close after exit so a late JSON result is not lost", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    const child = fakeChild({ stayAlive: true });
    const { deps } = dependencies(env);
    const manager = new LocalVoiceModelManager(env, {
      ...deps,
      spawner: vi.fn(() => child as unknown as ChildProcess) as never,
    });
    await manager.download();
    await waitForState(manager, "ready");
    const audio = join(dir, "sample.wav");
    await writeFile(audio, "RIFF");
    const pending = manager.transcribe(audio, "audio/wav");
    // The process exits before its final stdout chunk is flushed; only `close`
    // guarantees the stream has ended.
    child.emit("exit", 0, null);
    await new Promise((resolve) => setTimeout(resolve, 10));
    child.stdout.write(`${JSON.stringify({ text: "late result" })}\n`);
    child.emit("close", 0, null);
    await expect(pending).resolves.toBe("late result");
  });

  it("resolves dispose only after an in-flight download is aborted and cleaned up", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    let aborted: (() => void) | undefined;
    const fetcher = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) =>
        await new Promise<Response>((_resolve, reject) => {
          const abort = () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          };
          if (init?.signal?.aborted) {
            abort();
            return;
          }
          init?.signal?.addEventListener("abort", abort, { once: true });
          aborted = abort;
        }),
    );
    const manager = new LocalVoiceModelManager(env, {
      fetcher: fetcher as unknown as typeof fetch,
      extractor: fakeExtractor,
      platform: "darwin",
      arch: "arm64",
      assetPlan: {
        runtimeUrl: "https://example.invalid/runtime.tar.bz2",
        runtimeBytes: 11,
        runtimeSha256: sha256Bytes(11),
        modelUrl: "https://example.invalid/model.tar.bz2",
        modelBytes: 13,
        modelSha256: sha256Bytes(13),
      },
    });
    await manager.download();
    expect(manager.getStatus().state).toBe("downloading");
    for (let i = 0; i < 100 && aborted === undefined; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(aborted).toBeDefined();
    await manager.dispose();
    expect(manager.getStatus().state).not.toBe("downloading");
  });

  it("rejects an archive whose SHA-256 digest does not match the pinned digest", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    const { deps } = dependencies(env);
    const manager = new LocalVoiceModelManager(env, {
      ...deps,
      assetPlan: {
        runtimeUrl: "https://example.invalid/runtime.tar.bz2",
        runtimeBytes: 11,
        runtimeSha256: "0".repeat(64),
        modelUrl: "https://example.invalid/model.tar.bz2",
        modelBytes: 13,
        modelSha256: sha256Bytes(13),
      },
    });
    await manager.download();
    await waitForState(manager, "error");
    expect(manager.getStatus()).toMatchObject({ state: "error", errorCode: "verification-failed" });
    expect(existsSync(join(voiceModelRoot(env), "runtime.tar.bz2.part"))).toBe(false);
    expect(existsSync(join(voiceModelRoot(env), "runtime"))).toBe(false);
  });

  it("returns to a retryable error state when removing files fails", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    const { deps } = dependencies(env);
    const manager = new LocalVoiceModelManager(env, deps);
    await manager.download();
    await waitForState(manager, "ready");
    const root = voiceModelRoot(env);
    await chmod(root, 0o500);
    try {
      const status = await manager.remove();
      expect(status).toMatchObject({ state: "error", errorCode: "remove-failed", ready: false });
      expect(status.state).not.toBe("removing");
    } finally {
      await chmod(root, 0o700);
    }
    await manager.remove();
    expect(manager.getStatus().state).toBe("not-downloaded");
  });

  it("decodes multibyte UTF-8 output split across chunks without corruption", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    const { deps } = dependencies(env);
    const child = fakeChild({ stayAlive: true });
    const manager = new LocalVoiceModelManager(env, {
      ...deps,
      spawner: vi.fn(() => child as unknown as ChildProcess) as never,
    });
    await manager.download();
    await waitForState(manager, "ready");
    const audio = join(dir, "sample.wav");
    await writeFile(audio, "RIFF");
    const pending = manager.transcribe(audio, "audio/wav");
    const bytes = Buffer.from(`${JSON.stringify({ text: "你好" })}\n`, "utf8");
    const splitAt = bytes.indexOf(0xe4) + 2;
    child.stdout.write(bytes.subarray(0, splitAt));
    await new Promise((resolve) => setTimeout(resolve, 10));
    child.stdout.write(bytes.subarray(splitAt));
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    await expect(pending).resolves.toBe("你好");
  });

  it("preserves an existing installation when a fresh download is cancelled mid-extract", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    const existingRuntime = join(voiceModelRoot(env), "runtime");
    await mkdir(existingRuntime, { recursive: true });
    await writeFile(join(existingRuntime, "existing.bin"), "keep");
    const { deps } = dependencies(env);
    let extractStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      extractStarted = resolve;
    });
    const extractor = vi.fn(async (archive: string, destination: string, signal?: AbortSignal) => {
      extractStarted?.();
      await new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      await fakeExtractor(archive, destination);
    });
    const manager = new LocalVoiceModelManager(env, { ...deps, extractor });
    await manager.download();
    await started;
    await manager.cancel();
    expect(await readFile(join(existingRuntime, "existing.bin"), "utf8")).toBe("keep");
  });

  it("aborts extraction and does not commit files when cancelled mid-extract", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    const { deps } = dependencies(env);
    let extractStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      extractStarted = resolve;
    });
    const extractor = vi.fn(async (archive: string, destination: string, signal?: AbortSignal) => {
      extractStarted?.();
      await new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      await fakeExtractor(archive, destination);
    });
    const manager = new LocalVoiceModelManager(env, { ...deps, extractor });
    await manager.download();
    await started;
    const cancelled = await manager.cancel();
    expect(cancelled.state).toBe("cancelled");
    expect(extractor).toHaveBeenCalled();
    expect(existsSync(join(voiceModelRoot(env), "runtime"))).toBe(false);
    expect(existsSync(join(voiceModelRoot(env), "model"))).toBe(false);
    expect(existsSync(join(voiceModelRoot(env), "runtime.tmp"))).toBe(false);
  });
});

describe("local voice config and transcription integration", () => {
  it("persists the composer hide toggle and keeps local mode selectable", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    expect((await getVoiceConfig(env)).hideInputButton ?? false).toBe(false);
    const hidden = await setVoiceInputButtonHidden(true, env);
    expect(hidden.hideInputButton).toBe(true);
    expect(await voiceStatus(env, { includeAudioFormat: true })).toMatchObject({
      hideInputButton: true,
    });
    const local = await setVoiceConfig({ mode: "local" }, env);
    expect(local.mode).toBe("local");
    expect(local.hideInputButton).toBe(true);
    expect(local.audioFormat).toBe("wav");
    expect(local.available).toBe(false);
    expect(await voiceStatus(env, { includeAudioFormat: true })).toEqual({
      available: false,
      audioFormat: "wav",
      hideInputButton: true,
    });
    const shown = await setVoiceInputButtonHidden(false, env);
    expect(shown.hideInputButton ?? false).toBe(false);
    expect(await voiceStatus(env, { includeAudioFormat: true })).toEqual({
      available: false,
      audioFormat: "wav",
    });
  });

  it("transcribes local wav audio through the lazy binary and reports not-ready errors", async () => {
    if (process.platform === "win32") return;
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    const audio = join(dir, "speech.wav");
    await writeFile(audio, "RIFF");
    await setVoiceConfig({ mode: "local" }, env);
    expect(await transcribeVoice({ path: audio, mimeType: "audio/wav" }, env)).toEqual({
      ok: false,
      error: { code: "local-model-not-ready" },
    });

    const root = voiceModelRoot(env);
    await mkdir(join(root, "runtime", "bin"), { recursive: true });
    await mkdir(join(root, "model"), { recursive: true });
    const binary = join(root, "runtime", "bin", "sherpa-onnx-offline");
    await writeFile(binary, `#!/bin/sh\nprintf '%s\\n' '{"text":"local transcript ok"}'\n`);
    await chmod(binary, 0o755);
    await writeFile(join(root, "model", "model.int8.onnx"), "model");
    await writeFile(join(root, "model", "tokens.txt"), "tokens");
    await resetVoiceLocalModelManagersForTest();
    expect(await voiceStatus(env, { includeAudioFormat: true })).toMatchObject({
      available: true,
      audioFormat: "wav",
    });
    expect(await transcribeVoice({ path: audio, mimeType: "audio/wav" }, env)).toEqual({
      ok: true,
      text: "local transcript ok",
    });
  });
});
