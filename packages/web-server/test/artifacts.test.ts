import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { inflateRawSync } from "node:zlib";

import {
  ARTIFACTS_CHANGED_WEB_EVENT,
  ARTIFACTS_COMMENTS_LIST_METHOD,
  ARTIFACTS_GET_METHOD,
  ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD,
  ARTIFACTS_LIST_METHOD,
  ARTIFACTS_READ_FILE_METHOD,
  ARTIFACTS_RPC_METHODS,
  ARTIFACTS_SHARES_LIST_METHOD,
  ARTIFACTS_WORKSPACE_SYNC_METHOD,
  ARTIFACT_EVENT_SOURCE_KIND,
  type ArtifactStreamEvent,
  type GroupMessage,
} from "@codexhost/shared-contracts";
import {
  ARTIFACTS_BOUNDED_READ_RPC_METHODS,
  createWebArtifacts,
  injectArtifactEvents,
  mergeGroupArtifactEvents,
  serveArtifactExport,
  syncTurnViewsWithArtifactEvents,
  type ArtifactsHostClient,
} from "../src/artifacts/index.ts";
import { renderMarkdownToOfflineHtml } from "../src/artifacts/export-http.ts";
import { syncTurnViewsWithUiCards } from "../src/ch-ui-cards.ts";
import { SessionLog, type WireEvent } from "../src/session-log.ts";
import { RpcError, type RpcRegistry } from "../src/transport.ts";

describe("WebArtifacts RPC bridge & peer forwarding", () => {
  it("registers all 13 RPC methods, forwards remote peer targets, rejects offline peers, and emits EventHub invalidations", async () => {
    let localListener: ((event: Record<string, unknown>) => void) | undefined;
    let peerListener: ((event: { hostId: string; artifactId?: string }) => void) | undefined;

    let localCallCount = 0;
    const localHost: ArtifactsHostClient = {
      request: (async (method: string, params: Record<string, unknown>) => {
        localCallCount += 1;
        return { source: "local", method, params };
      }) as ArtifactsHostClient["request"],
      realtime: {
        subscribe: ((listener: (event: Record<string, unknown>) => void) => {
          localListener = listener;
          return () => {
            localListener = undefined;
          };
        }) as NonNullable<ArtifactsHostClient["realtime"]>["subscribe"],
      },
    };
    const peerHost: ArtifactsHostClient = {
      request: (async (method: string, params: Record<string, unknown>) => ({
        source: "peer-1",
        method,
        params,
      })) as ArtifactsHostClient["request"],
    };

    const emitted: Array<{ event: string; payload: unknown }> = [];
    const events = {
      emit: (event: string, payload: unknown) => {
        emitted.push({ event, payload });
      },
    };

    const handlers = new Map<string, (args: unknown) => Promise<unknown>>();
    const rpc = {
      register: (method: string, handler: (args: unknown) => Promise<unknown>) => {
        handlers.set(method, handler);
      },
    } as unknown as RpcRegistry;

    const bridge = createWebArtifacts(localHost, events, {
      peerHost: (hostId) => (hostId === "remote-peer:peer-1" ? peerHost : undefined),
      onArtifactsChange: (listener) => {
        peerListener = listener;
        return () => {
          peerListener = undefined;
        };
      },
    });

    try {
      bridge.register(rpc);
      for (const method of ARTIFACTS_RPC_METHODS) {
        assert.equal(handlers.has(method), true, `missing RPC registration for ${method}`);
      }
      assert.ok(
        ARTIFACTS_BOUNDED_READ_RPC_METHODS.includes(ARTIFACTS_LIST_BY_SOURCE_UI_CARDS_METHOD),
      );
      assert.ok(ARTIFACTS_BOUNDED_READ_RPC_METHODS.includes(ARTIFACTS_COMMENTS_LIST_METHOD));
      assert.ok(ARTIFACTS_BOUNDED_READ_RPC_METHODS.includes(ARTIFACTS_SHARES_LIST_METHOD));
      assert.equal(handlers.has(ARTIFACTS_WORKSPACE_SYNC_METHOD), true);

      const localRes = (await handlers.get(ARTIFACTS_LIST_METHOD)!({ kind: "document" })) as {
        source: string;
        method: string;
      };
      assert.equal(localRes.source, "local");
      assert.equal(localRes.method, ARTIFACTS_LIST_METHOD);

      const remoteRes = (await handlers.get(ARTIFACTS_GET_METHOD)!({
        hostId: "remote-peer:peer-1",
        artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      })) as { source: string; params: Record<string, unknown> };
      assert.equal(remoteRes.source, "peer-1");
      assert.deepEqual(remoteRes.params, { artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV" });

      // Disconnected remote peer MUST throw and NEVER fall back to local
      await assert.rejects(
        () => handlers.get(ARTIFACTS_LIST_METHOD)!({ hostId: "remote-peer:offline-peer" }),
        (error: unknown) => error instanceof RpcError && error.code === "remote/host-unavailable",
      );
      assert.equal(localCallCount, 1);

      localListener?.({
        type: "artifacts-changed",
        artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        threadId: "thread-1",
      });
      peerListener?.({
        hostId: "remote-peer:peer-1",
        artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      });
      assert.deepEqual(emitted, [
        {
          event: ARTIFACTS_CHANGED_WEB_EVENT,
          payload: { artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV", threadId: "thread-1" },
        },
        {
          event: ARTIFACTS_CHANGED_WEB_EVENT,
          payload: {
            hostId: "remote-peer:peer-1",
            artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          },
        },
      ]);
    } finally {
      bridge.close();
    }
  });
});

describe("ch-artifacts 1:1 and Group stream projection", () => {
  const sampleEvent = (overrides: Partial<ArtifactStreamEvent> = {}): ArtifactStreamEvent => ({
    id: "aev_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    version: 1,
    action: "created",
    scopeKind: "thread",
    threadId: "thread-1",
    turnId: "turn-1",
    anchorAfterItemId: null,
    roomId: null,
    groupSeq: null,
    title: "Architecture Spec",
    kind: "document",
    summary: "Initial draft",
    deletedAt: null,
    createdAt: "2026-06-01T10:00:05.000Z",
    ...overrides,
  });

  it("injects thread artifact events idempotently, defers unloaded turns, and updates metadata in place", () => {
    const baseEvents: WireEvent[] = [
      { type: "turn/start", seq: 10, time: 1_000, data: { turn: 1, turnId: "turn-1" } },
      {
        type: "user/message",
        seq: 11,
        time: 1_001,
        data: { role: "user", content: [{ type: "text", text: "Write spec" }] },
      },
      { type: "assistant/message", seq: 12, time: 1_002, data: { message: { id: "msg-1" } } },
      { type: "turn/end", seq: 13, time: 1_003, data: { turn: 1 } },
    ];

    const ev1 = sampleEvent();
    const evOlder = sampleEvent({
      id: "aev_01ARZ3NDEKTSV4RRFFQ69G5FAW",
      turnId: "turn-0",
      createdAt: "2026-06-01T09:00:00.000Z",
    });

    const deferred = injectArtifactEvents(baseEvents, [evOlder, ev1], {
      deferUnmatchedTurns: true,
    });
    const injectedNodes = deferred.filter(
      (e) =>
        (e.data as { source?: { kind?: string } } | undefined)?.source?.kind ===
        ARTIFACT_EVENT_SOURCE_KIND,
    );
    assert.equal(injectedNodes.length, 1);
    assert.deepEqual((deferred[2]!.data as { source: unknown }).source, {
      kind: ARTIFACT_EVENT_SOURCE_KIND,
      eventId: ev1.id,
      artifactId: ev1.artifactId,
      version: 1,
      action: "created",
    });

    // Deduplicated idempotent re-injection
    const again = injectArtifactEvents(deferred, [ev1, ev1]);
    assert.equal(again.length, deferred.length);

    // Live log sync refreshes renamed title in place without reconnecting
    const log = new SessionLog(
      { version: 4, id: "thread-1", createdAt: 0, isSeeded: false },
      {
        readLines: () => [],
        readJson: (_path, fallback) => fallback,
        writeLines: () => {},
        writeJson: () => {},
        appendLine: () => {},
      },
      () => {},
    );
    for (const ev of baseEvents) {
      log.append(ev.type, ev.data, undefined, ev.time);
    }
    const turns = new Map([
      ["turn-1", { turn: 1, startSeq: 0, endSeq: 3, itemSeqs: new Map<string, number>() }],
    ]);
    assert.equal(syncTurnViewsWithArtifactEvents(log, turns, [ev1], false), true);
    const epochAfterInsert = log.epoch;
    assert.equal(
      syncTurnViewsWithArtifactEvents(log, turns, [sampleEvent({ title: "Renamed Spec" })], false),
      true,
    );
    assert.equal(log.epoch, epochAfterInsert);
  });

  it("merges and deduplicates group artifact events anchored by groupSeq", () => {
    const messages = [
      { seq: 1, messageId: "m1", content: "hi" },
      { seq: 2, messageId: "m2", content: "spec ready" },
    ] as unknown as GroupMessage[];

    const ev = sampleEvent({
      scopeKind: "group",
      threadId: "thread-1",
      roomId: "grp_1",
      groupSeq: 1,
    });
    const merged = mergeGroupArtifactEvents(messages, [ev, ev]);
    assert.deepEqual(
      merged.map((entry) => entry.kind),
      ["message", "artifact-event", "message"],
    );
  });
});

describe("serveArtifactExport HTTP security headers and rendering", () => {
  it("exports md and sanitized offline html with mandatory non-executing attachment headers", async () => {
    const artifactId = "art_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const csv = "城市,数量\n北京,42\n</script><script>alert(9)</script>,1";
    const localHost = {
      request: (async (method: string, params: { version?: number }) => {
        const data = params.version === 2;
        const version = data ? 2 : 1;
        const path = data ? "sales.csv" : "document.md";
        const mediaType = data ? "text/csv" : "text/markdown";
        if (method === ARTIFACTS_GET_METHOD) {
          return {
            artifact: {
              id: artifactId,
              kind: data ? "data" : "document",
              title: "Architecture / Notes <v1>",
              excerpt: "Summary",
              entryPath: path,
              projectPath: null,
              originThreadId: null,
              originRoomId: null,
              sourceUiCardId: null,
              workspaceSyncPath: null,
              headVersion: version,
              fileCount: 1,
              totalBytes: 42,
              createdAt: "2026-06-01T10:00:00.000Z",
              updatedAt: "2026-06-01T10:00:00.000Z",
              deletedAt: null,
            },
            version: {
              version,
              authorKind: "agent",
              authorId: null,
              note: null,
              restoredFromVersion: null,
              fileCount: 1,
              totalBytes: 42,
              createdAt: "2026-06-01T10:00:00.000Z",
            },
            files: [
              {
                path,
                sha256: "a".repeat(64),
                mediaType,
                byteLength: 42,
              },
            ],
          };
        }
        if (method === ARTIFACTS_READ_FILE_METHOD) {
          return {
            artifactId,
            version,
            path,
            sha256: "a".repeat(64),
            mediaType,
            byteLength: 42,
            encoding: data ? "base64" : "utf8",
            content: data
              ? Buffer.from(csv).toString("base64")
              : "# Hello\n\n<script>alert(1)</script> [click](javascript:alert(2)) [safe](https://example.com)\n",
            truncated: false,
          };
        }
        throw new Error(`unexpected method ${method}`);
      }) as ArtifactsHostClient["request"],
    };

    const server = createServer((req, res) => {
      void serveArtifactExport(localHost, req, res, {
        resolvePeerHost: () => undefined,
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const mdResp = await fetch(
        `http://127.0.0.1:${port}/api/artifacts/${artifactId}/export?version=1&format=md`,
      );
      assert.equal(mdResp.status, 200);
      assert.equal(mdResp.headers.get("content-type"), "application/octet-stream");
      assert.equal(
        mdResp.headers.get("content-disposition"),
        'attachment; filename="Architecture-Notes-v1.md"',
      );
      assert.equal(mdResp.headers.get("x-content-type-options"), "nosniff");
      assert.equal(mdResp.headers.get("cache-control"), "no-store");
      assert.equal(mdResp.headers.get("content-security-policy"), "sandbox; default-src 'none'");
      assert.match(await mdResp.text(), /# Hello/u);

      const htmlResp = await fetch(
        `http://127.0.0.1:${port}/api/artifacts/${artifactId}/export?format=html`,
      );
      assert.equal(htmlResp.status, 200);
      assert.equal(htmlResp.headers.get("content-type"), "application/octet-stream");
      assert.equal(
        htmlResp.headers.get("content-disposition"),
        'attachment; filename="Architecture-Notes-v1.html"',
      );
      assert.equal(htmlResp.headers.get("content-security-policy"), "sandbox; default-src 'none'");
      const html = await htmlResp.text();
      assert.match(html, /<h1>Hello<\/h1>/u);
      assert.doesNotMatch(html, /<script>/u);
      assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/u);
      assert.doesNotMatch(html, /javascript:/u);
      assert.match(html, /href="https:\/\/example\.com"/u);

      const dataResp = await fetch(
        `http://127.0.0.1:${port}/api/artifacts/${artifactId}/export?version=2&format=html`,
      );
      assert.equal(dataResp.status, 200);
      assert.equal(dataResp.headers.get("content-security-policy"), "sandbox; default-src 'none'");
      const table = await dataResp.text();
      assert.match(table, /id="btn-dl"/u);
      assert.ok(
        table.includes(
          `href="data:application/octet-stream;base64,${Buffer.from(csv).toString("base64")}"`,
        ),
      );
      assert.match(table, /download="sales.csv"/u);
      assert.doesNotMatch(table, /<script>alert\(9\)<\/script>/u);

      const offlinePeerResp = await fetch(
        `http://127.0.0.1:${port}/api/artifacts/${artifactId}/export?format=md&hostId=remote-peer:missing`,
      );
      assert.equal(offlinePeerResp.status, 503);
      assert.equal(
        offlinePeerResp.headers.get("content-security-policy"),
        "sandbox; default-src 'none'",
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("exports multi-file artifacts as a valid zip archive with mandatory download-only security headers", async () => {
    const artifactId = "art_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const files: Record<string, { mediaType: string; data: Buffer }> = {
      "index.html": {
        mediaType: "text/html",
        data: Buffer.from(
          "<!doctype html><h1>Offline App</h1><script src='./app.js'></script>",
          "utf8",
        ),
      },
      "app.js": {
        mediaType: "application/javascript",
        data: Buffer.from("console.log('offline');\n".repeat(40), "utf8"),
      },
      "assets/pixel.png": {
        mediaType: "image/png",
        data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]),
      },
    };

    const localHost = {
      request: (async (method: string, params: Record<string, unknown>) => {
        if (method === ARTIFACTS_GET_METHOD) {
          const entries = Object.entries(files).map(([filePath, entry]) => ({
            path: filePath,
            sha256: "b".repeat(64),
            mediaType: entry.mediaType,
            byteLength: entry.data.byteLength,
          }));
          const totalBytes = entries.reduce((sum, e) => sum + e.byteLength, 0);
          return {
            artifact: {
              id: artifactId,
              kind: "web",
              title: "Offline Bundle",
              excerpt: "Offline App",
              entryPath: "index.html",
              projectPath: null,
              originThreadId: null,
              originRoomId: null,
              sourceUiCardId: null,
              workspaceSyncPath: null,
              headVersion: 2,
              fileCount: entries.length,
              totalBytes,
              createdAt: "2026-06-05T10:00:00.000Z",
              updatedAt: "2026-06-05T10:00:00.000Z",
              deletedAt: null,
            },
            version: {
              version: 2,
              authorKind: "agent",
              authorId: null,
              note: null,
              restoredFromVersion: null,
              fileCount: entries.length,
              totalBytes,
              createdAt: "2026-06-05T10:00:00.000Z",
            },
            files: entries,
          };
        }
        if (method === ARTIFACTS_READ_FILE_METHOD) {
          const relPath = String(params.path);
          const entry = files[relPath];
          if (!entry) throw new Error(`missing file ${relPath}`);
          return {
            artifactId,
            version: 2,
            path: relPath,
            sha256: "b".repeat(64),
            mediaType: entry.mediaType,
            byteLength: entry.data.byteLength,
            encoding: "base64",
            content: entry.data.toString("base64"),
            truncated: false,
          };
        }
        throw new Error(`unexpected method ${method}`);
      }) as ArtifactsHostClient["request"],
    };

    const server = createServer((req, res) => {
      void serveArtifactExport(localHost, req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const zipResp = await fetch(
        `http://127.0.0.1:${port}/api/artifacts/${artifactId}/export?version=2&format=zip`,
      );
      assert.equal(zipResp.status, 200);
      assert.equal(zipResp.headers.get("content-type"), "application/octet-stream");
      assert.equal(
        zipResp.headers.get("content-disposition"),
        'attachment; filename="Offline-Bundle.zip"',
      );
      assert.equal(zipResp.headers.get("x-content-type-options"), "nosniff");
      assert.equal(zipResp.headers.get("cache-control"), "no-store");
      assert.equal(zipResp.headers.get("content-security-policy"), "sandbox; default-src 'none'");

      const zipBuf = Buffer.from(await zipResp.arrayBuffer());
      // Parse local file headers from ZIP archive to verify every entry and payload round-trips cleanly.
      const extracted = new Map<string, Buffer>();
      let offset = 0;
      while (offset + 4 <= zipBuf.byteLength && zipBuf.readUInt32LE(offset) === 0x04034b50) {
        const method = zipBuf.readUInt16LE(offset + 8);
        const compSize = zipBuf.readUInt32LE(offset + 18);
        const nameLen = zipBuf.readUInt16LE(offset + 26);
        const extraLen = zipBuf.readUInt16LE(offset + 28);
        const nameStart = offset + 30;
        const name = zipBuf.subarray(nameStart, nameStart + nameLen).toString("utf8");
        const dataStart = nameStart + nameLen + extraLen;
        const rawPayload = zipBuf.subarray(dataStart, dataStart + compSize);
        const decoded = method === 8 ? inflateRawSync(rawPayload) : rawPayload;
        extracted.set(name, decoded);
        offset = dataStart + compSize;
      }

      assert.deepEqual([...extracted.keys()].sort(), Object.keys(files).sort());
      for (const [filePath, entry] of Object.entries(files)) {
        assert.deepEqual(extracted.get(filePath), entry.data);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("renders C++ code fences and empty headings without hanging the event loop", () => {
    const html = renderMarkdownToOfflineHtml(
      "Edge Markdown",
      "```c++\nint main() { return 0; }\n```\n\n# \n\nTail paragraph",
    );
    assert.match(html, /class="language-c\+\+"/u);
    assert.match(html, /int main\(\)/u);
    assert.match(html, /<p>Tail paragraph<\/p>/u);
  });

  it("keeps UI cards and artifact events sharing the same anchorAfterItemId stable across repeated syncs", () => {
    const log = new SessionLog(
      { version: 4, id: "thread-1", createdAt: 0, isSeeded: false },
      {
        readLines: () => [],
        readJson: (_path, fallback) => fallback,
        writeLines: () => {},
        writeJson: () => {},
        appendLine: () => {},
      },
      () => {},
    );
    log.append("turn/start", { turn: 1, turnId: "turn-1" }, undefined, 1000);
    log.append(
      "tool/result",
      { message: { source: { callId: "item-1" }, content: [] } },
      undefined,
      1005,
    );
    log.append("assistant/message", { message: { id: "msg-1" } }, undefined, 1020);
    log.append("turn/end", { turn: 1 }, undefined, 1030);

    const turns = new Map([
      [
        "turn-1",
        {
          turn: 1,
          startSeq: 0,
          endSeq: 3,
          itemSeqs: new Map([["item-1", 1]]),
        },
      ],
    ]);

    const uiCards = [
      {
        cardId: "card_1",
        kind: "spec" as const,
        interactionMode: "passive" as const,
        status: "pending" as const,
        scope: {
          kind: "thread" as const,
          threadId: "thr_1",
          turnId: "turn-1",
          anchorAfterItemId: "item-1",
        },
        payload: {
          kind: "spec" as const,
          title: "Card",
          interactionMode: "passive" as const,
          root: { type: "text", content: "hi" },
        },
        createdAt: "2026-06-01T10:00:01.000Z",
        updatedAt: "2026-06-01T10:00:01.000Z",
      },
    ];
    const artifactEvents: ArtifactStreamEvent[] = [
      {
        id: "evt_1",
        artifactId: "art_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        version: 1,
        action: "created",
        title: "Spec",
        kind: "document",
        summary: null,
        threadId: "thr_1",
        turnId: "turn-1",
        anchorAfterItemId: "item-1",
        roomId: null,
        groupSeq: null,
        createdAt: "2026-06-01T10:00:02.000Z",
        deletedAt: null,
      },
    ];

    // First sync pair inserts both overlays
    syncTurnViewsWithUiCards(log, turns, uiCards as never, false);
    syncTurnViewsWithArtifactEvents(log, turns, artifactEvents, false);
    const epochAfterFirst = log.epoch;
    const orderAfterFirst = log.events.map((e) =>
      e.type === "user/message" ? (e.data as { id?: string }).id : e.type,
    );

    // Subsequent sync pairs must be strictly idempotent with zero epoch churn
    for (let i = 0; i < 3; i += 1) {
      syncTurnViewsWithUiCards(log, turns, uiCards as never, false);
      syncTurnViewsWithArtifactEvents(log, turns, artifactEvents, false);
      assert.equal(log.epoch, epochAfterFirst);
      assert.deepEqual(
        log.events.map((e) =>
          e.type === "user/message" ? (e.data as { id?: string }).id : e.type,
        ),
        orderAfterFirst,
      );
    }
  });
});
