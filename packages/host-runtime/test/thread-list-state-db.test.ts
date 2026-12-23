import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { JsonObject } from "@codexhost/protocol-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  hasLegacyOfficialRollouts,
  hasOfficialStateDb,
  OfficialStateDbProbe,
} from "../src/thread-list-state-db.js";
import { createFixture, startPiThread, stopFixture } from "./app-server-host-fixture.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "codexhost-statedb-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("thread/list state DB fast path and remainder cache integration", () => {
  it("detects state_*.sqlite and legacy rollout JSONL files under CODEX_HOME", async () => {
    const dir = makeTempDir();
    expect(await hasOfficialStateDb(dir)).toBe(false);
    expect(await hasLegacyOfficialRollouts(dir)).toBe(false);

    // Empty 0-byte file does not count as a populated state DB.
    writeFileSync(path.join(dir, "state_5.sqlite"), "");
    expect(await hasOfficialStateDb(dir)).toBe(false);

    writeFileSync(path.join(dir, "state_5.sqlite"), "SQLite format 3\0");
    expect(await hasOfficialStateDb(dir)).toBe(true);

    mkdirSync(path.join(dir, "sessions", "2026", "01", "01"), { recursive: true });
    writeFileSync(path.join(dir, "sessions", "2026", "01", "01", "rollout-1.jsonl"), "{}\n");
    expect(await hasLegacyOfficialRollouts(dir)).toBe(true);
  });

  it("respects env kill switch and per-generation fallback memory in OfficialStateDbProbe", async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "state_5.sqlite"), "SQLite format 3\0");
    let env: NodeJS.ProcessEnv = {};
    const probe = new OfficialStateDbProbe(dir, () => env);

    expect(await probe.canUseStateDbOnly(1)).toBe(true);
    probe.markFallback(1);
    expect(await probe.canUseStateDbOnly(1)).toBe(false);
    // New official generation resets fallback memory.
    expect(await probe.canUseStateDbOnly(2)).toBe(true);

    env = { CODEXHOST_THREAD_LIST_STATE_DB_FAST_PATH: "0" };
    expect(await probe.canUseStateDbOnly(2)).toBe(false);
  });

  it("uses useStateDbOnly and avoids cursor_repair end-to-end when CODEX_HOME has state DB", async () => {
    const codexHome = makeTempDir();
    writeFileSync(path.join(codexHome, "state_5.sqlite"), "SQLite format 3\0");
    const fixture = createFixture({
      environment: { ...process.env, CODEX_HOME: codexHome },
    });
    const officialRequests: JsonObject[] = [];
    const officialRows = [
      { id: "native-5", createdAt: 500, updatedAt: 500, recencyAt: 500 },
      { id: "native-3", createdAt: 300, updatedAt: 300, recencyAt: 300 },
      { id: "native-1", createdAt: 100, updatedAt: 100, recencyAt: 100 },
    ];
    try {
      await fixture.ready;
      const externalId = await startPiThread(fixture);
      fixture.official.stdin.on("data", (chunk: Buffer) => {
        for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
          const request = JSON.parse(line) as JsonObject;
          if (request.method !== "thread/list") continue;
          const params = (request.params ?? {}) as JsonObject;
          officialRequests.push(params);
          const offset = typeof params.cursor === "string" ? Number(params.cursor) : 0;
          const limit = typeof params.limit === "number" ? params.limit : 25;
          const data = officialRows.slice(offset, offset + limit);
          fixture.official.stdout.write(
            `${JSON.stringify({
              id: request.id,
              result: {
                data,
                nextCursor:
                  offset + data.length < officialRows.length ? String(offset + data.length) : null,
                backwardsCursor: null,
              },
            })}\n`,
          );
        }
      });

      const page1 = await fixture.host.handleClientRequest("thread/list", {
        archived: false,
        limit: 2,
      });
      expect(page1).toHaveProperty("result");
      const result1 = (page1 as { result: JsonObject }).result;
      expect((result1.data as JsonObject[]).map((r) => r.id)).toEqual([externalId, "native-5"]);
      // Only 1 official call (no cursor_repair), and useStateDbOnly: true was applied!
      expect(officialRequests).toHaveLength(1);
      expect(officialRequests[0]).toMatchObject({ useStateDbOnly: true, limit: 2, cursor: null });

      // Page 2 serves native-3 directly from the remainder cache and fetches native-1.
      const page2 = await fixture.host.handleClientRequest("thread/list", {
        archived: false,
        limit: 2,
        cursor: result1.nextCursor as string,
      });
      const result2 = (page2 as { result: JsonObject }).result;
      expect((result2.data as JsonObject[]).map((r) => r.id)).toEqual(["native-3", "native-1"]);
      expect(result2.nextCursor).toBeNull();
      expect(officialRequests).toHaveLength(2);
      expect(officialRequests[1]).toMatchObject({ useStateDbOnly: true, cursor: "2" });

      // Ascending sort does NOT enable auto useStateDbOnly.
      const ascPage = await fixture.host.handleClientRequest("thread/list", {
        archived: false,
        sortDirection: "asc",
        limit: 2,
      });
      expect(ascPage).toHaveProperty("result");
      expect(officialRequests).toHaveLength(3);
      expect(officialRequests[2]?.useStateDbOnly).not.toBe(true);

      // Archived list does NOT enable auto useStateDbOnly.
      const archivedPage = await fixture.host.handleClientRequest("thread/list", {
        archived: true,
        limit: 2,
      });
      expect(archivedPage).toHaveProperty("result");
      expect(officialRequests).toHaveLength(4);
      expect(officialRequests[3]?.useStateDbOnly).not.toBe(true);
    } finally {
      await stopFixture(fixture);
    }
  });
});
