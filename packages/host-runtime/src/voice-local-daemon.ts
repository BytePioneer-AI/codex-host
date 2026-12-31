/** On-demand persistent SenseVoice daemon (`sherpa-onnx-offline-websocket-server`). */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

export const DEFAULT_LOCAL_VOICE_IDLE_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_LOCAL_VOICE_STARTUP_TIMEOUT_MS = 30_000;
export const DEFAULT_LOCAL_VOICE_TRANSCRIBE_TIMEOUT_MS = 120_000;
export const CHILD_SHUTDOWN_GRACE_MS = 5_000;
const WS_CHUNK_BYTES = 64 * 1024;
const WS_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_PORT_BIND_ATTEMPTS = 3;
const STARTUP_LOG_LIMIT_BYTES = 4096;
const MAX_UTTERANCE_LENGTH_SECONDS = 360;

/** Bounded thread count for SenseVoice inference (at least 1 on single-core hosts). */
export function localVoiceThreadCount(
  parallelism = typeof os.availableParallelism === "function"
    ? os.availableParallelism()
    : os.cpus().length,
): number {
  const safeParallelism =
    Number.isFinite(parallelism) && parallelism > 0 ? Math.floor(parallelism) : 1;
  if (safeParallelism <= 1) return 1;
  return Math.min(4, Math.max(2, safeParallelism - 1));
}

export function runtimeDaemonBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32"
    ? "sherpa-onnx-offline-websocket-server.exe"
    : "sherpa-onnx-offline-websocket-server";
}

export function buildLocalVoiceRuntimeEnv(
  runtimeDir: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const libDir = path.join(runtimeDir, "lib");
  return {
    ...process.env,
    ...(platform === "darwin"
      ? { DYLD_LIBRARY_PATH: libDir, DYLD_FALLBACK_LIBRARY_PATH: libDir }
      : {}),
    ...(platform === "linux" ? { LD_LIBRARY_PATH: libDir } : {}),
    ...(platform === "win32"
      ? {
          PATH: `${path.join(runtimeDir, "bin")};${libDir};${process.env.PATH ?? ""}`,
        }
      : {}),
  };
}

export function extractTranscribedText(output: string): string | undefined {
  const trimmed = output.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { text?: unknown };
      if (typeof parsed.text === "string") return parsed.text.trim();
    } catch {
      // Fall through to line-by-line scan for mixed stdout/stderr output.
    }
  }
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

export function waitForChildrenExit(children: ChildProcess[]): Promise<void> {
  return Promise.all(
    children.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (typeof child.exitCode === "number" || child.signalCode != null) {
            resolve();
            return;
          }
          let settled = false;
          const finish = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(forceKillTimer);
            clearTimeout(giveUpTimer);
            child.removeListener("exit", finish);
            child.removeListener("close", finish);
            resolve();
          };
          child.once("exit", finish);
          child.once("close", finish);
          const forceKillTimer = setTimeout(() => {
            if (!settled) child.kill("SIGKILL");
          }, CHILD_SHUTDOWN_GRACE_MS);
          forceKillTimer.unref?.();
          const giveUpTimer = setTimeout(finish, CHILD_SHUTDOWN_GRACE_MS * 2);
          giveUpTimer.unref?.();
        }),
    ),
  ).then(() => undefined);
}

/**
 * Parse a RIFF/WAVE buffer into mono little-endian float32 PCM normalized to [-1, 1].
 * Returns `undefined` for unsupported/unparseable containers so callers can fall back
 * to the one-shot CLI decoder.
 */
export function parseWavToFloat32Pcm(
  buffer: Buffer,
): { readonly sampleRate: number; readonly pcm: Buffer } | undefined {
  if (buffer.length < 44) return undefined;
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    return undefined;
  }
  let pos = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataLength = 0;
  while (pos + 8 <= buffer.length) {
    const chunkId = buffer.toString("ascii", pos, pos + 4);
    const chunkSize = buffer.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (body + chunkSize > buffer.length && chunkId !== "data") return undefined;
    if (chunkId === "fmt " && chunkSize >= 16) {
      audioFormat = buffer.readUInt16LE(body);
      channels = buffer.readUInt16LE(body + 2);
      sampleRate = buffer.readUInt32LE(body + 4);
      bitsPerSample = buffer.readUInt16LE(body + 14);
      if (audioFormat === 0xfffe && chunkSize >= 40) {
        // WAVE_FORMAT_EXTENSIBLE: check KSDATAFORMAT_SUBTYPE_PCM (1) / IEEE_FLOAT (3).
        const subCode = buffer.readUInt16LE(body + 24);
        const tail = buffer.subarray(body + 26, body + 40);
        const isStandardGuid = tail.equals(
          Buffer.from([
            0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
          ]),
        );
        if (!isStandardGuid || (subCode !== 1 && subCode !== 3)) return undefined;
        audioFormat = subCode;
      }
    } else if (chunkId === "data") {
      dataStart = body;
      dataLength = Math.min(chunkSize, buffer.length - body);
      break;
    }
    pos = body + chunkSize + (chunkSize % 2);
  }
  if (dataStart < 0 || dataLength <= 0 || channels <= 0 || sampleRate <= 0) return undefined;
  const isSupportedPcm =
    audioFormat === 1 &&
    (bitsPerSample === 8 || bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32);
  const isSupportedFloat = audioFormat === 3 && (bitsPerSample === 32 || bitsPerSample === 64);
  if (!isSupportedPcm && !isSupportedFloat) return undefined;

  const bytesPerSample = bitsPerSample / 8;
  const frameSize = channels * bytesPerSample;
  const frames = Math.floor(dataLength / frameSize);
  if (frames <= 0) return undefined;

  const pcm = Buffer.allocUnsafe(frames * 4);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    const frameOffset = dataStart + frame * frameSize;
    for (let channel = 0; channel < channels; channel += 1) {
      const offset = frameOffset + channel * bytesPerSample;
      if (audioFormat === 3 && bitsPerSample === 32) {
        sum += buffer.readFloatLE(offset);
      } else if (audioFormat === 3 && bitsPerSample === 64) {
        sum += buffer.readDoubleLE(offset);
      } else if (bitsPerSample === 16) {
        sum += buffer.readInt16LE(offset) / 32768;
      } else if (bitsPerSample === 32) {
        sum += buffer.readInt32LE(offset) / 2147483648;
      } else if (bitsPerSample === 24) {
        const value = buffer.readIntLE(offset, 3);
        sum += value / 8388608;
      } else {
        sum += (buffer.readUInt8(offset) - 128) / 128;
      }
    }
    pcm.writeFloatLE(sum / channels, frame * 4);
  }
  return { sampleRate, pcm };
}

export function findFreeLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate loopback port")));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) reject(error);
        else resolve(port);
      });
    });
  });
}

function isBindAddressConflict(logs: string): boolean {
  return /address already in use|eaddrinuse|failed to bind|unable to bind/i.test(logs);
}

interface RunningDaemon {
  readonly child: ChildProcess;
  readonly port: number;
  exited: boolean;
}

export interface LocalVoiceDaemonOptions {
  readonly runtimeDir: string;
  readonly modelPath: string;
  readonly tokensPath: string;
  readonly platform: NodeJS.Platform;
  readonly spawner: typeof spawn;
  readonly trackedChildren: Set<ChildProcess>;
  readonly numThreads: number;
  readonly idleTimeoutMs: number;
  readonly startupTimeoutMs: number;
  readonly transcribeTimeoutMs: number;
  readonly portAllocator: () => Promise<number>;
}

export type LocalVoiceDaemonTranscribeResult =
  | { readonly handled: true; readonly text: string }
  | { readonly handled: false; readonly aborted: boolean };

/**
 * Lazily spawns and reuses a single `sherpa-onnx-offline-websocket-server` child process.
 * Serializes transcription requests, releases memory after idle timeout, and falls back
 * gracefully when the server binary is missing or fails.
 */
export class LocalVoiceDaemon {
  private readonly options: LocalVoiceDaemonOptions;
  private running: RunningDaemon | undefined;
  private starting: Promise<RunningDaemon | undefined> | undefined;
  private pendingSpawnChild: ChildProcess | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private activeOps = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;
  private disposed = false;

  constructor(options: LocalVoiceDaemonOptions) {
    this.options = options;
  }

  get binaryPath(): string {
    return path.join(
      this.options.runtimeDir,
      "bin",
      runtimeDaemonBinaryName(this.options.platform),
    );
  }

  get isAvailable(): boolean {
    return existsSync(this.binaryPath);
  }

  get isRunning(): boolean {
    return this.running !== undefined && !this.running.exited;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private armIdleTimerIfIdle(): void {
    this.clearIdleTimer();
    if (this.disposed || this.activeOps > 0 || !this.isRunning) return;
    if (!Number.isFinite(this.options.idleTimeoutMs) || this.options.idleTimeoutMs < 0) return;
    const expectedDaemon = this.running;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.disposed || this.activeOps > 0 || this.running !== expectedDaemon) return;
      void this.stopDaemon(expectedDaemon);
    }, this.options.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private beginOp(): () => void {
    this.activeOps += 1;
    this.clearIdleTimer();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.activeOps = Math.max(0, this.activeOps - 1);
      if (this.activeOps === 0) this.armIdleTimerIfIdle();
    };
  }

  private async stopDaemon(expected?: RunningDaemon): Promise<void> {
    if (expected !== undefined && this.running !== expected) return;
    this.clearIdleTimer();
    const target = expected ?? this.running;
    if (target === undefined) return;
    if (this.running === target) this.running = undefined;
    if (target.exited) return;
    target.child.kill("SIGTERM");
    await waitForChildrenExit([target.child]);
  }

  /** Stop any running or starting daemon child (safe to reuse after `remove()`). */
  async stop(): Promise<void> {
    this.generation += 1;
    this.clearIdleTimer();
    const pending = this.pendingSpawnChild;
    this.pendingSpawnChild = undefined;
    const active = this.running;
    this.running = undefined;
    const children: ChildProcess[] = [];
    if (pending) {
      pending.kill("SIGTERM");
      children.push(pending);
    }
    if (active && !active.exited) {
      active.child.kill("SIGTERM");
      children.push(active.child);
    }
    await waitForChildrenExit(children);
    await this.starting?.catch(() => undefined);
  }

  /** Permanently shut down the daemon on Host dispose. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stop();
  }

  /** Warm the daemon without throwing; no-op when the binary is absent. */
  async prewarm(): Promise<void> {
    if (this.disposed || !this.isAvailable) return;
    const endOp = this.beginOp();
    try {
      await this.ensureStarted();
    } catch {
      // Best-effort prewarm; transcription will retry or fall back to one-shot.
    } finally {
      endOp();
    }
  }

  /**
   * Attempt to transcribe a WAV file through the persistent daemon.
   * Requests are serialized so concurrent calls never stomp each other.
   */
  async transcribe(audioPath: string): Promise<LocalVoiceDaemonTranscribeResult> {
    if (this.disposed) return { handled: false, aborted: true };
    if (!this.isAvailable) return { handled: false, aborted: false };
    const startGeneration = this.generation;
    const run = this.queue
      .catch(() => undefined)
      .then(async (): Promise<LocalVoiceDaemonTranscribeResult> => {
        if (this.disposed || this.generation !== startGeneration) {
          return { handled: false, aborted: true };
        }
        const endOp = this.beginOp();
        try {
          const wav = await readFile(audioPath);
          const parsed = parseWavToFloat32Pcm(wav);
          if (!parsed) return { handled: false, aborted: false };
          if (this.disposed || this.generation !== startGeneration) {
            return { handled: false, aborted: true };
          }
          const daemon = await this.ensureStarted(startGeneration);
          if (!daemon) {
            return {
              handled: false,
              aborted: this.disposed || this.generation !== startGeneration,
            };
          }
          try {
            const text = await this.sendAudio(daemon, parsed.sampleRate, parsed.pcm);
            if (text === undefined) {
              await this.stopDaemon(daemon);
              return {
                handled: false,
                aborted: this.disposed || this.generation !== startGeneration,
              };
            }
            return { handled: true, text };
          } catch {
            const aborted = this.disposed || this.generation !== startGeneration;
            await this.stopDaemon(daemon);
            return { handled: false, aborted };
          }
        } finally {
          endOp();
        }
      });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private ensureStarted(expectedGeneration = this.generation): Promise<RunningDaemon | undefined> {
    if (this.disposed || this.generation !== expectedGeneration || !this.isAvailable) {
      return Promise.resolve(undefined);
    }
    if (this.running && !this.running.exited) {
      return Promise.resolve(this.running);
    }
    if (this.starting) {
      return this.starting.then((daemon) =>
        this.disposed || this.generation !== expectedGeneration || daemon?.exited
          ? undefined
          : daemon,
      );
    }
    const startPromise = this.spawnWithRetry(expectedGeneration).finally(() => {
      if (this.starting === startPromise) this.starting = undefined;
    });
    this.starting = startPromise;
    return startPromise;
  }

  private async spawnWithRetry(expectedGeneration: number): Promise<RunningDaemon | undefined> {
    for (let attempt = 0; attempt < MAX_PORT_BIND_ATTEMPTS; attempt += 1) {
      if (this.disposed || this.generation !== expectedGeneration) return undefined;
      let port: number;
      try {
        port = await this.options.portAllocator();
      } catch {
        return undefined;
      }
      if (this.disposed || this.generation !== expectedGeneration) return undefined;
      const result = await this.spawnOnce(port, expectedGeneration);
      if (result.kind === "ready") return result.daemon;
      if (result.kind === "port-conflict" && attempt + 1 < MAX_PORT_BIND_ATTEMPTS) continue;
      return undefined;
    }
    return undefined;
  }

  private spawnOnce(
    port: number,
    expectedGeneration: number,
  ): Promise<
    | { readonly kind: "ready"; readonly daemon: RunningDaemon }
    | { readonly kind: "port-conflict" | "failed" }
  > {
    const args = [
      `--port=${port}`,
      "--num-io-threads=1",
      "--num-work-threads=1",
      `--num-threads=${this.options.numThreads}`,
      `--max-utterance-length=${MAX_UTTERANCE_LENGTH_SECONDS}`,
      `--log-file=${this.options.platform === "win32" ? "NUL" : "/dev/null"}`,
      `--tokens=${this.options.tokensPath}`,
      `--sense-voice-model=${this.options.modelPath}`,
      "--sense-voice-language=auto",
      "--sense-voice-use-itn=true",
    ];
    const env = buildLocalVoiceRuntimeEnv(this.options.runtimeDir, this.options.platform);
    let child: ChildProcess;
    try {
      child = this.options.spawner(this.binaryPath, args, {
        env,
        cwd: this.options.runtimeDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      return Promise.resolve({ kind: "failed" });
    }
    this.options.trackedChildren.add(child);
    this.pendingSpawnChild = child;
    const daemon: RunningDaemon = { child, port, exited: false };

    return new Promise((resolve) => {
      let settled = false;
      let startupLog = "";
      const finish = (
        outcome:
          | { readonly kind: "ready"; readonly daemon: RunningDaemon }
          | { readonly kind: "port-conflict" | "failed" },
      ): void => {
        if (settled) return;
        settled = true;
        clearTimeout(startupTimer);
        if (this.pendingSpawnChild === child) this.pendingSpawnChild = undefined;
        resolve(outcome);
      };

      const onOutput = (chunk: Buffer | string): void => {
        if (settled) return;
        if (startupLog.length < STARTUP_LOG_LIMIT_BYTES) {
          startupLog += String(chunk).slice(0, STARTUP_LOG_LIMIT_BYTES - startupLog.length);
        }
        if (startupLog.includes("Listening on:")) {
          if (this.disposed || this.generation !== expectedGeneration || daemon.exited) {
            child.kill("SIGTERM");
            finish({ kind: "failed" });
            return;
          }
          this.running = daemon;
          startupLog = "";
          finish({ kind: "ready", daemon });
        }
      };

      // Always drain stdout/stderr so the OS pipe buffer never fills and stalls the server.
      child.stdout?.on("data", onOutput);
      child.stderr?.on("data", onOutput);

      const startupTimer = setTimeout(() => {
        child.kill("SIGTERM");
        finish({ kind: "failed" });
      }, this.options.startupTimeoutMs);
      startupTimer.unref?.();

      child.once("error", () => {
        daemon.exited = true;
        this.options.trackedChildren.delete(child);
        if (this.running === daemon) {
          this.running = undefined;
          this.clearIdleTimer();
        }
        finish({ kind: "failed" });
      });

      child.once("exit", () => {
        daemon.exited = true;
        this.options.trackedChildren.delete(child);
        if (this.running === daemon) {
          this.running = undefined;
          this.clearIdleTimer();
        }
        if (!settled) {
          finish({
            kind:
              !this.disposed &&
              this.generation === expectedGeneration &&
              isBindAddressConflict(startupLog)
                ? "port-conflict"
                : "failed",
          });
        }
      });
    });
  }

  private sendAudio(
    daemon: RunningDaemon,
    sampleRate: number,
    pcm: Buffer,
  ): Promise<string | undefined> {
    if (daemon.exited) return Promise.reject(new Error("Daemon exited"));
    const header = Buffer.allocUnsafe(8);
    header.writeInt32LE(sampleRate, 0);
    header.writeInt32LE(pcm.byteLength, 4);

    return new Promise<string | undefined>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}`, {
        perMessageDeflate: false,
        maxPayload: WS_MAX_RESPONSE_BYTES,
      });
      const finish = (error?: Error, text?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          try {
            ws.terminate();
          } catch {
            // Already closed.
          }
          reject(error);
          return;
        }
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send("Done");
            ws.close();
          } else {
            ws.terminate();
          }
        } catch {
          ws.terminate();
        }
        resolve(text);
      };
      const timer = setTimeout(() => {
        finish(new Error("Local daemon transcription timed out"));
      }, this.options.transcribeTimeoutMs);
      timer.unref?.();

      ws.once("error", (error) => {
        finish(error instanceof Error ? error : new Error("WebSocket error"));
      });
      ws.once("close", () => {
        if (!settled) finish(new Error("WebSocket closed before response"));
      });
      ws.once("open", () => {
        if (settled) return;
        try {
          ws.send(header);
          for (let offset = 0; offset < pcm.byteLength; offset += WS_CHUNK_BYTES) {
            ws.send(pcm.subarray(offset, Math.min(offset + WS_CHUNK_BYTES, pcm.byteLength)));
          }
        } catch (error) {
          finish(error instanceof Error ? error : new Error("WebSocket send failed"));
        }
      });
      ws.once("message", (data) => {
        const raw = Array.isArray(data)
          ? Buffer.concat(data).toString("utf8")
          : Buffer.isBuffer(data)
            ? data.toString("utf8")
            : Buffer.from(data).toString("utf8");
        finish(undefined, extractTranscribedText(raw));
      });
    });
  }
}
