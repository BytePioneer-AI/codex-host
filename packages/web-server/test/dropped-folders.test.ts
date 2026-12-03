import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { registerDroppedFolders, resolveDroppedFolder } from "../src/dropped-folders.ts";
import { RpcRegistry } from "../src/transport.ts";
import type { RequestAuth } from "../src/auth.ts";

async function tree(root: string, layout: Record<string, readonly string[]>): Promise<void> {
  for (const [dir, children] of Object.entries(layout)) {
    await mkdir(join(root, dir), { recursive: true });
    for (const child of children) {
      if (child.endsWith("/")) await mkdir(join(root, dir, child), { recursive: true });
      else await writeFile(join(root, dir, child), "");
    }
  }
}

it("picks a dropped folder only when its first level singles it out", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "dropped-folders-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await tree(home, {
    "a/Payload": ["main.c", "include/"],
    "b/Payload": ["notes.md"],
    "c/twin": ["x.txt"],
    "d/twin": ["x.txt"],
    "e/backup": ["old.zip"],
    "f/odd`name": ["a.txt"],
  });
  const index = (paths: string[]) => ({ home: () => home, index: async () => paths });
  const signal = new AbortController().signal;
  const resolve = (name: string, children: string[], paths: string[]) =>
    resolveDroppedFolder({ name, children, complete: true }, signal, index(paths));

  assert.deepEqual(
    await resolve(
      "Payload",
      ["include", "main.c"],
      [join(home, "b/Payload"), join(home, "a/Payload")],
    ),
    { status: "resolved", path: join(home, "a/Payload") },
  );
  // Two folders with identical first levels cannot be told apart.
  const twins = await resolve("twin", ["x.txt"], [join(home, "c/twin"), join(home, "d/twin")]);
  assert.equal(twins.status, "ambiguous");
  // An empty dropped folder never binds to a non-empty one of the same name.
  assert.deepEqual(await resolve("backup", [], [join(home, "e/backup")]), {
    status: "not-found",
  });
  assert.deepEqual(await resolve("odd`name", ["a.txt"], [join(home, "f/odd`name")]), {
    status: "resolved",
    path: join(home, "f/odd`name"),
  });
});

it("answers only browsers on the Host and rejects malformed descriptions", async () => {
  const rpc = new RpcRegistry();
  registerDroppedFolders(rpc, () => undefined);
  const request = { sessionId: "draft-1", name: "Payload", children: [], complete: true };
  const remoteAuth = { credential: "device", local: false, release() {} } satisfies RequestAuth;

  const relayed = await rpc.dispatch(
    "codexhost/droppedFolders/resolve",
    { args: { request } },
    undefined,
    undefined,
    true,
  );
  assert.deepEqual(relayed, { ok: true, value: { status: "unsupported" } });
  const device = await rpc.dispatch(
    "codexhost/droppedFolders/resolve",
    { args: { request } },
    remoteAuth,
  );
  assert.deepEqual(device, { ok: true, value: { status: "unsupported" } });
  const remoteSession = await rpc.dispatch("codexhost/droppedFolders/resolve", {
    args: { request: { ...request, sessionId: "web-remote:abc" } },
  });
  assert.deepEqual(remoteSession, { ok: true, value: { status: "unsupported" } });
  const malformed = await rpc.dispatch("codexhost/droppedFolders/resolve", {
    args: { request: { ...request, name: "a\nb" } },
  });
  assert.equal(malformed.ok, false);
});
