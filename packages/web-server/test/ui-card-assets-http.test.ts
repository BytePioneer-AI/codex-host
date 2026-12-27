import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { UI_CARDS_READ_ASSET_METHOD } from "@codexhost/shared-contracts";
import { serveUiCardAsset, UI_CARD_ASSETS_PREFIX } from "../src/ui-card-assets-http.ts";
import { RpcError } from "../src/transport.ts";

// Minimal 1x1 PNG binary payload.
const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X8sAAAAASUVORK5CYII=",
  "base64",
);
const SAMPLE_WEBP = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "binary");

describe("ui-card-assets-http controlled asset proxy", () => {
  it("serves valid asset bytes with required security and caching headers", async (t) => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const localHost = {
      async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
        calls.push({ method, params });
        if (method === UI_CARDS_READ_ASSET_METHOD && params.assetId === "asset-png-1") {
          return {
            assetId: "asset-png-1",
            mediaType: "image/png",
            byteLength: SAMPLE_PNG.byteLength,
            base64: SAMPLE_PNG.toString("base64"),
          } as T;
        }
        throw new RpcError("host/rejected", "Asset not found", { hostCode: -32004 });
      },
    };

    const server = createServer((req, res) => {
      void serveUiCardAsset(localHost, req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const res = await fetch(`${base}${UI_CARD_ASSETS_PREFIX}asset-png-1`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.equal(res.headers.get("content-length"), String(SAMPLE_PNG.byteLength));
    assert.equal(res.headers.get("cache-control"), "private, max-age=3600");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("content-disposition"), "inline");
    const body = Buffer.from(await res.arrayBuffer());
    assert.deepEqual(body, SAMPLE_PNG);
    assert.deepEqual(calls, [
      { method: UI_CARDS_READ_ASSET_METHOD, params: { assetId: "asset-png-1" } },
    ]);

    const headRes = await fetch(`${base}${UI_CARD_ASSETS_PREFIX}asset-png-1`, { method: "HEAD" });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-type"), "image/png");
    assert.equal((await headRes.arrayBuffer()).byteLength, 0);

    const postRes = await fetch(`${base}${UI_CARD_ASSETS_PREFIX}asset-png-1`, { method: "POST" });
    assert.equal(postRes.status, 405);
  });

  it("rejects path traversal and malformed assetId values with 400 without invoking Host", async (t) => {
    let calls = 0;
    const localHost = {
      async request<T>(): Promise<T> {
        calls += 1;
        throw new Error("should not be called");
      },
    };

    const server = createServer((req, res) => {
      void serveUiCardAsset(localHost, req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const invalidPaths = [
      `${UI_CARD_ASSETS_PREFIX}..%2Fetc%2Fpasswd`,
      `${UI_CARD_ASSETS_PREFIX}..%5Csecret`,
      `${UI_CARD_ASSETS_PREFIX}nested/path`,
      `${UI_CARD_ASSETS_PREFIX}%2e%2e`,
      `${UI_CARD_ASSETS_PREFIX}bad%20id!`,
      `${UI_CARD_ASSETS_PREFIX}`,
    ];
    for (const path of invalidPaths) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 400, `expected 400 for ${path}, got ${res.status}`);
    }
    assert.equal(calls, 0);
  });

  it("returns 404 for nonexistent assets and 502 for disallowed media types", async (t) => {
    const localHost = {
      async request<T>(_method: string, params: Record<string, unknown>): Promise<T> {
        if (params.assetId === "missing-null") return null as T;
        if (params.assetId === "missing-err") {
          throw new RpcError("host/rejected", "Unknown asset", { hostCode: -32004 });
        }
        if (params.assetId === "bad-svg") {
          return {
            assetId: "bad-svg",
            mediaType: "image/svg+xml",
            byteLength: 10,
            base64: Buffer.from("<svg></svg>").toString("base64"),
          } as T;
        }
        throw new Error("unexpected");
      },
    };

    const server = createServer((req, res) => {
      void serveUiCardAsset(localHost, req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    assert.equal((await fetch(`${base}${UI_CARD_ASSETS_PREFIX}missing-null`)).status, 404);
    assert.equal((await fetch(`${base}${UI_CARD_ASSETS_PREFIX}missing-err`)).status, 404);
    assert.equal((await fetch(`${base}${UI_CARD_ASSETS_PREFIX}bad-svg`)).status, 502);
  });

  it("routes requests with ?hostId=... to the matching Peer Host Client", async (t) => {
    let localCalls = 0;
    const peerCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const localHost = {
      async request<T>(): Promise<T> {
        localCalls += 1;
        throw new Error("local should not be called for remote hostId");
      },
    };
    const peerHost = {
      async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
        peerCalls.push({ method, params });
        return {
          assetId: "peer-asset-7",
          mediaType: "image/webp",
          byteLength: SAMPLE_WEBP.byteLength,
          base64: SAMPLE_WEBP.toString("base64"),
        } as T;
      },
    };

    const server = createServer((req, res) => {
      void serveUiCardAsset(localHost, req, res, {
        resolvePeerHost: (hostId) => (hostId === "remote-peer:peer-a" ? peerHost : undefined),
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const okRes = await fetch(
      `${base}${UI_CARD_ASSETS_PREFIX}peer-asset-7?hostId=${encodeURIComponent("remote-peer:peer-a")}`,
    );
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("content-type"), "image/webp");
    assert.deepEqual(Buffer.from(await okRes.arrayBuffer()), SAMPLE_WEBP);
    assert.equal(localCalls, 0);
    assert.deepEqual(peerCalls, [
      { method: UI_CARDS_READ_ASSET_METHOD, params: { assetId: "peer-asset-7" } },
    ]);

    const badHostRes = await fetch(`${base}${UI_CARD_ASSETS_PREFIX}peer-asset-7?hostId=not-a-peer`);
    assert.equal(badHostRes.status, 400);

    const offlinePeerRes = await fetch(
      `${base}${UI_CARD_ASSETS_PREFIX}peer-asset-7?hostId=${encodeURIComponent("remote-peer:peer-offline")}`,
    );
    assert.equal(offlinePeerRes.status, 503);
  });
});
