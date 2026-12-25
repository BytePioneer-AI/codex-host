import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  candidateFileName,
  commitPartFileWithoutOverwrite,
  createDownloadController,
  isDownloadUrlPermitted,
  parseContentDispositionFilename,
  resolveFallbackFileName,
  resolveLoopbackEndpoint,
  sanitizeFileName,
  toWebUiDownloadEvent,
  type NativeDownloadEvent,
} from "../../src/main/native/downloads.js";

describe("download file name safety", () => {
  it.each([
    ["report.pdf", "report.pdf"],
    ["  spaced name.txt  ", "spaced name.txt"],
    ["line\nbreak.txt", "linebreak.txt"],
    ["../etc/passwd", null],
    ["..", null],
    [".", null],
    ["a/b.txt", null],
    ["a\\b.txt", null],
    ["C:report.txt", null],
    ["/abs/path", null],
    ["", null],
    ["\u0000\u0001", null],
    ["x".repeat(256), null],
  ])("sanitizes %j -> %j", (raw, expected) => {
    expect(sanitizeFileName(raw)).toBe(expected);
  });

  it("prefers RFC 5987 Content-Disposition names and rejects traversal", () => {
    expect(
      parseContentDispositionFilename(
        `attachment; filename="fallback.txt"; filename*=UTF-8''%E6%8A%A5%E5%91%8A%20v2.pdf`,
      ),
    ).toBe("报告 v2.pdf");
    expect(parseContentDispositionFilename('attachment; filename="plain.txt"')).toBe("plain.txt");
    expect(parseContentDispositionFilename("attachment; filename*=UTF-8''..%2Fevil.sh")).toBeNull();
    expect(parseContentDispositionFilename('attachment; filename="../../evil.sh"')).toBeNull();
    expect(parseContentDispositionFilename("attachment; filename*=UTF-8''%ZZ")).toBeNull();
    expect(parseContentDispositionFilename("inline")).toBeNull();
  });

  it("falls back from suggested name to the workspace basename", () => {
    expect(resolveFallbackFileName("custom.txt", "src/a.ts")).toBe("custom.txt");
    expect(resolveFallbackFileName("../x", "src\\dir\\a.ts")).toBe("a.ts");
    expect(resolveFallbackFileName(null, "src/")).toBe("download");
  });

  it("numbers duplicate names before the extension", () => {
    expect(candidateFileName("report.pdf", 0)).toBe("report.pdf");
    expect(candidateFileName("report.pdf", 2)).toBe("report (2).pdf");
    expect(candidateFileName("archive.tar.gz", 1)).toBe("archive.tar (1).gz");
    expect(candidateFileName(".env", 1)).toBe(".env (1)");
    expect(candidateFileName("README", 3)).toBe("README (3)");
  });
});

describe("loopback endpoint and origin rules", () => {
  it("accepts only CodexHost's own loopback HTTP server with credentials", () => {
    const endpoint = resolveLoopbackEndpoint("http://localhost:4455/?token=abc");
    expect(endpoint.hosts).toEqual(["127.0.0.1", "::1"]);
    expect(endpoint.headers).toMatchObject({ Host: "localhost:4455", Authorization: "Bearer abc" });
    expect(resolveLoopbackEndpoint("http://127.0.0.1:9/", "sid=1").headers).toMatchObject({
      Cookie: "sid=1",
    });
    expect(() => resolveLoopbackEndpoint("https://127.0.0.1:4455/?token=a")).toThrow(/loopback/);
    expect(() => resolveLoopbackEndpoint("http://192.168.1.2:4455/?token=a")).toThrow(/restricted/);
    expect(() => resolveLoopbackEndpoint("http://u:p@127.0.0.1:4455/?token=a")).toThrow(/loopback/);
    expect(() => resolveLoopbackEndpoint("http://127.0.0.1:4455/")).toThrow(/token/);
  });

  it("permits same-origin http, blob and data downloads only", () => {
    const origin = "http://127.0.0.1:4455";
    expect(isDownloadUrlPermitted(origin, "http://127.0.0.1:4455/file")).toBe(true);
    expect(isDownloadUrlPermitted(origin, "blob:http://127.0.0.1:4455/uuid")).toBe(true);
    expect(isDownloadUrlPermitted(origin, "data:image/png;base64,AAAA")).toBe(true);
    expect(isDownloadUrlPermitted(origin, "http://localhost:4455/file")).toBe(false);
    expect(isDownloadUrlPermitted(origin, "blob:https://evil.com/uuid")).toBe(false);
    expect(isDownloadUrlPermitted(origin, "file:///etc/passwd")).toBe(false);
    expect(isDownloadUrlPermitted(origin, "http://u:p@127.0.0.1:4455/file")).toBe(false);
    expect(isDownloadUrlPermitted("codexhost://app", "data:image/png;base64,AAAA")).toBe(false);
  });
});

describe("commitPartFileWithoutOverwrite", () => {
  it("never overwrites existing destination files", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "codexhost-commit-"));
    try {
      writeFileSync(path.join(dir, "a.txt"), "existing");
      writeFileSync(path.join(dir, "a (1).txt"), "existing-1");
      const part = path.join(dir, ".codexhost-x.part");
      writeFileSync(part, "new");
      const saved = await commitPartFileWithoutOverwrite(dir, part, "a.txt");
      expect(path.basename(saved)).toBe("a (2).txt");
      expect(readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("existing");
      expect(readFileSync(saved, "utf8")).toBe("new");
      expect(existsSync(part)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

describe("streaming download controller", () => {
  let server: http.Server;
  let handler: Handler;
  let port: number;
  let dir: string;
  let events: NativeDownloadEvent[];
  let rendererEvents: unknown[];
  let revealed: string[];

  beforeEach(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), "codexhost-dl-"));
    events = [];
    rendererEvents = [];
    revealed = [];
    server = http.createServer((req, res) => handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  const createController = (maxConcurrent?: number) =>
    createDownloadController(
      { emitToMainRenderer: (channel, payload) => rendererEvents.push({ channel, payload }) },
      {
        getDownloadsDir: () => dir,
        showItemInFolder: (file) => revealed.push(file),
        onEvent: (event) => events.push(event),
        ...(maxConcurrent ? { maxConcurrent } : {}),
      },
    );

  const home = () => `http://127.0.0.1:${port}/?token=s3cret`;

  const waitForPhase = (id: string, phases: string[]) =>
    vi.waitFor(
      () => {
        const terminal = events.find((event) => event.id === id && phases.includes(event.phase));
        if (!terminal) throw new Error("not yet");
        return terminal;
      },
      { timeout: 5_000, interval: 10 },
    );

  const listDir = () => readdirSync(dir).sort();

  it("streams to a .part file and atomically commits with a deduplicated name", async () => {
    const body = Buffer.alloc(600 * 1024, 7);
    let seen: http.IncomingMessage | null = null;
    handler = (req, res) => {
      seen = req;
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename*=UTF-8''report.bin`,
        "Content-Length": String(body.length),
      });
      // Several writes so progress events are throttled by byte count.
      for (let offset = 0; offset < body.length; offset += 100 * 1024) {
        res.write(body.subarray(offset, offset + 100 * 1024));
      }
      res.end();
    };
    writeFileSync(path.join(dir, "report.bin"), "older");
    const controller = createController();

    await controller.start({ id: "dl-1", sessionId: "s 1", path: "out/report.bin" }, home());
    const done = await waitForPhase("dl-1", ["completed", "failed"]);

    expect(done).toMatchObject({
      phase: "completed",
      fileName: "report (1).bin",
      receivedBytes: body.length,
      totalBytes: body.length,
    });
    expect(readFileSync(done.filePath!).equals(body)).toBe(true);
    expect(readFileSync(path.join(dir, "report.bin"), "utf8")).toBe("older");
    expect(listDir()).toEqual(["report (1).bin", "report.bin"]);

    const request = seen as unknown as http.IncomingMessage;
    expect(request.headers.authorization).toBe("Bearer s3cret");
    expect(request.headers["accept-encoding"]).toBe("identity");
    const url = new URL(request.url!, "http://x");
    expect(url.pathname).toBe("/api/workspace-file/download");
    expect(url.searchParams.get("sessionId")).toBe("s 1");
    expect(url.searchParams.get("path")).toBe("out/report.bin");

    const phases = events.map((event) => event.phase);
    expect(phases[0]).toBe("started");
    expect(phases.at(-1)).toBe("completed");
    expect(phases.filter((phase) => phase === "progress").length).toBeGreaterThan(0);
    expect(rendererEvents.at(-1)).toEqual({
      channel: "codexhost:download-event",
      payload: expect.objectContaining({
        id: "dl-1",
        phase: "completed",
        downloadedBytes: body.length,
        savedPath: done.filePath,
      }),
    });

    await controller.reveal("dl-1");
    expect(revealed).toEqual([done.filePath]);
    await expect(controller.reveal("missing")).rejects.toThrow(/not available/);
  });

  it("reports HTTP errors without writing anything", async () => {
    handler = (_req, res) => {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Workspace file not found");
    };
    const controller = createController();
    await controller.start({ id: "dl-404", sessionId: "s", path: "a.txt" }, home());
    const done = await waitForPhase("dl-404", ["completed", "failed"]);
    expect(done).toMatchObject({
      phase: "failed",
      httpStatus: 404,
      error: "Workspace file not found",
      fileName: "a.txt",
    });
    expect(listDir()).toEqual([]);
    expect(controller.hasActiveDownloads()).toBe(false);
  });

  it("cancels an in-flight stream and removes the .part file", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Length": "1000000" });
      res.write(Buffer.alloc(1024));
      // Stall: never finish the body.
    };
    const controller = createController();
    await controller.start({ id: "dl-cancel", sessionId: "s", path: "big.iso" }, home());
    await waitForPhase("dl-cancel", ["started"]);
    expect(listDir().some((name) => name.endsWith(".part"))).toBe(true);

    expect(controller.cancel("dl-cancel")).toBe(true);
    const done = await waitForPhase("dl-cancel", ["cancelled", "failed", "completed"]);
    expect(done.phase).toBe("cancelled");
    await vi.waitFor(() => expect(listDir()).toEqual([]));
    expect(controller.cancel("dl-cancel")).toBe(false);
  });

  it("fails and cleans up when the body ends before Content-Length", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Length": "5000" });
      res.write(Buffer.alloc(10), () => res.socket?.destroy());
    };
    const controller = createController();
    await controller.start({ id: "dl-short", sessionId: "s", path: "short.bin" }, home());
    const done = await waitForPhase("dl-short", ["completed", "failed", "cancelled"]);
    expect(done.phase).toBe("failed");
    await vi.waitFor(() => expect(listDir()).toEqual([]));
  });

  it("validates requests and limits concurrency", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "Content-Length": "100" });
      res.write("x");
    };
    const controller = createController(1);
    await expect(controller.start({ id: "", sessionId: "s", path: "a" }, home())).rejects.toThrow(
      /identifier/,
    );
    await expect(
      controller.start({ id: "x", sessionId: "s", path: "a\0b" }, home()),
    ).rejects.toThrow(/Invalid/);
    await expect(
      controller.start({ id: "x", sessionId: "s", path: "a" }, "http://example.com/?token=t"),
    ).rejects.toThrow(/restricted/);

    await controller.start({ id: "one", sessionId: "s", path: "a" }, home());
    await expect(
      controller.start({ id: "one", sessionId: "s", path: "a" }, home()),
    ).rejects.toThrow(/already/);
    await expect(
      controller.start({ id: "two", sessionId: "s", path: "a" }, home()),
    ).rejects.toThrow(/concurrent/);
    controller.cancelAll();
    await waitForPhase("one", ["cancelled"]);
  });

  it("handles will-download fallback for local HomeWeb, silent remote hosts, null-origin data: blocking, and concurrent tracking", () => {
    const controller = createController();
    const session = new EventEmitter();

    class FakeDownloadItem extends EventEmitter {
      savePath = "";
      constructor(
        private readonly url: string,
        private readonly filename: string,
        private readonly receivedBytes = 128,
      ) {
        super();
      }
      getURL() {
        return this.url;
      }
      getFilename() {
        return this.filename;
      }
      setSavePath(target: string) {
        this.savePath = target;
      }
      getSavePath() {
        return this.savePath;
      }
      getReceivedBytes() {
        return this.receivedBytes;
      }
    }

    const homeWc = { id: 1 };
    const remoteWc = { id: 2 };
    const previewWc = { id: 3 };
    const detach = controller.attachSessionFallback(
      session as never,
      (wc) => {
        if ((wc as unknown) === homeWc) return "http://127.0.0.1:4455";
        if ((wc as unknown) === remoteWc) return "https://remote.example.com";
        return null;
      },
      (wc) => (wc as unknown) === homeWc,
    );

    try {
      // 1. Preview / onboarding page (origin=null) blocks even data: downloads
      const blockedEvent = { preventDefault: vi.fn() };
      const blockedItem = new FakeDownloadItem("data:text/plain;base64,SGk=", "leak.txt");
      session.emit("will-download", blockedEvent, blockedItem, previewWc);
      expect(blockedEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(blockedItem.savePath).toBe("");
      expect(controller.hasActiveDownloads()).toBe(false);

      // 2. Local HomeWeb download saves to Downloads and emits local UI event
      const localEvent = { preventDefault: vi.fn() };
      const localItem = new FakeDownloadItem("blob:http://127.0.0.1:4455/u1", "export.png", 512);
      session.emit("will-download", localEvent, localItem, homeWc);
      expect(localEvent.preventDefault).not.toHaveBeenCalled();
      expect(localItem.savePath).toBe(path.join(dir, "export.png"));
      expect(controller.hasActiveDownloads()).toBe(true);

      // 3. Concurrent remote download saves to Downloads with deduplicated path, tracks inflight,
      //    and does NOT emit local __codexhostDownloads UI events
      const remoteEvent = { preventDefault: vi.fn() };
      const remoteItem = new FakeDownloadItem(
        "https://remote.example.com/export.png",
        "export.png",
        256,
      );
      session.emit("will-download", remoteEvent, remoteItem, remoteWc);
      expect(remoteEvent.preventDefault).not.toHaveBeenCalled();
      expect(remoteItem.savePath).toBe(path.join(dir, "export (1).png"));
      expect(controller.hasActiveDownloads()).toBe(true);

      // Complete local item -> emits event, remote item still inflight so hasActiveDownloads() stays true
      localItem.emit("done", {}, "completed");
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        phase: "completed",
        fileName: "export.png",
        receivedBytes: 512,
        filePath: path.join(dir, "export.png"),
      });
      expect(rendererEvents).toHaveLength(1);
      expect(controller.hasActiveDownloads()).toBe(true);

      // Complete remote item -> no local UI events emitted, hasActiveDownloads() becomes false
      remoteItem.emit("done", {}, "completed");
      expect(events).toHaveLength(1);
      expect(rendererEvents).toHaveLength(1);
      expect(controller.hasActiveDownloads()).toBe(false);

      // 4. Download started on home_web, then window switches to remote before completion:
      //    re-checking isMainHomeWeb at completion suppresses leaking savedPath to the remote page.
      let homeNow = true;
      const switchingDetach = controller.attachSessionFallback(
        session as never,
        () => "http://127.0.0.1:4455",
        () => homeNow,
      );
      try {
        detach();
        const switchEvent = { preventDefault: vi.fn() };
        const switchItem = new FakeDownloadItem("blob:http://127.0.0.1:4455/u2", "late.png", 128);
        session.emit("will-download", switchEvent, switchItem, homeWc);
        expect(switchEvent.preventDefault).not.toHaveBeenCalled();
        homeNow = false;
        switchItem.emit("done", {}, "completed");
        expect(events).toHaveLength(1);
        expect(rendererEvents).toHaveLength(1);
        expect(controller.hasActiveDownloads()).toBe(false);
      } finally {
        switchingDetach();
      }
    } finally {
      detach();
    }
  });
});

describe("toWebUiDownloadEvent", () => {
  it("maps contract phases and fields to the Web UI bridge shape", () => {
    expect(
      toWebUiDownloadEvent({
        id: "a",
        phase: "progress",
        receivedBytes: 5,
        totalBytes: 10,
        speedBytesPerSec: 2,
      }),
    ).toEqual({
      id: "a",
      phase: "downloading",
      downloadedBytes: 5,
      totalBytes: 10,
      speedBytesPerSec: 2,
    });
    expect(
      toWebUiDownloadEvent({ id: "a", phase: "completed", filePath: "/x/y", fileName: "y" }),
    ).toEqual({
      id: "a",
      phase: "completed",
      savedPath: "/x/y",
      fileName: "y",
    });
  });
});
