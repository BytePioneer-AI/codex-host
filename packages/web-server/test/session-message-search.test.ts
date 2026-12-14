import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { ChSessions } from "../src/ch-sessions.ts";
import { RemoteSessions } from "../src/remote-sessions.ts";
import {
  MAX_INDEXED_MESSAGE_BYTES,
  MAX_SEARCH_SNIPPET_CODE_POINTS,
  SEARCH_INDEX_FILENAME,
  SessionMessageSearchIndex,
  extractIndexableMessages,
  truncateUtf8Safe,
} from "../src/session-message-search.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "../src/transport.ts";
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
});
