import {
  harnessIdSchema,
  hostThreadIdSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";
import { access, mkdtemp, readdir, rm } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MappingStore } from "../src/index.js";

const io = vi.hoisted(() => ({
  beforeRead: undefined as ((file: string) => Promise<void>) | undefined,
}));

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof FsPromises>();
  return {
    ...fs,
    async readFile(
      file: Parameters<typeof fs.readFile>[0],
      options?: Parameters<typeof fs.readFile>[1],
    ) {
      if (typeof file === "string") await io.beforeRead?.(file);
      return fs.readFile(file, options);
    },
  };
});

const directories: string[] = [];
const stores: MappingStore[] = [];
const harnessId = harnessIdSchema.parse("pi");

function openStore(directory: string): MappingStore {
  const store = new MappingStore({ directory });
  stores.push(store);
  return store;
}

async function fixture(count: number) {
  const directory = await mkdtemp(path.join(tmpdir(), "mapping-startup-reads-"));
  directories.push(directory);
  const seed = openStore(directory);
  await seed.initialize();
  for (let index = 0; index < count; index += 1) {
    const hostThreadId = hostThreadIdSchema.parse(`thread-${index}`);
    await seed.createProvisional({
      hostThreadId,
      createRequestId: `request-${index}`,
      harnessId,
      cwd: "/synthetic",
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "legacy",
    });
    await seed.commitReady({
      hostThreadId,
      nativeSessionRef: nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId: `native-${index}`,
        formatVersion: 1,
      }),
      turnMappings: [],
    });
  }
  await seed.close();
  const threads = path.join(directory, "threads");
  return {
    directory,
    threads,
    names: (await readdir(threads)).filter((name) => name.endsWith(".json")),
  };
}

afterEach(async () => {
  io.beforeRead = undefined;
  await Promise.all(stores.splice(0).map((store) => store.close()));
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("Mapping Store startup reads", () => {
  it("bounds concurrent reads and publishes Threads in directory order", async () => {
    const { directory, threads, names } = await fixture(17);
    const first = names.at(0);
    const last = names.at(-1);
    if (!first || !last) throw new Error("Missing Thread fixtures");
    const slow = Promise.withResolvers<undefined>();
    const started: string[] = [];
    io.beforeRead = async (file) => {
      if (path.dirname(file) !== threads) return;
      const name = path.basename(file);
      started.push(name);
      if (name === first) await slow.promise;
    };
    const store = openStore(directory);
    const startup = store.initialize();
    try {
      await vi.waitFor(() => expect(started).toHaveLength(8));
      // The first batch can read ahead, but it cannot dispatch the rest while a read is held.
      expect(started).not.toContain(last);
    } finally {
      slow.resolve(undefined);
      await startup;
    }
    const loaded = await store.listThreads();
    expect(loaded.map((record) => `${record.hostThreadId}.json`)).toEqual(names);
  });

  it("holds the store lock until in-flight reads finish after a fatal read error", async () => {
    const { directory, threads, names } = await fixture(2);
    const [first, second] = names;
    if (!first || !second) throw new Error("Missing Thread fixtures");
    const slow = Promise.withResolvers<undefined>();
    const denied = Object.assign(new Error("Metadata read denied"), { code: "EACCES" });
    let deniedRead = false;
    let slowRead = false;
    io.beforeRead = async (file) => {
      if (file === path.join(directory, "thread-metadata", first)) {
        deniedRead = true;
        throw denied;
      }
      if (file === path.join(threads, second)) {
        slowRead = true;
        await slow.promise;
      }
    };
    const store = openStore(directory);
    const contender = openStore(directory);
    const startup = store.initialize();
    // Observe the rejection immediately so a regression can't cause an unhandled rejection.
    const result = startup.catch((error: unknown) => error);
    try {
      await vi.waitFor(() => {
        expect(slowRead).toBe(true);
        expect(deniedRead).toBe(true);
      });
      await expect(contender.initialize()).rejects.toMatchObject({ code: "STORE_LOCKED" });
    } finally {
      slow.resolve(undefined);
      await result;
    }
    expect(await result).toBe(denied);
    await expect(access(path.join(directory, "store.lock"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    io.beforeRead = undefined;
    await store.initialize();
    expect((await store.listThreads()).map((record) => `${record.hostThreadId}.json`)).toEqual(
      names,
    );
  });
});
