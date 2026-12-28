import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES,
  DEFAULT_FILE_SEARCH_MAX_ENTRIES,
  DEFAULT_FILE_SEARCH_MAX_RESULTS,
  WorkspaceFileSearch,
} from "../src/workspace-file-search.ts";

function createSearch(root: string): WorkspaceFileSearch {
  return new WorkspaceFileSearch(root, {
    maxResults: DEFAULT_FILE_SEARCH_MAX_RESULTS,
    maxEntries: DEFAULT_FILE_SEARCH_MAX_ENTRIES,
    excludedDirectories: DEFAULT_FILE_SEARCH_EXCLUDED_DIRECTORIES,
  });
}

test("WorkspaceFileSearch indexes symlink files/directories, guards symlink cycles, and skips broken links", async (t) => {
  const outer = await mkdtemp(join(tmpdir(), "ch-file-search-symlink-"));
  const workspace = join(outer, "workspace");
  const extDir = join(outer, "external-lib");
  t.after(() => rm(outer, { recursive: true, force: true }));

  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(join(extDir, "nested"), { recursive: true });
  await writeFile(join(workspace, "src", "main.ts"), "export {};\n", "utf8");
  await writeFile(join(outer, "shared.txt"), "shared\n", "utf8");
  await writeFile(join(extDir, "nested", "helper.ts"), "export const h = 1;\n", "utf8");

  await symlink(join(outer, "shared.txt"), join(workspace, "src", "linked-file.txt"));
  await symlink(extDir, join(workspace, "linked-dir"));
  // Symlink cycles: directory pointing back to itself and back to workspace root.
  await symlink(extDir, join(extDir, "loop-self"));
  await symlink(workspace, join(workspace, "loop-root"));
  // Symlink pointing to an internal real directory must not shadow the canonical path.
  await symlink(join(workspace, "src"), join(workspace, "a-src-alias"));
  // Broken symlinks must be skipped silently.
  await symlink(join(outer, "does-not-exist.txt"), join(workspace, "broken-link"));

  const search = createSearch(workspace);
  t.after(() => search.dispose());
  const signal = new AbortController().signal;

  const linkedFileHits = await search.list("linked-file", signal);
  assert.deepEqual(linkedFileHits, [{ path: "src/linked-file.txt", kind: "file" }]);

  const linkedDirHits = await search.list("helper", signal);
  assert.deepEqual(linkedDirHits, [{ path: "linked-dir/nested/helper.ts", kind: "file" }]);

  const canonicalHits = await search.list("main.ts", signal);
  assert.deepEqual(canonicalHits, [{ path: "src/main.ts", kind: "file" }]);

  const dirList = await search.list("linked-dir/nested/", signal);
  assert.deepEqual(dirList, [{ path: "linked-dir/nested/helper.ts", kind: "file" }]);

  const rootList = await search.list("", signal);
  assert.equal(
    rootList.some((item) => item.path === "broken-link"),
    false,
  );
  assert.equal(
    rootList.some((item) => item.path === "linked-dir" && item.kind === "directory"),
    true,
  );
});

test("WorkspaceFileSearch supports ../, external paths, and explicit excluded directory prefixes without polluting the default index", async (t) => {
  const outer = await mkdtemp(join(tmpdir(), "ch-file-search-explicit-"));
  const workspace = join(outer, "workspace");
  const sibling = join(outer, "other");
  t.after(() => rm(outer, { recursive: true, force: true }));

  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(join(workspace, "dist"), { recursive: true });
  await mkdir(join(workspace, "node_modules", "pkg", "dist"), { recursive: true });
  await mkdir(join(workspace, ".git"), { recursive: true });
  await mkdir(sibling, { recursive: true });

  await writeFile(join(workspace, "src", "app.ts"), "app\n", "utf8");
  await writeFile(join(workspace, "dist", "index.js"), "built\n", "utf8");
  await writeFile(join(workspace, "node_modules", "pkg", "index.js"), "pkg\n", "utf8");
  await writeFile(join(workspace, "node_modules", "pkg", "dist", "bundle.js"), "bundle\n", "utf8");
  await writeFile(join(workspace, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
  await writeFile(join(sibling, "sibling.md"), "sibling\n", "utf8");

  const search = createSearch(workspace);
  t.after(() => search.dispose());
  const signal = new AbortController().signal;

  // Bare global query excludes dist, node_modules, and .git.
  assert.deepEqual(await search.list("index.js", signal), []);
  assert.deepEqual(await search.list("bundle.js", signal), []);
  assert.deepEqual(await search.list("HEAD", signal), []);

  // Explicit excluded directory prefixes list and complete live entries.
  assert.deepEqual(await search.list("dist/index", signal), [
    { path: "dist/index.js", kind: "file" },
  ]);
  assert.deepEqual(await search.list("node_modules/pkg/", signal), [
    { path: "node_modules/pkg/dist", kind: "directory" },
    { path: "node_modules/pkg/index.js", kind: "file" },
  ]);
  assert.deepEqual(await search.list("node_modules/pkg/dist/", signal), [
    { path: "node_modules/pkg/dist/bundle.js", kind: "file" },
  ]);
  assert.deepEqual(await search.list(".git/", signal), [{ path: ".git/HEAD", kind: "file" }]);

  // Explicit parent/external directory completion works.
  assert.deepEqual(await search.list("../other/", signal), [
    { path: "../other/sibling.md", kind: "file" },
  ]);
  const externalPrefix = `${sibling.replaceAll("\\", "/")}/`;
  assert.deepEqual(await search.list(externalPrefix, signal), [
    { path: `${externalPrefix}sibling.md`, kind: "file" },
  ]);

  // Basic guards still reject UNC paths and control characters.
  assert.deepEqual(await search.list("//server/share/", signal), []);
  assert.deepEqual(await search.list("\\\\server\\share\\", signal), []);
  assert.deepEqual(await search.list("src/\u0000app", signal), []);

  // Explicit excluded/external queries must not pollute the cached bare global index.
  assert.deepEqual(await search.list("index.js", signal), []);
  assert.deepEqual(await search.list("sibling.md", signal), []);
  assert.deepEqual(await search.list("app", signal), [{ path: "src/app.ts", kind: "file" }]);
});
