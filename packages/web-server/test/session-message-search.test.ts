import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { GROUPS_LIST_METHOD, type GroupRoom } from "@codexhost/shared-contracts";
import { ChSessions } from "../src/ch-sessions.ts";
import { WebGroups, type WebGroupsSidebarVisibility } from "../src/groups.ts";
import { RemoteSessions } from "../src/remote-sessions.ts";
import {
  MAX_INDEXED_MESSAGE_BYTES,
  MAX_SEARCH_SNIPPET_CODE_POINTS,
  SEARCH_INDEX_FILENAME,
  SessionMessageSearchIndex,
  buildMatchSnippet,
  extractIndexableMessages,
  truncateUtf8Safe,
} from "../src/session-message-search.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { IDLE_VIEW_MS } from "../src/web-thread-state.ts";
import { Workspaces } from "../src/workspaces.ts";
import type { WireEvent } from "../src/session-log.ts";
import type { ChThread } from "../src/ch-thread-view.ts";
import { FakeChHost } from "./support/ch-host.ts";

it("supports CJK 1-2 char instr fallback, >=3 char FTS5 trigram, and multi-term English AND search", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-msg-search-cjk-"));
  const dbPath = join(root, SEARCH_INDEX_FILENAME);
  const index = new SessionMessageSearchIndex(dbPath);
  t.after(() => {
    index.close();
    rmSync(root, { recursive: true, force: true });
  });

  index.replaceSession(
    "sess-cn",
    [
      {
        seq: 1,
        role: "user",
        messageId: "m-cn-1",
        body: "请帮我排查 403 权限拦截以及文档批注冲突问题。",
        createdAt: 1000,
      },
      {
        seq: 2,
        role: "assistant",
        messageId: "m-cn-2",
        body: "已经定位到网关鉴权缓存失效导致 403，并修复了并发批注合并逻辑。",
        createdAt: 2000,
      },
    ],
    2000,
  );
  index.replaceSession(
    "sess-en",
    [
      {
        seq: 1,
        role: "user",
        messageId: "m-en-1",
        body: "Refactor bearer token middleware and retry refresh after reconnect.",
        createdAt: 3000,
      },
      {
        seq: 2,
        role: "assistant",
        messageId: "m-en-2",
        body: "Updated auth middleware to refresh expired bearer tokens atomically.",
        createdAt: 4000,
      },
    ],
    4000,
  );

  if (process.platform !== "win32") {
    const mode = statSync(dbPath).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  // 2-char CJK (`instr` fallback)
  const shortCn = index.search("批注");
  assert.equal(shortCn.items.length, 1);
  assert.equal(shortCn.items[0]?.sessionId, "sess-cn");
  assert.equal(shortCn.items[0]?.matchKind, "message");
  assert.ok(shortCn.items[0]?.snippet.includes("批注"));

  // 2-char numeric prefix (`instr` fallback)
  const shortNum = index.search("40");
  assert.equal(shortNum.items.length, 1);
  assert.equal(shortNum.items[0]?.sessionId, "sess-cn");

  // >=3-char CJK (FTS5 `trigram`)
  const longCn = index.search("权限拦截");
  assert.equal(longCn.items.length, 1);
  assert.equal(longCn.items[0]?.sessionId, "sess-cn");
  assert.equal(longCn.items[0]?.role, "user");
  assert.equal(longCn.items[0]?.messageId, "m-cn-1");

  // Mixed >=3-char + 2-char CJK
  const mixedCn = index.search("网关鉴权 批注");
  assert.equal(mixedCn.items.length, 1);
  assert.equal(mixedCn.items[0]?.sessionId, "sess-cn");
  assert.equal(mixedCn.items[0]?.role, "assistant");

  // Multi-term English AND query (case-insensitive)
  const multiEn = index.search("BEARER middleware");
  assert.equal(multiEn.items.length, 1);
  assert.equal(multiEn.items[0]?.sessionId, "sess-en");
  assert.equal(multiEn.items[0]?.matchKind, "message");

  // Non-matching AND combination returns empty
  const miss = index.search("bearer 批注");
  assert.equal(miss.items.length, 0);
});

it("handles incremental upsert, rollback replacement, deletion hard cleanup, and 16KB clamping", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-msg-search-lifecycle-"));
  const dbPath = join(root, SEARCH_INDEX_FILENAME);
  const index = new SessionMessageSearchIndex(dbPath);
  t.after(() => {
    index.close();
    rmSync(root, { recursive: true, force: true });
  });

  index.replaceSession(
    "sess-1",
    [
      { seq: 1, role: "user", messageId: "u1", body: "Initial prompt alpha", createdAt: 100 },
      {
        seq: 2,
        role: "assistant",
        messageId: "a1",
        body: "Retracted draft phantom",
        createdAt: 200,
      },
    ],
    200,
  );
  assert.equal(index.search("phantom").items.length, 1);

  // Rollback/resend: replace with updated turns; retracted message must vanish completely.
  index.replaceSession(
    "sess-1",
    [
      { seq: 1, role: "user", messageId: "u1", body: "Initial prompt alpha", createdAt: 100 },
      {
        seq: 2,
        role: "assistant",
        messageId: "a2",
        body: "Committed replacement omega",
        createdAt: 300,
      },
    ],
    300,
  );
  assert.equal(index.search("phantom").items.length, 0);
  const replaced = index.search("omega");
  assert.equal(replaced.items.length, 1);
  assert.equal(replaced.items[0]?.messageId, "a2");

  // Hard delete purges both message and FTS rows.
  index.deleteSession("sess-1");
  assert.equal(index.search("omega").items.length, 0);
  assert.equal(index.search("alpha").items.length, 0);

  // Safe UTF-8 clamping to <= 16KB and snippet window <= 240 code points.
  const oversized = `${"前".repeat(6000)} target_keyword ${"后".repeat(6000)}`;
  const clamped = truncateUtf8Safe(oversized, MAX_INDEXED_MESSAGE_BYTES);
  assert.ok(Buffer.byteLength(clamped, "utf8") <= MAX_INDEXED_MESSAGE_BYTES);

  const longBody = `${"prefix ".repeat(120)}needle_anchor${" suffix".repeat(120)}`;
  index.replaceSession(
    "sess-long",
    [{ seq: 1, role: "assistant", body: longBody, createdAt: 500 }],
    500,
  );
  const longHit = index.search("needle_anchor");
  assert.equal(longHit.items.length, 1);
  assert.ok(longHit.items[0]?.snippet.includes("needle_anchor"));
  assert.ok(Array.from(longHit.items[0]?.snippet ?? "").length <= MAX_SEARCH_SNIPPET_CODE_POINTS);
});

it("extracts only plain text from user/message and assistant/message, excluding images, tools, and reasoning", () => {
  const events: WireEvent[] = [
    {
      type: "user/message",
      seq: 1,
      time: 1000,
      data: {
        role: "user",
        id: "u-1",
        content: [
          { type: "text", text: "Check login flow" },
          { type: "image", attachment: { id: "img-1" }, text: "secret_image_caption" },
        ],
      },
    },
    {
      type: "assistant/message",
      seq: 2,
      time: 2000,
      data: {
        message: {
          role: "assistant",
          id: "a-1",
          content: [
            { type: "reasoning", text: "internal_thinking_draft_only" },
            { type: "text", text: "Verified OAuth callback handler." },
            { type: "tool-call", id: "tc-1", name: "shell", arguments: '{"cmd":"secret_cmd"}' },
            { type: "image", attachment: { id: "img-2" } },
          ],
        },
      },
    },
    {
      type: "tool/result",
      seq: 3,
      time: 3000,
      data: { output: "huge_tool_stdout_noise" },
    },
  ];

  const extracted = extractIndexableMessages(events);
  assert.equal(extracted.length, 2);
  assert.equal(extracted[0]?.role, "user");
  assert.equal(extracted[0]?.body, "Check login flow");
  assert.equal(extracted[1]?.role, "assistant");
  assert.equal(extracted[1]?.body, "Verified OAuth callback handler.");
  assert.ok(!extracted.some((item) => item.body.includes("internal_thinking_draft_only")));
  assert.ok(!extracted.some((item) => item.body.includes("secret_cmd")));
  assert.ok(!extracted.some((item) => item.body.includes("huge_tool_stdout_noise")));
  assert.ok(!extracted.some((item) => item.body.includes("secret_image_caption")));
});

it("self-heals automatically on corrupt SQLite file or mismatched schema version", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-msg-search-corrupt-"));
  const dbPath = join(root, SEARCH_INDEX_FILENAME);
  let activeIndex: SessionMessageSearchIndex | undefined;
  t.after(() => {
    activeIndex?.close();
    rmSync(root, { recursive: true, force: true });
  });

  // 1. Corrupt bytes on disk
  writeFileSync(dbPath, "NOT A VALID SQLITE DATABASE FILE!!!", "utf8");
  activeIndex = new SessionMessageSearchIndex(dbPath);
  assert.deepEqual(activeIndex.search("anything"), { items: [], hasMore: false });
  activeIndex.replaceSession(
    "recovered-1",
    [{ seq: 1, role: "user", body: "Recovered successfully after corruption", createdAt: 100 }],
    100,
  );
  assert.equal(activeIndex.search("Recovered").items[0]?.sessionId, "recovered-1");
  activeIndex.close();
  activeIndex = undefined;

  // 2. Schema version mismatch triggers clean rebuild
  const raw = new DatabaseSync(dbPath);
  raw.prepare("UPDATE meta SET value = '999' WHERE key = 'schema_version'").run();
  raw.close();

  activeIndex = new SessionMessageSearchIndex(dbPath);
  // Rebuilt empty cleanly; prior stale rows are gone and new writes succeed.
  assert.equal(activeIndex.search("Recovered").items.length, 0);
  activeIndex.replaceSession(
    "rebuilt-2",
    [{ seq: 1, role: "assistant", body: "Fresh index after schema upgrade", createdAt: 200 }],
    200,
  );
  assert.equal(activeIndex.search("schema upgrade").items[0]?.sessionId, "rebuilt-2");
});

it("integrates incrementally with ChSessions and RemoteSessions without cold scanning, excluding ephemeral/sidechat, retaining archives, and cleaning up on delete", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-msg-search-e2e-"));
  const dbPath = join(root, SEARCH_INDEX_FILENAME);
  const host = new FakeChHost();
  const mainThread = host.add("main-thread", root, "Auth service");
  mainThread.turns.push({
    id: "turn-1",
    status: "completed",
    items: [
      {
        id: "u-1",
        type: "userMessage",
        content: [{ type: "text", text: "请修复 webhook 签名校验失败问题" }],
      },
      {
        id: "r-1",
        type: "reasoning",
        summary: ["hidden_reasoning_token"],
      },
      {
        id: "a-1",
        type: "agentMessage",
        text: "已修复 webhook HMAC 签名校验并补充单测。",
      },
    ],
  });

  const coldThread = host.add("cold-thread", root, "Never opened");
  coldThread.turns.push({
    id: "cold-turn-1",
    status: "completed",
    items: [
      {
        id: "cu-1",
        type: "userMessage",
        content: [{ type: "text", text: "cold_history_never_scanned_token" }],
      },
    ],
  });

  const ephemeralThread = host.add("ephemeral-thread", root, "Temp scratch");
  ephemeralThread.ephemeral = true;
  ephemeralThread.turns.push({
    id: "eph-turn-1",
    status: "completed",
    items: [
      {
        id: "eu-1",
        type: "userMessage",
        content: [{ type: "text", text: "ephemeral_secret_phrase" }],
      },
    ],
  });

  const sidechatThread = host.add("sidechat-thread", root, "Private sidechat");
  sidechatThread.attachedToThreadId = "main-thread";
  sidechatThread.turns.push({
    id: "sc-turn-1",
    status: "completed",
    items: [
      {
        id: "su-1",
        type: "userMessage",
        content: [{ type: "text", text: "sidechat_private_phrase" }],
      },
    ],
  });

  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    dbPath,
  );
  const remote = new RemoteSessions(new EventHub(root), async (op) => {
    if (op.kind === "hosts") {
      return [
        {
          hostId: "remote-peer:peer-1",
          online: true,
          epoch: "11111111-1111-4111-8111-111111111111",
          displayName: "Peer One",
          projects: [],
        },
      ];
    }
    if (op.kind === "list") {
      const remoteRow: ChThread = {
        id: "remote-t-1",
        cwd: "/remote/repo",
        modelProvider: "openai",
        createdAt: 100,
        updatedAt: 200,
        status: { type: "idle" },
        name: "Remote webhook title",
        turns: [],
      };
      return { data: [remoteRow], nextCursor: null };
    }
    throw new Error(`Unexpected op: ${op.kind}`);
  });
  t.after(async () => {
    remote.close();
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });

  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  streams.routeSessions = () => {};
  sessions.register(rpc, streams);
  remote.install(rpc, streams);
  await remote.refresh();

  // Populate directory catalog (no view() opened yet -> zero cold-scanning).
  const listed = await rpc.dispatch("session/list", { args: {} });
  assert.ok(listed.ok);
  const coldCheck = await rpc.dispatch("session/search", {
    args: { request: { query: "cold_history_never_scanned_token", scope: "messages" } },
  });
  assert.ok(coldCheck.ok);
  assert.deepEqual(coldCheck.value, { items: [], hasMore: false });

  // Open main-thread view -> incrementally indexed in SQLite.
  const proj = await rpc.dispatch("session/projections", {
    args: { request: { sessionId: "main-thread" } },
  });
  assert.ok(proj.ok);

  // Also view ephemeral & sidechat threads -> must remain excluded from index.
  await rpc.dispatch("session/projections", {
    args: { request: { sessionId: "ephemeral-thread" } },
  });
  await rpc.dispatch("session/projections", {
    args: { request: { sessionId: "sidechat-thread" } },
  });

  // Search messages scope: returns local FTS5 hit and is NOT polluted by remote title-only match.
  const msgHit = await rpc.dispatch("session/search", {
    args: { request: { query: "webhook", scope: "messages" } },
  });
  assert.ok(msgHit.ok);
  const msgVal = msgHit.value as {
    items: Array<{
      sessionId: string;
      snippet: string;
      role: string;
      matchKind: string;
      archived?: boolean;
      sessionTitle?: string;
    }>;
    hasMore: boolean;
  };
  assert.equal(msgVal.items.length, 1);
  assert.equal(msgVal.items[0]?.sessionId, "main-thread");
  assert.equal(msgVal.items[0]?.matchKind, "message");
  assert.equal(msgVal.items[0]?.archived, false);
  assert.equal(msgVal.items[0]?.sessionTitle, "Auth service");
  assert.ok(msgVal.items[0]?.snippet.includes("webhook"));

  // Default session/search preserves local FTS5 matchKind alongside remote matches.
  const combinedHit = await rpc.dispatch("session/search", {
    args: { request: { query: "webhook" } },
  });
  assert.ok(combinedHit.ok);
  const combinedVal = combinedHit.value as {
    items: Array<{ sessionId: string; matchKind?: string }>;
  };
  assert.equal(combinedVal.items[0]?.sessionId, "main-thread");
  assert.equal(combinedVal.items[0]?.matchKind, "message");
  assert.ok(combinedVal.items.some((item) => item.sessionId.startsWith("web-remote:")));

  // Reasoning, ephemeral, and sidechat content must never be indexed.
  for (const forbidden of [
    "hidden_reasoning_token",
    "ephemeral_secret_phrase",
    "sidechat_private_phrase",
  ]) {
    const res = await rpc.dispatch("session/search", {
      args: { request: { query: forbidden, scope: "messages" } },
    });
    assert.ok(res.ok);
    assert.deepEqual(res.value, { items: [], hasMore: false });
  }

  // Archiving keeps indexed message content and reflects live archived status.
  const archivedRes = await rpc.dispatch("workspace/archiveSession", {
    args: { request: { sessionId: "main-thread" } },
  });
  assert.ok(archivedRes.ok);
  const afterArchive = await rpc.dispatch("session/search", {
    args: { request: { query: "HMAC", scope: "messages" } },
  });
  assert.ok(afterArchive.ok);
  const afterArchiveVal = afterArchive.value as {
    items: Array<{ sessionId: string; archived?: boolean }>;
  };
  assert.equal(afterArchiveVal.items.length, 1);
  assert.equal(afterArchiveVal.items[0]?.sessionId, "main-thread");
  assert.equal(afterArchiveVal.items[0]?.archived, true);

  // Deleting hard-cleans SQLite records so deleted messages disappear immediately.
  const delRes = await rpc.dispatch("session/delete", {
    args: { request: { sessionId: "main-thread" } },
  });
  assert.ok(delRes.ok);
  const afterDelete = await rpc.dispatch("session/search", {
    args: { request: { query: "HMAC", scope: "messages" } },
  });
  assert.ok(afterDelete.ok);
  assert.deepEqual(afterDelete.value, { items: [], hasMore: false });

  await sessions.close();
  const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const excludedSourceCount = inspectDb
      .prepare(
        "SELECT COUNT(*) AS cnt FROM source WHERE session_id IN ('ephemeral-thread', 'sidechat-thread', 'cold-thread')",
      )
      .get() as { cnt: number };
    const excludedMessageCount = inspectDb
      .prepare(
        "SELECT COUNT(*) AS cnt FROM message WHERE session_id IN ('ephemeral-thread', 'sidechat-thread', 'cold-thread')",
      )
      .get() as { cnt: number };
    assert.equal(excludedSourceCount.cnt, 0);
    assert.equal(excludedMessageCount.cnt, 0);

    const deletedSourceCount = inspectDb
      .prepare("SELECT COUNT(*) AS cnt FROM source WHERE session_id = 'main-thread'")
      .get() as { cnt: number };
    const deletedMessageCount = inspectDb
      .prepare("SELECT COUNT(*) AS cnt FROM message WHERE session_id = 'main-thread'")
      .get() as { cnt: number };
    const deletedFtsCount = inspectDb
      .prepare("SELECT COUNT(*) AS cnt FROM message_fts WHERE message_fts MATCH 'webhook'")
      .get() as { cnt: number };
    assert.equal(deletedSourceCount.cnt, 0);
    assert.equal(deletedMessageCount.cnt, 0);
    assert.equal(deletedFtsCount.cnt, 0);
  } finally {
    inspectDb.close();
  }
});

it("avoids >160 single-session truncation, supports FTS5 special symbols, sets incremental auto_vacuum, and hard-deletes SQLite rows", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-msg-search-sql-"));
  const dbPath = join(root, SEARCH_INDEX_FILENAME);
  const index = new SessionMessageSearchIndex(dbPath);
  t.after(() => {
    index.close();
    rmSync(root, { recursive: true, force: true });
  });

  // Session A has 200 matching messages; session B has 1 older matching message.
  const floodMessages = Array.from({ length: 200 }, (_, i) => ({
    seq: i + 1,
    role: "assistant" as const,
    messageId: `flood-${i + 1}`,
    body: `Repeated deploy pipeline log entry ${i + 1} with special token "quoted" and star*value NEAR match.`,
    createdAt: 10_000 + i,
  }));
  index.replaceSession("sess-flood", floodMessages, 20_000, {
    sessionTitle: "Flood Session",
    archived: false,
  });
  index.replaceSession(
    "sess-other",
    [
      {
        seq: 1,
        role: "user",
        messageId: "other-1",
        body: "Secondary deploy pipeline verification check",
        createdAt: 500,
      },
    ],
    500,
    { sessionTitle: "Other Session", archived: false },
  );

  // Verify both sessions appear without sess-flood crowding out sess-other.
  const deduped = index.search("deploy pipeline");
  assert.deepEqual(deduped.items.map((item) => item.sessionId).sort(), [
    "sess-flood",
    "sess-other",
  ]);

  // Verify FTS5 special symbols (`"`, `*`, `NEAR`) do not throw or fail.
  for (const symbolQuery of ['"quoted"', "star*value", "NEAR", '"', "*"]) {
    const res = index.search(symbolQuery);
    assert.equal(res.items[0]?.sessionId, "sess-flood");
  }

  // Delete sess-flood and verify SQLite source, message, and FTS tables are truly purged on disk.
  index.deleteSession("sess-flood");
  index.close();

  const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const autoVacuum = inspectDb.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum?: number };
    assert.equal(autoVacuum.auto_vacuum, 2);
    const floodSourceCount = inspectDb
      .prepare("SELECT COUNT(*) AS cnt FROM source WHERE session_id = ?")
      .get("sess-flood") as { cnt: number };
    const floodMsgCount = inspectDb
      .prepare("SELECT COUNT(*) AS cnt FROM message WHERE session_id = ?")
      .get("sess-flood") as { cnt: number };
    const ftsRemaining = inspectDb
      .prepare("SELECT COUNT(*) AS cnt FROM message_fts WHERE message_fts MATCH '\"quoted\"'")
      .get() as { cnt: number };
    assert.equal(floodSourceCount.cnt, 0);
    assert.equal(floodMsgCount.cnt, 0);
    assert.equal(ftsRemaining.cnt, 0);
  } finally {
    inspectDb.close();
  }
});

it("preserves archived and page-2+ sessions across restarts, hydrates hidden group visibility on cold search, and avoids remote quota starvation", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-msg-search-restart-"));
  const dbPath = join(root, "cache", SEARCH_INDEX_FILENAME);
  const host = new FakeChHost();

  const hiddenMember = host.add("group-hidden-1", root, "Hidden Member");
  hiddenMember.turns.push({
    id: "t-hid",
    status: "completed",
    items: [
      {
        id: "u-hid",
        type: "userMessage",
        content: [{ type: "text", text: "secret_group_whisper deploy_marker" }],
      },
    ],
  });

  const archivedThread = host.add("archived-1", root, "Archived Auth Thread");
  archivedThread.updatedAt = 9_000;
  archivedThread.turns.push({
    id: "t-arch",
    status: "completed",
    items: [
      {
        id: "u-arch",
        type: "userMessage",
        content: [{ type: "text", text: "deploy_marker archived token rotation" }],
      },
    ],
  });

  const page2Thread = host.add("page2-1", root, "Page Two Thread");
  page2Thread.updatedAt = 8_000;
  page2Thread.turns.push({
    id: "t-p2",
    status: "completed",
    items: [
      {
        id: "u-p2",
        type: "userMessage",
        content: [{ type: "text", text: "deploy_marker second page context" }],
      },
    ],
  });

  // Also add 20 active local threads so unscoped search hits the 20-item local cap.
  for (let i = 0; i < 20; i += 1) {
    const thr = host.add(`local-${i}`, root, `Local Thread ${i}`);
    thr.turns.push({
      id: `t-loc-${i}`,
      status: "completed",
      items: [
        {
          id: `u-loc-${i}`,
          type: "userMessage",
          content: [{ type: "text", text: `quota_probe local body ${i}` }],
        },
      ],
    });
  }

  let catalogPageMode: "partial-head" | "full-with-archived" = "full-with-archived";
  const baseRequest = host.request.bind(host);
  const hiddenRoom: GroupRoom = {
    roomId: "11111111-1111-4111-8111-111111111111",
    title: "Hidden Room",
    defaultCwd: root,
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 4,
    lastSeq: 0,
    rosterVersion: 1,
    memoryVersion: 0,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    members: [
      {
        memberId: "22222222-2222-4222-8222-222222222222",
        handle: "hidden_agent",
        displayName: "Hidden Agent",
        harnessId: "fake",
        threadId: "group-hidden-1",
        status: "active",
        showInSidebar: false,
        joinedAtSeq: 0,
        lastDeliveredSeq: 0,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
  let groupRooms = [hiddenRoom];
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === GROUPS_LIST_METHOD) {
      return { rooms: groupRooms } as T;
    }
    if (method === "codexhost/thread/catalog/read" && catalogPageMode === "partial-head") {
      // Simulate page 1 omitting archived-1 and page2-1 with non-null cursor.
      const visible = [...host.threads.values()].filter(
        (thr) => thr.id !== "archived-1" && thr.id !== "page2-1" && thr.id !== "deleted-1",
      );
      return {
        threads: visible.map((thr) => ({ ...structuredClone(thr), turns: [] })),
        ownership: visible.map((thr) => host.threadOwnership(thr.id)),
        officialCursor: { live: "cursor-page-2" },
        archivedThreadIds: [],
      } as T;
    }
    return baseRequest<T>(method, params);
  };

  // Phase 1: index all sessions into SQLite on disk, archive archived-1, and index a hidden member
  // before hidden visibility is marked (simulating stale DB row prior to restart).
  const sessions1 = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    dbPath,
  );
  const rpc1 = new RpcRegistry();
  const streams1 = new StreamRegistry();
  streams1.routeSessions = () => {};
  sessions1.register(rpc1, streams1);

  for (const id of [
    "group-hidden-1",
    "archived-1",
    "page2-1",
    ...Array.from({ length: 20 }, (_, i) => `local-${i}`),
  ]) {
    await rpc1.dispatch("session/projections", { args: { request: { sessionId: id } } });
  }
  await rpc1.dispatch("workspace/archiveSession", {
    args: { request: { sessionId: "archived-1" } },
  });
  await sessions1.close();

  // Phase 2: restart web-server on the same dbPath against the running Host, with partial catalog
  // (nextCursor !== null), WITHOUT calling groups/list first.
  host.closed = false;
  catalogPageMode = "partial-head";
  const sessions2 = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    dbPath,
  );
  const groups2 = new WebGroups(host, new EventHub(root));
  sessions2.setHiddenGroupVisibilityProvider(
    () => groups2.sidebarVisibility(),
    () => groups2.ensureSidebarVisibility(),
  );
  const remote2 = new RemoteSessions(new EventHub(root), async (op) => {
    if (op.kind === "hosts") {
      return [
        {
          hostId: "remote-peer:peer-1",
          online: true,
          epoch: "22222222-2222-4222-8222-222222222222",
          displayName: "Peer One",
          projects: [],
        },
      ];
    }
    if (op.kind === "list") {
      return {
        data: [
          {
            id: "remote-quota-1",
            cwd: "/remote/repo",
            modelProvider: "openai",
            createdAt: 100,
            updatedAt: 5000,
            status: { type: "idle" },
            name: "Remote quota_probe match",
            turns: [],
          } satisfies ChThread,
        ],
        nextCursor: null,
      };
    }
    throw new Error(`Unexpected op: ${op.kind}`);
  });
  t.after(async () => {
    groups2.close();
    remote2.close();
    await sessions2.close();
    rmSync(root, { recursive: true, force: true });
  });

  const rpc2 = new RpcRegistry();
  const streams2 = new StreamRegistry();
  streams2.routeSessions = () => {};
  sessions2.register(rpc2, streams2);
  groups2.register(rpc2);
  remote2.install(rpc2, streams2);
  await remote2.refresh();

  // Partial head-page catalog load (omits archived-1 and page2-1, nextCursor !== null).
  await rpc2.dispatch("session/list", { args: {} });

  // Search immediately before any client calls groups/list:
  // 1) group-hidden-1 must be hydrated and excluded!
  // 2) archived-1 and page2-1 must BOTH be returned with persisted metadata!
  const search1 = await rpc2.dispatch("session/search", {
    args: { request: { query: "deploy_marker", scope: "messages" } },
  });
  assert.ok(search1.ok);
  const items1 = (
    search1.value as {
      items: Array<{
        sessionId: string;
        sessionTitle?: string;
        archived?: boolean;
        updatedAt?: number;
      }>;
    }
  ).items;
  assert.deepEqual(items1.map((item) => item.sessionId).sort(), ["archived-1", "page2-1"]);
  const archHit = items1.find((item) => item.sessionId === "archived-1");
  assert.equal(archHit?.sessionTitle, "Archived Auth Thread");
  assert.equal(archHit?.archived, true);
  assert.equal(archHit?.updatedAt, 9_000_000);

  // Repeat search to verify page2-1 and archived-1 were NOT ghost-deleted!
  const search2 = await rpc2.dispatch("session/search", {
    args: { request: { query: "deploy_marker", scope: "messages" } },
  });
  assert.ok(search2.ok);
  assert.equal((search2.value as { items: unknown[] }).items.length, 2);

  // Make page 2 visible again between filtering a hit and the queued index cleanup.
  groupRooms = [
    { ...hiddenRoom, members: hiddenRoom.members.map((m) => ({ ...m, threadId: "page2-1" })) },
  ];
  assert.ok((await rpc2.dispatch(GROUPS_LIST_METHOD, {})).ok);
  const pageQuery = { args: { request: { query: "second page context", scope: "messages" } } };
  const denied = rpc2.dispatch("session/search", pageQuery);
  groupRooms = [hiddenRoom];
  const restored = rpc2.dispatch(GROUPS_LIST_METHOD, {});
  assert.deepEqual(await denied, { ok: true, value: { items: [], hasMore: false } });
  assert.ok((await restored).ok);
  const visibleAgain = await rpc2.dispatch("session/search", pageQuery);
  assert.ok(visibleAgain.ok);
  assert.deepEqual(visibleAgain.value, {
    items: items1.filter((item) => item.sessionId === "page2-1"),
    hasMore: false,
  });

  // Unscoped search with 20 local message hits must still surface remote matches!
  const quotaRes = await rpc2.dispatch("session/search", {
    args: { request: { query: "quota_probe" } },
  });
  assert.ok(quotaRes.ok);
  const quotaItems = (quotaRes.value as { items: Array<{ sessionId: string }> }).items;
  assert.ok(
    quotaItems.some((item) => item.sessionId.startsWith("web-remote:")),
    "remote matches must not be starved by 20 local message hits",
  );

  // Now simulate archived-1 genuinely deleted on Host + full includeArchived scan (nextCursor === null):
  // ghostIds cleanup should now purge archived-1 from SQLite.
  host.threads.delete("archived-1");
  host.archivedIds.delete("archived-1");
  catalogPageMode = "full-with-archived";
  await rpc2.dispatch("session/list", { args: { request: { includeArchived: true } } });

  const afterFullScan = await rpc2.dispatch("session/search", {
    args: { request: { query: "deploy_marker", scope: "messages" } },
  });
  assert.ok(afterFullScan.ok);
  assert.deepEqual(
    (afterFullScan.value as { items: Array<{ sessionId: string }> }).items.map((i) => i.sessionId),
    ["page2-1"],
  );
  // Allow microtask ghost cleanup to settle and verify SQLite rows for archived-1 & group-hidden-1 are deleted.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const remainingIds = (
      checkDb.prepare("SELECT session_id FROM source").all() as Array<{ session_id: string }>
    ).map((r) => r.session_id);
    assert.ok(!remainingIds.includes("group-hidden-1"));
    assert.ok(!remainingIds.includes("archived-1"));
    assert.ok(remainingIds.includes("page2-1"));
  } finally {
    checkDb.close();
  }
});

it("rechecks stale hidden sessions after hydration and purges only those still hidden", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-msg-search-visibility-"));
  const dbPath = join(root, SEARCH_INDEX_FILENAME);
  const index = new SessionMessageSearchIndex(dbPath);
  const host = new FakeChHost();
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    dbPath,
  );
  t.after(async () => {
    await sessions.close();
    index.close();
    rmSync(root, { recursive: true, force: true });
  });
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const ids = ["now-visible", "still-hidden"];
  let current: WebGroupsSidebarVisibility = {
    hiddenIds: new Set(ids),
    visibleIds: new Set(),
    stale: true,
  };
  const hydration = Promise.withResolvers<WebGroupsSidebarVisibility>();
  sessions.setHiddenGroupVisibilityProvider(
    () => current,
    () => hydration.promise,
  );
  for (const sessionId of ids) {
    host.add(sessionId, root);
    index.replaceSession(sessionId, [{ seq: 1, role: "user", body: "cached", createdAt: 1 }], 1);
    assert.ok((await rpc.dispatch("session/projections", { args: { request: { sessionId } } })).ok);
  }

  // Inspect the index directly: session/search would filter hits and trigger its own cleanup.
  const before = index.search("cached");
  assert.deepEqual(before.items.map((hit) => hit.sessionId).sort(), ids);
  hydration.resolve({ hiddenIds: new Set(ids), visibleIds: new Set() });
  // A newer update makes one session visible before the hydration continuation runs.
  current = { hiddenIds: new Set(["still-hidden"]), visibleIds: new Set(["now-visible"]) };
  await hydration.promise;
  assert.deepEqual(
    index.search("cached").items,
    before.items.filter((hit) => hit.sessionId === "now-visible"),
  );
});

it("does not delete or rebuild the database on non-corruption transient errors", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-msg-search-readonly-"));
  const dbPath = join(root, SEARCH_INDEX_FILENAME);
  t.after(() => {
    try {
      chmodSync(dbPath, 0o600);
    } catch {
      // Ignore cleanup chmod error.
    }
    rmSync(root, { recursive: true, force: true });
  });

  const seed = new SessionMessageSearchIndex(dbPath);
  seed.replaceSession(
    "keep-1",
    [{ seq: 1, role: "user", body: "Preserve intact across transient errors", createdAt: 100 }],
    100,
    { sessionTitle: "Keep Session", archived: false },
  );
  seed.close();

  // Force a non-corruption SQLITE_READONLY failure during openFresh PRAGMA journal_mode = WAL.
  chmodSync(dbPath, 0o444);
  const blocked = new SessionMessageSearchIndex(dbPath);
  // Trigger ensureDb() -> openFresh() on read-only file; must fail safely without unlinking dbPath.
  blocked.replaceSession(
    "keep-2",
    [{ seq: 1, role: "user", body: "Should not unlink existing db", createdAt: 200 }],
    200,
  );
  blocked.close();

  chmodSync(dbPath, 0o600);
  const reopened = new SessionMessageSearchIndex(dbPath);
  try {
    const res = reopened.search("Preserve intact");
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0]?.sessionId, "keep-1");
  } finally {
    reopened.close();
  }
});

it('strips private group whisper blocks (<msg ... private="true">) before indexing and searching', async (t) => {
  const events: WireEvent[] = [
    {
      type: "user/message",
      seq: 1,
      time: 1000,
      data: {
        role: "user",
        id: "u-whisper-only",
        content: [
          {
            type: "text",
            text: '<msg seq="2" from="Alice" sender_type="user" private="true">whisper_secret_only</msg>',
          },
        ],
      },
    },
    {
      type: "user/message",
      seq: 2,
      time: 2000,
      data: {
        role: "user",
        id: "u-mixed",
        content: [
          {
            type: "text",
            text: [
              '<codexhost_group room="Dev" you="Bob">',
              "<messages>",
              '<msg seq="3" from="user" sender_type="user">public_group_topic</msg>',
              '<msg seq="4" from="Alice" sender_type="user" private="true">whisper_secret_mixed\nsecond line</msg>',
              "</messages>",
              "</codexhost_group>",
            ].join("\n"),
          },
        ],
      },
    },
  ];

  const extracted = extractIndexableMessages(events);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0]?.messageId, "u-mixed");
  assert.ok(extracted[0]?.body.includes("public_group_topic"));
  assert.ok(!extracted[0]?.body.includes("whisper_secret_only"));
  assert.ok(!extracted[0]?.body.includes("whisper_secret_mixed"));

  const root = mkdtempSync(join(tmpdir(), "ch-msg-search-whisper-"));
  const host = new FakeChHost();
  const thread = host.add("bound-session", root, "Bound Local Session");
  thread.turns.push({
    id: "turn-whisper",
    status: "completed",
    items: [
      {
        id: "u-1",
        type: "userMessage",
        content: [
          {
            type: "text",
            text: '<msg seq="5" from="user" sender_type="user" private="true">whisper_end_to_end_secret</msg>',
          },
        ],
      },
      {
        id: "u-2",
        type: "userMessage",
        content: [
          {
            type: "text",
            text: '<msg seq="6" from="user" sender_type="user">public_end_to_end_note</msg><msg seq="7" from="user" sender_type="user" private="true">another_private_whisper</msg>',
          },
        ],
      },
    ],
  });

  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(async () => {
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });

  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  streams.routeSessions = () => {};
  sessions.register(rpc, streams);

  await rpc.dispatch("session/projections", { args: { request: { sessionId: "bound-session" } } });

  for (const secret of ["whisper_end_to_end_secret", "another_private_whisper"]) {
    const hit = await rpc.dispatch("session/search", {
      args: { request: { query: secret, scope: "messages" } },
    });
    assert.ok(hit.ok);
    assert.deepEqual(hit.value, { items: [], hasMore: false });
  }

  const publicHit = await rpc.dispatch("session/search", {
    args: { request: { query: "public_end_to_end_note", scope: "messages" } },
  });
  assert.ok(publicHit.ok);
  assert.equal(
    (publicHit.value as { items: Array<{ sessionId: string }> }).items[0]?.sessionId,
    "bound-session",
  );
});

it("preserves previously indexed older pages on mergeSession and after idle view eviction reopen", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-msg-search-evict-"));
  const dbPath = join(root, SEARCH_INDEX_FILENAME);
  const index = new SessionMessageSearchIndex(dbPath);
  t.after(() => {
    index.close();
    rmSync(root, { recursive: true, force: true });
  });

  // Unit check: mergeSession upserts by messageId without wiping earlier pages.
  index.replaceSession(
    "sess-merge",
    [
      { seq: 1, role: "user", messageId: "m-1", body: "older_page_alpha", createdAt: 100 },
      { seq: 2, role: "assistant", messageId: "m-2", body: "latest_page_v1", createdAt: 200 },
    ],
    200,
    { sessionTitle: "Merge Session", archived: false },
  );
  index.mergeSession(
    "sess-merge",
    [
      { seq: 2, role: "assistant", messageId: "m-2", body: "latest_page_v2", createdAt: 200 },
      { seq: 3, role: "user", messageId: "m-3", body: "newest_page_omega", createdAt: 300 },
    ],
    300,
    { sessionTitle: "Merge Session", archived: false },
  );
  // Empty partial batch must not wipe existing indexed rows.
  index.mergeSession("sess-merge", [], 350, { sessionTitle: "Merge Session", archived: false });

  assert.equal(index.search("older_page_alpha").items[0]?.sessionId, "sess-merge");
  assert.equal(index.search("latest_page_v1").items.length, 0);
  assert.equal(index.search("latest_page_v2").items[0]?.sessionId, "sess-merge");
  assert.equal(index.search("newest_page_omega").items[0]?.sessionId, "sess-merge");
  index.close();

  const inspectMergeDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const countRow = inspectMergeDb
      .prepare("SELECT COUNT(*) AS cnt FROM message WHERE session_id = 'sess-merge'")
      .get() as { cnt: number };
    assert.equal(countRow.cnt, 3);
  } finally {
    inspectMergeDb.close();
  }

  // End-to-end idle eviction + partial reopen check with ChSessions.
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const host = new FakeChHost();
  const thread = host.add("paged-evict", root, "Paged Eviction Thread");
  thread.turns = Array.from({ length: 8 }, (_, idx) => ({
    id: `turn-${idx + 1}`,
    status: "completed",
    items: [
      {
        id: `u-${idx + 1}`,
        type: "userMessage",
        content: [
          {
            type: "text",
            text:
              idx === 0
                ? "ancient_eviction_token from turn 1"
                : idx === 7
                  ? "recent_eviction_token from turn 8"
                  : `middle_turn_${idx + 1}`,
          },
        ],
      },
    ],
  }));

  const e2eDbPath = join(root, "e2e-evict.sqlite");
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    e2eDbPath,
  );
  t.after(async () => {
    await sessions.close();
  });

  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  streams.routeSessions = () => {};
  sessions.register(rpc, streams);

  // 1. Initial open loads only latest 5 turns (turns 4..8, hasMoreHistory = true).
  const proj1 = await rpc.dispatch("session/projections", {
    args: { request: { sessionId: "paged-evict" } },
  });
  assert.ok(proj1.ok);
  assert.deepEqual(
    (
      await rpc.dispatch("session/search", {
        args: { request: { query: "ancient_eviction_token", scope: "messages" } },
      })
    ).value,
    { items: [], hasMore: false },
  );

  // 2. Paginate older turns (turns 1..3) -> ancient_eviction_token is now indexed.
  const pageRes = await rpc.dispatch("session/page", {
    args: {
      request: {
        address: { sessionId: "paged-evict" },
        throughSeq: Number.MAX_SAFE_INTEGER,
        beforeSeq: 0,
      },
    },
  });
  assert.ok(pageRes.ok);
  const beforeEvict = await rpc.dispatch("session/search", {
    args: { request: { query: "ancient_eviction_token", scope: "messages" } },
  });
  assert.ok(beforeEvict.ok);
  assert.equal(
    (beforeEvict.value as { items: Array<{ sessionId: string }> }).items[0]?.sessionId,
    "paged-evict",
  );

  // 3. Trigger idle eviction and reopen via session/projections (only latest 5 turns loaded, hasMoreHistory = true).
  t.mock.timers.tick(IDLE_VIEW_MS + 60_000);
  const proj2 = await rpc.dispatch("session/projections", {
    args: { request: { sessionId: "paged-evict" } },
  });
  assert.ok(proj2.ok);

  // 4. Older page message must still be preserved and searchable alongside the latest page.
  const afterEvictAncient = await rpc.dispatch("session/search", {
    args: { request: { query: "ancient_eviction_token", scope: "messages" } },
  });
  assert.ok(afterEvictAncient.ok);
  assert.equal(
    (afterEvictAncient.value as { items: Array<{ sessionId: string }> }).items[0]?.sessionId,
    "paged-evict",
  );
  const afterEvictRecent = await rpc.dispatch("session/search", {
    args: { request: { query: "recent_eviction_token", scope: "messages" } },
  });
  assert.ok(afterEvictRecent.ok);
  assert.equal(
    (afterEvictRecent.value as { items: Array<{ sessionId: string }> }).items[0]?.sessionId,
    "paged-evict",
  );
});

it("prioritizes titleHits ahead of 20 messageHits in unscoped session/search", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-msg-search-title-prio-"));
  const host = new FakeChHost();

  for (let i = 0; i < 20; i += 1) {
    const thr = host.add(`body-only-${i}`, root, `Unrelated Session ${i}`);
    thr.turns.push({
      id: `t-body-${i}`,
      status: "completed",
      items: [
        {
          id: `u-body-${i}`,
          type: "userMessage",
          content: [{ type: "text", text: `priority_probe message body ${i}` }],
        },
      ],
    });
  }

  const titleTarget = host.add("title-target", root, "priority_probe");
  titleTarget.turns.push({
    id: "t-title-target",
    status: "completed",
    items: [
      {
        id: "u-title-target",
        type: "userMessage",
        content: [{ type: "text", text: "priority_probe inside body too" }],
      },
    ],
  });

  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(async () => {
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });

  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  streams.routeSessions = () => {};
  sessions.register(rpc, streams);

  await rpc.dispatch("session/list", { args: {} });
  for (let i = 0; i < 20; i += 1) {
    await rpc.dispatch("session/projections", {
      args: { request: { sessionId: `body-only-${i}` } },
    });
  }
  await rpc.dispatch("session/projections", { args: { request: { sessionId: "title-target" } } });

  const res = await rpc.dispatch("session/search", {
    args: { request: { query: "priority_probe" } },
  });
  assert.ok(res.ok);
  const val = res.value as {
    items: Array<{ sessionId: string; snippet: string }>;
    hasMore: boolean;
  };
  assert.equal(val.items.length, 20);
  assert.equal(val.hasMore, true);
  assert.equal(val.items[0]?.sessionId, "title-target");
  assert.equal(val.items[0]?.snippet, "priority_probe");
});

it("keeps trailing characters in buildMatchSnippet at end of long text and rebuilds on FTS5 integrity-check failure", (t) => {
  // Minor #4: match at the very end of an oversized body must not drop the final character.
  const longTrailingBody = `${"a".repeat(300)} needle_tail`;
  const snippet = buildMatchSnippet(longTrailingBody, ["needle_tail"]);
  assert.ok(snippet.startsWith("…"));
  assert.ok(snippet.endsWith("needle_tail"), `expected trailing token intact, got: ${snippet}`);
  assert.ok(Array.from(snippet).length <= MAX_SEARCH_SNIPPET_CODE_POINTS);

  // Minor #5: FTS5 integrity-check catches content/FTS desync and triggers clean rebuild.
  const root = mkdtempSync(join(tmpdir(), "ch-msg-search-fts-integrity-"));
  const dbPath = join(root, SEARCH_INDEX_FILENAME);
  let activeIndex: SessionMessageSearchIndex | undefined;
  t.after(() => {
    activeIndex?.close();
    rmSync(root, { recursive: true, force: true });
  });

  activeIndex = new SessionMessageSearchIndex(dbPath);
  activeIndex.replaceSession(
    "seed-1",
    [{ seq: 1, role: "user", body: "original indexed token", createdAt: 100 }],
    100,
  );
  activeIndex.close();
  activeIndex = undefined;

  // Corrupt external-content consistency by deleting triggers and modifying `message` directly.
  const raw = new DatabaseSync(dbPath);
  raw.exec(
    "DROP TRIGGER message_au; UPDATE message SET folded = 'desynced_body' WHERE session_id = 'seed-1';",
  );
  raw.close();

  activeIndex = new SessionMessageSearchIndex(dbPath);
  assert.deepEqual(activeIndex.search("original"), { items: [], hasMore: false });
  activeIndex.replaceSession(
    "seed-2",
    [{ seq: 1, role: "user", body: "rebuilt healthy token", createdAt: 200 }],
    200,
  );
  assert.equal(activeIndex.search("rebuilt").items[0]?.sessionId, "seed-2");
});
