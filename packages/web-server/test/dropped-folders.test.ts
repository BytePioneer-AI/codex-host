import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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
  const index = (paths: string[]) => ({
    home: () => home,
    index: async () => ({ paths, complete: true }),
  });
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

it("does not call a match unique while same-named folders are unchecked", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "dropped-folders-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  // Past the verification cap: the 1st and the 65th match, the ones between do not.
  const many: string[] = [];
  for (let index = 0; index < 65; index++) {
    const dir = join(home, `many-${String(index)}`, "Payload");
    await tree(home, { [`many-${String(index)}/Payload`]: [index % 64 === 0 ? "x.txt" : "y.txt"] });
    many.push(dir);
  }
  const capped = await resolveDroppedFolder(
    { name: "Payload", children: ["x.txt"], complete: true },
    signal,
    { home: () => join(home, "none"), index: async () => ({ paths: many, complete: true }) },
  );
  assert.equal(capped.status, "ambiguous");
  // Without an index, a nearby hit still has to be compared with the rest of home.
  await tree(home, { "Downloads/Notes": ["a.md"], "projects/demo/Notes": ["a.md"] });
  const unindexed = await resolveDroppedFolder(
    { name: "Notes", children: ["a.md"], complete: true },
    signal,
    { home: () => home, index: async () => undefined },
  );
  assert.equal(unindexed.status, "ambiguous");
});

it("names a folder only on a strong, fully searched match", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "dropped-folders-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await tree(home, {
    "a/Report": ["one.md", "two.md", ".DS_Store"],
    "b/Lonely": ["one.md", "extra.md"],
    "c/node_modules/Report": ["one.md", "two.md"],
    "d/Real": ["one.md"],
  });
  await symlink(join(home, "d/Real"), join(home, "d/Linked"));
  const signal = new AbortController().signal;
  const search = (paths: string[], complete = true) => ({
    home: () => join(home, "none"),
    index: async () => ({ paths, complete }),
  });
  // Metadata files the browser may hide do not break an exact match; dependency trees are ignored.
  assert.deepEqual(
    await resolveDroppedFolder(
      { name: "Report", children: ["one.md", "two.md"], complete: true },
      signal,
      search([join(home, "c/node_modules/Report"), join(home, "a/Report")]),
    ),
    { status: "resolved", path: join(home, "a/Report") },
  );
  // A lone match whose entries differ from the drop is not enough to name it.
  const weak = await resolveDroppedFolder(
    { name: "Lonely", children: ["one.md"], complete: true },
    signal,
    search([join(home, "b/Lonely")]),
  );
  assert.equal(weak.status, "ambiguous");
  // A cut-short index answer cannot prove the one match it returned is unique.
  const cut = await resolveDroppedFolder(
    { name: "Report", children: ["one.md", "two.md"], complete: true },
    signal,
    search([join(home, "a/Report")], false),
  );
  assert.equal(cut.status, "ambiguous");
  // Symbolic link candidates are skipped.
  assert.deepEqual(
    await resolveDroppedFolder(
      { name: "Linked", children: ["one.md"], complete: true },
      signal,
      search([join(home, "d/Linked")]),
    ),
    { status: "not-found" },
  );
});

it("stays undecided when the search could not reach every candidate", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "dropped-folders-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  // A cut-short index with no match is not proof the folder is absent.
  const cut = await resolveDroppedFolder(
    { name: "Nowhere", children: ["a.md"], complete: true },
    signal,
    { home: () => join(home, "none"), index: async () => ({ paths: [], complete: false }) },
  );
  assert.deepEqual(cut, { status: "ambiguous", candidates: [] });
  // Without an index, a nearby match does not win while deeper folders were never scanned.
  await tree(home, { "Downloads/Deep": ["a.md"], "x1/x2/x3/x4/x5/Deep": ["a.md"] });
  const deep = await resolveDroppedFolder(
    { name: "Deep", children: ["a.md"], complete: true },
    signal,
    { home: () => home, index: async () => undefined },
  );
  assert.equal(deep.status, "ambiguous");
  // A candidate too large to read could be the dropped one, so a sampled match elsewhere does not win.
  await tree(home, { "other/Assets": ["f0", "f1"] });
  await mkdir(join(home, "big/Assets"), { recursive: true });
  await Promise.all(
    Array.from({ length: 4097 }, (_, index) =>
      writeFile(join(home, "big/Assets", `f${String(index)}`), ""),
    ),
  );
  const sampled = await resolveDroppedFolder(
    { name: "Assets", children: ["f0", "f1"], complete: false },
    signal,
    {
      home: () => join(home, "none"),
      index: async () => ({
        paths: [join(home, "big/Assets"), join(home, "other/Assets")],
        complete: true,
      }),
    },
  );
  assert.equal(sampled.status, "ambiguous");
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
  // With --no-auth there is no credential; a non-loopback socket still marks a remote browser.
  const unauthenticated = await rpc.dispatch(
    "codexhost/droppedFolders/resolve",
    { args: { request } },
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    false,
  );
  assert.deepEqual(unauthenticated, { ok: true, value: { status: "unsupported" } });
  const remoteSession = await rpc.dispatch("codexhost/droppedFolders/resolve", {
    args: { request: { ...request, sessionId: "web-remote:abc" } },
  });
  assert.deepEqual(remoteSession, { ok: true, value: { status: "unsupported" } });
  // A backslash is a legal name character on macOS and Linux, so it must not reject the folder.
  const backslash = await rpc.dispatch("codexhost/droppedFolders/resolve", {
    args: { request: { ...request, sessionId: "web-remote:abc", children: ["a\\b.txt"] } },
  });
  assert.deepEqual(backslash, { ok: true, value: { status: "unsupported" } });
  const malformed = await rpc.dispatch("codexhost/droppedFolders/resolve", {
    args: { request: { ...request, name: "a\nb" } },
  });
  assert.equal(malformed.ok, false);
});
