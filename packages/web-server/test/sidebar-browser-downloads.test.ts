import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { BrowserContext } from "playwright-core";
import type { WebSocket } from "ws";
import {
  SIDEBAR_BROWSER_DOWNLOADS_PATH,
  type SidebarBrowserDownloadEvent,
  type SidebarBrowserServerMessage,
} from "@codexhost/shared-contracts/sidebar-browser";

import { AccessTokenStore } from "../src/access-tokens.ts";
import { AccessAuth, CredentialConnections } from "../src/auth.ts";
import { RequestTrust } from "../src/request-trust.ts";
import { DataDir } from "../src/store.ts";
import {
  SidebarBrowserDownloads,
  sanitizeSidebarBrowserDownloadFilename,
  serveSidebarBrowserDownload,
  type SidebarBrowserDownloadLike,
} from "../src/sidebar-browser-downloads.ts";
import { DEFAULT_SIDEBAR_BROWSER_QUALITY, SidebarBrowserTab } from "../src/sidebar-browser-tab.ts";

async function makeTempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeDownload(options: {
  suggestedFilename: string;
  content?: Buffer | string;
  failure?: string | null;
  stagedPath?: string;
  onCancel?: () => void;
  onDelete?: () => void;
  failurePromise?: Promise<string | null>;
}): SidebarBrowserDownloadLike & {
  readonly canceled: () => boolean;
  readonly deleted: () => boolean;
} {
  let canceled = false;
  let deleted = false;
  const payload =
    options.content === undefined
      ? Buffer.from("hello download")
      : typeof options.content === "string"
        ? Buffer.from(options.content, "utf8")
        : options.content;
  return {
    suggestedFilename: () => options.suggestedFilename,
    failure: async () =>
      options.failurePromise !== undefined ? options.failurePromise : (options.failure ?? null),
    path: async () => options.stagedPath ?? null,
    saveAs: async (destPath: string) => {
      await writeFile(destPath, payload);
    },
    cancel: async () => {
      canceled = true;
      options.onCancel?.();
    },
    delete: async () => {
      deleted = true;
      options.onDelete?.();
    },
    canceled: () => canceled,
    deleted: () => deleted,
  };
}

it("sanitizes untrusted download filenames against traversal, separators, and control chars", () => {
  assert.equal(sanitizeSidebarBrowserDownloadFilename("../../etc/passwd"), "passwd");
  assert.equal(
    sanitizeSidebarBrowserDownloadFilename("C:\\Users\\alice\\report.pdf"),
    "report.pdf",
  );
  assert.equal(
    sanitizeSidebarBrowserDownloadFilename("foo/bar/\u0000evil\r\nname.txt"),
    "evilname.txt",
  );
  assert.equal(sanitizeSidebarBrowserDownloadFilename(".."), "download");
  assert.equal(sanitizeSidebarBrowserDownloadFilename("///"), "download");
  assert.equal(sanitizeSidebarBrowserDownloadFilename("   "), "download");
  assert.equal(sanitizeSidebarBrowserDownloadFilename('a:b*c?"d<e>f|.csv'), "a_b_c__d_e_f_.csv");
  assert.equal(sanitizeSidebarBrowserDownloadFilename("中文报告 2026.pdf"), "中文报告 2026.pdf");
  const longName = `${"a".repeat(250)}.tar.gz`;
  const sanitizedLong = sanitizeSidebarBrowserDownloadFilename(longName);
  assert.ok(sanitizedLong.length <= 180);
  assert.ok(sanitizedLong.endsWith(".gz"));
});

it("handles download lifecycle events, stores under opaque downloadId, and enforces size limits", async (t) => {
  const root = await makeTempDir(t, "codexhost-sb-dl-");
  let now = 1_000_000;
  const manager = new SidebarBrowserDownloads({
    rootDirectory: root,
    maxFileBytes: 1024,
    maxTotalBytes: 2048,
    maxEntries: 2,
    ttlMs: 30 * 60_000,
    now: () => now,
  });
  t.after(() => manager.close());
  await manager.prepareForLaunch();

  // 1. Successful download with traversal filename.
  const events: SidebarBrowserDownloadEvent[] = [];
  const okDownload = makeFakeDownload({
    suggestedFilename: "../../secret/sample report.txt",
    content: "hello controlled download",
  });
  await manager.handleDownload("tab-1", okDownload, (ev) => events.push(ev));

  assert.equal(events.length, 2);
  assert.equal(events[0]?.state, "started");
  assert.equal(events[0]?.fileName, "sample report.txt");
  assert.equal(events[0]?.tabId, "tab-1");
  assert.equal(events[1]?.state, "completed");
  assert.equal(events[1]?.downloadId, events[0]?.downloadId);
  assert.equal(events[1]?.sizeBytes, Buffer.byteLength("hello controlled download"));
  assert.equal(okDownload.deleted(), true);

  const entry = await manager.resolve(events[1]!.downloadId);
  assert.ok(entry);
  assert.equal(entry.fileName, "sample report.txt");
  assert.equal(entry.filePath, join(manager.filesDirectory, entry.downloadId));
  assert.ok(existsSync(entry.filePath));

  // 2. Oversized file rejected before/after save and not retained on disk.
  const oversizedEvents: SidebarBrowserDownloadEvent[] = [];
  const oversized = makeFakeDownload({
    suggestedFilename: "huge.bin",
    content: Buffer.alloc(2048, 0x41),
  });
  await manager.handleDownload("tab-1", oversized, (ev) => oversizedEvents.push(ev));
  assert.equal(oversizedEvents.length, 2);
  assert.equal(oversizedEvents[0]?.state, "started");
  assert.equal(oversizedEvents[1]?.state, "failed");
  assert.match(oversizedEvents[1]?.error ?? "", /limit/iu);
  assert.equal(await manager.resolve(oversizedEvents[1]!.downloadId), undefined);
  assert.equal(existsSync(join(manager.filesDirectory, oversizedEvents[1]!.downloadId)), false);

  // 3. Failed download reported cleanly.
  const failedEvents: SidebarBrowserDownloadEvent[] = [];
  const failed = makeFakeDownload({
    suggestedFilename: "broken.zip",
    failure: "net::ERR_FAILED",
  });
  await manager.handleDownload("tab-1", failed, (ev) => failedEvents.push(ev));
  assert.equal(failedEvents[1]?.state, "failed");
  assert.equal(failedEvents[1]?.error, "net::ERR_FAILED");
  assert.equal(failed.deleted(), true);
});

it("enforces entry count, total byte quota, TTL expiration, and browser-stop cleanup", async (t) => {
  const root = await makeTempDir(t, "codexhost-sb-dl-quota-");
  let now = 10_000;
  const manager = new SidebarBrowserDownloads({
    rootDirectory: root,
    maxFileBytes: 600,
    maxTotalBytes: 1_000,
    maxEntries: 2,
    ttlMs: 60_000,
    now: () => now,
  });
  t.after(() => manager.close());
  await manager.prepareForLaunch();

  const ids: string[] = [];
  const push = async (name: string, size: number) => {
    const events: SidebarBrowserDownloadEvent[] = [];
    await manager.handleDownload(
      "tab-1",
      makeFakeDownload({ suggestedFilename: name, content: Buffer.alloc(size, 0x61) }),
      (ev) => events.push(ev),
    );
    const id = events.at(-1)!.downloadId;
    ids.push(id);
    return id;
  };

  const first = await push("one.bin", 500);
  const second = await push("two.bin", 450);
  assert.equal(manager.entryCount, 2);
  assert.equal(manager.storedBytes, 950);

  // Third entry exceeds both maxEntries (2) and maxTotalBytes (1000); oldest is evicted.
  const third = await push("three.bin", 400);
  assert.equal(manager.entryCount, 2);
  assert.equal(manager.storedBytes, 850);
  assert.equal(await manager.resolve(first), undefined);
  assert.equal(existsSync(join(manager.filesDirectory, first)), false);
  assert.ok(await manager.resolve(second));
  assert.ok(await manager.resolve(third));

  // Advance past TTL and prune.
  now += 61_000;
  assert.equal(await manager.prune(), 2);
  assert.equal(manager.entryCount, 0);
  assert.equal(manager.storedBytes, 0);
  assert.equal(existsSync(join(manager.filesDirectory, second)), false);
  assert.equal(existsSync(join(manager.filesDirectory, third)), false);

  // Browser stop clears remaining stored entries and staging artifacts.
  const fourth = await push("four.bin", 128);
  assert.ok(await manager.resolve(fourth));
  await manager.clearOnBrowserStop();
  assert.equal(manager.entryCount, 0);
  assert.equal(existsSync(join(manager.filesDirectory, fourth)), false);
});

it("cancels an in-flight download when its staged file exceeds the per-file limit", async (t) => {
  const root = await makeTempDir(t, "codexhost-sb-dl-watch-");
  const manager = new SidebarBrowserDownloads({
    rootDirectory: root,
    maxFileBytes: 512,
    watchIntervalMs: 25,
  });
  t.after(() => manager.close());
  await manager.prepareForLaunch();

  const failureDeferred = Promise.withResolvers<string | null>();
  const download = makeFakeDownload({
    suggestedFilename: "growing.bin",
    failurePromise: failureDeferred.promise,
    onCancel: () => failureDeferred.resolve("canceled"),
  });

  const events: SidebarBrowserDownloadEvent[] = [];
  const handling = manager.handleDownload("tab-1", download, (ev) => events.push(ev));

  // Simulate Chromium writing an oversized staged file before download finishes.
  await writeFile(join(manager.stagingDirectory, "in-progress-guid"), Buffer.alloc(1024, 0x78));
  let guardTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      handling,
      new Promise<never>((_, reject) => {
        guardTimer = setTimeout(
          () => reject(new Error("Timed out waiting for oversized staging download cancellation")),
          2_000,
        );
      }),
    ]);
  } finally {
    if (guardTimer !== undefined) clearTimeout(guardTimer);
  }

  assert.equal(download.canceled(), true);
  assert.equal(events.length, 2);
  assert.equal(events[1]?.state, "failed");
  assert.match(events[1]?.error ?? "", /limit/iu);
  assert.deepEqual(await readdir(manager.stagingDirectory), []);
});

it("ignores already-handled oversized staging files and cleans residuals when idle", async (t) => {
  const root = await makeTempDir(t, "codexhost-sb-dl-poison-");
  const manager = new SidebarBrowserDownloads({
    rootDirectory: root,
    maxFileBytes: 512,
    watchIntervalMs: 25,
  });
  t.after(() => manager.close());
  await manager.prepareForLaunch();

  const firstDeferred = Promise.withResolvers<string | null>();
  const secondEvents: SidebarBrowserDownloadEvent[] = [];
  let secondHandling: Promise<void> | undefined;

  const first = makeFakeDownload({
    suggestedFilename: "oversized.bin",
    failurePromise: firstDeferred.promise,
    onCancel: () => {
      // Launch a healthy download before the first download finishes so staging still contains
      // the oversized file across multiple watcher ticks (activeDownloads.size stays >= 1).
      const secondDeferred = Promise.withResolvers<string | null>();
      const second = makeFakeDownload({
        suggestedFilename: "healthy-after-poison.txt",
        content: "fresh",
        failurePromise: secondDeferred.promise,
      });
      secondHandling = manager.handleDownload("tab-1", second, (ev) => secondEvents.push(ev));
      setTimeout(() => secondDeferred.resolve(null), 100);
      firstDeferred.resolve("canceled");
    },
  });

  const firstEvents: SidebarBrowserDownloadEvent[] = [];
  const firstHandling = manager.handleDownload("tab-1", first, (ev) => firstEvents.push(ev));

  await writeFile(join(manager.stagingDirectory, "lingering-oversized"), Buffer.alloc(1024, 0x78));
  let guardTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      firstHandling,
      new Promise<never>((_, reject) => {
        guardTimer = setTimeout(
          () => reject(new Error("Timed out waiting for oversized staging download cancellation")),
          2_000,
        );
      }),
    ]);
  } finally {
    if (guardTimer !== undefined) clearTimeout(guardTimer);
  }
  assert.ok(secondHandling);
  await secondHandling;

  assert.equal(firstEvents.at(-1)?.state, "failed");
  assert.match(firstEvents.at(-1)?.error ?? "", /limit/iu);
  assert.equal(secondEvents.at(-1)?.state, "completed");
  assert.equal(secondEvents.at(-1)?.fileName, "healthy-after-poison.txt");
  assert.deepEqual(await readdir(manager.stagingDirectory), []);
});

it("enforces maxConcurrentDownloads by rejecting excess downloads immediately", async (t) => {
  const root = await makeTempDir(t, "codexhost-sb-dl-concurrency-");
  const manager = new SidebarBrowserDownloads({
    rootDirectory: root,
    maxConcurrentDownloads: 2,
  });
  t.after(() => manager.close());
  await manager.prepareForLaunch();

  const d1 = Promise.withResolvers<string | null>();
  const d2 = Promise.withResolvers<string | null>();
  const ev1: SidebarBrowserDownloadEvent[] = [];
  const ev2: SidebarBrowserDownloadEvent[] = [];
  const ev3: SidebarBrowserDownloadEvent[] = [];

  const h1 = manager.handleDownload(
    "tab-1",
    makeFakeDownload({ suggestedFilename: "one.bin", content: "1", failurePromise: d1.promise }),
    (ev) => ev1.push(ev),
  );
  const h2 = manager.handleDownload(
    "tab-1",
    makeFakeDownload({ suggestedFilename: "two.bin", content: "2", failurePromise: d2.promise }),
    (ev) => ev2.push(ev),
  );

  const excess = makeFakeDownload({ suggestedFilename: "three.bin", content: "3" });
  await manager.handleDownload("tab-1", excess, (ev) => ev3.push(ev));
  assert.equal(excess.canceled(), true);
  assert.equal(excess.deleted(), true);
  assert.equal(ev3.length, 1);
  assert.equal(ev3[0]?.state, "failed");
  assert.match(ev3[0]?.error ?? "", /concurrent/iu);

  d1.resolve(null);
  d2.resolve(null);
  await Promise.all([h1, h2]);
  assert.equal(ev1.at(-1)?.state, "completed");
  assert.equal(ev2.at(-1)?.state, "completed");

  // Slot is released so a subsequent download succeeds.
  const ev4: SidebarBrowserDownloadEvent[] = [];
  await manager.handleDownload(
    "tab-1",
    makeFakeDownload({ suggestedFilename: "four.bin", content: "4" }),
    (ev) => ev4.push(ev),
  );
  assert.equal(ev4.at(-1)?.state, "completed");
});

it("drops in-flight download silently and deletes destPath when browserEpoch changes during saveAs", async (t) => {
  const root = await makeTempDir(t, "codexhost-sb-dl-epoch-");
  const manager = new SidebarBrowserDownloads({ rootDirectory: root });
  t.after(() => manager.close());
  await manager.prepareForLaunch();

  const saveStarted = Promise.withResolvers<void>();
  const releaseSave = Promise.withResolvers<void>();
  let savedDestPath = "";
  const events: SidebarBrowserDownloadEvent[] = [];
  const slowSave: SidebarBrowserDownloadLike = {
    suggestedFilename: () => "late.bin",
    failure: async () => null,
    saveAs: async (destPath) => {
      savedDestPath = destPath;
      saveStarted.resolve();
      await releaseSave.promise;
      await writeFile(destPath, "stale bytes");
    },
    cancel: async () => undefined,
    delete: async () => undefined,
  };

  const handling = manager.handleDownload("tab-1", slowSave, (ev) => events.push(ev));
  await saveStarted.promise;

  // Browser stops and restarts while saveAs is paused.
  await manager.clearOnBrowserStop();
  await manager.prepareForLaunch();

  releaseSave.resolve();
  await handling;

  assert.ok(savedDestPath);
  assert.equal(existsSync(savedDestPath), false);
  assert.equal(manager.entryCount, 0);
  assert.equal(manager.storedBytes, 0);
  assert.equal(
    events.some((ev) => ev.state === "completed" || ev.state === "failed"),
    false,
  );
});

it("broadcasts page download events over SidebarBrowserTab to attached viewers", async (t) => {
  const root = await makeTempDir(t, "codexhost-sb-tab-dl-");
  const downloads = new SidebarBrowserDownloads({ rootDirectory: root });
  t.after(() => downloads.close());
  await downloads.prepareForLaunch();

  const cdp = Object.assign(new EventEmitter(), {
    send: async (command: string) => {
      if (command === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (command === "Page.getNavigationHistory") return { entries: [], currentIndex: 0 };
      return undefined;
    },
    detach: async () => undefined,
  });
  const context = {
    newCDPSession: async () => cdp,
    newPage: async () => page,
  };
  const page = Object.assign(new EventEmitter(), {
    close: async () => undefined,
    context: () => context,
    frames: () => [],
    mainFrame: () => undefined,
    exposeBinding: async () => undefined,
    goto: async () => undefined,
    url: () => "https://example.test/",
    title: async () => "Example",
    isClosed: () => false,
  });

  const tab = new SidebarBrowserTab(
    "session-1:tab-dl",
    async () => context as unknown as BrowserContext,
    DEFAULT_SIDEBAR_BROWSER_QUALITY,
    undefined,
    { downloads },
  );
  t.after(() => tab.close());

  const messages: SidebarBrowserServerMessage[] = [];
  const socket = Object.assign(new EventEmitter(), {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    send: (data: string | Buffer) => {
      if (typeof data === "string") messages.push(JSON.parse(data) as SidebarBrowserServerMessage);
    },
    close: () => socket.emit("close"),
  });
  tab.attach(socket as unknown as WebSocket);
  socket.emit("message", JSON.stringify({ type: "navigate", url: "https://example.test/" }), false);
  await setImmediate();
  await setImmediate();

  page.emit(
    "download",
    makeFakeDownload({ suggestedFilename: "notes.txt", content: "tab download body" }),
  );
  for (let i = 0; i < 10; i++) {
    if (messages.some((m) => m.type === "download" && m.state === "completed")) break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }

  const dlEvents = messages.filter((m): m is SidebarBrowserDownloadEvent => m.type === "download");
  assert.equal(dlEvents.length, 2);
  assert.equal(dlEvents[0]?.state, "started");
  assert.equal(dlEvents[0]?.tabId, "session-1:tab-dl");
  assert.equal(dlEvents[1]?.state, "completed");
  assert.equal(dlEvents[1]?.fileName, "notes.txt");
  assert.equal(dlEvents[1]?.sizeBytes, Buffer.byteLength("tab download body"));
});

it("enforces authentication, same-origin, traversal checks, and security headers on the HTTP download endpoint", async (t) => {
  const root = await makeTempDir(t, "codexhost-sb-dl-http-");
  let now = 50_000;
  const downloads = new SidebarBrowserDownloads({
    rootDirectory: root,
    ttlMs: 60_000,
    now: () => now,
  });
  t.after(() => downloads.close());
  await downloads.prepareForLaunch();

  const events: SidebarBrowserDownloadEvent[] = [];
  await downloads.handleDownload(
    "tab-http",
    makeFakeDownload({
      suggestedFilename: "报告 sample.txt",
      content: "authenticated-download-bytes",
    }),
    (ev) => events.push(ev),
  );
  const completed = events.at(-1)!;
  assert.equal(completed.state, "completed");

  const tokens = new AccessTokenStore(new DataDir(root));
  t.after(() => tokens.close());
  const trust = new RequestTrust(undefined);
  const auth = new AccessAuth(tokens, trust, new CredentialConnections());
  const bearer = tokens.localToken;

  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const admission = await auth.gate(request, response, pathname);
    if (admission.handled) return;
    if (await serveSidebarBrowserDownload(downloads, request, response, pathname, trust)) return;
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${String(port)}`;

  // 1. Unauthenticated -> 401
  const unauth = await fetch(`${baseUrl}${SIDEBAR_BROWSER_DOWNLOADS_PATH}/${completed.downloadId}`);
  assert.equal(unauth.status, 401);

  // 2. Cross-origin Origin header -> 403
  const crossOrigin = await fetch(
    `${baseUrl}${SIDEBAR_BROWSER_DOWNLOADS_PATH}/${completed.downloadId}`,
    {
      headers: {
        Authorization: `Bearer ${bearer}`,
        Origin: "https://evil.example",
      },
    },
  );
  assert.equal(crossOrigin.status, 403);

  // 3. Unknown ID -> 404
  const unknown = await fetch(
    `${baseUrl}${SIDEBAR_BROWSER_DOWNLOADS_PATH}/00000000-0000-4000-8000-000000000000`,
    { headers: { Authorization: `Bearer ${bearer}` } },
  );
  assert.equal(unknown.status, 404);

  // 4. Path traversal attempts -> 404
  for (const badPath of [
    `${SIDEBAR_BROWSER_DOWNLOADS_PATH}/..%2F..%2Fetc%2Fpasswd`,
    `${SIDEBAR_BROWSER_DOWNLOADS_PATH}/${completed.downloadId}/extra`,
    `${SIDEBAR_BROWSER_DOWNLOADS_PATH}/../tokens.json`,
  ]) {
    const traversal = await fetch(`${baseUrl}${badPath}`, {
      headers: { Authorization: `Bearer ${bearer}` },
    });
    assert.equal(traversal.status, 404, `expected 404 for ${badPath}`);
  }

  // 5. Authenticated GET -> 200 with required attachment & security headers and exact payload
  const okRes = await fetch(`${baseUrl}${SIDEBAR_BROWSER_DOWNLOADS_PATH}/${completed.downloadId}`, {
    headers: { Authorization: `Bearer ${bearer}` },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(okRes.headers.get("cache-control"), "no-store");
  assert.equal(okRes.headers.get("content-type"), "application/octet-stream");
  const disposition = okRes.headers.get("content-disposition") ?? "";
  assert.ok(disposition.startsWith("attachment; filename="));
  assert.ok(disposition.includes("filename*=UTF-8''"));
  assert.ok(disposition.includes(encodeURIComponent("报告 sample.txt")));
  assert.equal(await okRes.text(), "authenticated-download-bytes");

  // 6. Authenticated HEAD -> 200 with Content-Length and empty body
  const headRes = await fetch(
    `${baseUrl}${SIDEBAR_BROWSER_DOWNLOADS_PATH}/${completed.downloadId}`,
    {
      method: "HEAD",
      headers: { Authorization: `Bearer ${bearer}` },
    },
  );
  assert.equal(headRes.status, 200);
  assert.equal(
    headRes.headers.get("content-length"),
    String("authenticated-download-bytes".length),
  );
  assert.equal(await headRes.text(), "");

  // 7. Expired entry -> 404 and file removed
  now += 61_000;
  const expiredRes = await fetch(
    `${baseUrl}${SIDEBAR_BROWSER_DOWNLOADS_PATH}/${completed.downloadId}`,
    { headers: { Authorization: `Bearer ${bearer}` } },
  );
  assert.equal(expiredRes.status, 404);
  const fileExists = await stat(join(downloads.filesDirectory, completed.downloadId)).then(
    () => true,
    () => false,
  );
  assert.equal(fileExists, false);
});
