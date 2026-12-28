import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import {
  closeVoiceConnection,
  openVoiceConnection,
  postVoiceAudio,
} from "../src/voice-connection.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  await closeVoiceConnection();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function listen() {
  let sockets = 0;
  let broken = false;
  let held: Promise<void> | undefined;
  const uploads: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("latin1").on("data", (chunk: string) => (body += chunk));
    request.on("end", () => {
      if (request.method === "GET") return response.writeHead(405).end("no");
      if (broken) {
        broken = false;
        return request.socket.destroy();
      }
      uploads.push(body);
      void Promise.resolve(held).then(() => response.end(JSON.stringify({ text: "ok" })));
    });
  });
  server.on("connection", () => (sockets += 1));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}/`,
    sockets: () => sockets,
    uploads,
    breakNextUpload: () => (broken = true),
    holdUploads: () => {
      const gate = Promise.withResolvers<void>();
      held = gate.promise;
      return gate.resolve;
    },
  };
}

const audio = new Blob(["audio-bytes"], { type: "audio/webm" });
const post = (url: string) =>
  postVoiceAudio(url, audio, "voice.webm", {
    headers: {},
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });

it("uploads over the connection opened when recording started", async () => {
  const { url, sockets, uploads } = await listen();
  await openVoiceConnection(url, {}, {});
  expect(await (await post(url)).json()).toEqual({ text: "ok" });
  expect(uploads[0]).toContain('filename="voice.webm"');
  expect(uploads[0]).toContain("audio-bytes");
  expect(sockets()).toBe(1);
});

it("does not disturb a transcription when another recording starts", async () => {
  const { url, uploads, holdUploads } = await listen();
  await openVoiceConnection(url, {}, {});
  const release = holdUploads();
  const first = post(url);
  await expect.poll(() => uploads.length).toBe(1);
  await openVoiceConnection(url, {}, {});
  await closeVoiceConnection();
  release();
  expect(await (await first).json()).toEqual({ text: "ok" });
  expect(uploads).toHaveLength(1);
});

it("sends again on a fresh connection when the prepared one breaks", async () => {
  const { url, sockets, uploads, breakNextUpload } = await listen();
  await openVoiceConnection(url, {}, {});
  breakNextUpload();
  expect(await (await post(url)).json()).toEqual({ text: "ok" });
  expect(uploads).toHaveLength(1);
  expect(sockets()).toBe(2);
});

it("does not repeat an ordinary failure or depend on a failed preparation", async () => {
  await openVoiceConnection("http://127.0.0.1:1/", {}, {});
  const { url, uploads, breakNextUpload } = await listen();
  breakNextUpload();
  await expect(post(url)).rejects.toThrow();
  expect(uploads).toHaveLength(0);
  expect(await (await post(url)).json()).toEqual({ text: "ok" });
});
