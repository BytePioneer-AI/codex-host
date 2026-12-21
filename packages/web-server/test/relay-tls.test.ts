import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { connect as connectHttp2, createServer as createHttp2Server } from "node:http2";
import { createServer as createNetServer, type Socket } from "node:net";
import { Duplex } from "node:stream";
import { connect, createSecureContext, type ConnectionOptions } from "node:tls";
import { it, type TestContext } from "node:test";
import { headers } from "@codexhost/remote-relay/protocol";
import { RelayTls, RELAY_TLS_HANDSHAKE_TIMEOUT_MS } from "../src/remote-relay/tls.ts";
import { RequestTrust } from "../src/request-trust.ts";
import { credentials } from "./support/relay.ts";

async function fixture(t: TestContext, halfCloseTimeoutMs?: number, handshakeTimeoutMs?: number) {
  const http = createServer();
  const trust = new RequestTrust(undefined);
  const tls = new RelayTls(http, trust, halfCloseTimeoutMs, handshakeTimeoutMs);
  const server = createHttp2Server();
  const serverStreams: Array<import("node:http2").ServerHttp2Stream> = [];
  server.on("stream", (stream) => {
    serverStreams.push(stream);
    stream.on("error", () => stream.destroy());
    stream.respond({ ":status": 200 });
    tls.accept(stream, { [headers.clientAddress]: "198.51.100.23" }, "phone.relay.test");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const session = connectHttp2(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
  const phones: Array<ReturnType<typeof connect>> = [];
  t.after(async () => {
    for (const phone of phones) phone.destroy();
    session.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const stream = () => session.request({ ":method": "POST", ":path": "/" });
  const phone = (options: ConnectionOptions = {}) => {
    const socket = connect({
      socket: stream(),
      servername: "phone.relay.test",
      ALPNProtocols: ["acme-tls/1"],
      rejectUnauthorized: false,
      ...options,
    });
    phones.push(socket);
    return socket;
  };
  return { tls, phone, stream, http, trust, serverStreams };
}

it("multiplexes relay requests with socket trust and response finish callbacks", async (t) => {
  const f = await fixture(t);
  f.tls.useCertificate(createSecureContext(credentials));
  let finished = 0;
  const sockets = new Set();
  f.http.on("request", (request, response) => {
    assert.equal(request.httpVersion, "2.0");
    assert.equal(f.trust.secure(request), true);
    assert.equal(f.trust.sameOrigin(request), true);
    assert.equal(f.trust.clientAddress(request), "198.51.100.23");
    assert.equal(f.trust.relaySockets.get(request.socket)?.origin, "https://phone.relay.test");
    sockets.add(request.socket);
    response.once("finish", () => finished++);
    response.write("first");
    setTimeout(() => response.end("last"), 25);
  });
  const socket = f.phone({ ALPNProtocols: ["h2", "http/1.1"] });
  await once(socket, "secureConnect");
  assert.equal(socket.alpnProtocol, "h2");
  const session = connectHttp2("https://phone.relay.test", { createConnection: () => socket });
  t.after(() => session.destroy());
  const settings = await once(session, "remoteSettings");
  assert.equal(settings[0].enableConnectProtocol, false);
  await Promise.all(
    Array.from({ length: 12 }, async () => {
      const request = session.request({
        ":path": "/",
        origin: "https://phone.relay.test",
        "x-forwarded-for": "127.0.0.1",
      });
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (part) => (body += part));
      await once(request, "end");
      assert.equal(body, "firstlast");
    }),
  );
  assert.equal(sockets.size, 12, "each h2 stream has its own trusted socket proxy");
  assert.equal(finished, 12);
});

it("serves the same challenge concurrently with TLS 1.2/1.3 and case-insensitive SNI", async (t) => {
  const f = await fixture(t);
  f.tls.setChallenge("phone.relay.test", credentials.cert, credentials.key);
  await Promise.all(
    ["TLSv1.2", "TLSv1.3"].flatMap((version) =>
      Array.from({ length: 3 }, async () => {
        const phone = f.phone({
          servername: "PHONE.RELAY.TEST",
          maxVersion: version as "TLSv1.2" | "TLSv1.3",
        });
        const ended = once(phone, "end");
        await once(phone, "secureConnect");
        assert.equal(phone.alpnProtocol, "acme-tls/1");
        assert.equal(phone.getProtocol(), version);
        phone.resume();
        await ended;
        phone.destroy();
      }),
    ),
  );
  assert.equal(f.tls.available, false);
});

it("closes missing/mismatched challenges and ordinary connections without a certificate", async (t) => {
  const f = await fixture(t);
  await assert.rejects(once(f.phone(), "secureConnect"));
  f.tls.setChallenge("phone.relay.test", credentials.cert, credentials.key);
  await assert.rejects(once(f.phone({ servername: "other.relay.test" }), "secureConnect"));
  await assert.rejects(once(f.phone({ ALPNProtocols: ["http/1.1"] }), "secureConnect"));
  await assert.rejects(
    once(f.phone({ ALPNProtocols: ["acme-tls/1", "http/1.1"] }), "secureConnect"),
  );
  f.tls.clearChallenge();
  await assert.rejects(once(f.phone(), "secureConnect"));
});

it(
  "closes a half ClientHello after the shared ten-second deadline",
  { timeout: 5_000 },
  async (t) => {
    assert.equal(RELAY_TLS_HANDSHAKE_TIMEOUT_MS, 10_000);
    const handshakeTimeoutMs = 500;
    const f = await fixture(t, undefined, handshakeTimeoutMs);
    let capture!: (bytes: Buffer) => void;
    const hello = new Promise<Buffer>((resolve) => {
      capture = resolve;
    });
    const transport = new Duplex({
      read() {},
      write(bytes, _encoding, callback) {
        capture(bytes);
        callback();
      },
    });
    const phone = connect({ socket: transport, servername: "phone.relay.test" });
    phone.on("error", () => {});
    t.after(() => phone.destroy());
    const bytes = await hello;
    const start = performance.now();
    const stream = f.stream();
    stream.on("error", () => {});
    const closed = once(stream, "close");
    await once(stream, "response");
    const serverStream = f.serverStreams.at(-1)!;
    const receivedHalfHello = new Promise<void>((resolve) => {
      serverStream.once("data", () => resolve());
    });
    stream.write(bytes.subarray(0, Math.floor(bytes.length / 2)));
    await receivedHalfHello;
    assert.equal(serverStream.destroyed, false);
    await closed;
    assert.ok(performance.now() - start >= handshakeTimeoutMs - 5);
  },
);

it("delivers >200 KB HTTP/1.1 Connection: close responses over a 64 KiB HTTP/2 relay stream without truncation", async (t) => {
  const f = await fixture(t);
  f.tls.useCertificate(createSecureContext(credentials));
  const payload = Buffer.from(JSON.stringify({ snapshot: "x".repeat(240 * 1024) }));
  f.http.on("request", async (request, response) => {
    for await (const _chunk of request) {
      // Drain POST request body before responding.
    }
    response.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(payload.length),
    });
    response.end(payload);
  });

  // Real TCP <-> HTTP/2 relay forwarder using the default 65,535-byte HTTP/2 initial window and
  // the same `stream.on("aborted", abort)` teardown semantics as @codexhost/remote-relay.
  let clientStreamAborted = false;
  const tcpSockets = new Set<Socket>();
  const tcpEntry = createNetServer((tcpSocket) => {
    tcpSockets.add(tcpSocket);
    tcpSocket.once("close", () => tcpSockets.delete(tcpSocket));
    const relayStream = f.stream();
    const abort = () => {
      tcpSocket.destroy();
      relayStream.destroy();
    };
    tcpSocket.on("error", abort);
    relayStream.on("error", abort);
    relayStream.on("aborted", () => {
      clientStreamAborted = true;
      abort();
    });
    relayStream.once("close", () => {
      if (relayStream.rstCode !== 0) abort();
    });
    tcpSocket.once("close", () => {
      if (!tcpSocket.readableEnded || !tcpSocket.writableFinished) relayStream.destroy();
    });
    tcpSocket.pipe(relayStream);

    // Pace relay -> client delivery in 16 KiB slices to model WAN/rate-limit backpressure so
    // unread bytes remain buffered when the host finishes writing the HTTP/1.1 response.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let blocked = false;
    const pump = () => {
      if (timer || blocked || relayStream.destroyed || tcpSocket.destroyed) return;
      if (relayStream.readableLength > 0) {
        timer = setTimeout(() => {
          timer = undefined;
          if (relayStream.destroyed || tcpSocket.destroyed) return;
          const size = Math.min(relayStream.readableLength, 16 * 1024);
          if (size === 0) return;
          const chunk = relayStream.read(size) as Buffer | null;
          if (!chunk) return;
          blocked = !tcpSocket.write(chunk);
          if (!blocked) pump();
        }, 2);
        return;
      }
      relayStream.read(0);
    };
    relayStream.on("readable", pump);
    tcpSocket.on("drain", () => {
      blocked = false;
      pump();
    });
    relayStream.once("end", () => tcpSocket.end());
    relayStream.once("close", () => clearTimeout(timer));
    tcpSocket.once("close", () => clearTimeout(timer));
    pump();
  });
  tcpEntry.listen(0, "127.0.0.1");
  await once(tcpEntry, "listening");
  t.after(async () => {
    for (const socket of tcpSockets) socket.destroy();
    await new Promise<void>((resolve) => tcpEntry.close(() => resolve()));
  });

  const entryPort = (tcpEntry.address() as { port: number }).port;
  const reqBody = Buffer.from(JSON.stringify({ threadId: "t-large", truncateToolOutput: true }));
  const agent = new HttpsAgent({ keepAlive: false });
  t.after(() => agent.destroy());

  const received = await new Promise<Buffer>((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: "127.0.0.1",
        port: entryPort,
        servername: "phone.relay.test",
        path: "/api/ch/v1/snapshot",
        method: "POST",
        agent,
        headers: {
          host: "phone.relay.test",
          "content-type": "application/json",
          "content-length": String(reqBody.length),
          connection: "close",
        },
        rejectUnauthorized: false,
        ALPNProtocols: ["http/1.1"],
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("aborted", () => reject(new Error("response aborted before completion")));
        res.on("error", reject);
        res.on("end", () => {
          assert.equal(res.statusCode, 200);
          resolve(Buffer.concat(chunks));
        });
      },
    );
    req.on("error", reject);
    req.end(reqBody);
  });

  assert.equal(clientStreamAborted, false, "relay HTTP/2 stream must not be reset on normal close");
  assert.equal(received.length, payload.length);
  assert.deepEqual(received, payload);
});

it("destroys aborted streams promptly and reaps half-closed streams when the peer never sends EOF", async (t) => {
  const f = await fixture(t, 120);
  f.tls.useCertificate(createSecureContext(credentials));
  f.http.on("request", (request, response) => {
    if (request.url === "/abort") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.write("partial");
      setTimeout(() => response.destroy(), 10);
      return;
    }
    response.writeHead(200, { "content-type": "text/plain", "content-length": "2" });
    response.end("ok");
  });

  // 1. Server-side abnormal response.destroy() closes the underlying HTTP/2 stream immediately.
  const abortClientStream = f.stream();
  abortClientStream.on("error", () => {});
  const abortTls = connect({
    socket: abortClientStream,
    servername: "phone.relay.test",
    ALPNProtocols: ["http/1.1"],
    rejectUnauthorized: false,
  });
  abortTls.on("error", () => {});
  t.after(() => abortTls.destroy());
  await once(abortTls, "secureConnect");
  const abortServerStream = f.serverStreams.at(-1)!;
  const abortClosed = once(abortServerStream, "close");
  abortTls.write("GET /abort HTTP/1.1\r\nHost: phone.relay.test\r\nConnection: close\r\n\r\n");
  abortTls.resume();
  await abortClosed;
  assert.equal(abortServerStream.destroyed, true);

  // 2. Half-closed peer that reads the full response but never sends EOF is reaped after timeout.
  const lingerClientStream = f.stream();
  lingerClientStream.on("error", () => {});
  const lingerTls = connect({
    socket: lingerClientStream,
    servername: "phone.relay.test",
    ALPNProtocols: ["http/1.1"],
    rejectUnauthorized: false,
    allowHalfOpen: true,
  });
  lingerTls.on("error", () => {});
  t.after(() => lingerTls.destroy());
  await once(lingerTls, "secureConnect");
  const lingerServerStream = f.serverStreams.at(-1)!;
  const lingerClosed = once(lingerServerStream, "close");
  let responseText = "";
  lingerTls.setEncoding("utf8");
  lingerTls.on("data", (chunk: string) => {
    responseText += chunk;
  });
  lingerTls.write("GET /ok HTTP/1.1\r\nHost: phone.relay.test\r\nConnection: close\r\n\r\n");
  await once(lingerTls, "end");
  assert.match(responseText, /\r\n\r\nok$/);
  await lingerClosed;
  assert.equal(lingerServerStream.destroyed, true);
});
