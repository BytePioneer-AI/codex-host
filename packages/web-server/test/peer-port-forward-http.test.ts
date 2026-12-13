import assert from "node:assert/strict";
import { it } from "node:test";
import {
  PeerHttpForwardRewriter,
  rewriteHttpRequestHead,
  rewriteHttpResponseHead,
  stripEmbedBlockingCsp,
  type PortMapEntry,
} from "../src/peer-port-forward-http.ts";

function concatChunks(chunks: readonly Buffer[]): Buffer {
  return Buffer.concat(chunks);
}

it("rewrites upstream Host, Origin, and Referer when remapped and leaves external hosts untouched", () => {
  const mappings: PortMapEntry[] = [{ localPort: 54321, remotePort: 5173 }];
  const raw = Buffer.from(
    [
      "GET /app HTTP/1.1",
      "Host: 127.0.0.1:54321",
      "Origin: http://127.0.0.1:54321",
      "Referer: http://localhost:54321/dashboard?tab=1",
      "X-Other: http://127.0.0.1:54321",
    ].join("\r\n"),
    "latin1",
  );

  const rewritten = rewriteHttpRequestHead(raw, 54321, 5173, mappings);
  const text = rewritten.head.toString("latin1");
  assert.match(text, /Host: 127\.0\.0\.1:5173\r\n/);
  assert.match(text, /Origin: http:\/\/127\.0\.0\.1:5173\r\n/);
  assert.match(text, /Referer: http:\/\/localhost:5173\/dashboard\?tab=1\r\n/);
  assert.match(text, /X-Other: http:\/\/127\.0\.0\.1:54321\r\n/);

  const externalRaw = Buffer.from(
    [
      "GET / HTTP/1.1",
      "Host: example.com:54321",
      "Origin: https://example.com:54321",
      "Referer: https://example.com:54321/path",
    ].join("\r\n"),
    "latin1",
  );
  const externalText = rewriteHttpRequestHead(externalRaw, 54321, 5173, mappings).head.toString(
    "latin1",
  );
  assert.match(externalText, /Host: example\.com:54321\r\n/);
  assert.match(externalText, /Origin: https:\/\/example\.com:54321\r\n/);
  assert.match(externalText, /Referer: https:\/\/example\.com:54321\/path\r\n/);
});

it("strips X-Frame-Options and CSP frame-ancestors while keeping other CSP directives and rewriting ACAO/Location", () => {
  assert.equal(stripEmbedBlockingCsp("frame-ancestors 'none'"), undefined);
  assert.equal(
    stripEmbedBlockingCsp(
      "default-src 'self'; frame-ancestors 'self' https://foo.test; img-src data:",
    ),
    "default-src 'self'; img-src data:",
  );
  assert.equal(
    stripEmbedBlockingCsp("FRAME-ANCESTORS 'none', default-src 'self'; script-src 'unsafe-inline'"),
    "default-src 'self'; script-src 'unsafe-inline'",
  );

  const mappings: PortMapEntry[] = [{ localPort: 54321, remotePort: 3000 }];
  const raw = Buffer.from(
    [
      "HTTP/1.1 302 Found",
      "X-Frame-Options: SAMEORIGIN",
      "Content-Security-Policy: default-src 'self'; frame-ancestors 'none'; style-src 'unsafe-inline'",
      "Content-Security-Policy-Report-Only: frame-ancestors 'self'",
      "Access-Control-Allow-Origin: http://localhost:3000",
      "Location: http://127.0.0.1:3000/login?next=/home",
      "Content-Length: 0",
    ].join("\r\n"),
    "latin1",
  );

  const rewritten = rewriteHttpResponseHead(raw, mappings);
  const text = rewritten.head.toString("latin1");
  assert.equal(rewritten.status, 302);
  assert.equal(/x-frame-options/iu.test(text), false);
  assert.equal(/frame-ancestors/iu.test(text), false);
  assert.equal(/content-security-policy-report-only/iu.test(text), false);
  assert.match(text, /Content-Security-Policy: default-src 'self'; style-src 'unsafe-inline'\r\n/);
  assert.match(text, /Access-Control-Allow-Origin: http:\/\/localhost:54321\r\n/);
  assert.match(text, /Location: http:\/\/127\.0\.0\.1:54321\/login\?next=\/home\r\n/);
});

it("preserves HTTP/1.1 keep-alive synchronization across HEAD, 100 Continue, 204, and chunked responses", () => {
  const mappings: PortMapEntry[] = [{ localPort: 55000, remotePort: 8080 }];
  const rewriter = new PeerHttpForwardRewriter(55000, 8080, () => mappings);

  // Send HEAD, POST (chunked), GET (204), GET (chunked) over one keep-alive connection.
  const reqStream = Buffer.from(
    [
      "HEAD /check HTTP/1.1\r\nHost: 127.0.0.1:55000\r\n\r\n",
      "POST /upload HTTP/1.1\r\nHost: 127.0.0.1:55000\r\nExpect: 100-continue\r\nContent-Length: 5\r\n\r\nhello",
      "GET /empty HTTP/1.1\r\nHost: 127.0.0.1:55000\r\n\r\n",
      "GET /stream HTTP/1.1\r\nHost: 127.0.0.1:55000\r\n\r\n",
    ].join(""),
    "latin1",
  );
  const reqOut: Buffer[] = [];
  for (let i = 0; i < reqStream.length; i += 7) {
    reqOut.push(...rewriter.clientToRemote(reqStream.subarray(i, i + 7)));
  }
  const reqText = concatChunks(reqOut).toString("latin1");
  assert.equal((reqText.match(/Host: 127\.0\.0\.1:8080\r\n/gu) ?? []).length, 4);

  const resStream = Buffer.from(
    [
      // HEAD response has Content-Length: 999 but no body!
      "HTTP/1.1 200 OK\r\nX-Frame-Options: DENY\r\nContent-Length: 999\r\n\r\n",
      // 100 Continue interim + 200 final for POST
      "HTTP/1.1 100 Continue\r\n\r\n",
      "HTTP/1.1 200 OK\r\nLocation: http://127.0.0.1:8080/done\r\nContent-Length: 2\r\n\r\nok",
      // 204 No Content
      "HTTP/1.1 204 No Content\r\nX-Frame-Options: SAMEORIGIN\r\n\r\n",
      // Chunked response with trailer
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nX-Frame-Options: DENY\r\n\r\n5;ext=1\r\nworld\r\n0\r\nX-Trailer: 1\r\n\r\n",
    ].join(""),
    "latin1",
  );
  const resOut: Buffer[] = [];
  for (let i = 0; i < resStream.length; i += 5) {
    resOut.push(...rewriter.remoteToClient(resStream.subarray(i, i + 5)));
  }
  const resText = concatChunks(resOut).toString("latin1");
  assert.equal(/x-frame-options/iu.test(resText), false);
  assert.match(resText, /Location: http:\/\/127\.0\.0\.1:55000\/done\r\n/);
  assert.match(resText, /5;ext=1\r\nworld\r\n0\r\nX-Trailer: 1\r\n\r\n/);
});

it("rewrites WebSocket upgrade handshake then switches to raw binary passthrough", () => {
  const mappings: PortMapEntry[] = [{ localPort: 56000, remotePort: 5173 }];
  const rewriter = new PeerHttpForwardRewriter(56000, 5173, () => mappings);

  const upgradeReq = Buffer.from(
    [
      "GET /hmr HTTP/1.1",
      "Host: localhost:56000",
      "Origin: http://localhost:56000",
      "Connection: Upgrade",
      "Upgrade: websocket",
      "",
      "",
    ].join("\r\n"),
    "latin1",
  );
  const wsClientBytes = Buffer.from([
    0x81, 0x85, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99,
  ]);
  const clientOut = concatChunks([
    ...rewriter.clientToRemote(upgradeReq),
    ...rewriter.clientToRemote(wsClientBytes),
  ]);
  assert.match(clientOut.toString("latin1"), /Host: localhost:5173\r\n/);
  assert.match(clientOut.toString("latin1"), /Origin: http:\/\/localhost:5173\r\n/);
  assert.deepEqual(clientOut.subarray(clientOut.length - wsClientBytes.length), wsClientBytes);

  const upgradeRes = Buffer.from(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
    "latin1",
  );
  const wsServerBytes = Buffer.from([0x82, 0x04, 0xde, 0xad, 0xbe, 0xef]);
  const serverOut = concatChunks([
    ...rewriter.remoteToClient(upgradeRes),
    ...rewriter.remoteToClient(wsServerBytes),
  ]);
  assert.deepEqual(serverOut.subarray(serverOut.length - wsServerBytes.length), wsServerBytes);
});

it("passes TLS and non-HTTP TCP payloads through unchanged", () => {
  const rewriter = new PeerHttpForwardRewriter(57000, 5173, () => [
    { localPort: 57000, remotePort: 5173 },
  ]);
  const tlsClientHello = Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 0x01, 0x02, 0x03, 0x04, 0x05]);
  const out = concatChunks(rewriter.clientToRemote(tlsClientHello));
  assert.deepEqual(out, tlsClientHello);
});

it("falls back safely to passthrough when HTTP headers exceed 64 KiB", () => {
  const rewriter = new PeerHttpForwardRewriter(58000, 5173, () => [
    { localPort: 58000, remotePort: 5173 },
  ]);
  const hugeHeader = Buffer.from(
    `GET / HTTP/1.1\r\nHost: 127.0.0.1:58000\r\nX-Big: ${"a".repeat(70 * 1024)}\r\n\r\n`,
    "latin1",
  );
  const out = concatChunks([
    ...rewriter.clientToRemote(hugeHeader.subarray(0, 40 * 1024)),
    ...rewriter.clientToRemote(hugeHeader.subarray(40 * 1024)),
  ]);
  assert.deepEqual(out, hugeHeader);
});

it("rewrites IPv6 [::1] redirects to 127.0.0.1 and keeps HTTP rewriting after a rejected Upgrade", () => {
  const mappings: PortMapEntry[] = [
    { localPort: 5173, remotePort: 5173, remoteHost: "::1" },
    { localPort: 56001, remotePort: 3000, remoteHost: "127.0.0.1" },
    { localPort: 56002, remotePort: 3000, remoteHost: "::1" },
  ];
  const ipv6Redirect = rewriteHttpResponseHead(
    Buffer.from(
      ["HTTP/1.1 302 Found", "Location: http://[::1]:5173/login", "Content-Length: 0"].join("\r\n"),
      "latin1",
    ),
    mappings,
    mappings[0],
  );
  assert.match(
    ipv6Redirect.head.toString("latin1"),
    /Location: http:\/\/127\.0\.0\.1:5173\/login\r\n/,
  );

  // Disambiguate IPv4 vs IPv6 services sharing the same remote port.
  const ipv6Remapped = rewriteHttpResponseHead(
    Buffer.from(
      ["HTTP/1.1 302 Found", "Location: http://[::1]:3000/next", "Content-Length: 0"].join("\r\n"),
      "latin1",
    ),
    mappings,
    mappings[2],
  );
  assert.match(
    ipv6Remapped.head.toString("latin1"),
    /Location: http:\/\/127\.0\.0\.1:56002\/next\r\n/,
  );

  // Rejected Upgrade (200 OK) preserves Keep-Alive HTTP request rewriting on the same socket.
  const rewriter = new PeerHttpForwardRewriter(56001, 3000, () => mappings, "127.0.0.1");
  const req1 = Buffer.from(
    [
      "GET /probe HTTP/1.1",
      "Host: 127.0.0.1:56001",
      "Connection: Upgrade",
      "Upgrade: h2c",
      "",
      "",
    ].join("\r\n"),
    "latin1",
  );
  const res1 = Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok", "latin1");
  const req2 = Buffer.from("GET /after HTTP/1.1\r\nHost: 127.0.0.1:56001\r\n\r\n", "latin1");

  const out1 = concatChunks(rewriter.clientToRemote(req1)).toString("latin1");
  assert.match(out1, /Host: 127\.0\.0\.1:3000\r\n/);
  rewriter.remoteToClient(res1);
  const out2 = concatChunks(rewriter.clientToRemote(req2)).toString("latin1");
  assert.match(out2, /Host: 127\.0\.0\.1:3000\r\n/);
});
