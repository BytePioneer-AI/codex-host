import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, type Server } from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { downloadExtensionBytes } from "../src/desktop-extension-download.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  onTestFinished(() => {
    server.close();
  });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server");
  return address.port;
}

it.each(["direct", "proxy", "proxy retry", "NO_PROXY", "NO_PROXY with unsupported proxy"] as const)(
  "pins HTTPS connections and preserves the origin identity (%s)",
  async (route) => {
    const hostname = "catalog.relay.test";
    const verified = [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:4700::1111", family: 6 },
    ] as const;
    const [cert, key] = await Promise.all([
      readFile(new URL("../../web-server/test/fixtures/relay/cert.pem", import.meta.url)),
      readFile(new URL("../../web-server/test/fixtures/relay/key.pem", import.meta.url)),
    ]);
    const originHosts: Array<string | undefined> = [];
    const port = await listen(
      createHttpsServer({ cert, key }, (request, response) => {
        originHosts.push(request.headers.host);
        response.end("verified image bytes");
      }),
    );
    const authorities: Array<[string | undefined, string | undefined]> = [];
    const proxy = createHttpServer();
    const tunnelSockets: Duplex[] = [];
    onTestFinished(() => {
      for (const socket of tunnelSockets) socket.destroy();
    });
    proxy.on("connect", (request, socket, head) => {
      authorities.push([request.url, request.headers.host]);
      if (route === "proxy retry" && authorities.length === 1) {
        socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const upstream = connect(port, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      tunnelSockets.push(socket, upstream);
      socket.on("error", () => upstream.destroy());
      upstream.on("error", () => socket.destroy());
    });
    const proxyPort = await listen(proxy);
    vi.stubEnv("NODE_USE_ENV_PROXY", route === "direct" ? "0" : "1");
    vi.stubEnv("https_proxy", "");
    const protocol = route === "NO_PROXY with unsupported proxy" ? "socks5" : "http";
    vi.stubEnv("HTTPS_PROXY", `${protocol}://127.0.0.1:${proxyPort}`);
    const bypass = {
      direct: "",
      proxy: `*.${hostname}:${port}`,
      "proxy retry": "",
      NO_PROXY: `${hostname}:${port}`,
      "NO_PROXY with unsupported proxy": `.${hostname}:${port}`,
    }[route];
    vi.stubEnv("no_proxy", bypass);
    vi.stubEnv("NO_PROXY", bypass);

    const lookups: unknown[] = [];
    const servernames: unknown[] = [];
    const originalConnect = tls.connect;
    vi.spyOn(tls, "connect").mockImplementation((options: tls.ConnectionOptions) => {
      servernames.push(options.servername);
      if (!options.socket) {
        // Observe the real connector's lookup, then substitute the loopback fixture for the wire dial.
        options.lookup?.(hostname, { all: true }, (error, addresses) => {
          if (error) throw error;
          lookups.push(addresses);
        });
      }
      return originalConnect({
        ...options,
        ...(options.socket ? {} : { host: "127.0.0.1" }),
        ca: cert,
      });
    });

    const body = await downloadExtensionBytes(
      `https://${hostname}:${port}/image.png`,
      1024,
      undefined,
      {
        allowUrl: () => true,
        resolveAddresses: async () => verified,
        retries: 1,
        retryBaseDelayMs: 0,
      },
    );

    expect(body.toString()).toBe("verified image bytes");
    expect(originHosts).toEqual([`${hostname}:${port}`]);
    expect(servernames).toEqual([hostname]);
    const ipv4 = `${verified[0].address}:${port}`;
    const ipv6 = `[${verified[1].address}]:${port}`;
    const expectedAuthorities = {
      direct: [],
      proxy: [[ipv4, ipv4]],
      "proxy retry": [
        [ipv4, ipv4],
        [ipv6, ipv6],
      ],
      NO_PROXY: [],
      "NO_PROXY with unsupported proxy": [],
    };
    expect(authorities).toEqual(expectedAuthorities[route]);
    expect(lookups).toEqual(route.startsWith("proxy") ? [] : [verified]);
  },
);

it("stops waiting for asynchronous URL permission at the download deadline", async () => {
  const permission = Promise.withResolvers<boolean>();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);

  await expect(
    downloadExtensionBytes("https://catalog.example/image.png", 1024, undefined, {
      allowUrl: () => permission.promise,
      timeoutMs: 25,
    }),
  ).rejects.toThrow("Download timed out");

  permission.resolve(true);
  await Promise.resolve();
  expect(fetch).not.toHaveBeenCalled();
});
