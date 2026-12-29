import assert from "node:assert/strict";
import { once } from "node:events";
import { Agent, createServer, get } from "node:http";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { it } from "node:test";
import { createWebServer, HTTP_KEEP_ALIVE_TIMEOUT, rejectUpgrade } from "../src/http-server.ts";

it("closes only the rejected upgrade socket if the peer disconnects during the write", async () => {
  let response = "";
  const socket = new Duplex({
    write(chunk: Buffer, _encoding, done) {
      response = chunk.toString();
      done(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    },
  });
  // events.once(socket, "close") would add its own error listener.
  const closed = new Promise<void>((resolve) => socket.once("close", resolve));
  rejectUpgrade(socket, 403, "Forbidden");
  await closed;
  assert.equal(response, "HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
});

it(
  "retains Web's longer idle keep-alive without changing request deadlines",
  { timeout: 5_000 },
  async (t) => {
    const stockDefaults = createServer();
    const servers = [
      createServer({ keepAliveTimeout: 50, connectionsCheckingInterval: 20 }),
      createWebServer((_request, response) => response.end("ok")),
    ] as const;
    const counts = [0, 0];
    assert.equal(stockDefaults.keepAliveTimeout, 5_000);
    const firstSockets: Array<Socket | undefined> = [undefined, undefined];
    const firstBaselineClosed = Promise.withResolvers<void>();
    const clients = await Promise.all(
      servers.map(async (server, index) => {
        if (index === 0) server.on("request", (_request, response) => response.end("ok"));
        server.on("connection", (socket) => {
          counts[index] = (counts[index] ?? 0) + 1;
          if (firstSockets[index] === undefined) {
            firstSockets[index] = socket;
            if (index === 0) {
              socket.once("close", () => firstBaselineClosed.resolve());
            }
          }
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const agent = new Agent({ keepAlive: true });
        t.after(() => {
          agent.destroy();
          server.closeAllConnections();
          server.close();
        });
        return () =>
          new Promise<void>((resolve, reject) => {
            const request = get(
              { host: "127.0.0.1", port: (server.address() as { port: number }).port, agent },
              (response) => {
                assert.equal(response.httpVersion, "1.1");
                response.resume();
                response.on("end", resolve);
              },
            );
            request.on("error", reject);
          });
      }),
    );
    assert.equal(HTTP_KEEP_ALIVE_TIMEOUT, 120_000);
    assert.equal(servers[1].keepAliveTimeout, HTTP_KEEP_ALIVE_TIMEOUT);
    assert.equal(servers[1].headersTimeout, stockDefaults.headersTimeout);
    assert.equal(servers[1].requestTimeout, stockDefaults.requestTimeout);
    await Promise.all(clients.map((request) => request()));
    await firstBaselineClosed.promise;
    assert.equal(firstSockets[1]?.destroyed, false);
    await Promise.all(clients.map((request) => request()));
    assert.deepEqual(counts, [2, 1]);
    t.diagnostic(`connections after idle: default=${counts[0]}, Web=${counts[1]}`);
  },
);
