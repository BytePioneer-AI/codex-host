/** On-demand local speech transcription model runtime (SenseVoice via sherpa-onnx). */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { chmod, mkdir, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  VOICE_LOCAL_MODEL_ID,
  type VoiceLocalModelState,
  type VoiceLocalModelStatus,
} from "@codexhost/shared-contracts";
import {
  DEFAULT_LOCAL_VOICE_IDLE_TIMEOUT_MS,
  DEFAULT_LOCAL_VOICE_STARTUP_TIMEOUT_MS,
  DEFAULT_LOCAL_VOICE_TRANSCRIBE_TIMEOUT_MS,
  LocalVoiceDaemon,
  buildLocalVoiceRuntimeEnv,
  extractTranscribedText,
  findFreeLoopbackPort,
  localVoiceThreadCount,
  runtimeDaemonBinaryName,
  waitForChildrenExit,
} from "./voice-local-daemon.js";

const SHERPA_TAG = "v2.0.4";
const MODEL_URL =
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2";
const MODEL_ARCHIVE_BYTES = 163_002_883;
const MODEL_ARCHIVE_SHA256 = "7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b5952358d83dfd347e";
export const VOICE_LOCAL_MODEL_NAME = "SenseVoice Small (中英混合 · int8)";
export const VOICE_LOCAL_MODEL_APPROX_BYTES = 158 * 1024 * 1024;
const TRANSCRIBE_TIMEOUT_MS = 120_000;
/** Max wait for a finished transcription process's stdio to close before completing. */
const TRANSCRIBE_CLOSE_GRACE_MS = 5_000;
/** Max wait for an in-flight download cleanup during dispose. */
const DOWNLOAD_SHUTDOWN_GRACE_MS = 10_000;
const MODEL_FILE = "model.int8.onnx";
const TOKENS_FILE = "tokens.txt";

interface RuntimeAsset {
  readonly file: string;
  readonly bytes: number;
  readonly sha256: string;
}

const trackedChildren = new Set<ChildProcess>();
process.once("exit", () => {
  for (const child of trackedChildren) child.kill("SIGTERM");
});

const RUNTIME_ASSETS: Readonly<Record<string, RuntimeAsset>> = {
  "darwin-arm64": {
    file: "sherpa-onnx-v2.0.4-osx-arm64-shared.tar.bz2",
    bytes: 32_212_661,
    sha256: "c90764fa60b1a9df34e67e2770a41d1f55e7e412c0f8a38cf43415b5ab8e028e",
  },
  "darwin-x64": {
    file: "sherpa-onnx-v2.0.4-osx-x64-shared.tar.bz2",
    bytes: 36_139_889,
    sha256: "c4b5c47486516affccd26200e14dd0c4553fee1e8239bce901dac4e9948d7bf5",
  },
  "linux-x64": {
    file: "sherpa-onnx-v2.0.4-linux-x64-shared.tar.bz2",
    bytes: 45_551_496,
    sha256: "941e4d2617bd6cc7a57c0b5db13d1066cecaf1972c500e885bbfd754d441f4d0",
  },
  "linux-arm64": {
    file: "sherpa-onnx-v2.0.4-linux-aarch64-shared-cpu.tar.bz2",
    bytes: 43_867_763,
    sha256: "e17a7c8a8871863f7d6ea5521d3661ac9700dbf5ee131772834fbe17a1eced4e",
  },
  "win32-x64": {
    file: "sherpa-onnx-v2.0.4-win-x64-shared-MD-Release-no-tts.tar.bz2",
    bytes: 27_600_878,
    sha256: "1499cb2ef70798fec2cd9061ef7d632b4cd437bb6505d253d19f8fa4156bba24",
  },
};

export class VoiceLocalModelError extends Error {
  readonly code: "local-model-not-ready" | "local-model-failed" | "audio-format";

  constructor(code: VoiceLocalModelError["code"], message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "VoiceLocalModelError";
    this.code = code;
  }
}

export function voiceModelRoot(environment: NodeJS.ProcessEnv): string {
  const dataDirectory = environment.CODEXHOST_DATA_DIR
    ? path.resolve(environment.CODEXHOST_DATA_DIR)
    : path.join(os.homedir(), ".codexhost");
  return path.join(dataDirectory, "models", "voice");
}

function platformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = String(process.arch),
): string | undefined {
  const normalizedArch = arch === "aarch64" ? "arm64" : arch;
  const key = `${platform}-${normalizedArch}`;
  return RUNTIME_ASSETS[key] ? key : undefined;
}

function runtimeAssetUrl(asset: RuntimeAsset): string {
  return `https://github.com/k2-fsa/sherpa-onnx/releases/download/${SHERPA_TAG}/${asset.file}`;
}

function runtimeBinaryName(platform = process.platform): string {
  return platform === "win32" ? "sherpa-onnx-offline.exe" : "sherpa-onnx-offline";
}

export interface VoiceLocalModelAssetPlan {
  readonly runtimeUrl: string;
  readonly runtimeBytes: number;
  readonly runtimeSha256?: string;
  readonly modelUrl: string;
  readonly modelBytes: number;
  readonly modelSha256?: string;
}

export interface LocalVoiceModelDependencies {
  readonly fetcher?: typeof fetch;
  readonly spawner?: typeof spawn;
  readonly extractor?: (
    archive: string,
    destination: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly assetPlan?: VoiceLocalModelAssetPlan;
  readonly idleTimeoutMs?: number;
  readonly daemonStartupTimeoutMs?: number;
  readonly daemonTranscribeTimeoutMs?: number;
  readonly portAllocator?: () => Promise<number>;
  readonly numThreads?: number;
}

async function defaultExtract(
  archive: string,
  destination: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw abortError();
  await new Promise<void>((resolve, reject) => {
    const child = spawn("tar", ["-xjf", archive, "-C", destination, "--strip-components=1"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    trackedChildren.add(child);
    const onAbort = (): void => {
      child.kill("SIGTERM");
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const detach = (): void => {
      trackedChildren.delete(child);
      signal?.removeEventListener("abort", onAbort);
    };
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(0, 2000);
    });
    child.once("error", (error) => {
      detach();
      reject(error);
    });
    child.once("exit", (code, exitSignal) => {
      detach();
      if (signal?.aborted) {
        reject(abortError());
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(`tar exited with ${String(code ?? exitSignal)}: ${stderr.trim()}`));
      }
    });
  });
}

function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || /aborted/i.test(error.message));
}

async function fileSize(filePath: string): Promise<number> {
  try {
    return (await stat(filePath)).size;
  } catch {
    return 0;
  }
}

export class LocalVoiceModelManager {
  readonly root: string;
  readonly runtimeDir: string;
  readonly modelDir: string;
  private readonly fetcher: typeof fetch;
  private readonly spawner: typeof spawn;
  private readonly extractor: (
    archive: string,
    destination: string,
    signal?: AbortSignal,
  ) => Promise<void>;
  private readonly platformKey: string | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly runtimeUrl: string | undefined;
  private readonly runtimeBytes: number;
  private readonly runtimeSha256: string;
  private readonly modelUrl: string;
  private readonly modelBytes: number;
  private readonly modelSha256: string;
  private readonly numThreads: number;
  private readonly daemon: LocalVoiceDaemon;
  private state: VoiceLocalModelState;
  private downloadedBytes = 0;
  private errorCode: string | undefined;
  private controller: AbortController | undefined;
  private downloadPromise: Promise<void> | undefined;
  private readonly activeChildren = new Set<ChildProcess>();
  private disposed = false;

  constructor(environment: NodeJS.ProcessEnv, dependencies: LocalVoiceModelDependencies = {}) {
    this.root = voiceModelRoot(environment);
    this.runtimeDir = path.join(this.root, "runtime");
    this.modelDir = path.join(this.root, "model");
    this.fetcher = dependencies.fetcher ?? fetch;
    this.spawner = dependencies.spawner ?? spawn;
    this.extractor = dependencies.extractor ?? defaultExtract;
    this.platform = dependencies.platform ?? process.platform;
    this.platformKey = platformKey(this.platform, dependencies.arch ?? process.arch);
    const asset = this.platformKey ? RUNTIME_ASSETS[this.platformKey] : undefined;
    this.runtimeUrl =
      dependencies.assetPlan?.runtimeUrl ?? (asset ? runtimeAssetUrl(asset) : undefined);
    this.runtimeBytes = dependencies.assetPlan?.runtimeBytes ?? asset?.bytes ?? 0;
    this.runtimeSha256 = dependencies.assetPlan?.runtimeSha256 ?? asset?.sha256 ?? "";
    this.modelUrl = dependencies.assetPlan?.modelUrl ?? MODEL_URL;
    this.modelBytes = dependencies.assetPlan?.modelBytes ?? MODEL_ARCHIVE_BYTES;
    this.modelSha256 = dependencies.assetPlan?.modelSha256 ?? MODEL_ARCHIVE_SHA256;
    this.numThreads = dependencies.numThreads ?? localVoiceThreadCount();
    this.daemon = new LocalVoiceDaemon({
      runtimeDir: this.runtimeDir,
      modelPath: path.join(this.modelDir, MODEL_FILE),
      tokensPath: path.join(this.modelDir, TOKENS_FILE),
      platform: this.platform,
      spawner: this.spawner,
      trackedChildren,
      numThreads: this.numThreads,
      idleTimeoutMs: dependencies.idleTimeoutMs ?? DEFAULT_LOCAL_VOICE_IDLE_TIMEOUT_MS,
      startupTimeoutMs:
        dependencies.daemonStartupTimeoutMs ?? DEFAULT_LOCAL_VOICE_STARTUP_TIMEOUT_MS,
      transcribeTimeoutMs:
        dependencies.daemonTranscribeTimeoutMs ?? DEFAULT_LOCAL_VOICE_TRANSCRIBE_TIMEOUT_MS,
      portAllocator: dependencies.portAllocator ?? findFreeLoopbackPort,
    });
    this.state = this.filesReady() ? "ready" : "not-downloaded";
    if (this.state === "ready") this.downloadedBytes = this.totalArchiveBytes();
  }

  private totalArchiveBytes(): number {
    return this.runtimeBytes + this.modelBytes;
  }

  private runtimeBinaryPath(): string {
    return path.join(this.runtimeDir, "bin", runtimeBinaryName(this.platform));
  }

  private filesReady(): boolean {
    return (
      this.platformKey !== undefined &&
      existsSync(this.runtimeBinaryPath()) &&
      existsSync(path.join(this.modelDir, MODEL_FILE)) &&
      existsSync(path.join(this.modelDir, TOKENS_FILE))
    );
  }

  getStatus(): VoiceLocalModelStatus {
    return {
      modelId: VOICE_LOCAL_MODEL_ID,
      name: VOICE_LOCAL_MODEL_NAME,
      approxSizeBytes: VOICE_LOCAL_MODEL_APPROX_BYTES,
      downloadedBytes: this.downloadedBytes,
      totalBytes: this.totalArchiveBytes(),
      state: this.state,
      ready: this.state === "ready" && this.filesReady(),
      ...(this.errorCode !== undefined ? { errorCode: this.errorCode } : {}),
    };
  }

  get isReady(): boolean {
    return this.state === "ready" && this.filesReady();
  }

  async download(): Promise<VoiceLocalModelStatus> {
    if (this.disposed) throw new VoiceLocalModelError("local-model-failed", "Runtime is disposed");
    if (!this.platformKey) {
      this.state = "error";
      this.errorCode = "unsupported-platform";
      return this.getStatus();
    }
    if (this.state === "downloading" || this.state === "cancelling" || this.state === "removing") {
      return this.getStatus();
    }
    if (this.isReady) return this.getStatus();
    this.state = "downloading";
    this.downloadedBytes = 0;
    this.errorCode = undefined;
    const controller = new AbortController();
    this.controller = controller;
    const run = this.runDownload(controller.signal).catch((error: unknown) => {
      if (this.state === "removing") return;
      if (controller.signal.aborted || isAbortError(error)) {
        this.state = "cancelled";
        this.downloadedBytes = 0;
        this.errorCode = undefined;
        return;
      }
      this.state = "error";
      this.downloadedBytes = 0;
      this.errorCode = error instanceof VoiceLocalModelError ? error.message : "download-failed";
    });
    this.downloadPromise = run;
    void run.finally(() => {
      if (this.downloadPromise === run) this.downloadPromise = undefined;
      if (this.controller === controller) this.controller = undefined;
    });
    return this.getStatus();
  }

  private async downloadArchive(
    url: string,
    expectedBytes: number,
    expectedSha256: string,
    destination: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) throw abortError();
    const response = await this.fetcher(url, { signal, redirect: "follow" });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new VoiceLocalModelError("local-model-failed", "download-failed");
    }
    if (!response.body) throw new VoiceLocalModelError("local-model-failed", "download-failed");
    let received = 0;
    const hash = createHash("sha256");
    const out = createWriteStream(destination, { flags: "w", mode: 0o600 });
    const counter = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        received += chunk.length;
        this.downloadedBytes += chunk.length;
        if (received > expectedBytes) {
          callback(new VoiceLocalModelError("local-model-failed", "verification-failed"));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(response.body as AsyncIterable<Uint8Array>, counter, out, { signal });
    } finally {
      if (!out.writableFinished) out.destroy();
    }
    if (signal.aborted) throw abortError();
    if (received !== expectedBytes || (await fileSize(destination)) !== expectedBytes) {
      throw new VoiceLocalModelError("local-model-failed", "verification-failed");
    }
    if (expectedSha256.length > 0 && hash.digest("hex") !== expectedSha256) {
      throw new VoiceLocalModelError("local-model-failed", "verification-failed");
    }
  }

  private async runDownload(signal: AbortSignal): Promise<void> {
    if (this.runtimeUrl === undefined) {
      throw new VoiceLocalModelError("local-model-failed", "unsupported-platform");
    }
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const runtimeArchive = path.join(this.root, "runtime.tar.bz2.part");
    const modelArchive = path.join(this.root, "model.tar.bz2.part");
    const runtimeTemp = path.join(this.root, "runtime.tmp");
    const modelTemp = path.join(this.root, "model.tmp");
    let movedRuntime = false;
    let movedModel = false;
    const cleanupCommitted = async (): Promise<void> => {
      await Promise.all([
        ...(movedRuntime ? [rm(this.runtimeDir, { recursive: true, force: true })] : []),
        ...(movedModel ? [rm(this.modelDir, { recursive: true, force: true })] : []),
      ]).catch(() => undefined);
    };
    try {
      await Promise.all([
        rm(runtimeArchive, { force: true }),
        rm(modelArchive, { force: true }),
        rm(runtimeTemp, { recursive: true, force: true }),
        rm(modelTemp, { recursive: true, force: true }),
      ]);
      await this.downloadArchive(
        this.runtimeUrl,
        this.runtimeBytes,
        this.runtimeSha256,
        runtimeArchive,
        signal,
      );
      await this.downloadArchive(
        this.modelUrl,
        this.modelBytes,
        this.modelSha256,
        modelArchive,
        signal,
      );
      if (signal.aborted) throw abortError();
      await mkdir(runtimeTemp, { recursive: true, mode: 0o700 });
      await mkdir(modelTemp, { recursive: true, mode: 0o700 });
      await this.extractor(runtimeArchive, runtimeTemp, signal);
      await this.extractor(modelArchive, modelTemp, signal);
      if (signal.aborted) throw abortError();
      const extractedBinary = path.join(runtimeTemp, "bin", runtimeBinaryName(this.platform));
      if (
        !existsSync(extractedBinary) ||
        !existsSync(path.join(modelTemp, MODEL_FILE)) ||
        !existsSync(path.join(modelTemp, TOKENS_FILE))
      ) {
        throw new VoiceLocalModelError("local-model-failed", "verification-failed");
      }
      if (this.platform !== "win32") {
        await chmod(extractedBinary, 0o755);
        const extractedDaemon = path.join(
          runtimeTemp,
          "bin",
          runtimeDaemonBinaryName(this.platform),
        );
        if (existsSync(extractedDaemon)) await chmod(extractedDaemon, 0o755);
      }
      if (signal.aborted) throw abortError();
      await rm(this.runtimeDir, { recursive: true, force: true });
      await rm(this.modelDir, { recursive: true, force: true });
      await rename(runtimeTemp, this.runtimeDir);
      movedRuntime = true;
      await rename(modelTemp, this.modelDir);
      movedModel = true;
      await Promise.all([rm(runtimeArchive, { force: true }), rm(modelArchive, { force: true })]);
      if (signal.aborted) {
        await cleanupCommitted();
        throw abortError();
      }
      this.downloadedBytes = this.totalArchiveBytes();
      this.state = "ready";
      this.errorCode = undefined;
    } catch (error) {
      await Promise.all([
        rm(runtimeArchive, { force: true }),
        rm(modelArchive, { force: true }),
        rm(runtimeTemp, { recursive: true, force: true }),
        rm(modelTemp, { recursive: true, force: true }),
        cleanupCommitted(),
      ]).catch(() => undefined);
      throw error;
    }
  }

  async cancel(): Promise<VoiceLocalModelStatus> {
    if (this.state !== "downloading") return this.getStatus();
    this.state = "cancelling";
    this.controller?.abort();
    await this.downloadPromise?.catch(() => undefined);
    if (this.state === "cancelling") this.state = "cancelled";
    return this.getStatus();
  }

  async remove(): Promise<VoiceLocalModelStatus> {
    this.state = "removing";
    this.controller?.abort();
    await this.downloadPromise?.catch(() => undefined);
    await Promise.all([this.daemon.stop(), this.terminateActiveChildren()]);
    try {
      await rm(this.root, { recursive: true, force: true });
    } catch {
      this.state = "error";
      this.errorCode = "remove-failed";
      return this.getStatus();
    }
    this.downloadedBytes = 0;
    this.errorCode = undefined;
    this.state = "not-downloaded";
    return this.getStatus();
  }

  private terminateActiveChildren(): Promise<void> {
    const children = [...this.activeChildren];
    for (const child of children) child.kill("SIGTERM");
    return waitForChildrenExit(children);
  }

  /** Abort any download, stop the warm daemon and active children, and wait for them to exit. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.controller?.abort();
    const waits: Promise<unknown>[] = [this.daemon.dispose(), this.terminateActiveChildren()];
    const download = this.downloadPromise;
    if (download !== undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        download.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, DOWNLOAD_SHUTDOWN_GRACE_MS);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
    await Promise.all(waits);
  }

  /** Best-effort warm-up of the persistent local server when the model is ready. */
  async prewarm(): Promise<void> {
    if (this.disposed || !this.isReady) return;
    await this.daemon.prewarm();
  }

  async transcribe(audioPath: string, mimeType: string): Promise<string> {
    if (!/^audio\/(?:wav|wave|x-wav)(?:\s*;|$)/iu.test(mimeType)) {
      throw new VoiceLocalModelError("audio-format", "Local transcription requires WAV audio");
    }
    if (!this.isReady) {
      throw new VoiceLocalModelError("local-model-not-ready", "Local voice model is not ready");
    }
    if (!this.daemon.isAvailable) {
      return this.transcribeOneShot(audioPath);
    }
    const daemonResult = await this.daemon.transcribe(audioPath);
    if (daemonResult.handled) return daemonResult.text;
    if (daemonResult.aborted || this.disposed || this.state === "removing") {
      throw new VoiceLocalModelError("local-model-failed", "Local runtime stopped");
    }
    return this.transcribeOneShot(audioPath);
  }

  private async transcribeOneShot(audioPath: string): Promise<string> {
    const binary = this.runtimeBinaryPath();
    const model = path.join(this.modelDir, MODEL_FILE);
    const tokens = path.join(this.modelDir, TOKENS_FILE);
    const env = buildLocalVoiceRuntimeEnv(this.runtimeDir, this.platform);
    const args = [
      `--tokens=${tokens}`,
      `--sense-voice-model=${model}`,
      "--sense-voice-language=auto",
      "--sense-voice-use-itn=true",
      `--num-threads=${this.numThreads}`,
      audioPath,
    ];
    const stdout = await new Promise<string>((resolve, reject) => {
      let output = "";
      let timedOut = false;
      let settled = false;
      let exitCode: number | null = null;
      let exitSignal: NodeJS.Signals | null = null;
      let closeGraceTimer: ReturnType<typeof setTimeout> | undefined;
      const child = this.spawner(binary, args, {
        env,
        cwd: this.runtimeDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.activeChildren.add(child);
      trackedChildren.add(child);
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(closeGraceTimer);
        this.activeChildren.delete(child);
        trackedChildren.delete(child);
        if (error !== undefined) reject(error);
        else resolve(output);
      };
      // Only `close` guarantees stdio has been fully read; bound the wait so a
      // descendant holding the pipes open cannot stall the transcription.
      const completeFromExit = (): void => {
        if (timedOut) {
          finish(new VoiceLocalModelError("local-model-failed", "Local transcription timed out"));
          return;
        }
        if (exitCode !== 0) {
          finish(
            new VoiceLocalModelError(
              "local-model-failed",
              `Local runtime exited ${String(exitCode ?? exitSignal)}`,
            ),
          );
          return;
        }
        finish();
      };
      const armCloseGrace = (): void => {
        if (closeGraceTimer !== undefined || settled) return;
        closeGraceTimer = setTimeout(completeFromExit, TRANSCRIBE_CLOSE_GRACE_MS);
        closeGraceTimer.unref?.();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
        armCloseGrace();
      }, TRANSCRIBE_TIMEOUT_MS);
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        output += chunk;
      });
      child.stderr?.on("data", (chunk: string) => {
        output += chunk;
      });
      child.once("error", (error) => {
        finish(
          new VoiceLocalModelError("local-model-failed", "Local runtime failed", { cause: error }),
        );
      });
      child.once("exit", (code, signal) => {
        exitCode = code;
        exitSignal = signal;
        // The process is gone; only the bounded close grace applies from here.
        clearTimeout(timer);
        armCloseGrace();
      });
      child.once("close", completeFromExit);
    });
    const text = extractTranscribedText(stdout);
    if (text === undefined) {
      throw new VoiceLocalModelError("local-model-failed", "Local runtime returned no text");
    }
    return text;
  }
}

const managers = new Map<string, LocalVoiceModelManager>();

export function getVoiceLocalModelManager(
  environment: NodeJS.ProcessEnv,
  dependencies?: LocalVoiceModelDependencies,
): LocalVoiceModelManager {
  const root = voiceModelRoot(environment);
  const key = `${root}|${dependencies ? JSON.stringify(dependencies, (_k, v) => (typeof v === "function" ? "fn" : v)) : ""}`;
  if (dependencies && Object.keys(dependencies).length > 0) {
    return new LocalVoiceModelManager(environment, dependencies);
  }
  let manager = managers.get(key);
  if (!manager) {
    manager = new LocalVoiceModelManager(environment);
    managers.set(key, manager);
  }
  return manager;
}

export async function resetVoiceLocalModelManagersForTest(): Promise<void> {
  await Promise.all([...managers.values()].map((manager) => manager.dispose()));
  managers.clear();
}

export async function disposeVoiceLocalModelManagers(
  environment?: NodeJS.ProcessEnv,
): Promise<void> {
  if (environment) {
    const key = `${voiceModelRoot(environment)}|`;
    const manager = managers.get(key);
    managers.delete(key);
    await manager?.dispose();
    return;
  }
  const all = [...managers.values()];
  managers.clear();
  await Promise.all(all.map((manager) => manager.dispose()));
}
