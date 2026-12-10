import { mkdtemp, readFile, writeFile, readdir, stat, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  defaultDelegationWatchSetDirectory,
  FileDelegationWatchSetStore,
  type PersistedWatchSet,
} from "../src/delegation-watch-set-store.js";
import {
  defaultDelegationWatchDirectory,
  FileDelegationWatchStore,
} from "../src/delegation-watch-store.js";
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
      members: [{ threadId: "m", label: "M", state: "pending", lastObservedAt: null }],
    };
    await store.save(r);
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
    old.owner.boot = 1;
    await writeFile(file, JSON.stringify(old));
    expect(
      (await Promise.all([store.adopt(), new FileDelegationWatchSetStore(sets).adopt()])).flat(),
    ).toEqual([r]);
    expect(await readdir(sets)).toEqual(["a.json"]);
    expect(await readdir(singles)).toEqual(["a.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
