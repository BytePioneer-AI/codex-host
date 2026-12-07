import { PassThrough, Readable, Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import { parseJsonFrame, readLfFrames, writeFrame } from "../src/index.js";

describe("Protocol Core strict JSONL", () => {
  it("preserves frame bytes across arbitrary chunks", async () => {
    const frames: Buffer[] = [];
    for await (const frame of readLfFrames(
      Readable.from([Buffer.from('{"a"'), Buffer.from(":1}\n")]),
    )) {
      frames.push(frame);
    }
    expect(frames).toEqual([Buffer.from('{"a":1}')]);

    const output = new PassThrough();
    const chunks: Buffer[] = [];
    output.on("data", (chunk: Buffer) => chunks.push(chunk));
    const firstFrame = frames[0];
    if (!firstFrame) throw new Error("expected one JSONL frame");
    await writeFrame(output, firstFrame);
    expect(Buffer.concat(chunks)).toEqual(Buffer.from('{"a":1}\n'));
  });

  it("emits multiple frames including empty frames across chunk boundaries", async () => {
    const frames: Buffer[] = [];
    for await (const frame of readLfFrames(
      Readable.from([Buffer.from("first\n\nsec"), Buffer.from("ond\n")]),
    )) {
      frames.push(frame);
    }
    expect(frames).toEqual([Buffer.from("first"), Buffer.alloc(0), Buffer.from("second")]);
  });

  it("copies a fragmented frame once when its terminating newline arrives", async () => {
    const chunkCount = 64;
    const chunkSize = 64 * 1024;
    const chunks = Array.from({ length: chunkCount }, () => Buffer.alloc(chunkSize, 0x78));
    const finalChunk = chunks.at(-1);
    if (!finalChunk) throw new Error("expected a final protocol chunk");
    finalChunk[finalChunk.length - 1] = 0x0a;

    let concatenatedBytes = 0;
    const bufferConcat = Buffer.concat;
    const concat = vi.spyOn(Buffer, "concat").mockImplementation((parts, totalLength) => {
      concatenatedBytes += totalLength ?? parts.reduce((total, part) => total + part.length, 0);
      return bufferConcat(parts, totalLength);
    });
    try {
      const frames: Buffer[] = [];
      for await (const frame of readLfFrames(Readable.from(chunks))) frames.push(frame);

      expect(frames).toHaveLength(1);
      expect(frames[0]).toHaveLength(chunkCount * chunkSize - 1);
      expect(concat).toHaveBeenCalledOnce();
      expect(concatenatedBytes).toBe(chunkCount * chunkSize - 1);
    } finally {
      concat.mockRestore();
    }
  });

  it("rejects unterminated, empty, invalid UTF-8, and invalid JSON frames", async () => {
    await expect(async () => {
      for await (const frame of readLfFrames(Readable.from([Buffer.from("{}")]))) {
        expect(frame).toBeDefined();
      }
    }).rejects.toThrow("unterminated");
    expect(() => parseJsonFrame(Buffer.alloc(0))).toThrow("empty");
    expect(() => parseJsonFrame(Buffer.from([0xff]))).toThrow("invalid JSONL");
    expect(() => parseJsonFrame(Buffer.from("no-json"))).toThrow("invalid JSONL");
    expect(() => parseJsonFrame(Buffer.from('{"n":1e400}'))).toThrow("invalid JSONL");
    expect(() => parseJsonFrame(Buffer.from('{"nested":[-1e400]}'))).toThrow("invalid JSONL");
    expect(() => parseJsonFrame(Buffer.from('{"__proto__":{"polluted":true}}'))).toThrow(
      "invalid JSONL",
    );
  });

  it("applies optional limits per frame rather than per transport chunk", async () => {
    const frames: string[] = [];
    for await (const frame of readLfFrames(Readable.from(["1234\n12\n", "34", "56\n"]), {
      maxFrameBytes: 4,
    }))
      frames.push(frame.toString());
    expect(frames).toEqual(["1234", "12", "3456"]);
  });

  it.each([["12345\n"], ["123", "45"]])(
    "rejects oversized frames with or without a newline (%j)",
    async (...chunks) => {
      await expect(async () => {
        for await (const frame of readLfFrames(Readable.from(chunks), { maxFrameBytes: 4 }))
          expect(frame).toBeDefined();
      }).rejects.toThrow("exceeds its limit");
    },
  );

  it("rejects a backpressured write when the stream closes before draining", async () => {
    const output = new PassThrough({ highWaterMark: 1 });
    const write = writeFrame(output, Buffer.from("{}"));

    output.destroy();

    const outcome = await Promise.race([
      write.catch((error: unknown) => error),
      new Promise<"timed-out">((resolve) => {
        setTimeout(() => resolve("timed-out"), 100);
      }),
    ]);
    expect(outcome).toBeInstanceOf(Error);
  });

  it("serializes concurrent backpressured writes without accumulating stream listeners", async () => {
    const output = new PassThrough({ highWaterMark: 1 });
    const writes = Array.from({ length: 16 }, (_, index) =>
      writeFrame(output, Buffer.from(JSON.stringify({ index }))),
    );

    expect(output.listenerCount("drain")).toBeLessThanOrEqual(1);
    expect(output.listenerCount("error")).toBeLessThanOrEqual(1);
    expect(output.listenerCount("close")).toBeLessThanOrEqual(1);

    const received: Buffer[] = [];
    output.on("data", (chunk: Buffer) => received.push(chunk));
    await Promise.all(writes);

    const lines = Buffer.concat(received).toString("utf8").trim().split("\n");
    expect(lines).toHaveLength(16);
    expect(lines.map((line) => (JSON.parse(line) as { index: number }).index)).toEqual(
      Array.from({ length: 16 }, (_, index) => index),
    );
  });

  it("preserves destroy errors and settles writes on already-closed or ended streams", async () => {
    const destroyedSameTick = new PassThrough({ highWaterMark: 1 });
    destroyedSameTick.destroy(new Error("synthetic destroy failure"));
    await expect(writeFrame(destroyedSameTick, Buffer.from("{}"))).rejects.toThrow(
      "synthetic destroy failure",
    );

    const destroyedBeforeWrite = new PassThrough({ highWaterMark: 1 });
    destroyedBeforeWrite.on("error", () => undefined);
    destroyedBeforeWrite.destroy(new Error("prior destroy failure"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(writeFrame(destroyedBeforeWrite, Buffer.from("{}"))).rejects.toThrow(
      "prior destroy failure",
    );

    const ended = new PassThrough({ highWaterMark: 1 });
    ended.end();
    await expect(writeFrame(ended, Buffer.from("{}"))).rejects.toThrow(
      "Protocol stream closed before pending write drained",
    );
  });

  it("handles a destroy error emitted after the closed write callback", async () => {
    const destroy = Promise.withResolvers<(error: Error) => void>();
    const output = new Writable({
      destroy(_error, callback) {
        destroy.resolve(callback);
      },
    });
    output.destroy();

    const writes = Array.from({ length: 16 }, () => writeFrame(output, Buffer.from("{}")));
    const results = await Promise.allSettled(writes);
    expect(results.every(({ status }) => status === "rejected")).toBe(true);
    const completeDestroy = await destroy.promise;
    try {
      expect(output.listenerCount("error")).toBe(1);
    } finally {
      output.on("error", () => undefined);
      completeDestroy(new Error("asynchronous destroy error"));
      await setImmediate();
    }
    expect(output.listenerCount("error")).toBe(1);
    expect(output.listenerCount("close")).toBe(0);
  });
});
