import assert from "node:assert/strict";
import { it } from "node:test";
import { createForwardFilter, type PortMapEntry } from "../src/peer-port-forward-http.ts";

const primary = { localPort: 55000, remotePort: 8080, remoteHost: "127.0.0.1" };
const get = "GET / HTTP/1.1\r\nHost: localhost:55000\r\n\r\n";
const mapped = get.replace("55000", "8080");
const deny = "X-Frame-Options: DENY\r\n";
const empty = `HTTP/1.1 204 No Content\r\n${deny}\r\n`;

function connection(active: PortMapEntry = primary, others: PortMapEntry[] = []) {
  const filter = createForwardFilter(active, () => [active, ...others]);
  function feed(push: (data: Buffer) => Buffer[]) {
    return (text: string, width = Infinity) => {
      const bytes = Buffer.from(text, "latin1");
      const output: Buffer[] = [];
      for (let i = 0; i < bytes.length; i += width) {
        output.push(...push(bytes.subarray(i, i + width)));
      }
      return Buffer.concat(output).toString("latin1");
    };
  }
  return {
    ...filter,
    send: feed(filter.clientToRemote),
    reply: feed(filter.remoteToClient),
    drainClient: () => Buffer.concat(filter.drainClientToRemote()).toString("latin1"),
  };
}

it("changes only mapped authorities and preserves path bytes, exact origins and unrelated fields", () => {
  const c = connection(primary, [{ localPort: 443, remotePort: 8443 }]);
  const request = [
    "OPTIONS * HTTP/1.1",
    "hOsT: 127.0.0.1:55000",
    "Origin: https://ui.localhost",
    "Referer: http://localhost:55000/a/../b/%2f/?q=+%20#frag",
    "X-Other: http://localhost:55000",
    "",
    "",
  ].join("\r\n");
  assert.equal(
    c.send(request, 1),
    request
      .replace("127.0.0.1:55000", "127.0.0.1:8080")
      .replace("ui.localhost", "ui.localhost:8443")
      .replace("55000/a", "8080/a"),
  );
  for (const host of ["localhost.example", "example.com", "127.0.0.2", "127.1", "user@localhost"]) {
    const external = `GET / HTTP/1.1\r\nHost: ${host}:55000\r\nReferer: http://${host}:55000/\r\nOrigin: http://localhost:55000/\r\n\r\n`;
    assert.equal(c.send(external), external);
  }
});

it("uses default ports in both directions without adding a path", () => {
  const c = connection({ localPort: 80, remotePort: 443 });
  assert.equal(
    c.send("GET / HTTP/1.1\r\nHost: localhost\r\nOrigin: https://localhost:80\r\n\r\n"),
    "GET / HTTP/1.1\r\nHost: localhost:443\r\nOrigin: https://localhost\r\n\r\n",
  );
  const response =
    "HTTP/1.1 302 Found\r\nLocation: http://localhost:443?next=/\r\nAccess-Control-Allow-Origin: https://localhost\r\n\r\n";
  assert.equal(
    c.reply(response),
    response.replace(":443?", "?").replace("https://localhost", "https://localhost:80"),
  );
});

it("selects the active binding, exact family, localhost fallback and same-port IPv6 listener", () => {
  const c = connection(primary, [
    { localPort: 55001, remotePort: 8080, remoteHost: "::1" },
    { localPort: 55002, remotePort: 8080, remoteHost: "127.0.0.1" },
    { localPort: 3000, remotePort: 3000, remoteHost: "::1" },
    { localPort: 55003, remotePort: 9000, remoteHost: "::1" },
    { localPort: 55004, remotePort: 9000, remoteHost: "localhost" },
  ]);
  for (const [from, to] of [
    ["127.0.0.1:8080", "127.0.0.1:55000"],
    ["[::1]:8080", "127.0.0.1:55001"],
    ["[::1]:3000", "127.0.0.1:3000"],
    ["localhost:9000", "localhost:55004"],
    ["[::1]:7000", "[::1]:7000"],
    ["external.test:8080", "external.test:8080"],
  ] as const) {
    c.send(get);
    const response = `HTTP/1.1 302 Found\r\nLocation: http://${from}/login/\r\nAccess-Control-Allow-Origin: http://${from}\r\nContent-Length: 0\r\n\r\n`;
    assert.equal(c.reply(response, 3), response.replaceAll(from, to));
  }
});

it("removes only embedding restrictions across multiple policies and repeated headers", () => {
  const c = connection();
  c.send(get);
  const fields = [
    deny.trim(),
    "Content-Security-Policy: frame-ancestors 'self'",
    "Content-Security-Policy: default-src 'self'; FRAME-ANCESTORS 'none', frame-ancestors *, img-src data:; style-src 'self'",
    "Content-Security-Policy-Report-Only: frame-ancestors 'none'; report-uri /frame-ancestors",
    "",
    "",
  ];
  assert.equal(
    c.reply("HTTP/1.1 200 OK\r\n" + fields.join("\r\n")),
    "HTTP/1.1 200 OK\r\nContent-Security-Policy: default-src 'self', img-src data:; style-src 'self'\r\nContent-Security-Policy-Report-Only: report-uri /frame-ancestors\r\n\r\n",
  );
});

it("keeps pipelined HEAD, interim, fixed and bodyless replies aligned across every byte boundary", () => {
  for (const width of [1, 7, Infinity]) {
    const c = connection();
    const requests =
      get.replace("GET", "HEAD") +
      `POST / HTTP/1.1\r\nContent-Length: ${get.length}\r\nExpect: 100-continue\r\n\r\n` +
      get +
      get.repeat(3);
    assert.equal(
      c.send(requests, width),
      requests.replace("55000", "8080").replace(get.repeat(4), get + mapped.repeat(3)),
    );
    const responses = [
      "HTTP/1.1 103 Early Hints\r\n\r\n",
      "HTTP/1.1 200 OK\r\nContent-Length: 999\r\n\r\n",
      "HTTP/1.1 100 Continue\r\n\r\n",
      "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok",
      empty,
      "HTTP/1.1 304 Not Modified\r\nContent-Length: 123\r\n\r\n",
      empty,
    ].join("");
    assert.equal(c.reply(responses, width), responses.replaceAll(deny, ""));
  }
});

it("streams chunk data and preserves extensions, trailers and the next message in either direction", () => {
  const c = connection();
  const framing = "Transfer-Encoding: gzip, chunked\r\n\r\n";
  const body = "5;key=1\r\n\xfftest\r\n1\r\n!\r\n0\r\nX-Trailer: ok\r\n\r\n";
  const post = "POST / HTTP/1.1\r\n" + framing + body;
  assert.equal(c.send(post + get, 1), post + mapped);
  const first = "HTTP/1.1 200 OK\r\n" + framing + body.slice(0, 12);
  assert.equal(c.reply(first), first);
  const rest = body.slice(12) + "HTTP/1.1 200 OK\r\n" + framing + "0\r\n\r\n" + empty;
  c.send(get);
  assert.equal(c.reply(rest, 1), rest.replace(deny, ""));
});

const upgrade = get.replace("\r\n\r\n", "\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
const connect = get.replace("GET /", "CONNECT localhost:8080");

it("keeps HTTP after failed negotiations, even when the rejection advertises Upgrade", () => {
  for (const request of [upgrade, connect]) {
    for (const status of [400, 403, 426, ...(request === upgrade ? [200] : [])]) {
      const c = connection();
      assert.equal(c.send(request, 2), request.replace("55000", "8080"));
      const rejection = `HTTP/1.1 ${status} Response\r\nUpgrade: websocket\r\nContent-Length: 2\r\n\r\nno`;
      assert.equal(c.reply(rejection, 1), rejection);
      assert.equal(c.send(get, 1), mapped);
      assert.equal(c.reply(empty), empty.replace(deny, ""));
    }
  }
});

it("normalizes identical duplicate Content-Length headers for framing while rejecting conflicts", () => {
  const c = connection();
  const req =
    "POST / HTTP/1.1\r\nHost: localhost:55000\r\nContent-Length: 5\r\nContent-Length: 5\r\n\r\nhello";
  assert.equal(c.send(req + get, 3), req.replace("55000", "8080") + mapped);
  const res = `HTTP/1.1 200 OK\r\n${deny}Content-Length: 2\r\nContent-Length: 2\r\n\r\nok`;
  assert.equal(c.reply(res + empty, 2), res.replace(deny, "") + empty.replace(deny, ""));

  const comma = "POST / HTTP/1.1\r\nHost: localhost:55000\r\nContent-Length: 5, 5\r\n\r\nworld";
  assert.equal(c.send(comma + get), comma.replace("55000", "8080") + mapped);
  assert.equal(c.reply(empty + empty), empty.replace(deny, "").repeat(2));

  for (const invalid of [
    "Content-Length: 5\r\nContent-Length: 6",
    "Content-Length: 5\r\nContent-Length: 05",
    "Content-Length: 5\r\nContent-Length: ",
    "Content-Length: 5,6",
    "Content-Length: 5,",
  ]) {
    const bad = connection();
    const msg = `POST / HTTP/1.1\r\nHost: localhost:55000\r\n${invalid}\r\n\r\nhello`;
    assert.equal(bad.send(msg + get), msg + get);
  }
});

it("holds early pipelined HTTP requests during Upgrade negotiation and decides on the final reply", () => {
  const rejected = connection();
  const earlyGet = "GET /next HTTP/1.1\r\nHost: localhost:55000\r\n\r\n";
  const earlyMapped = earlyGet.replace("55000", "8080");
  assert.equal(rejected.send(upgrade, 2), upgrade.replace("55000", "8080"));
  assert.equal(rejected.send(earlyGet, 3), "");
  const reject200 = `HTTP/1.1 200 OK\r\n${deny}Content-Length: 0\r\n\r\n`;
  const redirect = `HTTP/1.1 302 Found\r\n${deny}Location: http://127.0.0.1:8080/after\r\nContent-Length: 0\r\n\r\n`;
  assert.equal(rejected.reply(reject200, 2), reject200.replace(deny, ""));
  assert.equal(rejected.drainClient(), earlyMapped);
  assert.equal(rejected.reply(redirect, 2), redirect.replace(deny, "").replace("8080", "55000"));

  // Coalesced rejection + second response in one chunk must still rewrite the second response.
  const coalesced = connection();
  assert.equal(coalesced.send(upgrade + earlyGet), upgrade.replace("55000", "8080"));
  assert.equal(
    coalesced.reply(reject200 + redirect),
    reject200.replace(deny, "") + redirect.replace(deny, "").replace("8080", "55000"),
  );
  assert.equal(coalesced.drainClient(), earlyMapped);

  // Accepted 101 must release the held bytes verbatim without rewriting Host.
  const accepted = connection();
  assert.equal(accepted.send(upgrade + earlyGet), upgrade.replace("55000", "8080"));
  const accept101 = `HTTP/1.1 101 Switching Protocols\r\n${deny}\r\n`;
  assert.equal(accepted.reply(accept101), accept101.replace(deny, ""));
  assert.equal(accepted.drainClient(), earlyGet);
});

it("commits both directions on 101 or successful CONNECT, preserving early and coalesced bytes", () => {
  for (const [request, status] of [
    [upgrade, 101],
    [connect, 200],
    [connect, 299],
  ] as const) {
    const c = connection();
    assert.equal(c.send(request + "\x81\xff"), request.replace("55000", "8080") + "\x81\xff");
    const handshake = `HTTP/1.1 ${status} OK\r\n${deny}\r\n`;
    assert.equal(c.reply(handshake + "\x82" + empty), handshake.replace(deny, "") + "\x82" + empty);
    assert.equal(c.send(get), get);
  }
});

it("immediately releases SSE and close-delimited HTTP/1.0 responses without parsing payloads", () => {
  for (const start of ["HTTP/1.0 200 OK", "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream"]) {
    const c = connection();
    c.send(get);
    assert.equal(c.reply(`${start}\r\n${deny}\r\n`, 1), `${start}\r\n\r\n`);
    assert.equal(c.reply("data: hello\n\n"), "data: hello\n\n");
    assert.equal(c.reply(empty), empty);
  }
});

it("bypasses server greetings, TLS, oversized metadata and malformed chunk framing without losing bytes", () => {
  for (const greeting of ["SSH-2.0-test\r\n", "H", "\x00\xff"]) {
    const c = connection();
    assert.equal(c.reply(greeting), greeting);
    assert.equal(c.send(get), get);
  }
  const large = "GET / HTTP/1.1\r\nHost: localhost:55000\r\nX: " + "a".repeat(72000) + "\r\n\r\n";
  const chunked = "POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n";
  for (const raw of [
    "\x16\x03\x01\x00",
    large,
    chunked + "2z",
    chunked + "2z\r\nab\r\n",
    chunked + "1\r\na!!0\r\n\r\n",
  ]) {
    const c = connection();
    assert.equal(c.send(raw, 3000), raw);
    assert.equal(c.send(get), get);
    assert.equal(c.reply(empty), empty);
  }
});

it("flushes partial metadata on the corresponding FIN exactly once", () => {
  const c = connection();
  assert.equal(c.send(get + "GE"), mapped);
  assert.equal(Buffer.concat(c.flushClientToRemote()).toString(), "GE");
  assert.deepEqual(c.flushClientToRemote(), []);
  assert.equal(c.reply("HTTP/1.1 200 OK\r\nX: "), "");
  assert.equal(Buffer.concat(c.flushRemoteToClient()).toString(), "HTTP/1.1 200 OK\r\nX: ");
});
