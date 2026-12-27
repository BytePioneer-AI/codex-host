import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  HibernateNotificationBridge,
  normalizeSseChunk,
  type HibernateNotificationEvent,
} from "../../src/main/core/hibernate-notifications.js";

function createChunkedSseServer(chunks: readonly string[]) {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.flushHeaders();
    let index = 0;
    const sendNext = () => {
      if (res.destroyed || index >= chunks.length) return;
      res.write(chunks[index]!);
      index += 1;
      setImmediate(sendNext);
    };
    sendNext();
  });
  return server;
}

describe("normalizeSseChunk", () => {
  it("preserves pendingCr across empty chunks, consecutive CRs, and lone CRs", () => {
    expect(normalizeSseChunk("", true)).toEqual({ text: "", pendingCr: true });
    expect(normalizeSseChunk("\r", true)).toEqual({ text: "\n", pendingCr: true });
    expect(normalizeSseChunk("\n", true)).toEqual({ text: "\n", pendingCr: false });
    expect(normalizeSseChunk("data", true)).toEqual({ text: "\ndata", pendingCr: false });
    expect(normalizeSseChunk("a\r\nb\rc\r", false)).toEqual({
      text: "a\nb\nc",
      pendingCr: true,
    });
  });
});

describe("HibernateNotificationBridge SSE CRLF framing", () => {
  it("handles ready and notification frames split between CR and LF", async () => {
    const server = createChunkedSseServer([
      'event: ready\r\ndata: {"cursor":"e1:1"}\r\n\r',
      '\nevent: notification\r\ndata: {"eventId":"evt-1","cursor":"e1:2","message":{"title":"A","body":"one","kind":"turn"}}\r\n\r',
      "\nevent: notification\r",
      '\ndata: {"eventId":"evt-2","cursor":"e1:3","message":{"title":"B","body":"two","kind":"turn"}}\r\n\r\n',
    ]);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const events: HibernateNotificationEvent[] = [];
    const bridge = new HibernateNotificationBridge({
      onNotification: (event) => events.push(event),
      handshakeTimeoutMs: 2_000,
    });
    try {
      const handshake = await bridge.start(`http://127.0.0.1:${port}/?token=test-token`);
      assert.equal(handshake.ok, true);
      if (handshake.ok) {
        assert.equal(handshake.event, "ready");
        assert.equal(handshake.cursor, "e1:1");
      }
      await expect
        .poll(
          () =>
            events.map((event) => [
              event.eventId,
              event.cursor,
              event.message.title,
              event.message.body,
            ]),
          { timeout: 2_000 },
        )
        .toEqual([
          ["evt-1", "e1:2", "A", "one"],
          ["evt-2", "e1:3", "B", "two"],
        ]);
    } finally {
      bridge.stop();
      server.close();
    }
  });

  it("delivers all frames without drops or duplicates when sent byte-by-byte with mixed line endings", async () => {
    const payload = [
      'event: ready\r\ndata: {"cursor":"e2:10"}\r\n\r\n',
      'event: reset\rdata: {"cursor":"e2:11"}\r\r',
      'event: notification\ndata: {"eventId":"evt-12","cursor":"e2:12","message":{"title":"Mix","body":"lf","kind":"approval"}}\n\n',
      'event: notification\r\ndata: {"eventId":"evt-13","cursor":"e2:13","message":{"title":"Crlf","body":"ok","kind":"question"}}\r\n\r\n',
    ].join("");
    const server = createChunkedSseServer([...payload]);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const events: HibernateNotificationEvent[] = [];
    const bridge = new HibernateNotificationBridge({
      onNotification: (event) => events.push(event),
      handshakeTimeoutMs: 3_000,
    });
    try {
      const handshake = await bridge.start(`http://127.0.0.1:${port}/?token=test-token`);
      assert.equal(handshake.ok, true);
      await expect
        .poll(
          () =>
            events.map((event) => [
              event.eventId,
              event.cursor,
              event.message.title,
              event.message.body,
            ]),
          { timeout: 3_000 },
        )
        .toEqual([
          ["evt-12", "e2:12", "Mix", "lf"],
          ["evt-13", "e2:13", "Crlf", "ok"],
        ]);
    } finally {
      bridge.stop();
      server.close();
    }
  });
});
