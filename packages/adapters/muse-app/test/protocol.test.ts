import { afterEach, describe, expect, it } from "vitest";

import {
  MAX_NOISE_CHUNK,
  MuseControlPlane,
  MuseNativeGateway,
  MuseProtocolError,
  RECONNECT_MAX_DELAY_MS,
  RECONNECT_MIN_DELAY_MS,
  computeReconnectDelayMs,
} from "../src/index.js";
import {
  consumeStreamingMuseChunk,
  extractCleanedAssistantText,
  parseHistoryMessages,
  stripMuseInlinePlaceholders,
} from "../src/chat-projection.js";
import { createWebSocketProxyAgent } from "../src/gateway-handshake.js";
import { MockMuseServer } from "./mock-muse-server.js";

describe("Meta Muse pure-Node Noise_XX + Protobuf + Gateway protocol", () => {
  const servers: MockMuseServer[] = [];
  const gateways: MuseNativeGateway[] = [];

  afterEach(async () => {
    for (const gw of gateways.splice(0)) gw.close();
    for (const server of servers.splice(0)) await server.close();
  });

  async function startServer(options?: ConstructorParameters<typeof MockMuseServer>[0]) {
    const server = new MockMuseServer(options);
    await server.start();
    servers.push(server);
    return server;
  }

  it("completes Noise_XX handshake, skips delegation.* notary token, and multiplexes services", async () => {
    const server = await startServer({
      delegationNotary: true,
      onGatewayRequest: (ctx) => {
        ctx.sendJson(200, { service: ctx.service, pathname: ctx.pathname });
      },
    });
    const cp = new MuseControlPlane({
      baseUrl: server.baseUrl,
      getCookieHeader: () => "hatch_sess=sess-alpha",
    });
    const gateway = new MuseNativeGateway({
      controlPlane: cp,
      noiseUrl: server.noiseUrl,
      heartbeatIntervalMs: 0,
      idleTimeoutMs: 0,
      autoReconnect: false,
    });
    gateways.push(gateway);

    // Verify all 5 service routes (`daemon`, `sentinel`, `vault`, `authd`, `ssh_access`).
    const results = await Promise.all([
      gateway.request("sessions.list"),
      gateway.request("egress.approvals"),
      gateway.request("vault.status"),
      gateway.request("authd.status"),
      gateway.request("ssh_access.status"),
    ]);

    expect(results).toEqual([
      { service: "daemon", pathname: "/api/session/list" },
      { service: "sentinel", pathname: "/approvals" },
      { service: "vault", pathname: "/status" },
      { service: "authd", pathname: "/status" },
      { service: "ssh_access", pathname: "/status" },
    ]);
    // delegation.* notary token must be omitted from the Noise WSS query string.
    expect(server.gatewayQueries).toHaveLength(1);
    expect(server.gatewayQueries[0]!.has("notary_token")).toBe(false);
    expect(server.gatewayQueries[0]!.get("vm_id")).toBe("vm-viewer-alpha-1");
  });

  it("immediately fails with cvm_required when Noise Msg2 returns OwnerRvChallenge", async () => {
    const server = await startServer({ cvmChallenge: true });
    const cp = new MuseControlPlane({
      baseUrl: server.baseUrl,
      getCookieHeader: () => "hatch_sess=sess-alpha",
    });
    const gateway = new MuseNativeGateway({
      controlPlane: cp,
      noiseUrl: server.noiseUrl,
      heartbeatIntervalMs: 0,
      idleTimeoutMs: 0,
      autoReconnect: false,
    });
    gateways.push(gateway);

    await expect(gateway.connect()).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MuseProtocolError &&
        err.code === "cvm_required" &&
        !err.retryable &&
        err.message.includes("Confidential VM"),
    );
    // Must not hammer or loop handshake attempts.
    expect(server.gatewayQueries).toHaveLength(1);
  });

  it("fragments and reassembles multi-chunk payloads (>65489B) and protects concurrent reads", async () => {
    const largeBinary = Buffer.alloc(MAX_NOISE_CHUNK * 2 + 4096, 0xab);
    const server = await startServer({
      onGatewayRequest: (ctx) => {
        if (ctx.pathname === "/media/raw/workspace/big.bin") {
          ctx.sendBinary(200, new Uint8Array(largeBinary), "image/png");
          return;
        }
        const echoId = ctx.query.get("id") ?? "none";
        ctx.sendJson(200, { echoId });
      },
    });
    const cp = new MuseControlPlane({
      baseUrl: server.baseUrl,
      getCookieHeader: () => "hatch_sess=sess-alpha",
    });
    const gateway = new MuseNativeGateway({
      controlPlane: cp,
      noiseUrl: server.noiseUrl,
      heartbeatIntervalMs: 0,
      idleTimeoutMs: 0,
      autoReconnect: false,
    });
    gateways.push(gateway);

    // Fire 20 concurrent requests alongside a >135 KiB multi-chunk binary response.
    const [media, ...unary] = await Promise.all([
      gateway.requestBinary("media.raw", { path: "workspace/big.bin" }),
      ...Array.from({ length: 20 }, (_, i) => gateway.request("sessions.list", { id: `req-${i}` })),
    ]);

    expect(media.contentType).toBe("image/png");
    expect(Buffer.from(media.body).equals(largeBinary)).toBe(true);
    expect(unary).toEqual(Array.from({ length: 20 }, (_, i) => ({ echoId: `req-${i}` })));
  });

  it("disconnects automatically on idle, sends heartbeat pings, and bounds reconnect backoff", async () => {
    const server = await startServer({
      onGatewayRequest: (ctx) => ctx.sendJson(200, { ok: true }),
    });
    const cp = new MuseControlPlane({
      baseUrl: server.baseUrl,
      getCookieHeader: () => "hatch_sess=sess-alpha",
    });
    const gateway = new MuseNativeGateway({
      controlPlane: cp,
      noiseUrl: server.noiseUrl,
      heartbeatIntervalMs: 40,
      heartbeatTimeoutMs: 250,
      idleTimeoutMs: 140,
      autoReconnect: false,
    });
    gateways.push(gateway);

    await gateway.request("sessions.list");
    expect(gateway.isReady()).toBe(true);

    // Wait for at least one heartbeat ping and then idle disconnect.
    const wentIdle = new Promise<void>((resolve) => gateway.once("idle", () => resolve()));
    await wentIdle;

    expect(gateway.phase).toBe("idle");
    expect(gateway.isReady()).toBe(false);
    expect(server.gatewayCalls.some((call) => call.path === "/api/ping")).toBe(true);

    // Reconnects cleanly on demand after idle.
    await gateway.request("sessions.list");
    expect(gateway.isReady()).toBe(true);

    // Verify exponential backoff bounds: 12s -> 5min +/- 20%.
    expect(computeReconnectDelayMs(0, () => 0)).toBe(Math.round(RECONNECT_MIN_DELAY_MS * 0.8));
    expect(computeReconnectDelayMs(0, () => 1)).toBe(Math.round(RECONNECT_MIN_DELAY_MS * 1.2));
    expect(computeReconnectDelayMs(10, () => 0)).toBe(Math.round(RECONNECT_MAX_DELAY_MS * 0.8));
    expect(computeReconnectDelayMs(10, () => 1)).toBe(Math.round(RECONNECT_MAX_DELAY_MS * 1.2));
  });

  it("refreshes idle timeout on inbound subscription events and pauses idle while turns are active", async () => {
    const server = await startServer({
      onGatewayRequest: (ctx) => {
        if (ctx.pathname === "/chat/subscribe") {
          ctx.startNdjson({ ok: true, subscribed: true });
          return;
        }
        ctx.sendJson(200, { ok: true });
      },
    });
    const cp = new MuseControlPlane({
      baseUrl: server.baseUrl,
      getCookieHeader: () => "hatch_sess=sess-alpha",
    });
    const gateway = new MuseNativeGateway({
      controlPlane: cp,
      noiseUrl: server.noiseUrl,
      heartbeatIntervalMs: 0,
      idleTimeoutMs: 100,
      autoReconnect: false,
    });
    gateways.push(gateway);

    const events: Array<Record<string, unknown>> = [];
    const sub = await gateway.subscribe("chat.subscribe", {}, (ev) => events.push(ev));
    await sub.ack;

    const ticker = setInterval(() => {
      for (const client of server.activeSubscriptions) {
        client.sendNdjson({ type: "event", event: "delta.text_append", payload: { text: "x" } });
      }
    }, 35);
    await new Promise((resolve) => setTimeout(resolve, 220));
    clearInterval(ticker);

    expect(gateway.isReady()).toBe(true);
    expect(events.length).toBeGreaterThanOrEqual(3);

    const release = gateway.beginActiveTurn();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(gateway.isReady()).toBe(true);

    const wentIdle = new Promise<void>((resolve) => gateway.once("idle", () => resolve()));
    release();
    await wentIdle;
    expect(gateway.phase).toBe("idle");
  });

  it("sends Fetch Metadata headers for CSRF protection and wakes VM only after lease assigns vmId", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];
    const cp = new MuseControlPlane({
      baseUrl: "https://muse.ai",
      getCookieHeader: () => "hatch_sess=sess-alpha",
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: String(url),
          method: init?.method ?? "GET",
          headers,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        const pathname = new URL(String(url)).pathname;
        if (headers.get("sec-fetch-site") !== "same-origin") {
          return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 });
        }
        if (pathname === "/api/auth/check") {
          return new Response(JSON.stringify({ ok: true, viewer_id: "viewer-1" }), { status: 200 });
        }
        if (pathname === "/api/hatch/lease-vm") {
          return new Response(
            JSON.stringify({
              status: "assigned",
              gatewayUrl: "wss://vm-test-1234.metaaivm.com/",
              vmName: "vm-test-1234",
            }),
            { status: 200 },
          );
        }
        if (pathname === "/api/hatch/vm/wake") {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (pathname === "/api/hatch/token") {
          return new Response(JSON.stringify({ token: "tok-1", notary_token: "notary-1" }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 404 });
      },
    });

    const auth = await cp.authCheck();
    expect(auth).toEqual({ ok: true, viewerId: "viewer-1" });

    const creds = await cp.fetchGatewayCredentials();
    expect(creds.vmId).toBe("vm-test-1234");
    expect(creds.authToken).toBe("tok-1");
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      "/api/auth/check",
      "/api/hatch/lease-vm",
      "/api/hatch/vm/wake",
      "/api/hatch/token",
    ]);
    expect(JSON.parse(calls[2]!.body ?? "{}")).toMatchObject({ vm_id: "vm-test-1234" });
    for (const call of calls) {
      expect(call.headers.get("sec-fetch-site")).toBe("same-origin");
      expect(call.headers.get("sec-fetch-mode")).toBe("cors");
      expect(call.headers.get("sec-fetch-dest")).toBe("empty");
    }
  });

  it("creates an HTTP CONNECT proxy agent for wss targets unless bypassed by loopback or NO_PROXY", () => {
    expect(
      createWebSocketProxyAgent("wss://hatch.metaaivm.com/v1/noise", {
        HTTPS_PROXY: "http://127.0.0.1:7897",
      }),
    ).toBeDefined();
    expect(
      createWebSocketProxyAgent("wss://127.0.0.1:9999/v1/noise", {
        HTTPS_PROXY: "http://127.0.0.1:7897",
      }),
    ).toBeUndefined();
    expect(
      createWebSocketProxyAgent("wss://hatch.metaaivm.com/v1/noise", {
        HTTPS_PROXY: "http://127.0.0.1:7897",
        NO_PROXY: ".metaaivm.com",
      }),
    ).toBeUndefined();
    expect(
      createWebSocketProxyAgent("ws://hatch.metaaivm.com/v1/noise", {
        HTTPS_PROXY: "http://127.0.0.1:7897",
      }),
    ).toBeUndefined();
  });

  it("parses muse.ai result.chat_events payloads with display_text and occurred_at_ms", () => {
    const parsed = parseHistoryMessages({
      ok: true,
      result: {
        chat_events: [
          {
            event_name: "message.user",
            role: "user",
            message_id: "u-1",
            seq: 10,
            occurred_at_ms: 1_798_619_447_269,
            display_text: "hello muse",
            payload: { role: "user", content: "hello muse", message_id: "u-1", seq: 10 },
          },
          {
            event_name: "message.assistant",
            role: "assistant",
            message_id: "a-1",
            seq: 11,
            occurred_at_ms: 1_798_619_448_736,
            display_text: "hi there\n\n[[hatch_widget:widget-pending]]",
            payload: { role: "assistant", status: "completed", message_id: "a-1", seq: 11 },
          },
        ],
      },
    });
    expect(parsed).toEqual([
      expect.objectContaining({
        id: "u-1",
        role: "user",
        text: "hello muse",
        seq: 10,
        timestampMs: 1_798_619_447_269,
      }),
      expect.objectContaining({
        id: "a-1",
        role: "assistant",
        text: "hi there",
        seq: 11,
        timestampMs: 1_798_619_448_736,
      }),
    ]);

    expect(stripMuseInlinePlaceholders("Hello\n\n[[hatch_widget:widget-pending]]")).toBe("Hello");
    expect(
      stripMuseInlinePlaceholders("Hello\n\n[[hatch_widget:widget-p", { streaming: true }),
    ).toBe("Hello");
    expect(
      stripMuseInlinePlaceholders("See [docs](https://muse.ai) and [[note]]", { streaming: true }),
    ).toBe("See [docs](https://muse.ai) and [[note]]");
  });

  it("preserves unrelated markdown whitespace and holds back trailing single '[' only while streaming", () => {
    expect(
      stripMuseInlinePlaceholders("First line  \nSecond line\n\n[[hatch_widget:widget-pending]]"),
    ).toBe("First line  \nSecond line");
    expect(
      stripMuseInlinePlaceholders("```\nline1\n\n\nline2\n```\n\n[[hatch_widget:widget-pending]]"),
    ).toBe("```\nline1\n\n\nline2\n```");
    expect(stripMuseInlinePlaceholders("First line  \n\n[[hatch_widget:a]]\n\nSecond line")).toBe(
      "First line  \n\nSecond line",
    );
    expect(
      stripMuseInlinePlaceholders("Hello\n\n[[hatch_widget:a]]\n\n[[hatch_widget:b]]\n\nWorld"),
    ).toBe("Hello\n\nWorld");
    expect(stripMuseInlinePlaceholders("Before [[hatch_widget:a]] after")).toBe("Before after");
    expect(stripMuseInlinePlaceholders("Before [[hatch_widget:a]], after")).toBe("Before, after");
    expect(stripMuseInlinePlaceholders("Hello\n\n[", { streaming: true })).toBe("Hello");
    expect(stripMuseInlinePlaceholders("Hello [", { streaming: true })).toBe("Hello");
    expect(stripMuseInlinePlaceholders("Hello [")).toBe("Hello [");
    expect(stripMuseInlinePlaceholders("Hello\n\n[note", { streaming: true })).toBe(
      "Hello\n\n[note",
    );
    expect(
      stripMuseInlinePlaceholders("Hello\n\n[[hatch_widget:a]]\n\n[", { streaming: true }),
    ).toBe("Hello");
    expect(extractCleanedAssistantText({ status: "completed" })).toBeUndefined();
    expect(extractCleanedAssistantText({ text: "[[hatch_widget:widget-pending]]" })).toBe("");
    expect(
      extractCleanedAssistantText({
        text: "[[hatch_widget:widget-pending]]",
        content: "Real content",
      }),
    ).toBe("Real content");
    expect(
      extractCleanedAssistantText({
        text: "[[hatch_widget:widget-pending]]",
        transcript: { messages: [{ role: "assistant", text: "From transcript" }] },
      }),
    ).toBe("From transcript");

    const parsedFallback = parseHistoryMessages({
      result: {
        chat_events: [
          {
            event_name: "message.assistant",
            role: "assistant",
            message_id: "a-empty-widget",
            seq: 1,
            display_text: "Real reply",
            payload: {
              role: "assistant",
              status: "completed",
              message_id: "a-empty-widget",
              text: "[[hatch_widget:widget-pending]]",
            },
          },
          {
            event_name: "message.assistant",
            role: "assistant",
            message_id: "a-truly-empty-widget",
            seq: 2,
            display_text: "[[hatch_widget:widget-pending]]",
            payload: {
              role: "assistant",
              status: "completed",
              message_id: "a-truly-empty-widget",
              text: "[[hatch_widget:widget-pending]]",
            },
          },
        ],
      },
    });
    expect(parsedFallback[0]?.text).toBe("Real reply");
    expect(parsedFallback[1]?.text).toBe("");
  });

  it("consumes streaming chunks monotonically across split brackets, newlines, and widget markers", () => {
    const run = (chunks: string[]) => {
      let raw = "";
      let emittedRawLen = 0;
      let text = "";
      let trimOverlapAfterMarker = false;
      const steps: string[] = [];
      for (const delta of chunks) {
        raw += delta;
        const result = consumeStreamingMuseChunk(raw.slice(emittedRawLen), {
          previousText: text,
          trimOverlapAfterMarker,
        });
        emittedRawLen += result.consumedLength;
        trimOverlapAfterMarker = result.removedTrailingMarker;
        if (result.text) text += result.text;
        steps.push(result.text);
      }
      return { text, pending: raw.slice(emittedRawLen), steps };
    };

    expect(run(["Intro\n\n", "[", "docs](https://muse.ai)"])).toEqual({
      text: "Intro\n\n[docs](https://muse.ai)",
      pending: "",
      steps: ["Intro\n\n", "", "[docs](https://muse.ai)"],
    });

    expect(run(["Keep me\n\n[", "[hatch_widget:widget-pending]]", "\n\nAfter"])).toEqual({
      text: "Keep me\n\nAfter",
      pending: "",
      steps: ["Keep me", "", "\n\nAfter"],
    });

    expect(run(["First\n", "[[hatch_widget:a]]", "\n\nSecond"])).toEqual({
      text: "First\n\nSecond",
      pending: "",
      steps: ["First\n", "", "\nSecond"],
    });

    expect(run(["Hello\n\n", "[[hatch_widget:a]]", "\n\nWorld"])).toEqual({
      text: "Hello\n\nWorld",
      pending: "",
      steps: ["Hello\n\n", "", "World"],
    });

    expect(run(["Before ", "[[hatch_widget:a]]", ", after"])).toEqual({
      text: "Before , after",
      pending: "",
      steps: ["Before ", "", ", after"],
    });

    expect(run(["First\n\n[[hatch_widget:a]]\n\n[", "[hatch_widget:b]]\n\nWorld"])).toEqual({
      text: "First\n\nWorld",
      pending: "",
      steps: ["First", "\n\nWorld"],
    });
  });
});
