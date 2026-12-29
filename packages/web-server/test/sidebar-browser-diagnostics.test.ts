import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Page, Request, Response } from "playwright-core";

import { BrowserDiagnosticsLog } from "../src/sidebar-browser-diagnostics.ts";

interface FakeRequestOptions {
  readonly method?: string;
  readonly url: string;
  readonly resourceType?: string;
  readonly headers?: Record<string, string>;
  readonly failureText?: string;
}

function createFakeRequest(options: FakeRequestOptions): Request {
  const headers = options.headers ?? {};
  return {
    method: () => options.method ?? "GET",
    url: () => options.url,
    resourceType: () => options.resourceType ?? "fetch",
    headers: () => headers,
    failure: () => (options.failureText ? { errorText: options.failureText } : null),
  } as unknown as Request;
}

function createFakeResponse(
  request: Request,
  options: {
    readonly status: number;
    readonly headers?: Record<string, string>;
    readonly body?: string | Promise<string>;
  },
): Response {
  const headers = options.headers ?? {};
  return {
    request: () => request,
    status: () => options.status,
    headers: () => headers,
    text: async () => (options.body === undefined ? "" : await options.body),
  } as unknown as Response;
}

describe("SidebarBrowser diagnostics settle", () => {
  it("returns immediately when settleMs <= 0 without waiting for quiet window or body previews", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-diag-zero-"));
    const page = new EventEmitter() as unknown as Page;
    const log = new BrowserDiagnosticsLog(page, { artifactsDirectory: dir });
    try {
      const window = log.beginActionWindow(1);

      const pendingReq = createFakeRequest({ url: "http://127.0.0.1/api/slow" });
      page.emit("request", pendingReq);

      const errReq = createFakeRequest({ url: "http://127.0.0.1/api/fail", method: "POST" });
      page.emit("request", errReq);
      // Never-resolving body preview must not stall settleMs <= 0.
      const neverBody = new Promise<string>(() => {});
      page.emit(
        "response",
        createFakeResponse(errReq, {
          status: 500,
          headers: { "content-type": "application/json" },
          body: neverBody,
        }),
      );
      page.emit("pageerror", new Error("boom-sync"));

      const startedAt = performance.now();
      const settled = await log.waitForSettle(window, 0);
      const elapsedMs = performance.now() - startedAt;

      assert.ok(elapsedMs < 50, `Expected immediate return for settleMs=0, got ${elapsedMs}ms`);
      assert.equal(settled.settled, false);
      assert.equal(settled.pendingRequests.length, 1);
      assert.equal(settled.pendingRequests[0]?.url, "http://127.0.0.1/api/slow");
      assert.equal(settled.failedRequests.length, 1);
      assert.equal(settled.failedRequests[0]?.status, 500);
      assert.equal(settled.pageErrors.length, 1);

      // Negative settleMs also exits immediately without waiting for the 150ms quiet window.
      const windowNeg = log.beginActionWindow(2);
      const negStart = performance.now();
      const settledNeg = await log.waitForSettle(windowNeg, -100);
      const negElapsed = performance.now() - negStart;
      assert.ok(negElapsed < 50, `Expected immediate return for settleMs<0, got ${negElapsed}ms`);
      assert.equal(settledNeg.settled, true);
    } finally {
      log.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("evicts SSE / streaming / 101 responses from settle tracking instead of hitting 1500ms timeout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-diag-sse-"));
    const page = new EventEmitter() as unknown as Page;
    const log = new BrowserDiagnosticsLog(page, { artifactsDirectory: dir });
    try {
      // 1. Streaming response confirmed via Content-Type: text/event-stream headers
      const window1 = log.beginActionWindow(1);
      const sseReq = createFakeRequest({ url: "http://127.0.0.1/api/events" });
      page.emit("request", sseReq);
      setTimeout(() => {
        page.emit(
          "response",
          createFakeResponse(sseReq, {
            status: 200,
            headers: { "Content-Type": "text/event-stream; charset=utf-8" },
          }),
        );
      }, 25);

      // 2. HTTP 101 Switching Protocols
      const upgradeReq = createFakeRequest({ url: "http://127.0.0.1/api/upgrade" });
      page.emit("request", upgradeReq);
      setTimeout(() => {
        page.emit(
          "response",
          createFakeResponse(upgradeReq, {
            status: 101,
            headers: { upgrade: "websocket" },
          }),
        );
      }, 30);

      // 3. Request declaring Accept: text/event-stream whose server never flushes headers
      const delayedHeaderSseReq = createFakeRequest({
        url: "http://127.0.0.1/api/events-buffered",
        headers: { accept: "text/event-stream" },
      });
      page.emit("request", delayedHeaderSseReq);

      const startedAt = performance.now();
      const settled = await log.waitForSettle(window1, 1500);
      const elapsedMs = performance.now() - startedAt;

      assert.equal(settled.settled, true);
      assert.equal(settled.pendingRequests.length, 0);
      assert.equal(settled.failedRequests.length, 0);
      assert.ok(
        elapsedMs < 600,
        `Expected SSE/101 streams to settle well before 1500ms timeout, got ${elapsedMs}ms`,
      );
    } finally {
      log.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("still captures 4xx/5xx HTTP errors and network failures on regular and SSE requests", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codexhost-sb-diag-err-"));
    const page = new EventEmitter() as unknown as Page;
    const log = new BrowserDiagnosticsLog(page, { artifactsDirectory: dir });
    try {
      const window = log.beginActionWindow(1);

      const apiErrReq = createFakeRequest({
        url: "http://127.0.0.1/api/save",
        method: "POST",
      });
      page.emit("request", apiErrReq);
      page.emit(
        "response",
        createFakeResponse(apiErrReq, {
          status: 503,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ error: "db down" }),
        }),
      );

      // SSE request failing with 401 JSON error must still be captured with bodyPreview.
      const sseJsonErrReq = createFakeRequest({
        url: "http://127.0.0.1/api/events-auth",
        headers: { accept: "text/event-stream" },
      });
      page.emit("request", sseJsonErrReq);
      page.emit(
        "response",
        createFakeResponse(sseJsonErrReq, {
          status: 401,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ error: "unauthorized" }),
        }),
      );

      // SSE error returning text/event-stream must record 502 without waiting for response.text().
      const sseStreamErrReq = createFakeRequest({
        url: "http://127.0.0.1/api/events-bad-gateway",
        headers: { accept: "text/event-stream" },
      });
      page.emit("request", sseStreamErrReq);
      page.emit(
        "response",
        createFakeResponse(sseStreamErrReq, {
          status: 502,
          headers: { "content-type": "text/event-stream" },
          body: new Promise<string>(() => {}),
        }),
      );

      // Network failure on SSE request must also be captured.
      const netFailReq = createFakeRequest({
        url: "http://127.0.0.1/api/events-offline",
        headers: { accept: "text/event-stream" },
        failureText: "net::ERR_CONNECTION_REFUSED",
      });
      page.emit("request", netFailReq);
      page.emit("requestfailed", netFailReq);

      const startedAt = performance.now();
      const settled = await log.waitForSettle(window, 1500);
      const elapsedMs = performance.now() - startedAt;

      assert.equal(settled.settled, true);
      assert.ok(
        elapsedMs < 600,
        `Expected error settle without hanging on streaming error body, got ${elapsedMs}ms`,
      );
      assert.equal(settled.failedRequests.length, 4);

      const byUrl = new Map(settled.failedRequests.map((item) => [item.url, item]));
      assert.equal(byUrl.get("http://127.0.0.1/api/save")?.status, 503);
      assert.equal(byUrl.get("http://127.0.0.1/api/save")?.bodyPreview, '{"error":"db down"}');
      assert.equal(byUrl.get("http://127.0.0.1/api/events-auth")?.status, 401);
      assert.equal(
        byUrl.get("http://127.0.0.1/api/events-auth")?.bodyPreview,
        '{"error":"unauthorized"}',
      );
      assert.equal(byUrl.get("http://127.0.0.1/api/events-bad-gateway")?.status, 502);
      assert.equal(byUrl.get("http://127.0.0.1/api/events-offline")?.kind, "networkFailure");
      assert.equal(
        byUrl.get("http://127.0.0.1/api/events-offline")?.failureText,
        "net::ERR_CONNECTION_REFUSED",
      );

      const queried = log.queryNetwork({ status: "failed" });
      assert.equal(queried.total, 4);
    } finally {
      log.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
