import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type * as NodeSqlite from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createUsageStatisticsAdapter } from "../src/plugin.js";
import {
  collectCodexAncestors,
  collectCodexDescendants,
  collectCodexDescendantsWithStatus,
} from "../src/subagent-edges.js";

const requireNodeBuiltin = createRequire(import.meta.url);
const { DatabaseSync } = requireNodeBuiltin("node:sqlite") as typeof NodeSqlite;

const ROOT = "00000000-0000-4000-8000-000000000010";
const SUB_A = "00000000-0000-4000-8000-000000000011";
const SUB_B = "00000000-0000-4000-8000-000000000012";
const FORK_F = "00000000-0000-4000-8000-000000000013";
const SIDE_CHAT = "00000000-0000-4000-8000-000000000014";
const MISSING_SUB = "00000000-0000-4000-8000-000000000015";

const line = (type: string, payload: object, timestamp = "2026-12-24T01:00:00Z") =>
  `${JSON.stringify({ timestamp, type, payload })}\n`;

const requestRows = (
  threadId: string,
  responseId: string,
  inputTokens: number,
  outputTokens: number,
  model = "gpt-5",
  timestamp = "2026-12-24T01:00:05Z",
) =>
  line("turn_context", { turn_id: responseId, model }, timestamp) +
  line(
    "token_usage_record",
    {
      thread_id: threadId,
      session_id: threadId,
      turn_id: responseId,
      response_id: responseId,
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cached_input_tokens: 0,
        reasoning_output_tokens: 0,
      },
    },
    timestamp,
  );

let home: string;
const signal = () => new AbortController().signal;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "codex-subagent-edges-"));
  await mkdir(path.join(home, "sessions"), { recursive: true });
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function createStateDb(filePath: string): void {
  const db = new DatabaseSync(filePath);
  try {
    db.exec(`
      CREATE TABLE thread_spawn_edges (
        parent_thread_id TEXT NOT NULL,
        child_thread_id TEXT NOT NULL PRIMARY KEY,
        status TEXT NOT NULL
      );
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        agent_nickname TEXT,
        agent_role TEXT,
        agent_path TEXT,
        name TEXT,
        attached_thread_parent_id TEXT
      );
    `);
    const insertEdge = db.prepare(
      "INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id, status) VALUES (?, ?, 'open')",
    );
    insertEdge.run(ROOT, SUB_A);
    insertEdge.run(SUB_A, SUB_B);
    insertEdge.run(ROOT, MISSING_SUB);

    const insertThread = db.prepare(`
      INSERT INTO threads (id, rollout_path, created_at, updated_at, source, cwd, title, agent_nickname, agent_role, agent_path, name, attached_thread_parent_id)
      VALUES (?, '', 1700000000, 1700000100, ?, '/workspace/demo', ?, ?, ?, ?, ?, ?)
    `);
    insertThread.run(ROOT, "vscode", "Root Session", null, null, null, "Root Session", null);
    insertThread.run(
      SUB_A,
      JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: ROOT, depth: 1 } } }),
      "Subagent A",
      "Scout",
      "explorer",
      null,
      null,
      null,
    );
    insertThread.run(
      SUB_B,
      JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: SUB_A, depth: 2 } } }),
      "Subagent B",
      "Worker",
      "coder",
      null,
      null,
      null,
    );
    insertThread.run(
      MISSING_SUB,
      JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: ROOT, depth: 1 } } }),
      "Missing Subagent",
      "Ghost",
      null,
      null,
      null,
      null,
    );
    // Ordinary fork & attached Side Chat & internal review subagent must NOT be treated as spawned subagents.
    insertThread.run(FORK_F, "vscode", "Forked Session", null, null, null, "Forked Session", null);
    insertThread.run(SIDE_CHAT, "vscode", "Side Chat", null, null, null, "Side Chat", ROOT);
    insertThread.run(
      "00000000-0000-4000-8000-000000000016",
      JSON.stringify({ subagent: "review" }),
      "Internal Review",
      null,
      null,
      null,
      null,
      null,
    );
  } finally {
    db.close();
  }
}

describe("Codex subagent edges and recursive session rollup reads", () => {
  it("reads thread_spawn_edges from state_5.sqlite, skips forks/sidechats, and excludes inherited parent history", async () => {
    createStateDb(path.join(home, "state_5.sqlite"));

    await writeFile(
      path.join(home, "sessions", `rollout-2026-12-24T01-00-00-${ROOT}.jsonl`),
      line("session_meta", { id: ROOT, session_id: ROOT, cwd: "/workspace/demo" }) +
        requestRows(ROOT, "resp-root", 1_000, 100),
    );
    // SUB_A simulates a forked-context subagent that replayed parent history before its own turn.
    await writeFile(
      path.join(home, "sessions", `rollout-2026-12-24T01-01-00-${SUB_A}.jsonl`),
      line("session_meta", {
        id: SUB_A,
        session_id: SUB_A,
        cwd: "/workspace/demo",
        forked_from_id: ROOT,
        history_base: { thread_id: ROOT, end_ordinal_exclusive: 2 },
        source: { subagent: { thread_spawn: { parent_thread_id: ROOT, depth: 1 } } },
      }) +
        line(
          "event_msg",
          {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: 1_000,
                output_tokens: 100,
                cached_input_tokens: 0,
              },
              last_token_usage: { input_tokens: 1_000, output_tokens: 100, cached_input_tokens: 0 },
            },
          },
          "2026-12-24T01:01:01Z",
        ) +
        requestRows(SUB_A, "resp-a", 500, 50, "gpt-5", "2026-12-24T01:01:05Z"),
    );
    await writeFile(
      path.join(home, "sessions", `rollout-2026-12-24T01-02-00-${SUB_B}.jsonl`),
      line("session_meta", {
        id: SUB_B,
        session_id: SUB_B,
        cwd: "/workspace/demo",
        source: { subagent: { thread_spawn: { parent_thread_id: SUB_A, depth: 2 } } },
      }) + requestRows(SUB_B, "resp-b", 300, 30, "gpt-5", "2026-12-24T01:02:05Z"),
    );
    // Ordinary fork with forked_from_id (not in thread_spawn_edges, no source.subagent.thread_spawn).
    await writeFile(
      path.join(home, "sessions", `rollout-2026-12-24T01-03-00-${FORK_F}.jsonl`),
      line("session_meta", {
        id: FORK_F,
        session_id: FORK_F,
        cwd: "/workspace/demo",
        forked_from_id: ROOT,
      }) + requestRows(FORK_F, "resp-fork", 400, 40, "gpt-5", "2026-12-24T01:03:05Z"),
    );

    const plugin = createUsageStatisticsAdapter({
      environment: { CODEX_HOME: home },
      platform: process.platform,
      managedRemoteHost: false,
    });
    try {
      const edges = await plugin.usageStatistics.readSubagentEdges!(signal());
      expect(edges.map((e) => `${e.parentSessionId}->${e.childSessionId}`).sort()).toEqual([
        `${ROOT}->${SUB_A}`,
        `${ROOT}->${MISSING_SUB}`,
        `${SUB_A}->${SUB_B}`,
      ]);

      const subagents = await plugin.sessionUsage!.readSubagents!(ROOT, signal());
      expect(subagents.map((s) => [s.sessionId, s.parentSessionId, s.depth, s.complete])).toEqual([
        [SUB_A, ROOT, 1, true],
        [SUB_B, SUB_A, 2, true],
        [MISSING_SUB, ROOT, 1, false],
      ]);
      // SUB_A includes ONLY its own request (500 in / 50 out), NOT ROOT's inherited 1000 in / 100 out!
      expect(subagents[0]!.requests).toHaveLength(1);
      expect(subagents[0]!.requests[0]).toMatchObject({
        requestId: `${SUB_A}:resp-a`,
        inputTokens: 500,
        outputTokens: 50,
      });
      expect(subagents[0]!.title).toBe("Scout · explorer");
      expect(subagents[1]!.requests[0]).toMatchObject({
        requestId: `${SUB_B}:resp-b`,
        inputTokens: 300,
        outputTokens: 30,
      });
      expect(subagents[2]!.requests).toEqual([]);
      // Ancestor lookup walks up cached edges for live usage invalidation.
      expect(plugin.sessionUsage!.ancestorSessionIds!(SUB_B)).toEqual([SUB_A, ROOT]);
    } finally {
      await plugin.close();
    }
  });

  it("falls back to rollout session_meta source.subagent.thread_spawn when state DB is absent", async () => {
    await writeFile(
      path.join(home, "sessions", `rollout-2026-12-24T01-00-00-${ROOT}.jsonl`),
      line("session_meta", { id: ROOT, session_id: ROOT }) +
        requestRows(ROOT, "resp-root", 1_000, 100),
    );
    await writeFile(
      path.join(home, "sessions", `rollout-2026-12-24T01-01-00-${SUB_A}.jsonl`),
      line("session_meta", {
        id: SUB_A,
        session_id: SUB_A,
        source: {
          subagent: {
            thread_spawn: {
              parent_thread_id: ROOT,
              agent_nickname: "Helper",
              agent_role: "worker",
            },
          },
        },
      }) + requestRows(SUB_A, "resp-a", 500, 50),
    );
    await writeFile(
      path.join(home, "sessions", `rollout-2026-12-24T01-02-00-${FORK_F}.jsonl`),
      line("session_meta", { id: FORK_F, session_id: FORK_F, forked_from_id: ROOT }) +
        requestRows(FORK_F, "resp-f", 400, 40),
    );

    const plugin = createUsageStatisticsAdapter({
      environment: { CODEX_HOME: home },
      platform: process.platform,
      managedRemoteHost: false,
    });
    try {
      const subagents = await plugin.sessionUsage!.readSubagents!(ROOT, signal());
      expect(subagents).toHaveLength(1);
      expect(subagents[0]).toMatchObject({
        sessionId: SUB_A,
        parentSessionId: ROOT,
        depth: 1,
        title: "Helper · worker",
        complete: true,
      });
    } finally {
      await plugin.close();
    }
  });

  it("terminates cleanly on cycles in descendant and ancestor walks", () => {
    const cyclic = [
      { parentSessionId: ROOT, childSessionId: SUB_A },
      { parentSessionId: SUB_A, childSessionId: SUB_B },
      { parentSessionId: SUB_B, childSessionId: ROOT },
    ];
    expect(collectCodexDescendants(cyclic, ROOT).map((d) => [d.sessionId, d.depth])).toEqual([
      [SUB_A, 1],
      [SUB_B, 2],
    ]);
    expect(collectCodexAncestors(cyclic, SUB_B)).toEqual([SUB_A, ROOT]);
  });

  it("drops ghost rollout edges once deleted and does not poison state DB cache on transient read errors", async () => {
    const subFile = path.join(home, "sessions", `rollout-2026-12-24T01-01-00-${SUB_A}.jsonl`);
    await writeFile(
      path.join(home, "sessions", `rollout-2026-12-24T01-00-00-${ROOT}.jsonl`),
      line("session_meta", { id: ROOT, session_id: ROOT }) +
        requestRows(ROOT, "resp-root", 1_000, 100),
    );
    await writeFile(
      subFile,
      line("session_meta", {
        id: SUB_A,
        session_id: SUB_A,
        source: { subagent: { thread_spawn: { parent_thread_id: ROOT } } },
      }) + requestRows(SUB_A, "resp-a", 500, 50),
    );

    const plugin = createUsageStatisticsAdapter({
      environment: { CODEX_HOME: home },
      platform: process.platform,
      managedRemoteHost: false,
    });
    try {
      const before = await plugin.usageStatistics.readSubagentEdges!(signal());
      expect(before.map((e) => e.childSessionId)).toEqual([SUB_A]);

      // Delete subagent rollout: ghost edge must be pruned on next refresh/scan.
      await rm(subFile, { force: true });
      await plugin.usageStatistics.listSources(signal());
      const afterDelete = await plugin.usageStatistics.readSubagentEdges!(signal());
      expect(afterDelete).toEqual([]);

      // Write valid state_5.sqlite, read once, then replace with unreadable/corrupt SQLite-header bytes
      // and verify previously known DB edges survive transient read errors without poisoning the cache.
      const dbPath = path.join(home, "state_5.sqlite");
      createStateDb(dbPath);
      const validEdges = await plugin.usageStatistics.readSubagentEdges!(signal());
      expect(validEdges.map((e) => e.childSessionId).sort()).toEqual([SUB_A, SUB_B, MISSING_SUB]);

      await writeFile(
        dbPath,
        Buffer.concat([Buffer.from("SQLite format 3\0", "latin1"), Buffer.alloc(64, 0xff)]),
      );
      const duringError = await plugin.usageStatistics.readSubagentEdges!(signal());
      expect(duringError.map((e) => e.childSessionId).sort()).toEqual([SUB_A, SUB_B, MISSING_SUB]);
    } finally {
      await plugin.close();
    }
  });

  it("reports truncated=true when descendant traversal hits maxNodes", () => {
    const edges = [
      { parentSessionId: ROOT, childSessionId: SUB_A },
      { parentSessionId: ROOT, childSessionId: SUB_B },
      { parentSessionId: ROOT, childSessionId: MISSING_SUB },
    ];
    const capped = collectCodexDescendantsWithStatus(edges, ROOT, 64, 2);
    expect(capped.descendants).toHaveLength(2);
    expect(capped.truncated).toBe(true);
    const full = collectCodexDescendantsWithStatus(edges, ROOT, 64, 10);
    expect(full.descendants).toHaveLength(3);
    expect(full.truncated).toBe(false);
  });
});
