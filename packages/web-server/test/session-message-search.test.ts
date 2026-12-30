import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { GROUPS_LIST_METHOD, type GroupRoom } from "@codexhost/shared-contracts";
import { ChSessions } from "../src/ch-sessions.ts";
import type { WebGroupsSidebarVisibility } from "../src/group-sidebar-visibility.ts";
import { WebGroups } from "../src/groups.ts";
import { RemoteSessions } from "../src/remote-sessions.ts";
import {
  MAX_INDEXED_MESSAGE_BYTES,
  MAX_SEARCH_SNIPPET_CODE_POINTS,
  SEARCH_INDEX_FILENAME,
  SessionMessageSearchIndex,
  sessionSearchIndexPath,
  buildMatchSnippet,
  extractIndexableMessages,
  findInSessionEvents,
  stripMarkdownForSearch,
  truncateUtf8Safe,
} from "../src/session-message-search.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { IDLE_VIEW_MS } from "../src/web-thread-state.ts";
import { Workspaces } from "../src/workspaces.ts";
import type { WireEvent } from "../src/session-log.ts";
import type { ChThread } from "../src/ch-thread-view.ts";
import { FakeChHost } from "./support/ch-host.ts";

it("separates message hits before a full scan and restores each profile on return", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-search-profiles-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const isolated = "a".repeat(32);
  // A previously used custom CODEX_HOME may have written the unscoped index.
  const legacy = new SessionMessageSearchIndex(data.path("cache", SEARCH_INDEX_FILENAME));
  try {
    assert.ok(
      legacy.replaceSession("legacy", [{ seq: 1, role: "user", body: "needle", createdAt: 1 }]),
    );
  } finally {
    legacy.close();
  }
  for (const [scope, id] of [
    ["shared", "one"],
    [isolated, "two"],
    ["unknown", "volatile"],
  ] as const) {
    const index = new SessionMessageSearchIndex(sessionSearchIndexPath(data, scope));
    try {
      assert.deepEqual(index.search("needle").items, []);
      assert.ok(index.replaceSession(id, [{ seq: 1, role: "user", body: "needle", createdAt: 1 }]));
    } finally {
      index.close();
    }
  }
  for (const [scope, ids] of [
    ["shared", ["one"]],
    [isolated, ["two"]],
    ["unknown", []],
  ] as const) {
    const index = new SessionMessageSearchIndex(sessionSearchIndexPath(data, scope));
    try {
      assert.deepEqual(
        index.search("needle").items.map((hit) => hit.sessionId),
        ids,
      );
    } finally {
      index.close();
    }
  }
});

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

  // Both SQL paths must exclude unrelated sessions before ranking and JS eligibility checks.
  for (const query of ["40", "权限拦截"]) {
    const checked: string[] = [];
    const scoped = index.search(query, {
      sessionIds: new Set(["sess-en"]),
      allowSession: (id) => {
        checked.push(id);
        return true;
      },
    });
    assert.deepEqual(checked, []);
    assert.deepEqual(scoped, { items: [], hasMore: false });
    assert.equal(
      index.search(query, { sessionIds: new Set(["sess-cn"]) }).items[0]?.sessionId,
      "sess-cn",
    );
    assert.deepEqual(index.search(query, { sessionIds: new Set() }).items, []);
  }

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
  let hydrate = () => hydration.promise;
  sessions.setHiddenGroupVisibilityProvider(
    () => current,
    () => hydrate(),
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

  // Stale memberships cannot authorize a find, and refusing one must not purge the index.
  const find = (sessionId: string) =>
    rpc.dispatch("session/findIn", { args: { request: { sessionId, query: "cached" } } });
  current = { ...current, stale: true };
  const unavailable = await find("now-visible");
  assert.ok(!unavailable.ok);
  assert.equal(unavailable.error.code, "session/find-unavailable");
  assert.equal(index.search("cached").items.length, 1);
  current = { hiddenIds: new Set(["still-hidden"]), visibleIds: new Set(["now-visible"]) };
  assert.ok((await find("now-visible")).ok);
  assert.equal((await find("still-hidden")).ok, false);

  // Groups change while a cold session is being read: use the refreshed membership, not the first one.
  const request = host.request.bind(host);
  for (const [sessionId, hiddenAfterRefresh] of [
    ["hidden-mid-read", true],
    ["visible-mid-read", false],
  ] as const) {
    host.add(sessionId, root).turns.push({
      id: "t",
      status: "completed",
      items: [{ id: "u", type: "userMessage", content: [{ type: "text", text: "cached" }] }],
    });
    assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
    let changed = false;
    host.request = async (method, params) => {
      const result = await request(method, params);
      if (!changed && (params as { threadId?: unknown }).threadId === sessionId) {
        changed = true;
        current = { hiddenIds: new Set(), visibleIds: new Set(), stale: true };
        hydrate = async () =>
          (current = {
            hiddenIds: new Set(hiddenAfterRefresh ? [sessionId] : []),
            visibleIds: new Set(),
          });
      }
      return result;
    };
    const found = await find(sessionId);
    assert.ok(changed);
    if (hiddenAfterRefresh) {
      assert.ok(!found.ok);
      assert.equal(found.error.code, "session/not-found");
    } else {
      assert.ok(found.ok);
      assert.equal((found.value as { totalMatches: number }).totalMatches, 1);
    }
  }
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
  let sessions: ChSessions | undefined;
  t.after(async () => {
    await sessions?.close();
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
  sessions = new ChSessions(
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

it("findInSession counts exact case-insensitive literal substrings in ascending seq order and search exposes seq", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-msg-find-in-"));
  const dbPath = join(root, SEARCH_INDEX_FILENAME);
  const index = new SessionMessageSearchIndex(dbPath);
  t.after(() => {
    index.close();
    rmSync(root, { recursive: true, force: true });
  });

  index.mergeSession(
    "s-1",
    [
      {
        seq: 10,
        role: "user",
        messageId: "m-10",
        body: "Check foo.bar === FOO.BAR on 127.0.0.1 and 中间测试中文",
        createdAt: 1000,
      },
    ],
    1000,
  );
  assert.equal(index.isSessionFullyIndexed("s-1"), false);

  index.replaceSession(
    "s-1",
    [
      {
        seq: 2,
        role: "user",
        messageId: "m-2",
        body: "Early foo.bar === 1",
        createdAt: 500,
      },
      {
        seq: 10,
        role: "assistant",
        messageId: "m-10",
        body: "Check foo.bar === FOO.BAR on 127.0.0.1 and 中间测试中文",
        createdAt: 1000,
      },
    ],
    1000,
  );
  assert.equal(index.isSessionFullyIndexed("s-1"), true);

  const fooRes = index.findInSession("s-1", "FOO.BAR");
  assert.equal(fooRes.totalMatches, 3);
  assert.deepEqual(fooRes.items, [
    { seq: 2, messageId: "m-2", role: "user", matchCount: 1 },
    { seq: 10, messageId: "m-10", role: "assistant", matchCount: 2 },
  ]);

  const eqRes = index.findInSession("s-1", "===");
  assert.equal(eqRes.totalMatches, 2);
  assert.equal(eqRes.items.length, 2);

  const ipRes = index.findInSession("s-1", "127.0.0.1");
  assert.equal(ipRes.totalMatches, 1);
  assert.equal(ipRes.items[0]?.seq, 10);

  const cjkRes = index.findInSession("s-1", "中");
  assert.equal(cjkRes.totalMatches, 2);
  assert.equal(cjkRes.items[0]?.seq, 10);

  const globalHit = index.search("127.0.0.1");
  assert.equal(globalHit.items[0]?.seq, 10);
});

it("session/findIn indexes one paginated session on demand, excludes non-body blocks, and guards hidden sessions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-rpc-find-in-"));
  const host = new FakeChHost();

  const longThread = host.add("long-sess", root, "Long Paginated Session");
  for (let i = 0; i < 60; i += 1) {
    longThread.turns.push({
      id: `turn-${i}`,
      status: "completed",
      items: [
        {
          id: `u-${i}`,
          type: "userMessage",
          content: [
            {
              type: "text",
              text:
                i === 0
                  ? 'Ancient alpha_needle and <msg private="true">secret_whisper</msg>'
                  : i === 59
                    ? "Recent alpha_needle twice alpha_needle"
                    : `Regular user turn ${i}`,
            },
          ],
        },
        {
          id: `r-${i}`,
          type: "reasoning",
          summary: ["alpha_needle in reasoning must be excluded"],
        },
        {
          id: `a-${i}`,
          type: "agentMessage",
          text: i === 25 ? "Middle assistant alpha_needle" : `Assistant reply ${i}`,
        },
      ],
    });
  }

  const otherThread = host.add("other-sess", root, "Other Cold Session");
  otherThread.turns.push({
    id: "other-t-1",
    status: "completed",
    items: [
      {
        id: "other-u-1",
        type: "userMessage",
        content: [{ type: "text", text: "alpha_needle in untouched session" }],
      },
    ],
  });

  const hiddenThread = host.add("hidden-sess", root, "Hidden Session");
  hiddenThread.ephemeral = true;
  hiddenThread.turns.push({
    id: "hidden-t-1",
    status: "completed",
    items: [
      {
        id: "hidden-u-1",
        type: "userMessage",
        content: [{ type: "text", text: "alpha_needle in hidden session" }],
      },
    ],
  });

  const readCalls: string[] = [];
  const origRequest = host.request.bind(host);
  host.request = async (method, params) => {
    if (
      (method === "codexhost/thread/history/read" || method === "thread/read") &&
      typeof (params as { threadId?: unknown })?.threadId === "string"
    ) {
      readCalls.push((params as { threadId: string }).threadId);
    }
    return origRequest(method, params);
  };

  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  sessions.setHiddenGroupVisibilityProvider(() => ({
    hiddenIds: new Set(["group-hidden-sess"]),
    memberToGroup: new Map(),
  }));
  t.after(async () => {
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });

  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  streams.routeSessions = () => {};
  sessions.register(rpc, streams);

  await rpc.dispatch("session/list", { args: {} });
  readCalls.length = 0;

  const findRes = await rpc.dispatch("session/findIn", {
    args: { request: { sessionId: "long-sess", query: "alpha_needle" } },
  });
  assert.ok(findRes.ok);
  const val = findRes.value as {
    items: Array<{ seq: number; messageId?: string; role: string; matchCount: number }>;
    totalMatches: number;
  };
  assert.equal(val.totalMatches, 4);
  assert.equal(val.items.length, 3);
  assert.equal(val.items[0]?.role, "user");
  assert.equal(val.items[0]?.matchCount, 1);
  assert.equal(val.items[1]?.role, "assistant");
  assert.equal(val.items[1]?.matchCount, 1);
  assert.equal(val.items[2]?.role, "user");
  assert.equal(val.items[2]?.matchCount, 2);
  const [item0, item1, item2] = val.items;
  assert.ok(item0 && item1 && item2 && item0.seq < item1.seq && item1.seq < item2.seq);

  // Private group whispers are excluded
  const whisperRes = await rpc.dispatch("session/findIn", {
    args: { request: { sessionId: "long-sess", query: "secret_whisper" } },
  });
  assert.ok(whisperRes.ok);
  assert.equal((whisperRes.value as { totalMatches: number }).totalMatches, 0);

  // Only `long-sess` was read on demand; `other-sess` was never cold-scanned
  assert.equal(readCalls.includes("other-sess"), false);

  // Hidden / ephemeral sessions are rejected
  const hiddenRes = await rpc.dispatch("session/findIn", {
    args: { request: { sessionId: "hidden-sess", query: "alpha_needle" } },
  });
  assert.equal(hiddenRes.ok, false);

  const hiddenGroupRes = await rpc.dispatch("session/findIn", {
    args: { request: { sessionId: "group-hidden-sess", query: "alpha_needle" } },
  });
  assert.equal(hiddenGroupRes.ok, false);

  // Concurrent deletion while on-demand pagination is in flight must not resurrect ghost index entries
  const deleteRaceThread = host.add("delete-race-sess", root, "Delete Race Session");
  for (let i = 1; i <= 120; i += 1) {
    deleteRaceThread.turns.push({
      id: `dr-t-${String(i)}`,
      status: "completed",
      items: [
        {
          id: `dr-u-${String(i)}`,
          type: "userMessage",
          content: [{ type: "text", text: i === 5 ? "ghost_race_needle" : `filler ${String(i)}` }],
        },
      ],
    });
  }
  await rpc.dispatch("session/list", { args: {} });
  let deletedDuringLoad = false;
  const prevRequest = host.request.bind(host);
  host.request = async (method, params) => {
    const res = await prevRequest(method, params);
    if (
      !deletedDuringLoad &&
      method === "thread/turns/list" &&
      (params as { threadId?: unknown })?.threadId === "delete-race-sess" &&
      typeof (params as { cursor?: unknown })?.cursor === "string"
    ) {
      deletedDuringLoad = true;
      await rpc.dispatch("session/delete", {
        args: { request: { sessionId: "delete-race-sess" } },
      });
    }
    return res;
  };
  const raceRes = await rpc.dispatch("session/findIn", {
    args: { request: { sessionId: "delete-race-sess", query: "ghost_race_needle" } },
  });
  assert.equal(deletedDuringLoad, true);
  assert.ok(raceRes.ok);
  assert.equal((raceRes.value as { totalMatches: number }).totalMatches, 0);
  const internal = sessions as unknown as {
    messageSearch: SessionMessageSearchIndex;
    fullyIndexedSessions: Set<string>;
  };
  assert.equal(internal.messageSearch.search("ghost_race_needle").items.length, 0);
  assert.equal(internal.fullyIndexedSessions.has("delete-race-sess"), false);
});

it("stripMarkdownForSearch preserves literal markdown inside inline code and fenced code blocks", () => {
  assert.equal(
    stripMarkdownForSearch(
      "Use `**literal**`, ``_keep_me_``, and `` `_with_ticks_` `` with **bold** and *italic*",
    ),
    "Use **literal**, _keep_me_, and `_with_ticks_` with bold and italic",
  );

  const fencedMultiline = [
    "## Heading **title**",
    "```python",
    "# comment",
    "def f(**kwargs):",
    "    return '[link](https://example.com)'",
    "```",
    "See [docs](https://example.com) and ~~old~~.",
  ].join("\n");
  const strippedMultiline = stripMarkdownForSearch(fencedMultiline);
  assert.ok(strippedMultiline.includes("Heading title"));
  assert.ok(strippedMultiline.includes("# comment"));
  assert.ok(strippedMultiline.includes("def f(**kwargs):"));
  assert.ok(strippedMultiline.includes("'[link](https://example.com)'"));
  assert.ok(strippedMultiline.includes("See docs and old."));

  const fencedFolded = "Intro **bold** ```py # keep **kwargs ``` outro [label](url)";
  const strippedFolded = stripMarkdownForSearch(fencedFolded);
  assert.ok(strippedFolded.includes("Intro bold"));
  assert.ok(strippedFolded.includes("# keep **kwargs"));
  assert.ok(strippedFolded.includes("outro label"));
});

it("session/findIn searches past the 16 KiB FTS clamp even after idle view eviction", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const root = mkdtempSync(join(tmpdir(), "ch-rpc-find-in-long-tail-"));
  const host = new FakeChHost();
  const thread = host.add("long-tail-sess", root, "Long Tail Session");
  const filler = "padding_word ".repeat(1600); // > 20 KiB
  assert.ok(Buffer.byteLength(filler, "utf8") > MAX_INDEXED_MESSAGE_BYTES);
  thread.turns.push({
    id: "turn-long-1",
    status: "completed",
    items: [
      {
        id: "u-long-1",
        type: "userMessage",
        content: [{ type: "text", text: "Check the very end of the long assistant reply" }],
      },
      {
        id: "a-long-1",
        type: "agentMessage",
        text: `${filler} tail_after_16kb_needle and \`**literal_code**\``,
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

  // 1. Cold query finds tail past 16 KiB and marks SQLite source as truncated.
  const first = await rpc.dispatch("session/findIn", {
    args: { request: { sessionId: "long-tail-sess", query: "tail_after_16kb_needle" } },
  });
  assert.ok(first.ok);
  assert.equal((first.value as { totalMatches: number }).totalMatches, 1);

  const internal = sessions as unknown as {
    messageSearch: SessionMessageSearchIndex;
  };
  assert.equal(internal.messageSearch.sessionHasTruncatedMessages("long-tail-sess"), true);

  // 2. Literal markdown inside inline code in the tail is also searchable.
  const codeHit = await rpc.dispatch("session/findIn", {
    args: { request: { sessionId: "long-tail-sess", query: "**literal_code**" } },
  });
  assert.ok(codeHit.ok);
  assert.equal((codeHit.value as { totalMatches: number }).totalMatches, 1);

  // 3. After idle view eviction, session/findIn still loads full untruncated text instead of returning 0 from truncated SQLite.
  t.mock.timers.tick(IDLE_VIEW_MS + 60_000);
  const afterEvict = await rpc.dispatch("session/findIn", {
    args: { request: { sessionId: "long-tail-sess", query: "tail_after_16kb_needle" } },
  });
  assert.ok(afterEvict.ok);
  assert.equal((afterEvict.value as { totalMatches: number }).totalMatches, 1);
});

it("handles empty-body (reasoning/tool-only) sessions cleanly without throwing session/find-incomplete or reloading history", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-rpc-find-in-empty-"));
  const dbPath = join(root, SEARCH_INDEX_FILENAME);
  const index = new SessionMessageSearchIndex(dbPath);
  let sessions: ChSessions | undefined;
  t.after(async () => {
    await sessions?.close();
    index.close();
    rmSync(root, { recursive: true, force: true });
  });

  // Unit check: recordEmptySource marks an empty session as fully indexed, and clearing a populated session retains the source row.
  assert.equal(index.replaceSession("empty-only", [], 1000, {}, { recordEmptySource: true }), true);
  assert.equal(index.isSessionFullyIndexed("empty-only"), true);
  assert.deepEqual(index.findInSession("empty-only", "anything"), { items: [], totalMatches: 0 });

  index.replaceSession(
    "cleared-sess",
    [{ seq: 1, role: "user", body: "temporary text", createdAt: 1000 }],
    1000,
  );
  assert.equal(index.replaceSession("cleared-sess", [], 2000), true);
  assert.equal(index.isSessionFullyIndexed("cleared-sess"), true);
  assert.deepEqual(index.findInSession("cleared-sess", "temporary"), {
    items: [],
    totalMatches: 0,
  });

  // End-to-end check: reasoning-only session returns empty hits and does not re-read history on repeat queries.
  const host = new FakeChHost();
  const emptyThread = host.add("reasoning-only-sess", root, "Reasoning Only");
  emptyThread.turns.push({
    id: "turn-r-1",
    status: "completed",
    items: [{ id: "r-only-1", type: "reasoning", summary: ["hidden_thought_token"] }],
  });

  let historyReadCount = 0;
  const origRequest = host.request.bind(host);
  host.request = async (method, params) => {
    if (
      (method === "codexhost/thread/history/read" || method === "thread/read") &&
      (params as { threadId?: unknown })?.threadId === "reasoning-only-sess"
    ) {
      historyReadCount += 1;
    }
    return origRequest(method, params);
  };

  sessions = new ChSessions(host, new Workspaces(new DataDir(root), root), new EventHub(root));

  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  streams.routeSessions = () => {};
  sessions.register(rpc, streams);
  await rpc.dispatch("session/list", { args: {} });

  const q1 = await rpc.dispatch("session/findIn", {
    args: { request: { sessionId: "reasoning-only-sess", query: "hidden_thought_token" } },
  });
  assert.ok(q1.ok);
  assert.deepEqual(q1.value, { items: [], totalMatches: 0 });
  const readsAfterFirst = historyReadCount;

  const q2 = await rpc.dispatch("session/findIn", {
    args: { request: { sessionId: "reasoning-only-sess", query: "another_query" } },
  });
  assert.ok(q2.ok);
  assert.deepEqual(q2.value, { items: [], totalMatches: 0 });
  assert.equal(historyReadCount, readsAfterFirst);
});

it("guards hidden group sessions in RemoteSessions session/findIn and uses untruncated event matching", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-remote-find-in-"));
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
      return { data: [], nextCursor: null };
    }
    throw new Error(`Unexpected op: ${op.kind}`);
  });
  remote.setHiddenGroupVisibilityProvider(() => ({
    hiddenIds: new Set(["web-remote:peer-1:hidden-member"]),
    memberToGroup: new Map(),
  }));
  t.after(() => {
    remote.close();
    rmSync(root, { recursive: true, force: true });
  });

  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  streams.routeSessions = () => {};
  rpc.register("session/findIn", () => ({ items: [], totalMatches: 0 }));
  remote.install(rpc, streams);

  const hiddenRes = await rpc.dispatch("session/findIn", {
    args: { request: { sessionId: "web-remote:peer-1:hidden-member", query: "hello" } },
  });
  assert.equal(hiddenRes.ok, false);

  // Direct check on findInSessionEvents for untruncated long tail + code-safe markdown strip.
  const filler = "x ".repeat(9000);
  const events: WireEvent[] = [
    {
      type: "assistant/message",
      seq: 7,
      time: 1000,
      data: {
        message: {
          role: "assistant",
          id: "a-7",
          content: [{ type: "text", text: `${filler}\`**exact**\` tail_token` }],
        },
      },
    },
  ];
  assert.equal(findInSessionEvents(events, "**exact**").totalMatches, 1);
  assert.equal(findInSessionEvents(events, "tail_token").totalMatches, 1);
});
