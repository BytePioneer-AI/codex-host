import { mkdtemp, readFile, writeFile, readdir, stat, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  defaultDelegationWatchSetDirectory,
  FileDelegationWatchSetStore,
  type PersistedWatchSet,
} from "../src/delegation-watch-set-store.js";
import {
  defaultDelegationWatchDirectory,
  FileDelegationWatchStore,
} from "../src/delegation-watch-store.js";
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(fs.readFile), rm: vi.fn(fs.rm) };
});

it("keeps single and set files separate and gives a dead owner's set to one adopter", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "set-store-"));
  try {
    const env = { CODEXHOST_DATA_DIR: dir };
    const singles = defaultDelegationWatchDirectory(env),
      sets = defaultDelegationWatchSetDirectory(env);
    const single = new FileDelegationWatchStore(singles),
      store = new FileDelegationWatchSetStore(sets);
    const r: PersistedWatchSet = {
      watchSetId: "a",
      notifyThreadId: "lead",
      revision: 1,
      deliveryState: "watching",
      deadline: 1,
      members: [
        {
          threadId: "m",
          label: "M",
          state: "running",
          startedAt: 0,
          lastObservedAt: new Date(250).toISOString(),
        },
        {
          threadId: "old",
          label: "Old",
          state: "completed",
          lastObservedAt: new Date(100).toISOString(),
        },
      ],
    };
    await store.save(r);
    await expect(
      store.save({ ...r, watchSetId: "expired" }, () => {
        throw new Error("expired");
      }),
    ).rejects.toThrow("expired");
    expect(await readdir(sets)).toEqual(["a.json"]);
    await single.save({
      id: "a",
      threadId: "m",
      notifyThreadId: "lead",
      state: "watching",
      registeredAt: new Date().toISOString(),
      timeoutMs: 1000,
      deadline: 1,
    });
    expect(await single.adopt()).toEqual([]);
    expect(await store.adopt()).toEqual([]);
    const file = path.join(sets, "a.json");
    if (process.platform !== "win32") {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect((await stat(sets)).mode & 0o777).toBe(0o700);
    }
    const old = JSON.parse(await readFile(file, "utf8"));
    const originalOwner = { ...old.owner };
    old.owner.boot = 1;
    await writeFile(file, JSON.stringify(old));
    expect(
      (await Promise.all([store.adopt(), new FileDelegationWatchSetStore(sets).adopt()])).flat(),
    ).toEqual([r]);
    expect(await readdir(sets)).toEqual(["a.json"]);
    const adopted = JSON.parse(await readFile(file, "utf8"));
    expect(adopted).toEqual({
      formatVersion: 1,
      owner: { pid: process.pid, boot: expect.any(Number) },
      watchSet: r,
    });
    expect(Math.abs(adopted.owner.boot - originalOwner.boot)).toBeLessThanOrEqual(1);
    // Hold a read of the old owner while revocation competes for the same record.
    await writeFile(file, JSON.stringify(old));
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.mocked(readFile).mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return JSON.stringify(old);
    });
    const takeover = store.adopt();
    await entered.promise;
    const removal = store.remove(r.watchSetId);
    resume.resolve();
    expect(await takeover).toEqual([r]);
    await removal;
    expect(await readdir(sets)).toEqual([]);
    expect(await readdir(singles)).toEqual(["a.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("preserves a record on a read I/O error and quarantines confirmed invalid content", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "watch-set-io-"));
  const file = path.join(directory, "a.json");
  const diagnose = vi.fn();
  const store = new FileDelegationWatchSetStore(directory, diagnose);
  try {
    await writeFile(file, JSON.stringify({ formatVersion: 2 }));
    expect(await store.adopt()).toEqual([]);
    expect(await readdir(directory)).toEqual(["a.json"]);
    await writeFile(file, "{");
    vi.mocked(readFile).mockRejectedValueOnce(
      Object.assign(new Error("too many open files"), { code: "EMFILE" }),
    );
    expect(await store.adopt()).toEqual([]);
    expect(diagnose).toHaveBeenCalledWith(expect.objectContaining({ code: "EMFILE" }));
    expect(await readdir(directory)).toEqual(["a.json"]);
    expect(await readFile(file, "utf8")).toBe("{");
    expect(await store.adopt()).toEqual([]);
    expect(await readdir(directory)).toEqual([expect.stringMatching(/\.invalid$/u)]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("releases concurrent locks for distinct watch sets in the same process", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "watch-set-locks-"));
  const store = new FileDelegationWatchSetStore(directory);
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const holdRemoval = async (id: string) => {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.mocked(rm).mockImplementationOnce(async (file, options) => {
      entered.resolve();
      await resume.promise;
      await fs.rm(file, options);
    });
    const done = store.remove(id);
    await entered.promise;
    return { resume, done };
  };
  try {
    const a = await holdRemoval("a");
    const b = await holdRemoval("b");
    a.resume.resolve();
    try {
      await a.done;
    } finally {
      b.resume.resolve();
    }
    await b.done;
    expect(await readdir(directory)).toEqual([]);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
