/** On-demand local speech transcription model runtime (SenseVoice via sherpa-onnx). */
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync } from "node:fs";
import { chmod, mkdir, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  VOICE_LOCAL_MODEL_ID,
  type VoiceLocalModelState,
  type VoiceLocalModelStatus,
} from "@codexhost/shared-contracts";

const SHERPA_TAG = "v2.0.4";
const MODEL_URL =
  "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2";
const MODEL_ARCHIVE_BYTES = 163_002_883;
export const VOICE_LOCAL_MODEL_NAME = "SenseVoice Small (中英混合 · int8)";
export const VOICE_LOCAL_MODEL_APPROX_BYTES = 158 * 1024 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const TRANSCRIBE_TIMEOUT_MS = 120_000;
const MODEL_FILE = "model.int8.onnx";
const TOKENS_FILE = "tokens.txt";

interface RuntimeAsset {
  readonly file: string;
  readonly bytes: number;
}

const trackedChildren = new Set<ChildProcess>();
process.once("exit", () => {
  for (const child of trackedChildren) child.kill("SIGTERM");
});

const RUNTIME_ASSETS: Readonly<Record<string, RuntimeAsset>> = {
  "darwin-arm64": {
    file: "sherpa-onnx-v2.0.4-osx-arm64-shared.tar.bz2",
    bytes: 32_212_661,
  },
  "darwin-x64": {
    file: "sherpa-onnx-v2.0.4-osx-x64-shared.tar.bz2",
    bytes: 36_139_889,
  },
  "linux-x64": {
    file: "sherpa-onnx-v2.0.4-linux-x64-shared.tar.bz2",
    bytes: 45_551_496,
  },
  "linux-arm64": {
    file: "sherpa-onnx-v2.0.4-linux-aarch64-shared-cpu.tar.bz2",
    bytes: 43_867_763,
  },
  "win32-x64": {
    file: "sherpa-onnx-v2.0.4-win-x64-shared-MD-Release-no-tts.tar.bz2",
    bytes: 27_600_878,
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

function parseIdleTimeoutMs(environment: NodeJS.ProcessEnv, override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0)
    return Math.floor(override);
  const raw = environment.CODEXHOST_VOICE_LOCAL_IDLE_MS;
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_IDLE_TIMEOUT_MS;
}

export interface VoiceLocalModelAssetPlan {
  readonly runtimeUrl: string;
  readonly runtimeBytes: number;
  readonly modelUrl: string;
  readonly modelBytes: number;
}

export interface LocalVoiceModelDependencies {
  readonly fetcher?: typeof fetch;
  readonly spawner?: typeof spawn;
  readonly extractor?: (archive: string, destination: string) => Promise<void>;
  readonly idleTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly assetPlan?: VoiceLocalModelAssetPlan;
}

async function defaultExtract(archive: string, destination: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("tar", ["-xjf", archive, "-C", destination, "--strip-components=1"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk).slice(0, 2000);
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`tar exited with ${String(code)}: ${stderr.trim()}`));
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

function extractTranscribedText(output: string): string | undefined {
  const lines = output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{") && line.includes('"text"'));
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = JSON.parse(lines[index]!) as { text?: unknown };
      if (typeof parsed.text === "string") return parsed.text.trim();
    } catch {
      // Keep looking for a complete JSON result line.
    }
  }
  return undefined;
}

export class LocalVoiceModelManager {
  readonly root: string;
  readonly runtimeDir: string;
  readonly modelDir: string;
  readonly idleTimeoutMs: number;
  private readonly fetcher: typeof fetch;
  private readonly spawner: typeof spawn;
  private readonly extractor: (archive: string, destination: string) => Promise<void>;
  private readonly platformKey: string | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly runtimeUrl: string | undefined;
  private readonly runtimeBytes: number;
  private readonly modelUrl: string;
  private readonly modelBytes: number;
  private state: VoiceLocalModelState;
  private downloadedBytes = 0;
  private errorCode: string | undefined;
  private controller: AbortController | undefined;
  private downloadPromise: Promise<void> | undefined;
  private readonly activeChildren = new Set<ChildProcess>();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(environment: NodeJS.ProcessEnv, dependencies: LocalVoiceModelDependencies = {}) {
    this.root = voiceModelRoot(environment);
    this.runtimeDir = path.join(this.root, "runtime");
    this.modelDir = path.join(this.root, "model");
    this.fetcher = dependencies.fetcher ?? fetch;
    this.spawner = dependencies.spawner ?? spawn;
    this.extractor = dependencies.extractor ?? defaultExtract;
    this.idleTimeoutMs = parseIdleTimeoutMs(environment, dependencies.idleTimeoutMs);
    this.platform = dependencies.platform ?? process.platform;
    this.platformKey = platformKey(this.platform, dependencies.arch ?? process.arch);
    const asset = this.platformKey ? RUNTIME_ASSETS[this.platformKey] : undefined;
    this.runtimeUrl =
      dependencies.assetPlan?.runtimeUrl ?? (asset ? runtimeAssetUrl(asset) : undefined);
    this.runtimeBytes = dependencies.assetPlan?.runtimeBytes ?? asset?.bytes ?? 0;
    this.modelUrl = dependencies.assetPlan?.modelUrl ?? MODEL_URL;
    this.modelBytes = dependencies.assetPlan?.modelBytes ?? MODEL_ARCHIVE_BYTES;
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
      runtimeActive: this.activeChildren.size > 0,
      idleTimeoutMs: this.idleTimeoutMs,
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
    // Keep an explicit file handle so aborting removes only the current archive.
    const out = createWriteStream(destination, { flags: "w", mode: 0o600 });
    try {
      await pipeline(
        response.body as AsyncIterable<Uint8Array>,
        new Writable({
          write: (chunk: Uint8Array, _encoding, callback) => {
            received += chunk.length;
            this.downloadedBytes += chunk.length;
            if (received > expectedBytes) {
              callback(new VoiceLocalModelError("local-model-failed", "verification-failed"));
              return;
            }
            out.write(Buffer.from(chunk), (error) => callback(error ?? undefined));
          },
          final: (callback) => {
            out.end(() => callback());
          },
        }),
        { signal },
      );
    } finally {
      if (!out.writableFinished) out.destroy();
    }
    if (signal.aborted) throw abortError();
    if (received !== expectedBytes || (await fileSize(destination)) !== expectedBytes) {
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
    try {
      await Promise.all([
        rm(runtimeArchive, { force: true }),
        rm(modelArchive, { force: true }),
        rm(runtimeTemp, { recursive: true, force: true }),
        rm(modelTemp, { recursive: true, force: true }),
      ]);
      await this.downloadArchive(this.runtimeUrl, this.runtimeBytes, runtimeArchive, signal);
      await this.downloadArchive(this.modelUrl, this.modelBytes, modelArchive, signal);
      if (signal.aborted) throw abortError();
      await mkdir(runtimeTemp, { recursive: true, mode: 0o700 });
      await mkdir(modelTemp, { recursive: true, mode: 0o700 });
      await this.extractor(runtimeArchive, runtimeTemp);
      await this.extractor(modelArchive, modelTemp);
      const extractedBinary = path.join(runtimeTemp, "bin", runtimeBinaryName(this.platform));
      if (
        !existsSync(extractedBinary) ||
        !existsSync(path.join(modelTemp, MODEL_FILE)) ||
        !existsSync(path.join(modelTemp, TOKENS_FILE))
      ) {
        throw new VoiceLocalModelError("local-model-failed", "verification-failed");
      }
      if (this.platform !== "win32") await chmod(extractedBinary, 0o755);
      await rm(this.runtimeDir, { recursive: true, force: true });
      await rm(this.modelDir, { recursive: true, force: true });
      await rename(runtimeTemp, this.runtimeDir);
      await rename(modelTemp, this.modelDir);
      await Promise.all([rm(runtimeArchive, { force: true }), rm(modelArchive, { force: true })]);
      if (signal.aborted) throw abortError();
      this.downloadedBytes = this.totalArchiveBytes();
      this.state = "ready";
      this.errorCode = undefined;
    } catch (error) {
      await Promise.all([
        rm(runtimeArchive, { force: true }),
        rm(modelArchive, { force: true }),
        rm(runtimeTemp, { recursive: true, force: true }),
        rm(modelTemp, { recursive: true, force: true }),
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
    this.stopRuntime();
    await rm(this.root, { recursive: true, force: true });
    this.downloadedBytes = 0;
    this.errorCode = undefined;
    this.state = "not-downloaded";
    return this.getStatus();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleStop(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.activeChildren.size > 0) {
        this.scheduleIdleStop();
        return;
      }
      this.stopRuntime();
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  hasScheduledIdleStop(): boolean {
    return this.idleTimer !== undefined;
  }

  /** Lazy runtime: no child exists until a local transcription is requested. */
  stopRuntime(): void {
    this.clearIdleTimer();
    for (const child of this.activeChildren) {
      child.kill("SIGTERM");
    }
    this.activeChildren.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.controller?.abort();
    this.stopRuntime();
  }

  async transcribe(audioPath: string, mimeType: string): Promise<string> {
    if (!/^audio\/(?:wav|wave|x-wav)(?:\s*;|$)/iu.test(mimeType)) {
      throw new VoiceLocalModelError("audio-format", "Local transcription requires WAV audio");
    }
    if (!this.isReady) {
      throw new VoiceLocalModelError("local-model-not-ready", "Local voice model is not ready");
    }
    this.clearIdleTimer();
    this.scheduleIdleStop();
    const binary = this.runtimeBinaryPath();
    const model = path.join(this.modelDir, MODEL_FILE);
    const tokens = path.join(this.modelDir, TOKENS_FILE);
    const libDir = path.join(this.runtimeDir, "lib");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(this.platform === "darwin"
        ? { DYLD_LIBRARY_PATH: libDir, DYLD_FALLBACK_LIBRARY_PATH: libDir }
        : {}),
      ...(this.platform === "linux" ? { LD_LIBRARY_PATH: libDir } : {}),
      ...(this.platform === "win32"
        ? {
            PATH: `${path.join(this.runtimeDir, "bin")};${path.join(this.runtimeDir, "lib")};${process.env.PATH ?? ""}`,
          }
        : {}),
    };
    const args = [
      `--tokens=${tokens}`,
      `--sense-voice-model=${model}`,
      "--sense-voice-language=auto",
      "--sense-voice-use-itn=true",
      audioPath,
    ];
    const stdout = await new Promise<string>((resolve, reject) => {
      let output = "";
      let timedOut = false;
      const child = this.spawner(binary, args, {
        env,
        cwd: this.runtimeDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.activeChildren.add(child);
      trackedChildren.add(child);
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, TRANSCRIBE_TIMEOUT_MS);
      child.stdout?.on("data", (chunk) => {
        output += String(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        output += String(chunk);
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        this.activeChildren.delete(child);
        trackedChildren.delete(child);
        reject(
          new VoiceLocalModelError("local-model-failed", "Local runtime failed", { cause: error }),
        );
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        this.activeChildren.delete(child);
        trackedChildren.delete(child);
        this.scheduleIdleStop();
        if (timedOut) {
          reject(new VoiceLocalModelError("local-model-failed", "Local transcription timed out"));
          return;
        }
        if (code !== 0) {
          reject(
            new VoiceLocalModelError(
              "local-model-failed",
              `Local runtime exited ${String(code ?? signal)}`,
            ),
          );
          return;
        }
        resolve(output);
      });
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

export function resetVoiceLocalModelManagersForTest(): void {
  for (const manager of managers.values()) manager.dispose();
  managers.clear();
}

export function disposeVoiceLocalModelManagers(environment?: NodeJS.ProcessEnv): void {
  if (environment) {
    const manager = managers.get(`${voiceModelRoot(environment)}|`);
    manager?.dispose();
    managers.delete(`${voiceModelRoot(environment)}|`);
    return;
  }
  for (const manager of managers.values()) manager.dispose();
  managers.clear();
}
