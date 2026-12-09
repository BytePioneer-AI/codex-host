import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  holdNativeDbFingerprintExclusion,
  readNativeDbFingerprint,
  readNativeDbFingerprintSync,
} from "../src/native-db-fingerprint.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createTempWalDb(name = "conversation.db"): Promise<{ dir: string; dbPath: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agy-db-fp-"));
  tempDirs.push(dir);
  const dbPath = path.join(dir, name);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);");
    db.prepare("INSERT INTO items (id, body) VALUES (1, ?)").run("seed");
  } finally {
    db.close();
  }
  return { dir, dbPath };
}

describe("native DB fingerprint exclusion", () => {
  it("suppresses fingerprinting for excluded paths and aliases with refcounted idempotent release", async () => {
    const { dir, dbPath } = await createTempWalDb();
    const otherPath = path.join(dir, "other.db");
    const otherDb = new DatabaseSync(otherPath);
    try {
      otherDb.exec("CREATE TABLE items (id INTEGER PRIMARY KEY)");
    } finally {
      otherDb.close();
    }

    const baseline = readNativeDbFingerprintSync(dbPath);
    expect(baseline).not.toBeNull();
    expect(await readNativeDbFingerprint(dbPath)).toBe(baseline);

    const releaseOuter = holdNativeDbFingerprintExclusion(dbPath);
    const releaseInner = holdNativeDbFingerprintExclusion(dbPath);
    try {
      expect(readNativeDbFingerprintSync(dbPath)).toBeNull();
      expect(await readNativeDbFingerprint(dbPath)).toBeNull();

      // Relative / non-normalized path to the same file is also excluded.
      const nonNormalized = path.join(dir, ".", path.basename(dbPath));
      expect(readNativeDbFingerprintSync(nonNormalized)).toBeNull();

      // Unrelated DB files continue fingerprinting normally.
      expect(readNativeDbFingerprintSync(otherPath)).not.toBeNull();

      // Symlink alias resolving to the same inode is also excluded on POSIX.
      if (process.platform !== "win32") {
        const aliasDir = path.join(dir, "alias");
        await mkdir(aliasDir);
        const aliasPath = path.join(aliasDir, "linked.db");
        await symlink(dbPath, aliasPath);
        expect(readNativeDbFingerprintSync(aliasPath)).toBeNull();
        expect(await readNativeDbFingerprint(aliasPath)).toBeNull();
      }

      // Idempotent double-release of the inner holder must not underflow the outer holder.
      releaseInner();
      releaseInner();
      expect(readNativeDbFingerprintSync(dbPath)).toBeNull();
    } finally {
      releaseInner();
      releaseOuter();
    }

    expect(readNativeDbFingerprintSync(dbPath)).not.toBeNull();
    expect(await readNativeDbFingerprint(dbPath)).not.toBeNull();
  });

  it("preserves POSIX SQLite WAL_DMS and read locks against concurrent fingerprinting", async () => {
    const { dbPath } = await createTempWalDb();
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
          const { DatabaseSync } = require("node:sqlite");
          let db = new DatabaseSync(process.argv[1]);
          db.prepare("INSERT INTO items (id, body) VALUES (2, ?)").run("wal-live");
          process.stdout.write("READY\\n");
          let buf = "";
          process.stdin.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            for (const line of buf.split("\\n")) {
              if (line === "CLOSE") {
                db.close();
                db = null;
                process.stdout.write("CLOSED\\n");
              } else if (line === "REOPEN_WRITE") {
                const db2 = new DatabaseSync(process.argv[1]);
                db2.prepare("INSERT INTO items (id, body) VALUES (3, ?)").run("after-close");
                db2.close();
                process.stdout.write("WRITTEN\\n");
                process.exit(0);
              }
            }
            buf = buf.slice(buf.lastIndexOf("\\n") + 1);
          });
        `,
        dbPath,
      ],
      { stdio: ["pipe", "pipe", "inherit"] },
    );

    let stdoutBuffer = "";
    let childExitedCode: number | null | undefined;
    let childError: Error | undefined;
    const waiters = new Set<() => void>();
    const notifyWaiters = () => {
      for (const wake of waiters) wake();
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuffer += chunk.toString("utf8");
      notifyWaiters();
    });
    child.once("exit", (code) => {
      childExitedCode = code;
      notifyWaiters();
    });
    child.once("error", (error) => {
      childError = error;
      notifyWaiters();
    });

    const waitForToken = (token: string) =>
      new Promise<void>((resolve, reject) => {
        const check = () => {
          if (stdoutBuffer.includes(token)) {
            waiters.delete(check);
            resolve();
          } else if (childError) {
            waiters.delete(check);
            reject(childError);
          } else if (childExitedCode !== undefined) {
            waiters.delete(check);
            reject(new Error(`WAL writer exited before ${token} (code ${childExitedCode})`));
          }
        };
        waiters.add(check);
        check();
      });

    const childClosed = new Promise<void>((resolve) => {
      child.once("close", () => resolve());
      child.once("error", () => resolve());
    });

    const release = holdNativeDbFingerprintExclusion(dbPath);
    let reader: DatabaseSync | undefined;
    try {
      await waitForToken("READY");
      reader = new DatabaseSync(dbPath, { readOnly: true });
      reader.exec("BEGIN");
      expect(reader.prepare("SELECT count(*) AS n FROM items").get()?.n).toBe(2);

      // Both sync and async fingerprint APIs must bypass raw open/close while excluded.
      expect(readNativeDbFingerprintSync(dbPath)).toBeNull();
      expect(await readNativeDbFingerprint(dbPath)).toBeNull();

      // External writer closes its connection. If reader's WAL_DMS lock had been dropped by a raw
      // close(2) on -shm, SQLite would checkpoint and unlink -wal/-shm here.
      const closedPromise = waitForToken("CLOSED");
      child.stdin.write("CLOSE\n");
      await closedPromise;

      expect(existsSync(`${dbPath}-wal`)).toBe(true);
      expect(existsSync(`${dbPath}-shm`)).toBe(true);

      // A subsequent external write must not invalidate our active read snapshot.
      const writtenPromise = waitForToken("WRITTEN");
      child.stdin.write("REOPEN_WRITE\n");
      await writtenPromise;

      expect(reader.prepare("SELECT count(*) AS n FROM items").get()?.n).toBe(2);
    } finally {
      try {
        reader?.close();
      } finally {
        release();
      }
      child.stdin.end();
      const killTimer = setTimeout(() => child.kill(), 2_000);
      killTimer.unref();
      try {
        await childClosed;
      } finally {
        clearTimeout(killTimer);
      }
    }
  });
});
