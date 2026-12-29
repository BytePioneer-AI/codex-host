import { lstat, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExternalThreadQueue } from "../src/external-thread-queue.js";
import {
  EXTERNAL_THREAD_QUEUE_MAX_BYTES,
  FileExternalThreadQueueStore,
  externalThreadQueueDirectory,
  externalThreadQueuePath,
} from "../src/external-thread-queue-store.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "codexhost-queue-persist-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("ExternalThreadQueue persistence and restart recovery", () => {
  it("persists mutations atomically, removes the file when emptied, and reloads across restarts", async () => {
    const dataDir = await makeTempDir();
    const store1 = new FileExternalThreadQueueStore(dataDir);
    const queue1 = new ExternalThreadQueue({ persistence: store1 });

    const first = queue1.add("ext/thread:1", [{ type: "text", text: "first" }], "msg-1");
    const second = queue1.add("ext/thread:1", [{ type: "text", text: "second" }], "msg-2");
    queue1.update("ext/thread:1", first.id, [{ type: "text", text: "first edited" }]);
    queue1.reorder("ext/thread:1", [second.id, first.id]);
    await queue1.flush();

    const filePath = externalThreadQueuePath(dataDir, "ext/thread:1");
    const stats = await lstat(filePath);
    expect(stats.isFile()).toBe(true);
    if (process.platform !== "win32") {
      expect(stats.mode & 0o777).toBe(0o600);
    }

    // Normal restart (autoResume: false) loads items but pauses every non-empty queue.
    const queue2 = new ExternalThreadQueue({
      persistence: new FileExternalThreadQueueStore(dataDir),
    });
    const loaded = await queue2.loadFromPersistence({ autoResume: false });
    expect(loaded.loadedThreadIds).toEqual(["ext/thread:1"]);
    expect(loaded.autoStartThreadIds).toEqual([]);
    const snapshot = queue2.snapshot("ext/thread:1");
    expect(snapshot.pausedReason).toBe("interrupted");
    expect(snapshot.items.map((item) => item.id)).toEqual([second.id, first.id]);
    expect(snapshot.items[1]?.input).toEqual([{ type: "text", text: "first edited" }]);

    const retry = queue2.add("ext/thread:1", [{ type: "text", text: "first edited" }], "msg-1");
    await queue2.flush();
    expect(retry.id).toBe(first.id);
    expect(() => queue2.add("ext/thread:1", [{ type: "text", text: "first" }], "msg-1")).toThrow(
      "different input",
    );

    // Emptying the queue deletes the file on disk.
    queue2.delete("ext/thread:1", second.id);
    queue2.delete("ext/thread:1", first.id);
    await queue2.flush();
    await expect(lstat(filePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps queued steering recoverable without automatic replay until acceptance", async () => {
    const dataDir = await makeTempDir();
    const open = () =>
      new ExternalThreadQueue({ persistence: new FileExternalThreadQueueStore(dataDir) });
    const queue = open();
    const input = [{ type: "text", text: "once" }];
    const item = queue.add("thread", input, "client", undefined, "source");
    const taken = queue.takeSteered("thread", "client", input);
    if (!taken) throw new Error("Missing reservation");
    expect(queue.has("thread")).toBe(false);
    const next = queue.add("thread", [{ type: "text", text: "later" }]);
    await queue.flush("thread");

    const restart = open();
    const loaded = await restart.loadFromPersistence({ autoResume: true });
    expect(loaded.autoStartThreadIds).toEqual([]);
    expect(restart.snapshot("thread")).toEqual({
      items: [item, next],
      pausedReason: "outcome-unknown",
    });
    expect(restart.add("thread", input, "client").id).toBe(item.id);
    expect(restart.canStartAutomatically("thread")).toBe(false);
    await restart.flush();

    queue.acceptSteered("thread", taken);
    await queue.flush();
    const accepted = open();
    expect((await accepted.loadFromPersistence({ autoResume: true })).autoStartThreadIds).toEqual([
      "thread",
    ]);
    expect(accepted.snapshot("thread").items).toEqual([next]);
    await accepted.flush();
  });

  it("keeps unresolved steering ahead of later work when an earlier item is deleted", async () => {
    const dataDir = await makeTempDir();
    const open = () =>
      new ExternalThreadQueue({ persistence: new FileExternalThreadQueueStore(dataDir) });
    const queue = open();
    const add = (text: string) => queue.add("t", [{ type: "text", text }], text);
    const first = add("a");
    const middle = add("b");
    const last = add("c");
    const taken = queue.takeSteered("t", "b", middle.input);
    if (!taken) throw new Error("Missing reservation");
    expect(queue.delete("t", first.id)).toBe(true);
    expect(queue.snapshot("t").items).toEqual([last]);
    await queue.flush();

    const restarted = open();
    expect((await restarted.loadFromPersistence({ autoResume: true })).autoStartThreadIds).toEqual(
      [],
    );
    expect(restarted.snapshot("t").items).toEqual([middle, last]);
    await restarted.flush();
    queue.restore("t", taken);
    expect(queue.snapshot("t").items).toEqual([middle, last]);
    await queue.flush();
  });

  it("distinguishes autoResume true vs false and respects interrupted/manual thread sets", async () => {
    const dataDir = await makeTempDir();
    const queue = new ExternalThreadQueue({
      persistence: new FileExternalThreadQueueStore(dataDir),
    });
    queue.add("thread-running", [{ type: "text", text: "after resume" }], "m1");
    queue.add("thread-idle", [{ type: "text", text: "idle follow-up" }], "m2");
    queue.add("thread-waiting-approval", [{ type: "text", text: "wait approval" }], "m3");
    await queue.flush();

    const smoothQueue = new ExternalThreadQueue({
      persistence: new FileExternalThreadQueueStore(dataDir),
    });
    const smoothLoaded = await smoothQueue.loadFromPersistence({
      autoResume: true,
      interruptedThreadIds: new Set(["thread-running"]),
      manualThreadIds: new Set(["thread-waiting-approval"]),
    });

    expect(smoothLoaded.loadedThreadIds.sort()).toEqual([
      "thread-idle",
      "thread-running",
      "thread-waiting-approval",
    ]);
    // Only idle queued threads are scheduled for immediate queue drain;
    // running threads drain naturally when their auto-resume turn finishes.
    expect(smoothLoaded.autoStartThreadIds).toEqual(["thread-idle"]);
    expect(smoothQueue.snapshot("thread-running").pausedReason).toBeNull();
    expect(smoothQueue.snapshot("thread-idle").pausedReason).toBeNull();
    expect(smoothQueue.snapshot("thread-waiting-approval").pausedReason).toBe("interrupted");
    await smoothQueue.flush();

    // Non-auto-resume restart pauses every queue and starts none automatically.
    const manualQueue = new ExternalThreadQueue({
      persistence: new FileExternalThreadQueueStore(dataDir),
    });
    const manualLoaded = await manualQueue.loadFromPersistence({ autoResume: false });
    expect(manualLoaded.autoStartThreadIds).toEqual([]);
    for (const id of ["thread-running", "thread-idle", "thread-waiting-approval"]) {
      expect(manualQueue.snapshot(id).pausedReason).toBe("interrupted");
    }
    await manualQueue.flush();
  });

  it("rejects symlink directories, symlink queue files, and oversized queue files", async () => {
    const dataDir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const targetFile = path.join(outsideDir, "secret.json");
    await writeFile(targetFile, '{"secret":true}\n', "utf8");

    // 1. Symlink queue file inside real directory is ignored on load and refused on write.
    const errors: unknown[] = [];
    const store = new FileExternalThreadQueueStore(dataDir, (error) => errors.push(error));
    const seedQueue = new ExternalThreadQueue({ persistence: store });
    seedQueue.add("normal-thread", [{ type: "text", text: "hello" }], "m1");
    await seedQueue.flush();

    const symlinkQueueFile = externalThreadQueuePath(dataDir, "symlink-thread");
    await symlink(targetFile, symlinkQueueFile);

    const oversizedFile = path.join(externalThreadQueueDirectory(dataDir), "oversized.json");
    await writeFile(oversizedFile, "x".repeat(EXTERNAL_THREAD_QUEUE_MAX_BYTES + 16), "utf8");

    const loaded = await store.loadAll();
    expect(loaded.map((entry) => entry.threadId)).toEqual(["normal-thread"]);

    seedQueue.add("symlink-thread", [{ type: "text", text: "overwrite attempt" }], "m2");
    await expect(seedQueue.flush()).rejects.toThrow(/unsafe thread queue file/i);
    // Repeated flush() calls retain the unresolved failure until a later write succeeds.
    await expect(seedQueue.flush()).rejects.toThrow(/unsafe thread queue file/i);
    expect(errors.length).toBeGreaterThan(0);

    await rm(symlinkQueueFile, { force: true });
    seedQueue.add("symlink-thread", [{ type: "text", text: "recovered write" }], "m3");
    await seedQueue.flush();

    // 2. Symlink queue directory is refused altogether.
    const dataDirWithSymlinkRoot = await makeTempDir();
    await symlink(outsideDir, externalThreadQueueDirectory(dataDirWithSymlinkRoot));
    const rootErrors: unknown[] = [];
    const rootStore = new FileExternalThreadQueueStore(dataDirWithSymlinkRoot, (err) =>
      rootErrors.push(err),
    );
    expect(await rootStore.loadAll()).toEqual([]);
    expect(rootErrors.length).toBeGreaterThan(0);
  });

  it("rejects oversized queue snapshots in add() and update() before mutating memory", async () => {
    const dataDir = await makeTempDir();
    const store = new FileExternalThreadQueueStore(dataDir);
    const queue = new ExternalThreadQueue({ persistence: store });
    const huge = "a".repeat(EXTERNAL_THREAD_QUEUE_MAX_BYTES + 100);

    expect(() => queue.add("big-thread", [{ type: "text", text: huge }], "m-huge")).toThrow(
      /exceeds maximum size/i,
    );
    expect(queue.has("big-thread")).toBe(false);
    expect(queue.snapshot("big-thread").items).toEqual([]);
    await queue.flush();

    const item = queue.add("big-thread", [{ type: "text", text: "small" }], "m-small");
    expect(() => queue.update("big-thread", item.id, [{ type: "text", text: huge }])).toThrow(
      /exceeds maximum size/i,
    );
    expect(queue.find("big-thread", item.id)?.input).toEqual([{ type: "text", text: "small" }]);
    await queue.flush();
  });
});
