import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WORKSPACE_CONTENT_SEARCH_METHOD } from "@codexhost/shared-contracts";
import { WebFileReferences } from "../src/file-references.ts";
import { RpcRegistry } from "../src/transport.ts";
import { searchWorkspaceContent } from "../src/workspace-content-search.ts";

test("searchWorkspaceContent finds matches including symlinked files, excludes .git/node_modules/binary, and enforces maxResults", async () => {
  const root = await mkdtemp(join(tmpdir(), "ch-content-search-"));
  const outside = await mkdtemp(join(tmpdir(), "ch-content-outside-"));
  try {
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, ".git"), { recursive: true });
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });

    await writeFile(
      join(root, "src", "alpha.ts"),
      "export function greet() {\n  return 'CodexWorkbench';\n}\n",
      "utf8",
    );
    await writeFile(
      join(root, "src", "beta.ts"),
      "const first = 'codexworkbench';\nconst second = 'CODEXWORKBENCH';\n",
      "utf8",
    );
    await writeFile(join(root, ".git", "HEAD"), "CodexWorkbench\n", "utf8");
    await writeFile(join(root, "node_modules", "pkg", "index.js"), "CodexWorkbench\n", "utf8");
    await writeFile(
      join(root, "src", "binary.bin"),
      Buffer.from([0x43, 0x00, 0x6f, 0x64, 0x65, 0x78]),
    );
    await writeFile(join(outside, "secret.txt"), "CodexWorkbench outside\n", "utf8");
    await symlink(join(outside, "secret.txt"), join(root, "src", "linked.txt"));

    const all = await searchWorkspaceContent(root, "CodexWorkbench");
    assert.equal(all.truncated, false);
    assert.deepEqual(
      all.matches.map((m) => ({ path: m.path, line: m.line, column: m.column })),
      [
        { path: "src/alpha.ts", line: 2, column: 11 },
        { path: "src/beta.ts", line: 1, column: 16 },
        { path: "src/beta.ts", line: 2, column: 17 },
        { path: "src/linked.txt", line: 1, column: 1 },
      ],
    );

    const sensitive = await searchWorkspaceContent(root, "CodexWorkbench", { caseSensitive: true });
    assert.deepEqual(
      sensitive.matches.map((m) => m.path),
      ["src/alpha.ts", "src/linked.txt"],
    );

    const capped = await searchWorkspaceContent(root, "CodexWorkbench", { maxResults: 2 });
    assert.equal(capped.matches.length, 2);
    assert.equal(capped.truncated, true);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("WebFileReferences registers codexhost/workspaceFiles/searchContent RPC with validation and scope guards", async () => {
  const root = await mkdtemp(join(tmpdir(), "ch-content-rpc-"));
  try {
    const body = "x".repeat(199);
    await writeFile(join(root, "notes.md"), `hello workbench search\n😀${body}😀\n`, "utf8");
    const refs = new WebFileReferences((id) => (id === "s1" ? root : undefined));
    const rpc = new RpcRegistry();
    refs.register(rpc);

    const ok = await rpc.dispatch(WORKSPACE_CONTENT_SEARCH_METHOD, {
      args: { sessionId: "s1", query: "workbench" },
    });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      const value = ok.value as { matches: Array<{ path: string; line: number }> };
      assert.equal(value.matches.length, 1);
      assert.equal(value.matches[0]?.path, "notes.md");
      assert.equal(value.matches[0]?.line, 1);
    }

    const missing = await rpc.dispatch(WORKSPACE_CONTENT_SEARCH_METHOD, {
      args: { sessionId: "unknown", query: "workbench" },
    });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.error.code, "gateway/lookup-not-found");

    const remote = await rpc.dispatch(WORKSPACE_CONTENT_SEARCH_METHOD, {
      args: { sessionId: "web-remote:abc", query: "workbench" },
    });
    assert.equal(remote.ok, false);
    if (!remote.ok) assert.equal(remote.error.code, "remote/workspace-files-unsupported");

    const invalid = await rpc.dispatch(WORKSPACE_CONTENT_SEARCH_METHOD, {
      args: { sessionId: "s1", query: "" },
    });
    assert.equal(invalid.ok, false);
    if (!invalid.ok) assert.equal(invalid.error.code, "gateway/bad-request");

    const malformed = await Promise.all(
      [`\ude00${body}`, `${body}\ud83d`].map((query) =>
        rpc.dispatch(WORKSPACE_CONTENT_SEARCH_METHOD, {
          args: { sessionId: "s1", query, caseSensitive: true },
        }),
      ),
    );
    assert.deepEqual(
      malformed.map((result) => (result.ok ? result.value : result.error.code)),
      ["gateway/bad-request", "gateway/bad-request"],
    );

    const query = `${body.slice(1)}😀`;
    const exact = await rpc.dispatch(WORKSPACE_CONTENT_SEARCH_METHOD, {
      args: { sessionId: "s1", query, caseSensitive: true },
    });
    assert.deepEqual(exact, {
      ok: true,
      value: {
        matches: [{ path: "notes.md", line: 2, column: 4, preview: `…${query}` }],
        truncated: false,
      },
    });

    refs.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("searchWorkspaceContent maps case-insensitive column and preview offsets back to rawLine when lowercase expands length", async () => {
  const root = await mkdtemp(join(tmpdir(), "ch-content-unicode-"));
  try {
    const longPrefix = "İ".repeat(20) + " ".repeat(175);
    const line1 = "İprefix needleValue suffix";
    const line2 = `${longPrefix}TargetHit_EndMarker`;
    await writeFile(join(root, "unicode.txt"), `${line1}\n${line2}\n`, "utf8");

    const res1 = await searchWorkspaceContent(root, "needlevalue");
    assert.equal(res1.matches.length, 1);
    assert.equal(res1.matches[0]?.line, 1);
    // In rawLine, 'İ' is 1 code unit so "needleValue" starts at index 8 (1-based column 9).
    assert.equal(res1.matches[0]?.column, line1.indexOf("needleValue") + 1);

    const res2 = await searchWorkspaceContent(root, "targethit_endmarker");
    assert.equal(res2.matches.length, 1);
    assert.equal(res2.matches[0]?.line, 2);
    assert.equal(res2.matches[0]?.column, line2.indexOf("TargetHit_EndMarker") + 1);
    assert.equal(res2.matches[0]?.preview.includes("TargetHit_EndMarker"), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("long-line previews retain the match and never split a Unicode code point", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ch-content-preview-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const query = "start" + "x".repeat(163) + "end";
  const padding = "a".repeat(250);
  await writeFile(
    join(root, "preview.txt"),
    [
      query + padding,
      "😀" + "a".repeat(47) + "needle" + padding,
      "needle" + "a".repeat(193) + "😀" + padding,
    ].join("\n"),
  );

  const long = await searchWorkspaceContent(root, query);
  assert.ok(long.matches[0]?.preview.startsWith(query));
  const short = await searchWorkspaceContent(root, "needle");
  assert.equal(short.matches.length, 2);
  for (const { preview } of short.matches) {
    assert.ok(preview.includes("needle"));
    assert.ok(preview.isWellFormed());
  }
});

test("searchWorkspaceContent follows symlinked directories, prevents symlink cycles, and skips broken symlinks", async (t) => {
  const outer = await mkdtemp(join(tmpdir(), "ch-content-symlink-dir-"));
  const root = join(outer, "workspace");
  const extDir = join(outer, "ext");
  t.after(() => rm(outer, { recursive: true, force: true }));

  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(extDir, "nested"), { recursive: true });
  await writeFile(join(root, "src", "local.ts"), "const marker = 'SymlinkNeedle';\n", "utf8");
  await writeFile(
    join(extDir, "nested", "external.ts"),
    "export const hit = 'SymlinkNeedle';\n",
    "utf8",
  );

  await symlink(extDir, join(root, "linked-dir"));
  await symlink(extDir, join(extDir, "loop-self"));
  await symlink(root, join(root, "loop-root"));
  await symlink(join(outer, "missing.txt"), join(root, "broken.txt"));

  const result = await searchWorkspaceContent(root, "SymlinkNeedle");
  assert.equal(result.truncated, false);
  assert.deepEqual(
    result.matches.map((m) => m.path),
    ["src/local.ts", "linked-dir/nested/external.ts"],
  );
});
