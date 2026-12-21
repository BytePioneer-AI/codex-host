import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  observeNativeSteerInput,
  observeNativeTurnCount,
  readNativeMaxStepIndex,
} from "../src/native-turn-boundaries.js";
import {
  createNativeHistoryDatabase,
  userStep,
} from "../../../../tests/fixtures/antigravity/native-history-fixture.js";

function encodeVarint(value: number | bigint): Buffer {
  let remaining = BigInt(value);
  const bytes: number[] = [];
  while (remaining >= 0x80n) {
    bytes.push(Number((remaining & 0x7fn) | 0x80n));
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

function protoBytes(field: number, payload: Buffer): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(payload.length), payload]);
}

function protoVarint(field: number, value: number | bigint): Buffer {
  return Buffer.concat([encodeVarint(field << 3), encodeVarint(value)]);
}

function stampStep(db: DatabaseSync, idx: number, atMs: number): void {
  const seconds = Math.floor(atMs / 1_000);
  const nanos = Math.round((atMs - seconds * 1_000) * 1_000_000);
  const timestamp = Buffer.concat([protoVarint(1, seconds), protoVarint(2, nanos)]);
  db.prepare("UPDATE steps SET metadata = ? WHERE idx = ?").run(protoBytes(1, timestamp), idx);
}

describe("observeNativeTurnCount", () => {
  const directories: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function createDb() {
    const home = mkdtempSync(path.join(os.tmpdir(), "agy-turn-boundary-"));
    directories.push(home);
    const sessionId = "boundary-session";
    const db = await createNativeHistoryDatabase(home, sessionId);
    db.exec("PRAGMA journal_mode = WAL; ALTER TABLE steps ADD COLUMN metadata BLOB;");
    const dbPath = path.join(
      home,
      ".gemini",
      "antigravity-cli",
      "conversations",
      `${sessionId}.db`,
    );
    return { db, dbPath };
  }

  it("tolerates same-ms and small cross-clock skew on normal and steered turns", async () => {
    const { db, dbPath } = await createDb();
    try {
      const submittedAtMs = 10_000;
      const completedAtMs = 10_500;
      userStep(db, 0, "hello", "run-1");
      // Same-ms timestamp as submittedAtMs previously failed strict `>` comparison.
      stampStep(db, 0, submittedAtMs);
      expect(
        await observeNativeTurnCount(
          dbPath,
          0,
          submittedAtMs,
          completedAtMs,
          true,
          new AbortController().signal,
        ),
      ).toBe(1);

      // Steer created 1ms before latestSubmittedAtMs (reproduces #1948 steer zero-tolerance mismatch).
      const latestSubmittedAtMs = 10_200;
      userStep(db, 2, "follow up steer", "run-2");
      stampStep(db, 2, latestSubmittedAtMs - 1);
      expect(
        await observeNativeTurnCount(
          dbPath,
          0,
          submittedAtMs,
          completedAtMs,
          true,
          new AbortController().signal,
          { expectedInputs: 2, latestSubmittedAtMs },
        ),
      ).toBe(2);

      // Native timestamp slightly after completedAtMs due to minor clock skew.
      stampStep(db, 2, completedAtMs + 5);
      expect(
        await observeNativeTurnCount(
          dbPath,
          0,
          submittedAtMs,
          completedAtMs,
          true,
          new AbortController().signal,
          { expectedInputs: 2, latestSubmittedAtMs },
        ),
      ).toBe(2);
    } finally {
      db.close();
    }
  });

  it("retries transient SQLite I/O errors within the bounded budget instead of breaking early", async () => {
    const { db, dbPath } = await createDb();
    try {
      const submittedAtMs = 20_000;
      const completedAtMs = 20_500;
      userStep(db, 0, "long turn", "run-1");
      stampStep(db, 0, submittedAtMs + 10);

      const originalGet = StatementSync.prototype.get;
      let failuresRemaining = 2;
      vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
        this: StatementSync,
        ...args: Parameters<StatementSync["get"]>
      ) {
        if (
          failuresRemaining > 0 &&
          this.sourceSQL.includes("count(*) AS n FROM steps WHERE step_type = 14")
        ) {
          failuresRemaining -= 1;
          const error = Object.assign(new Error("disk I/O error"), {
            code: "ERR_SQLITE_ERROR",
            errcode: 266, // SQLITE_IOERR_READ
          });
          throw error;
        }
        return originalGet.apply(this, args);
      });

      const observed = await observeNativeTurnCount(
        dbPath,
        0,
        submittedAtMs,
        completedAtMs,
        true,
        new AbortController().signal,
      );
      expect(observed).toBe(1);
      expect(failuresRemaining).toBe(0);
    } finally {
      db.close();
    }
  });

  it("emits sanitized structured diagnostics when boundary observation fails without leaking paths or prompt text", async () => {
    const { db, dbPath } = await createDb();
    const stderrLines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
      stderrLines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write);
    try {
      db.exec("ALTER TABLE steps RENAME TO broken_steps");
      const observed = await observeNativeTurnCount(
        dbPath,
        0,
        30_000,
        30_100,
        true,
        new AbortController().signal,
      );
      expect(observed).toBeNull();
      const line = stderrLines.find((entry) => entry.includes("[antigravity-turn-boundary]"));
      expect(line).toBeDefined();
      expect(line).not.toContain(dbPath);
      const json = JSON.parse((line ?? "").slice((line ?? "").indexOf("{"))) as Record<
        string,
        unknown
      >;
      expect(json).toMatchObject({
        reason: "nonTransientReadError",
        stage: "query",
        attempts: 1,
        before: 0,
        expectedInputs: 1,
        errorCode: "ERR_SQLITE_ERROR",
        sqlitePrimaryErrcode: 1,
      });
      expect(typeof json.elapsedMs).toBe("number");
    } finally {
      db.close();
    }
  });

  it("still rejects a prior Turn's late commit when previousCompletedAtMs separates consecutive Turns", async () => {
    const { db, dbPath } = await createDb();
    const diagnostics: unknown[] = [];
    try {
      const previousCompletedAtMs = 40_000;
      const submittedAtMs = 40_007; // 7ms after prior Turn completed
      const completedAtMs = 40_200;
      userStep(db, 0, "prior late write", "run-prev");
      stampStep(db, 0, previousCompletedAtMs);
      expect(
        await observeNativeTurnCount(
          dbPath,
          0,
          submittedAtMs,
          completedAtMs,
          false,
          new AbortController().signal,
          {
            previousCompletedAtMs,
            onDiagnostic: (entry) => diagnostics.push(entry),
          },
        ),
      ).toBeNull();
      expect(diagnostics).toEqual([
        expect.objectContaining({
          reason: "timestampMismatch",
          stage: "evaluate",
          attempts: 1,
          observedCount: 1,
          minCount: 1,
        }),
      ]);
    } finally {
      db.close();
    }
  });

  it("aborts transient retry waits promptly when cancelled", async () => {
    const { db, dbPath } = await createDb();
    const controller = new AbortController();
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const originalGet = StatementSync.prototype.get;
      vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (
        this: StatementSync,
        ...args: Parameters<StatementSync["get"]>
      ) {
        if (this.sourceSQL.includes("count(*) AS n FROM steps WHERE step_type = 14")) {
          controller.abort();
          throw Object.assign(new Error("busy"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
        }
        return originalGet.apply(this, args);
      });

      const started = performance.now();
      expect(
        await observeNativeTurnCount(dbPath, 0, 50_000, 50_100, true, controller.signal),
      ).toBeNull();
      expect(performance.now() - started).toBeLessThan(200);
      expect(stderrWrite).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it("confirms delayed newly-appended step_type=14 inputs after beforeIdx and stops on abort or timeout", async () => {
    const { db, dbPath } = await createDb();
    try {
      expect(await readNativeMaxStepIndex(dbPath)).toBe(-1);
      userStep(db, 0, "initial prompt", "run-1");
      expect(await readNativeMaxStepIndex(dbPath)).toBe(0);

      // Must ignore older matching text at idx <= afterIdx and non-matching text after afterIdx.
      const beforeIdx = await readNativeMaxStepIndex(dbPath);
      expect(beforeIdx).toBe(0);
      const waitConfirmed = observeNativeSteerInput(
        dbPath,
        beforeIdx!,
        "check edge cases",
        new AbortController().signal,
        { timeoutMs: 500, pollIntervalsMs: [15, 25] },
      );
      setTimeout(() => {
        userStep(db, 1, "different steer", "run-1");
        userStep(db, 2, "check edge cases", "run-2");
      }, 30);
      await expect(waitConfirmed).resolves.toBe(true);

      // Aborting signal stops polling immediately without waiting for timeoutMs.
      const abort = new AbortController();
      const abortedWait = observeNativeSteerInput(dbPath, 2, "never written", abort.signal, {
        timeoutMs: 5_000,
        pollIntervalsMs: [20],
      });
      setTimeout(() => abort.abort(), 20);
      await expect(abortedWait).resolves.toBe(false);

      // Timeout returns false when no matching step_type=14 row arrives.
      await expect(
        observeNativeSteerInput(dbPath, 2, "missing steer", new AbortController().signal, {
          timeoutMs: 40,
          pollIntervalsMs: [15],
        }),
      ).resolves.toBe(false);
    } finally {
      db.close();
    }
  });
});
