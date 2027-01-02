import type { ChildProcess } from "node:child_process";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
  localVoiceThreadCount,
  parseWavToFloat32Pcm,
  runtimeDaemonBinaryName,
} from "../src/voice-local-daemon.js";
import {
  LocalVoiceModelManager,
  resetVoiceLocalModelManagersForTest,
  voiceModelRoot,
} from "../src/voice-local-model.js";
import { prepareVoice, setVoiceConfig } from "../src/voice-transcription.js";

const dirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await resetVoiceLocalModelManagersForTest();
  await Promise.all(cleanups.splice(0).map((fn) => fn().catch(() => undefined)));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = join(tmpdir(), `voice-daemon-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
  dirs.push(dir);
  return dir;
}

function buildWav(
  samples: number[],
  options: { sampleRate?: number; channels?: number; bitsPerSample?: number; format?: 1 | 3 } = {},
): Buffer {
  const sampleRate = options.sampleRate ?? 16000;
  const channels = options.channels ?? 1;
  const bitsPerSample = options.bitsPerSample ?? 16;
  const format = options.format ?? 1;
  const bytesPerSample = bitsPerSample / 8;
  const dataSize = samples.length * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(format, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  buf.writeUInt16LE(channels * bytesPerSample, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  samples.forEach((sample, i) => {
    const offset = 44 + i * bytesPerSample;
    if (format === 3 && bitsPerSample === 32) {
      buf.writeFloatLE(sample, offset);
    } else if (bitsPerSample === 8) {
      buf.writeUInt8(Math.round(sample * 128 + 128), offset);
    } else if (bitsPerSample === 24) {
      buf.writeIntLE(Math.round(sample * 8388607), offset, 3);
    } else {
      buf.writeInt16LE(Math.round(sample * 32767), offset);
    }
  });
  return buf;
}

async function setupModelFiles(
  env: Record<string, string>,
  options: { includeDaemon?: boolean } = {},
): Promise<{ daemonBin: string; offlineBin: string }> {
  const root = voiceModelRoot(env);
  const binDir = join(root, "runtime", "bin");
  await mkdir(binDir, { recursive: true });
  await mkdir(join(root, "model"), { recursive: true });
  const offlineBin = join(
    binDir,
    process.platform === "win32" ? "sherpa-onnx-offline.exe" : "sherpa-onnx-offline",
  );
  const daemonBin = join(binDir, runtimeDaemonBinaryName(process.platform));
  await writeFile(offlineBin, "offline");
  await chmod(offlineBin, 0o755);
  if (options.includeDaemon !== false) {
    await writeFile(daemonBin, "daemon");
    await chmod(daemonBin, 0o755);
  }
  await writeFile(join(root, "model", "model.int8.onnx"), "model");
  await writeFile(join(root, "model", "tokens.txt"), "tokens");
  return { daemonBin, offlineBin };
}

type FakeChild = PassThrough & {
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: ReturnType<typeof vi.fn>;
};

function makeFakeChild(): FakeChild {
  const child = new PassThrough() as FakeChild;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn((signal?: NodeJS.Signals) => {
    child.signalCode = signal ?? "SIGTERM";
    queueMicrotask(() => {
      child.emit("exit", null, child.signalCode);
      child.emit("close", null, child.signalCode);
    });
    return true;
  });
  return child;
}

interface FakeWsServerHandle {
  port: number;
  requests: number;
  maxInFlight: number;
  receivedHeaders: Array<{ sampleRate: number; byteLength: number; actualBytes: number }>;
  receivedDoneCount: number;
}

async function startFakeWsServer(
  handler: (reqIndex: number, totalBytes: number) => Promise<string | undefined>,
): Promise<FakeWsServerHandle> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const address = wss.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const handle: FakeWsServerHandle = {
    port: address.port,
    requests: 0,
    maxInFlight: 0,
    receivedHeaders: [],
    receivedDoneCount: 0,
  };
  let inFlight = 0;
  wss.on("connection", (ws) => {
    let header: { sampleRate: number; byteLength: number } | undefined;
    let receivedBytes = 0;
    let responded = false;
    ws.on("message", (data, isBinary) => {
      const buf = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data);
      if (!isBinary && buf.toString("utf8") === "Done") {
        handle.receivedDoneCount += 1;
        ws.close();
        return;
      }
      if (!header) {
        header = { sampleRate: buf.readInt32LE(0), byteLength: buf.readInt32LE(4) };
        receivedBytes += buf.byteLength - 8;
      } else {
        receivedBytes += buf.byteLength;
      }
      if (!responded && header && receivedBytes >= header.byteLength) {
        responded = true;
        handle.requests += 1;
        const reqIndex = handle.requests;
        handle.receivedHeaders.push({
          sampleRate: header.sampleRate,
          byteLength: header.byteLength,
          actualBytes: receivedBytes,
        });
        inFlight += 1;
        handle.maxInFlight = Math.max(handle.maxInFlight, inFlight);
        void handler(reqIndex, receivedBytes)
          .then((text) => {
            if (text !== undefined && ws.readyState === ws.OPEN) {
              ws.send(JSON.stringify({ text }));
            } else {
              ws.terminate();
            }
          })
          .finally(() => {
            inFlight -= 1;
          });
      }
    });
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close(() => resolve());
      }),
  );
  return handle;
}

describe("local voice daemon helpers", () => {
  it("computes bounded thread counts with minimum 1 on single-core hosts", () => {
    expect(localVoiceThreadCount(0)).toBe(1);
    expect(localVoiceThreadCount(1)).toBe(1);
    expect(localVoiceThreadCount(2)).toBe(2);
    expect(localVoiceThreadCount(4)).toBe(3);
    expect(localVoiceThreadCount(8)).toBe(4);
    expect(localVoiceThreadCount(32)).toBe(4);
    expect(localVoiceThreadCount(Number.NaN)).toBe(1);
  });

  it("parses supported WAV formats to mono float32 PCM and rejects invalid buffers", () => {
    const mono = parseWavToFloat32Pcm(buildWav([0, 0.5, -0.5], { sampleRate: 16000 }));
    expect(mono?.sampleRate).toBe(16000);
    expect(mono?.pcm.byteLength).toBe(12);
    expect(mono?.pcm.readFloatLE(4)).toBeCloseTo(0.5, 3);
    expect(mono?.pcm.readFloatLE(8)).toBeCloseTo(-0.5, 3);

    const stereo = parseWavToFloat32Pcm(buildWav([1, -1, 0.5, 0.5], { channels: 2 }));
    expect(stereo?.pcm.byteLength).toBe(8);
    expect(stereo?.pcm.readFloatLE(0)).toBeCloseTo(0, 3);
    expect(stereo?.pcm.readFloatLE(4)).toBeCloseTo(0.5, 3);

    const f32 = parseWavToFloat32Pcm(
      buildWav([0.25, -0.75], { sampleRate: 24000, bitsPerSample: 32, format: 3 }),
    );
    expect(f32?.sampleRate).toBe(24000);
    expect(f32?.pcm.readFloatLE(0)).toBeCloseTo(0.25, 5);
    expect(f32?.pcm.readFloatLE(4)).toBeCloseTo(-0.75, 5);

    const i24 = parseWavToFloat32Pcm(buildWav([0.5, -0.5], { bitsPerSample: 24 }));
    expect(i24?.pcm.readFloatLE(0)).toBeCloseTo(0.5, 4);
    expect(i24?.pcm.readFloatLE(4)).toBeCloseTo(-0.5, 4);

    expect(parseWavToFloat32Pcm(Buffer.from("not a wav file"))).toBeUndefined();
    expect(parseWavToFloat32Pcm(buildWav([]))).toBeUndefined();
  });
});

describe("LocalVoiceModelManager warm daemon lifecycle", () => {
  it("reuses one daemon across sequential and concurrent requests and sends protocol frames", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    await setupModelFiles(env);
    const wavPath = join(dir, "sample.wav");
    await writeFile(wavPath, buildWav([0, 0.25, -0.25, 0.5], { sampleRate: 16000 }));

    const server = await startFakeWsServer(async (reqIndex) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return `reply-${reqIndex}`;
    });
    const spawned: Array<{ bin: string; args: readonly string[]; child: FakeChild }> = [];
    const spawner = vi.fn((bin: string, args: readonly string[]) => {
      const child = makeFakeChild();
      spawned.push({ bin, args, child });
      queueMicrotask(() => {
        child.stderr.write(`Listening on: ${server.port}\n`);
      });
      return child as unknown as ChildProcess;
    });

    const manager = new LocalVoiceModelManager(env, {
      spawner: spawner as never,
      portAllocator: async () => server.port,
      numThreads: 3,
      idleTimeoutMs: 60_000,
    });

    const [a, b] = await Promise.all([
      manager.transcribe(wavPath, "audio/wav"),
      manager.transcribe(wavPath, "audio/wav"),
    ]);
    const c = await manager.transcribe(wavPath, "audio/wav");

    expect([a, b, c]).toEqual(["reply-1", "reply-2", "reply-3"]);
    expect(spawner).toHaveBeenCalledTimes(1);
    expect(server.maxInFlight).toBe(1);
    await vi.waitFor(() => {
      expect(server.receivedDoneCount).toBe(3);
    });
    expect(server.receivedHeaders[0]).toEqual({
      sampleRate: 16000,
      byteLength: 16,
      actualBytes: 16,
    });
    expect(spawned[0]?.args).toEqual(
      expect.arrayContaining([
        `--port=${server.port}`,
        "--num-io-threads=1",
        "--num-work-threads=1",
        "--num-threads=3",
        "--sense-voice-language=auto",
        "--sense-voice-use-itn=true",
      ]),
    );
    await manager.dispose();
    expect(spawned[0]?.child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("coalesces concurrent prewarm calls and starts warming before transcribe", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    await setupModelFiles(env);
    const wavPath = join(dir, "sample.wav");
    await writeFile(wavPath, buildWav([0, 0.25], { sampleRate: 16000 }));

    const server = await startFakeWsServer(async () => "warmed");
    const spawner = vi.fn(() => {
      const child = makeFakeChild();
      setTimeout(() => child.stderr.write(`Listening on: ${server.port}\n`), 30);
      return child as unknown as ChildProcess;
    });

    const manager = new LocalVoiceModelManager(env, {
      spawner: spawner as never,
      portAllocator: async () => server.port,
      idleTimeoutMs: 60_000,
    });

    const [_, __, text] = await Promise.all([
      manager.prewarm(),
      manager.prewarm(),
      manager.transcribe(wavPath, "audio/wav"),
    ]);
    expect(text).toBe("warmed");
    expect(spawner).toHaveBeenCalledTimes(1);
    await manager.dispose();
  });

  it("auto-stops the daemon after idle timeout and seamlessly respawns on the next request", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    await setupModelFiles(env);
    const wavPath = join(dir, "sample.wav");
    await writeFile(wavPath, buildWav([0, 0.25]));

    const server = await startFakeWsServer(async (idx) => `run-${idx}`);
    const children: FakeChild[] = [];
    const spawner = vi.fn(() => {
      const child = makeFakeChild();
      children.push(child);
      queueMicrotask(() => child.stderr.write(`Listening on: ${server.port}\n`));
      return child as unknown as ChildProcess;
    });

    const manager = new LocalVoiceModelManager(env, {
      spawner: spawner as never,
      portAllocator: async () => server.port,
      idleTimeoutMs: 60,
    });

    await expect(manager.transcribe(wavPath, "audio/wav")).resolves.toBe("run-1");
    expect(children).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(children[0]?.kill).toHaveBeenCalledWith("SIGTERM");

    await expect(manager.transcribe(wavPath, "audio/wav")).resolves.toBe("run-2");
    expect(children).toHaveLength(2);
    await manager.dispose();
  });

  it("recovers from an idle crash and falls back to one-shot with --num-threads on mid-request failure", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    await setupModelFiles(env);
    const wavPath = join(dir, "sample.wav");
    await writeFile(wavPath, buildWav([0, 0.25]));

    let failWs = false;
    const server = await startFakeWsServer(async () => (failWs ? undefined : "daemon-ok"));
    const daemonChildren: FakeChild[] = [];
    const oneShotArgs: Array<readonly string[]> = [];
    const spawner = vi.fn((bin: string, args: readonly string[]) => {
      const child = makeFakeChild();
      if (bin.includes("websocket-server")) {
        daemonChildren.push(child);
        queueMicrotask(() => child.stderr.write(`Listening on: ${server.port}\n`));
      } else {
        oneShotArgs.push(args);
        queueMicrotask(() => {
          child.stdout.write(`${JSON.stringify({ text: "fallback-ok" })}\n`);
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
        });
      }
      return child as unknown as ChildProcess;
    });

    const manager = new LocalVoiceModelManager(env, {
      spawner: spawner as never,
      portAllocator: async () => server.port,
      numThreads: 4,
      idleTimeoutMs: 60_000,
    });

    await expect(manager.transcribe(wavPath, "audio/wav")).resolves.toBe("daemon-ok");
    // Simulate unexpected daemon crash while idle.
    daemonChildren[0]!.exitCode = 137;
    daemonChildren[0]!.emit("exit", 137, null);
    daemonChildren[0]!.emit("close", 137, null);

    await expect(manager.transcribe(wavPath, "audio/wav")).resolves.toBe("daemon-ok");
    expect(daemonChildren).toHaveLength(2);

    // Simulate mid-request failure: falls back cleanly to one-shot CLI with --num-threads.
    failWs = true;
    await expect(manager.transcribe(wavPath, "audio/wav")).resolves.toBe("fallback-ok");
    expect(oneShotArgs).toHaveLength(1);
    expect(oneShotArgs[0]).toContain("--num-threads=4");
    await manager.dispose();
  });

  it("retries when the allocated port hits a bind conflict and stops daemon on remove()", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    await setupModelFiles(env);
    const wavPath = join(dir, "sample.wav");
    await writeFile(wavPath, buildWav([0, 0.25]));

    const server = await startFakeWsServer(async () => "after-retry");
    let attempt = 0;
    const ports = [59991, server.port];
    const children: FakeChild[] = [];
    const spawner = vi.fn(() => {
      attempt += 1;
      const child = makeFakeChild();
      children.push(child);
      if (attempt === 1) {
        queueMicrotask(() => {
          child.stderr.write("bind: Address already in use\n");
          child.exitCode = 1;
          child.emit("exit", 1, null);
          child.emit("close", 1, null);
        });
      } else {
        queueMicrotask(() => child.stderr.write(`Listening on: ${server.port}\n`));
      }
      return child as unknown as ChildProcess;
    });

    const manager = new LocalVoiceModelManager(env, {
      spawner: spawner as never,
      portAllocator: async () => ports.shift() ?? server.port,
      idleTimeoutMs: 60_000,
    });

    await expect(manager.transcribe(wavPath, "audio/wav")).resolves.toBe("after-retry");
    expect(attempt).toBe(2);
    await manager.remove();
    expect(children[1]?.kill).toHaveBeenCalledWith("SIGTERM");
    expect(manager.getStatus().state).toBe("not-downloaded");
  });

  it("falls back to one-shot with --num-threads when the daemon binary is absent", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    await setupModelFiles(env, { includeDaemon: false });
    const wavPath = join(dir, "sample.wav");
    await writeFile(wavPath, buildWav([0, 0.25]));

    const calls: Array<{ bin: string; args: readonly string[] }> = [];
    const spawner = vi.fn((bin: string, args: readonly string[]) => {
      calls.push({ bin, args });
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stdout.write(`${JSON.stringify({ text: "oneshot-ok" })}\n`);
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
      return child as unknown as ChildProcess;
    });

    const manager = new LocalVoiceModelManager(env, {
      spawner: spawner as never,
      numThreads: 2,
    });

    await manager.prewarm();
    expect(spawner).not.toHaveBeenCalled();

    await expect(manager.transcribe(wavPath, "audio/wav")).resolves.toBe("oneshot-ok");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.bin).not.toContain("websocket-server");
    expect(calls[0]?.args).toContain("--num-threads=2");
    await manager.dispose();
  });

  it("wires prepareVoice() to prewarm the local model when local mode is active and ready", async () => {
    const dir = await tempDir();
    const env = { CODEXHOST_DATA_DIR: dir };
    await setVoiceConfig({ mode: "local" }, env);
    // Model not downloaded yet: should be a safe no-op.
    await expect(prepareVoice(env)).resolves.toBeUndefined();

    const { getVoiceLocalModelManager } = await import("../src/voice-local-model.js");
    await setupModelFiles(env);
    await resetVoiceLocalModelManagersForTest();
    const manager = getVoiceLocalModelManager(env);
    const prewarmSpy = vi.spyOn(manager, "prewarm").mockResolvedValue(undefined);
    await prepareVoice(env);
    expect(prewarmSpy).toHaveBeenCalledTimes(1);
  });
});
