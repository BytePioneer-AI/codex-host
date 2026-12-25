import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { downloadWorkspaceFile } from "../src/workspace-file-actions.ts";
import { serveWorkspaceMedia } from "../src/workspace-video.ts";
import { FakeChHost, startFakeChDebugger } from "./support/ch-host.ts";
import { startServer } from "./support/server.ts";

test("workspace media requires authentication and a local workspace, and supports byte seeking", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-workspace-video-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bytes = Buffer.from("0123456789");
  const videoName = "视频 #1.MP4";
  const audioName = "音频 #1.MP3";
  writeFileSync(join(root, videoName), bytes);
  writeFileSync(join(root, audioName), bytes);
  writeFileSync(join(root, "page.html"), "<script>alert(1)</script>");
  writeFileSync(join(root, "音频 #1.WAV"), bytes);
  writeFileSync(join(root, "audio.m4a"), bytes);
  writeFileSync(join(root, "audio.ogg"), bytes);
  writeFileSync(join(root, "audio.opus"), bytes);
  writeFileSync(join(root, "audio.flac"), bytes);
  writeFileSync(join(root, "audio.aac"), bytes);
  writeFileSync(join(root, "audio.wma"), bytes);
  writeFileSync(join(root, "empty.mp4"), "");
  const host = new FakeChHost();
  host.add("video-thread", root);
  const debug = await startFakeChDebugger(host);
  t.after(() => debug.close());
  const url = new URL(
    await startServer(
      t,
      resolve(import.meta.dirname, ".."),
      ["--import", "tsx", "src/main.ts"],
      ["--ch-cdp", debug.endpoint],
      { authenticated: true },
    ),
  );
  const headers = { authorization: `Bearer ${url.searchParams.get("token")}` };
  await fetch(new URL("/api/session/list", url), {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", origin: url.origin },
    body: JSON.stringify({
      type: "client-request",
      rpcId: "video",
      method: "session/list",
      payload: { args: {} },
    }),
  });
  const fileUrl = (route: string, path: string, sessionId = "video-thread") =>
    new URL(
      `/api/workspace-file/${route}?${new URLSearchParams({ sessionId, path, revision: "1" })}`,
      url,
    );
  for (const [route, name, contentType] of [
    ["media", audioName, "audio/mpeg"],
    ["media", "音频 #1.WAV", "audio/wav"],
    ["media", "audio.m4a", "audio/mp4"],
    ["media", "audio.ogg", "audio/ogg"],
    ["media", "audio.opus", "audio/ogg"],
    ["media", "audio.flac", "audio/flac"],
    ["media", "audio.aac", "audio/aac"],
    ["video", videoName, "video/mp4"],
  ] as const) {
    await t.test(`${route} serves ${contentType}`, async () => {
      const media = fileUrl(route, name);
      assert.equal((await fetch(media, { redirect: "manual" })).status, 401);
      const full = await fetch(media, { headers });
      assert.equal(full.status, 200);
      assert.equal(full.headers.get("content-type"), contentType);
      assert.equal(full.headers.get("content-length"), "10");
      assert.equal(full.headers.get("accept-ranges"), "bytes");
      assert.equal(full.headers.get("content-disposition"), "inline");
      assert.equal(full.headers.get("x-content-type-options"), "nosniff");
      assert.equal(full.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);
      for (const [range, start, end] of [
        ["bytes=2-5", 2, 5],
        ["bytes=7-", 7, 9],
        ["bytes=-3", 7, 9],
        ["bytes=8-999999999999999999999", 8, 9],
        ["bytes=-99", 0, 9],
      ] as const) {
        const part = await fetch(media, { headers: { ...headers, range } });
        assert.equal(part.status, 206, range);
        assert.equal(part.headers.get("content-type"), contentType);
        assert.equal(part.headers.get("content-range"), `bytes ${start}-${end}/10`);
        assert.equal(part.headers.get("content-length"), String(end - start + 1));
        assert.deepEqual(Buffer.from(await part.arrayBuffer()), bytes.subarray(start, end + 1));
      }
      for (const range of ["bytes=10-", "bytes=-0", "bytes=999999999999999999999-"]) {
        const part = await fetch(media, { headers: { ...headers, range } });
        assert.equal(part.status, 416);
        assert.equal(part.headers.get("content-range"), "bytes */10");
        assert.equal(part.headers.get("content-length"), "0");
        assert.equal((await part.arrayBuffer()).byteLength, 0);
      }
      // Unsupported/invalid ranges and conditional ranges fall back to a complete response.
      for (const extra of [
        { range: "bytes=5-2" },
        { range: "bytes=0-1,4-5" },
        { range: "items=0-1" },
        { range: "bytes=2-5", "if-range": '"old"' },
      ]) {
        const reply = await fetch(media, { headers: { ...headers, ...extra } });
        assert.equal(reply.status, 200);
        assert.deepEqual(Buffer.from(await reply.arrayBuffer()), bytes);
      }
      const head = await fetch(media, {
        method: "HEAD",
        headers: { ...headers, range: "bytes=2-5" },
      });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("content-type"), contentType);
      assert.equal(head.headers.get("content-length"), "10");
      assert.equal((await head.arrayBuffer()).byteLength, 0);
      for (const [path, id, status] of [
        [name, "unknown", 404],
        [".", "video-thread", 404],
        [`missing-${name}`, "video-thread", 404],
        ["page.html", "video-thread", 415],
      ] as const)
        assert.equal((await fetch(fileUrl(route, path, id), { headers })).status, status);
    });
  }
  const video = await fetch(fileUrl("media", videoName), { headers });
  assert.equal(video.status, 200);
  assert.equal(video.headers.get("content-type"), "video/mp4");
  assert.deepEqual(Buffer.from(await video.arrayBuffer()), bytes);
  const empty = await fetch(fileUrl("video", "empty.mp4"), {
    headers: { ...headers, range: "bytes=0-" },
  });
  assert.equal(empty.status, 416);
  assert.equal((await fetch(fileUrl("media", "audio.wma"), { headers })).status, 415);

  const download = await fetch(fileUrl("download", audioName), { headers });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "application/octet-stream");
  assert.equal(
    download.headers.get("content-disposition"),
    `attachment; filename="#1.MP3"; filename*=UTF-8''${encodeURIComponent(audioName)}`,
  );
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
});

test("streams absolute media paths across projectless/deleted-cwd sessions, rejects unknown sessions and unsafe paths", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ch-media-absolute-link-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, "workspace");
  const deletedRoot = join(directory, "deleted-workspace");
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    void serveWorkspaceMedia(request, response, url, (sessionId) => {
      if (sessionId === "projectless") return "";
      if (sessionId === "deleted-cwd") return deletedRoot;
      if (sessionId === "unknown") return undefined;
      return root;
    });
  });
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  for (const [name, contentType] of [
    ["音频 #1.mp3", "audio/mpeg"],
    ["配音 #1.WAV", "audio/wav"],
    ["语音.m4a", "audio/mp4"],
    ["语音.ogg", "audio/ogg"],
    ["语音.opus", "audio/ogg"],
    ["无损.flac", "audio/flac"],
    ["播客.aac", "audio/aac"],
    ["视频 #1.mp4", "video/mp4"],
  ] as const) {
    const file = join(directory, name);
    writeFileSync(file, "0123456789");
    const paths = process.platform === "win32" ? [file, `/${file.replaceAll("\\", "/")}`] : [file];
    for (const sessionId of ["known", "projectless", "deleted-cwd"] as const) {
      const url = new URL(base);
      url.searchParams.set("sessionId", sessionId);
      for (const path of paths) {
        url.searchParams.set("path", path);
        const preview = await fetch(url, { headers: { range: "bytes=0-3" } });
        assert.equal(preview.status, 206, `${sessionId}:${path}`);
        assert.equal(preview.headers.get("content-type"), contentType);
        assert.equal(await preview.text(), "0123");
      }
    }
  }

  const sampleFile = join(directory, "语音.m4a");
  for (const [sessionId, path] of [
    ["unknown", sampleFile],
    ["projectless", "语音.m4a"],
    ["deleted-cwd", "语音.m4a"],
    ["known", "//server/share/audio.mp3"],
    ["known", "\\\\server\\share\\audio.mp3"],
    ["known", "\\\\?\\C:\\temp\\audio.mp3"],
    ["known", `${directory}/bad\u0000.mp3`],
    ["known", `${directory}/bad\n.mp3`],
  ] as const) {
    const url = new URL(base);
    url.searchParams.set("sessionId", sessionId);
    url.searchParams.set("path", path);
    assert.equal((await fetch(url)).status, 404, `${sessionId}:${path}`);
  }
});

test("plays a 43MB sent video outside the workspace and downloads another file type", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ch-sent-attachment-media-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, "workspace");
  mkdirSync(root);
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const serve =
      url.pathname === "/download"
        ? downloadWorkspaceFile(request, response, url, () => root)
        : serveWorkspaceMedia(request, response, url, () => root);
    void serve;
  });
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const size = 43 * 1024 * 1024;
  const videoPath = join(directory, "ScreenRecording_12-04.mp4");
  const video = await open(videoPath, "w");
  await video.write(Buffer.from("mp4!"), 0, 4, 0);
  await video.write(Buffer.from("end!"), 0, 4, size - 4);
  await video.close();
  const notesPath = join(directory, "notes.zip");
  writeFileSync(notesPath, Buffer.from("PK\u0003\u0004zip"));

  const media = new URL("/media", base);
  media.searchParams.set("sessionId", "thread");
  media.searchParams.set("path", videoPath);
  const head = await fetch(media, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "video/mp4");
  assert.equal(head.headers.get("content-length"), String(size));
  assert.equal(head.headers.get("accept-ranges"), "bytes");
  const opening = await fetch(media, { headers: { range: "bytes=0-3" } });
  assert.equal(opening.status, 206);
  assert.equal(opening.headers.get("content-range"), `bytes 0-3/${size}`);
  assert.equal(await opening.text(), "mp4!");
  const ending = await fetch(media, { headers: { range: `bytes=${size - 4}-${size - 1}` } });
  assert.equal(ending.status, 206);
  assert.equal(ending.headers.get("content-range"), `bytes ${size - 4}-${size - 1}/${size}`);
  assert.equal(await ending.text(), "end!");

  media.searchParams.set("path", notesPath);
  assert.equal((await fetch(media)).status, 415);
  const download = new URL("/download", base);
  download.searchParams.set("sessionId", "thread");
  download.searchParams.set("path", notesPath);
  const saved = await fetch(download);
  assert.equal(saved.status, 200);
  assert.equal(saved.headers.get("content-type"), "application/octet-stream");
  assert.match(saved.headers.get("content-disposition") ?? "", /^attachment;/u);
  assert.equal(await saved.text(), "PK\u0003\u0004zip");
});

test("warms uncached local session workspaces on demand for media, download, and download-ticket HTTP routes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-workspace-cold-http-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clipBytes = Buffer.from("cold-mp4-bytes");
  const docBytes = Buffer.from("cold-doc-bytes");
  writeFileSync(join(root, "clip.mp4"), clipBytes);
  writeFileSync(join(root, "doc.txt"), docBytes);

  const host = new FakeChHost();
  host.add("cold-media-thread", root);
  host.add("cold-download-thread", root);
  host.add("cold-ticket-thread", root);
  const debug = await startFakeChDebugger(host);
  t.after(() => debug.close());

  const url = new URL(
    await startServer(
      t,
      resolve(import.meta.dirname, ".."),
      ["--import", "tsx", "src/main.ts"],
      ["--ch-cdp", debug.endpoint],
      { authenticated: true },
    ),
  );
  const headers = { authorization: `Bearer ${url.searchParams.get("token")}` };

  // Deliberately skip session/list to simulate a cold reload opening a hidden group member's files.
  const mediaRes = await fetch(
    new URL(
      `/api/workspace-file/media?${new URLSearchParams({ sessionId: "cold-media-thread", path: "clip.mp4" })}`,
      url,
    ),
    { headers },
  );
  assert.equal(mediaRes.status, 200);
  assert.equal(mediaRes.headers.get("content-type"), "video/mp4");
  assert.deepEqual(Buffer.from(await mediaRes.arrayBuffer()), clipBytes);

  const downloadRes = await fetch(
    new URL(
      `/api/workspace-file/download?${new URLSearchParams({ sessionId: "cold-download-thread", path: "doc.txt" })}`,
      url,
    ),
    { headers },
  );
  assert.equal(downloadRes.status, 200);
  assert.deepEqual(Buffer.from(await downloadRes.arrayBuffer()), docBytes);

  const ticketRes = await fetch(new URL("/api/workspace-file/download-ticket", url), {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", origin: url.origin },
    body: JSON.stringify({ sessionId: "cold-ticket-thread", path: "doc.txt" }),
  });
  assert.equal(ticketRes.status, 200);
  const ticketPayload = (await ticketRes.json()) as { ticket: string; name: string; size: number };
  assert.equal(ticketPayload.name, "doc.txt");
  assert.equal(ticketPayload.size, docBytes.length);

  const ticketDownloadRes = await fetch(
    new URL(
      `/api/workspace-file/download?${new URLSearchParams({ ticket: ticketPayload.ticket })}`,
      url,
    ),
  );
  assert.equal(ticketDownloadRes.status, 200);
  assert.deepEqual(Buffer.from(await ticketDownloadRes.arrayBuffer()), docBytes);
});
