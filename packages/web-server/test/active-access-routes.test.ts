import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { describe, it } from "node:test";
import { ActiveAccessRoutes, classifyRemoteAccessRoute } from "../src/active-access-routes.ts";
import { networkAccessUrls } from "../src/network-urls.ts";
import {
  RELAY_V2_BRIDGE_HEADER,
  relayV2BridgeHeaderValue,
  RequestTrust,
} from "../src/request-trust.ts";

function fakeRequest(options: {
  remoteAddress?: string;
  localAddress?: string;
  localPort?: number;
  headers?: Record<string, string>;
}): IncomingMessage {
  const socket = {
    remoteAddress: options.remoteAddress ?? "127.0.0.1",
    localAddress: options.localAddress ?? "127.0.0.1",
    localPort: options.localPort ?? 4400,
  } as unknown as Socket;
  return {
    socket,
    headers: options.headers ?? { host: "127.0.0.1:4400" },
  } as unknown as IncomingMessage;
}

describe("classifyRemoteAccessRoute", () => {
  it("ignores direct local loopback connections", () => {
    const trust = new RequestTrust(undefined);
    const req = fakeRequest({
      remoteAddress: "127.0.0.1",
      localPort: 4400,
      headers: { host: "127.0.0.1:4400" },
    });
    assert.equal(classifyRemoteAccessRoute(req, trust, "official"), null);
  });

  it("distinguishes official and self-hosted relay connections", () => {
    const trust = new RequestTrust(undefined);
    const req = fakeRequest({
      remoteAddress: "127.0.0.1",
      headers: {
        host: "127.0.0.1:4400",
        [RELAY_V2_BRIDGE_HEADER]: relayV2BridgeHeaderValue(),
      },
    });
    assert.equal(classifyRemoteAccessRoute(req, trust, "official"), "relay");
    assert.equal(classifyRemoteAccessRoute(req, trust, "self-hosted"), "self-hosted-relay");
  });

  it("classifies trusted proxy and direct public peers as public", () => {
    const proxyTrust = new RequestTrust("127.0.0.1", { internetPeers: true });
    const proxied = fakeRequest({
      remoteAddress: "127.0.0.1",
      headers: {
        host: "code.example.com",
        "x-forwarded-for": "203.0.113.10",
        "x-forwarded-proto": "https",
      },
    });
    const routes = { publicUrl: "https://code.example.com/" };
    assert.equal(classifyRemoteAccessRoute(proxied, proxyTrust, "official", routes), "public");

    const directPublic = fakeRequest({
      remoteAddress: "203.0.113.20",
      localAddress: "192.168.1.5",
      headers: { host: "code.example.com" },
    });
    assert.equal(classifyRemoteAccessRoute(directPublic, proxyTrust, "official"), "public");
  });

  it("does not credit a shared loopback proxy to the wrong public endpoint", () => {
    const trust = new RequestTrust("127.0.0.1", { internetPeers: true });
    trust.trustLoopback = true;
    const classify = (host: string, publicUrl = "https://code.example.com/") =>
      classifyRemoteAccessRoute(
        fakeRequest({
          headers: {
            host: "127.0.0.1:4400",
            "x-forwarded-host": host,
            "x-forwarded-for": "203.0.113.8",
          },
        }),
        trust,
        "official",
        {
          publicUrl,
          tailscale: { status: "serving", url: "https://box.tailnet.ts.net/", funnel: true },
        },
      );
    assert.equal(classify("box.tailnet.ts.net"), "tailscale-funnel");
    assert.equal(classify("code.example.com"), "public");
    assert.equal(classify("unknown.example.com"), null);
    assert.equal(classify("box.tailnet.ts.net", "https://box.tailnet.ts.net/"), null);
  });

  it("matches the receiving interface to the advertised route before falling back to LAN", () => {
    const trust = new RequestTrust(undefined);
    const directUrls = () =>
      networkAccessUrls("0.0.0.0", 4400, {
        docker0: [
          {
            address: "172.17.0.1",
            family: "IPv4",
            internal: false,
            netmask: "",
            mac: "",
            cidr: null,
          },
        ],
      });
    const request = fakeRequest({ remoteAddress: "172.17.0.2", localAddress: "::ffff:172.17.0.1" });
    assert.equal(classifyRemoteAccessRoute(request, trust, "official", { directUrls }), "virtual");
  });

  it("distinguishes Tailscale Serve, Funnel, Tailscale IP, and LAN", () => {
    const trust = new RequestTrust(undefined);
    trust.trustLoopback = true;
    trust.tailscaleAddresses = new Set(["100.64.0.2"]);
    const tailscale = {
      status: "serving",
      url: "https://box.tailnet.ts.net/",
      funnel: false,
    } as const;

    const serveReq = fakeRequest({
      remoteAddress: "127.0.0.1",
      headers: {
        host: "box.tailnet.ts.net",
        "x-forwarded-for": "100.64.0.9",
      },
    });
    assert.equal(
      classifyRemoteAccessRoute(serveReq, trust, "official", { tailscale }),
      "tailscale-https",
    );

    const funnelReq = fakeRequest({
      remoteAddress: "127.0.0.1",
      headers: {
        host: "box.tailnet.ts.net",
        "x-forwarded-for": "198.51.100.4",
      },
    });
    // Funnel may have been enabled since the last Serve probe. Never mark its public client as Serve.
    assert.equal(classifyRemoteAccessRoute(funnelReq, trust, "official", { tailscale }), null);
    // An enabled Funnel still accepts tailnet clients on the same host.
    const shared = { tailscale: { ...tailscale, funnel: true } };
    assert.equal(
      classifyRemoteAccessRoute(funnelReq, trust, "official", shared),
      "tailscale-funnel",
    );
    assert.equal(classifyRemoteAccessRoute(serveReq, trust, "official", shared), "tailscale-https");
    const noClient = fakeRequest({ headers: { host: "box.tailnet.ts.net" } });
    assert.equal(classifyRemoteAccessRoute(noClient, trust, "official", shared), null);
    assert.equal(classifyRemoteAccessRoute(noClient, trust, "official", { tailscale }), null);

    const tsIpReq = fakeRequest({
      remoteAddress: "100.64.0.9",
      localAddress: "100.64.0.2",
      headers: { host: "100.64.0.2:4400" },
    });
    assert.equal(classifyRemoteAccessRoute(tsIpReq, trust, "official"), "tailscale");

    const lanReq = fakeRequest({
      remoteAddress: "192.168.1.42",
      localAddress: "192.168.1.5",
      headers: { host: "192.168.1.5:4400" },
    });
    assert.equal(classifyRemoteAccessRoute(lanReq, trust, "official"), "lan");
  });
});

describe("ActiveAccessRoutes", () => {
  it("tracks active route reference counts and removes routes when all sockets close", () => {
    const tracker = new ActiveAccessRoutes();
    const s1 = new EventEmitter();
    const s2 = new EventEmitter();
    const s3 = new EventEmitter();

    tracker.track("relay", s1);
    tracker.track("relay", s2);
    tracker.track("lan", s3);
    assert.deepEqual(tracker.activeRoutes(), ["lan", "relay"]);

    s1.emit("close");
    assert.deepEqual(tracker.activeRoutes(), ["lan", "relay"]);

    // Duplicate close must not underflow.
    s1.emit("close");
    assert.deepEqual(tracker.activeRoutes(), ["lan", "relay"]);

    s2.emit("close");
    assert.deepEqual(tracker.activeRoutes(), ["lan"]);

    s3.emit("close");
    assert.deepEqual(tracker.activeRoutes(), []);
  });
});
