import { lookup } from "node:dns/promises";
import { connect, createServer, type Socket, type AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import type { BrowserContext } from "playwright-core";
import type { PeerPortForwardClient } from "./peer-port-forward-client.ts";
import { isPublicPinnedIp } from "./remote-relay-v2/nodes.ts";
import { installPasskeySuppressionScript } from "./sidebar-browser-popup.ts";

const proxyPorts = new Set<number>();
export function peerBrowserProxyPorts(): Iterable<number> {
  return proxyPorts.values();
}

/** Resolve once and dial the checked address, including redirects, subresources and WebSockets. */
async function destination(
  host: string,
  port: number,
  peer: string,
  forward: PeerPortForwardClient,
): Promise<string> {
  if (host === "127.0.0.1" || host === "localhost") {
    if (forward.portMappingsForHost(peer).some((mapping) => mapping.localPort === port))
      return "127.0.0.1";
    throw Error("Not a live Peer forward");
  }
  const { address } = await lookup(host);
  if (
    !isPublicPinnedIp(address) ||
    Object.values(networkInterfaces()).some((entries) =>
      entries?.some((entry) => entry.address === address),
    )
  )
    throw Error("Non-public browser destination");
  return address;
}

/** Chromium SOCKS5 CONNECT only. Never pass a hostname to the outbound socket. */
function proxyConnection(client: Socket, peer: string, forward: PeerPortForwardClient): void {
  let buffer = Buffer.alloc(0);
  let greeted = false;
  client.setTimeout(10_000, () => client.destroy());
  client.on("error", () => client.destroy());
  const read = (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (buffer.length > 1024) {
      client.destroy();
      return;
    }
    if (!greeted) {
      if (buffer.length < 2 || buffer.length < 2 + buffer[1]!) return;
      if (buffer[0] !== 5 || !buffer.subarray(2, 2 + buffer[1]!).includes(0)) {
        client.destroy();
        return;
      }
      client.write(Buffer.from([5, 0]));
      greeted = true;
      buffer = buffer.subarray(2 + buffer[1]!);
    }
    if (buffer.length < 5) return;
    const type = buffer[3];
    if (buffer[0] !== 5 || buffer[1] !== 1 || ![1, 3, 4].includes(type!)) {
      client.destroy();
      return;
    }
    const offset = type === 3 ? 5 : 4;
    const end = offset + (type === 3 ? buffer[4]! : type === 1 ? 4 : 16);
    if (buffer.length < end + 2) return;
    client.off("data", read);
    client.pause();
    const bytes = buffer.subarray(offset, end);
    const host =
      type === 3
        ? bytes.toString()
        : type === 1
          ? bytes.join(".")
          : bytes.toString("hex").match(/..../gu)!.join(":");
    const port = buffer.readUInt16BE(end);
    void destination(host, port, peer, forward)
      .then((address) => {
        if (client.destroyed) return;
        const upstream = connect(port, address);
        client.once("close", () => upstream.destroy());
        upstream.on("error", () => client.destroy());
        upstream.once("close", () => client.destroy());
        upstream.once("connect", () => {
          client.setTimeout(0);
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          upstream.write(buffer.subarray(end + 2));
          client.pipe(upstream).pipe(client);
        });
      })
      .catch(() => client.destroy());
  };
  client.on("data", read);
}

/** A separate storage partition prevents a Peer inheriting the Hub profile's cookies or workers. */
export async function createPeerContext(
  base: BrowserContext,
  hostId: string,
  forward: PeerPortForwardClient,
): Promise<BrowserContext> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    proxyConnection(socket, hostId, forward);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  proxyPorts.add(port);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    proxyPorts.delete(port);
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  let context: BrowserContext | undefined;
  try {
    const browser = base.browser();
    if (!browser) throw Error("Peer browser unavailable");
    context = await browser.newContext({
      viewport: null,
      serviceWorkers: "block",
      proxy: {
        server: `socks5://127.0.0.1:${port}`,
        bypass: "<-loopback>",
      },
    });
    context.once("close", close);
    await installPasskeySuppressionScript(context);
    return context;
  } catch (error) {
    if (context) await context.close().catch(() => undefined);
    close();
    throw error;
  }
}
