import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { snapshotPackagedHost } from "../src/packaged-host.ts";

it("publishes complete, deduplicated Host payloads that survive replacement of Web output", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "codexhost-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const distribution = join(root, "web"),
    data = join(root, "data");
  for (const directory of ["app", "native", "adapters/fixture/assets"])
    await mkdir(join(distribution, directory), { recursive: true });
  const files = {
    "app/host-runtime.mjs": 'import "./host-chunk-ABCDEFGH.mjs";',
    "app/host-chunk-ABCDEFGH.mjs": "export const version = 1;",
    "app/desktop-mcp-client.mjs": "export const client = 1;",
    "native/codexhost": "launcher",
    "adapters/enabled.json": '{"version":1,"enabled":["fixture"]}',
    "adapters/fixture/plugin.mjs": "export const version = 1;",
    "adapters/fixture/assets/worker.mjs": "worker version 1",
  };
  for (const [file, content] of Object.entries(files))
    await writeFile(join(distribution, file), content);
  await chmod(join(distribution, "native/codexhost"), 0o755);
  const [first, duplicate] = await Promise.all([
    snapshotPackagedHost(distribution, data),
    snapshotPackagedHost(distribution, data),
  ]);
  assert.equal(first, duplicate);
  if (process.platform !== "win32")
    assert.equal((await stat(join(first, "native/codexhost"))).mode & 0o777, 0o755);
  await writeFile(join(distribution, "adapters/fixture/assets/worker.mjs"), "worker version 2");
  const second = await snapshotPackagedHost(distribution, data);
  assert.notEqual(first, second, "runtime assets participate in build identity");
  await rm(distribution, { recursive: true });
  for (const [file, content] of Object.entries(files))
    assert.equal(await readFile(join(first, file), "utf8"), content);
  assert.equal(
    await readFile(join(second, "adapters/fixture/assets/worker.mjs"), "utf8"),
    "worker version 2",
  );
  assert.equal((await readdir(join(data, "host-builds"))).length, 2);
});

it("does not publish a partial payload when a required runtime file is missing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "codexhost-snapshot-failure-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(snapshotPackagedHost(join(root, "missing"), root));
  assert.deepEqual(await readdir(join(root, "host-builds")), []);
});

it("garbage-collects stale host-builds while keeping the newest 3, active builds, and .preparing staging dirs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "codexhost-snapshot-gc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const distribution = join(root, "web");
  const data = join(root, "data");
  for (const directory of ["app", "native", "adapters/fixture"]) {
    await mkdir(join(distribution, directory), { recursive: true });
  }
  await writeFile(join(distribution, "app/host-runtime.mjs"), "export const v = 0;");
  await writeFile(join(distribution, "native/codexhost"), "bin");
  await writeFile(join(distribution, "adapters/fixture/plugin.mjs"), "export const p = 0;");

  // Pre-create a concurrent staging dir that GC must never touch.
  const preparing = join(data, "host-builds", ".preparing-concurrent");
  await mkdir(preparing, { recursive: true });

  const published: string[] = [];
  const baseTime = Date.now() - 60_000;
  for (let i = 1; i <= 5; i += 1) {
    await writeFile(join(distribution, "app/host-runtime.mjs"), `export const v = ${i};`);
    const dest = await snapshotPackagedHost(distribution, data, {
      activeBuildDirs: published[0] ? [join(published[0], "app/host-runtime.mjs")] : [],
    });
    const ts = new Date(baseTime + i * 5_000);
    await utimes(dest, ts, ts);
    published.push(dest);
  }

  const remaining = new Set(await readdir(join(data, "host-builds")));
  const nameOf = (p: string) => p.split(/[\\/]/u).at(-1)!;
  // Build 1 is active (protected), builds 3/4/5 are the 3 most recent, .preparing-concurrent is in-flight, build 2 is GC'd.
  assert.equal(remaining.has(nameOf(published[0]!)), true, "active build must be retained");
  assert.equal(remaining.has(nameOf(published[1]!)), false, "stale inactive build must be GC'd");
  assert.equal(remaining.has(nameOf(published[2]!)), true, "3rd newest build must be retained");
  assert.equal(remaining.has(nameOf(published[3]!)), true, "2nd newest build must be retained");
  assert.equal(remaining.has(nameOf(published[4]!)), true, "newest build must be retained");
  assert.equal(remaining.has(".preparing-concurrent"), true, "staging dir must be retained");
});

it("protects the live shared Host build from shared-host-ready.json during snapshot GC", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "codexhost-snapshot-live-owner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const distribution = join(root, "web");
  const data = join(root, "data");
  for (const directory of ["app", "native", "adapters/fixture"]) {
    await mkdir(join(distribution, directory), { recursive: true });
  }
  await writeFile(join(distribution, "native/codexhost"), "bin");
  await writeFile(join(distribution, "adapters/fixture/plugin.mjs"), "export const p = 0;");

  const published: string[] = [];
  const baseTime = Date.now() - 60_000;
  for (let i = 1; i <= 5; i += 1) {
    await writeFile(join(distribution, "app/host-runtime.mjs"), `export const v = ${i};`);
    const dest = await snapshotPackagedHost(distribution, data, { retainCount: 3 });
    const ts = new Date(baseTime + i * 5_000);
    await utimes(dest, ts, ts);
    if (i === 1) {
      await writeFile(
        join(data, "shared-host-ready.json"),
        JSON.stringify({
          pid: process.pid,
          runtime: join(dest, "app/host-runtime.mjs"),
        }),
      );
    }
    published.push(dest);
  }
  // Trigger another snapshot GC without explicit activeBuildDirs: build 1 must stay protected.
  await writeFile(join(distribution, "app/host-runtime.mjs"), "export const v = 6;");
  const sixth = await snapshotPackagedHost(distribution, data, { retainCount: 3 });
  published.push(sixth);

  const remaining = new Set(await readdir(join(data, "host-builds")));
  const nameOf = (p: string) => p.split(/[\\/]/u).at(-1)!;
  assert.equal(remaining.has(nameOf(published[0]!)), true, "live owner build must be retained");
  assert.equal(remaining.has(nameOf(published[1]!)), false, "stale inactive build must be GC'd");
  assert.equal(remaining.has(nameOf(published[2]!)), false, "stale inactive build must be GC'd");
  assert.equal(remaining.has(nameOf(published[5]!)), true, "newest build must be retained");
});
