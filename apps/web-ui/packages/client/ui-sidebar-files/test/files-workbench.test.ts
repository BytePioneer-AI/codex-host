import { describe, expect, it, vi } from "vitest";
import type { WebGitStatusResult } from "@codexhost/shared-contracts";
import { fileAddressFor, parseFileAddress } from "@deepseek-ai/dsh-util-workspace-path";
import { DirectoryNode } from "../src/client/directory-node.ts";
import {
  extractLatestTurnChangedFiles,
  filterItemsByPath,
  flattenLoadedTreeEntries,
  gitStatusShortLabel,
  isPathWithinRoot,
  normalizeGitChangedFiles,
  parseFilesSearchQuery,
  parseWorkspaceFileDrag,
  relativePathFor,
  resolveGitChangedEntry,
  resolvePathUnderRoot,
  searchLoadedTreeEntries,
  serializeWorkspaceFileDrag,
} from "../src/client/files-workbench.ts";
import { childPath, filesRoot } from "../src/client/root.ts";

describe("files-workbench search & filter state", () => {
  it("parses empty, path filter, and ?-prefixed content search queries", () => {
    expect(parseFilesSearchQuery("")).toEqual({ mode: "none", needle: "" });
    expect(parseFilesSearchQuery("   ")).toEqual({ mode: "none", needle: "" });
    expect(parseFilesSearchQuery("FilesBody")).toEqual({ mode: "path", needle: "FilesBody" });
    expect(parseFilesSearchQuery("  src/index.ts  ")).toEqual({
      mode: "path",
      needle: "src/index.ts",
    });
    expect(parseFilesSearchQuery("?")).toEqual({ mode: "content", needle: "" });
    expect(parseFilesSearchQuery("?  ReviewDock  ")).toEqual({
      mode: "content",
      needle: "ReviewDock",
    });
  });

  it("merges and deduplicates conflicted, staged, and unstaged Git entries", () => {
    const status: WebGitStatusResult = {
      isGitRepo: true,
      ahead: 0,
      behind: 0,
      staged: [
        { path: "src/a.ts", status: "modified", additions: 5, deletions: 2 },
        { path: "src/new.ts", status: "added", additions: 12, deletions: 0 },
      ],
      unstaged: [
        { path: "src/a.ts", status: "modified", additions: 3, deletions: 1 },
        { path: "README.md", status: "untracked" },
      ],
      conflicted: [{ path: "src/conflict.ts", status: "conflicted" }],
      stagedTotals: { additions: 17, deletions: 2 },
      unstagedTotals: { additions: 3, deletions: 1 },
      canWrite: true,
    };

    const items = normalizeGitChangedFiles(status);
    expect(items).toEqual([
      {
        path: "README.md",
        status: "untracked",
        additions: 0,
        deletions: 0,
        staged: false,
        unstaged: true,
      },
      {
        path: "src/a.ts",
        status: "modified",
        additions: 8,
        deletions: 3,
        staged: true,
        unstaged: true,
      },
      {
        path: "src/conflict.ts",
        status: "conflicted",
        additions: 0,
        deletions: 0,
        staged: false,
        unstaged: true,
      },
      {
        path: "src/new.ts",
        status: "added",
        additions: 12,
        deletions: 0,
        staged: true,
        unstaged: false,
      },
    ]);
    expect(gitStatusShortLabel("conflicted")).toBe("!");
    expect(gitStatusShortLabel("modified")).toBe("M");
    expect(gitStatusShortLabel("untracked")).toBe("U");
  });

  it("extracts only the latest turn changed files and normalizes relative paths", () => {
    const turnChanges = {
      "1": [{ path: "/repo/src/old.ts", added: 1, removed: 0, revision: "r1" }],
      "2": [
        { path: "/repo/src/FilesBody.tsx", added: 20, removed: 4, revision: "r2" },
        { path: "docs/notes.md", added: 3, removed: 1, revision: "r3" },
      ],
    };
    expect(extractLatestTurnChangedFiles(turnChanges, "/repo")).toEqual([
      {
        path: "/repo/src/FilesBody.tsx",
        relativePath: "src/FilesBody.tsx",
        added: 20,
        removed: 4,
      },
      {
        path: "docs/notes.md",
        relativePath: "docs/notes.md",
        added: 3,
        removed: 1,
      },
    ]);

    expect(
      extractLatestTurnChangedFiles(
        {
          "1": [{ path: "/repo/a.ts", added: 2, removed: 0, revision: "r1" }],
          "2": [],
        },
        "/repo",
      ),
    ).toEqual([]);
  });

  it("ranks fuzzy path filters and flattens loaded tree levels", () => {
    const entries = flattenLoadedTreeEntries("/repo", {
      "/repo": {
        kind: "ready",
        level: {
          entries: [
            { name: "src", type: "directory" },
            { name: "README.md", type: "file" },
          ],
          truncated: false,
        },
      },
      "/repo/src": {
        kind: "ready",
        level: {
          entries: [{ name: "FilesBody.tsx", type: "file" }],
          truncated: false,
        },
      },
    });
    const matched = filterItemsByPath(entries, (e) => e.relativePath, "fbody");
    expect(matched.map((e) => e.relativePath)).toEqual(["src/FilesBody.tsx"]);
    expect(relativePathFor("/repo", "/repo/src/FilesBody.tsx")).toBe("src/FilesBody.tsx");
    expect(resolvePathUnderRoot("/repo", "src/FilesBody.tsx")).toBe("/repo/src/FilesBody.tsx");
  });

  it("serializes and validates workspace file drag payloads with origin metadata and preserved spaces", () => {
    const raw = serializeWorkspaceFileDrag({
      path: "/repo/src/app ",
      relativePath: "src/app ",
      kind: "file",
      workspaceRoot: "/repo",
      sessionId: "s1",
    });
    expect(parseWorkspaceFileDrag(raw)).toEqual({
      path: "/repo/src/app ",
      relativePath: "src/app ",
      kind: "file",
      workspaceRoot: "/repo",
      sessionId: "s1",
    });
    expect(parseWorkspaceFileDrag("")).toBeUndefined();
    expect(parseWorkspaceFileDrag("{not-json")).toBeUndefined();
    expect(
      parseWorkspaceFileDrag(JSON.stringify({ path: "   ", relativePath: "a", kind: "file" })),
    ).toBeUndefined();
    expect(
      parseWorkspaceFileDrag(
        JSON.stringify({ path: "/repo/a", relativePath: "a", kind: "symlink" }),
      ),
    ).toBeUndefined();
    expect(
      parseWorkspaceFileDrag(
        JSON.stringify({ path: "/repo/a\nb", relativePath: "a", kind: "file" }),
      ),
    ).toBeUndefined();
  });

  it("aligns Git changed entries across repoRoot, cwd subdirectories, subrepos, and macOS /private/tmp symlinks", () => {
    // 1. cwd is a subdirectory of repoRoot
    expect(resolveGitChangedEntry("/repo", "/repo/apps/web", "apps/web/src/a.ts")).toEqual({
      path: "/repo/apps/web/src/a.ts",
      relativePath: "src/a.ts",
    });
    // Sibling file outside cwd keeps addressable repoRoot path
    expect(resolveGitChangedEntry("/repo", "/repo/apps/web", "packages/core/c.ts")).toEqual({
      path: "/repo/packages/core/c.ts",
      relativePath: "/repo/packages/core/c.ts",
    });
    // 2. cwd contains a subrepo whose git status is relative to subrepo root
    expect(resolveGitChangedEntry("/workspace/subrepo", "/workspace", "src/b.ts")).toEqual({
      path: "/workspace/subrepo/src/b.ts",
      relativePath: "subrepo/src/b.ts",
    });
    // 3. macOS /tmp vs /private/tmp realpath normalization
    expect(resolveGitChangedEntry("/private/tmp/ws", "/tmp/ws", "src/a.ts")).toEqual({
      path: "/tmp/ws/src/a.ts",
      relativePath: "src/a.ts",
    });
    // 4. Browsing a subdirectory (state.root != cwd) still resolves mentions/search relative to cwd
    expect(relativePathFor("/repo", "/repo/apps/web/src/a.ts")).toBe("apps/web/src/a.ts");
    expect(resolvePathUnderRoot("/repo", "docs/readme.md")).toBe("/repo/docs/readme.md");
  });

  it("handles outside-workspace roots, nested expansion, child paths, and file addresses without prepending cwd", async () => {
    const cwd = "/Users/dev/project";
    const outsideRoot = filesRoot(cwd, "/tmp/host-settings/after/", false);
    expect(outsideRoot).toBe("/tmp/host-settings/after");
    expect(filesRoot(cwd, "/", false)).toBe("/");
    expect(filesRoot("C:\\repo", "D:\\outside\\dir\\", false)).toBe("D:\\outside\\dir");
    expect(filesRoot("C:\\repo", "D:\\", false)).toBe("D:\\");

    expect(isPathWithinRoot(cwd, outsideRoot!)).toBe(false);
    expect(isPathWithinRoot(cwd, "/Users/dev/project-other")).toBe(false);
    expect(isPathWithinRoot(cwd, "/Users/dev/project/../outside")).toBe(false);
    expect(isPathWithinRoot(cwd, "/Users/dev/project/src")).toBe(true);
    expect(isPathWithinRoot(".", "../outside")).toBe(false);
    expect(isPathWithinRoot(".", "src/sub")).toBe(true);

    // Expanding nested directories under an outside-workspace root produces exact absolute paths
    const listed: string[] = [];
    const controller = new AbortController();
    const rootNode = new DirectoryNode(
      outsideRoot!,
      async (dirPath) => {
        listed.push(dirPath);
        if (dirPath === "/tmp/host-settings/after") {
          return {
            entries: [
              { name: "nested", type: "directory" },
              { name: "shot.png", type: "file", size: 10 },
            ],
            truncated: false,
          };
        }
        if (dirPath === "/tmp/host-settings/after/nested") {
          return {
            entries: [{ name: "notes.md", type: "file", size: 20 }],
            truncated: false,
          };
        }
        return { entries: [], truncated: false };
      },
      async function* () {
        yield "ready";
      },
      () => {},
      controller.signal,
      ["/tmp/host-settings/after/nested"],
    );
    rootNode.open();
    await vi.waitFor(() => {
      expect(listed).toEqual(["/tmp/host-settings/after", "/tmp/host-settings/after/nested"]);
    });
    await rootNode.close();

    // Clicking files under an outside-workspace tree keeps their absolute path in fileAddressFor
    const nestedDir = childPath(outsideRoot!, "nested");
    const nestedFile = childPath(nestedDir, "notes.md");
    expect(nestedFile).toBe("/tmp/host-settings/after/nested/notes.md");
    const addr = fileAddressFor("s1", cwd, nestedFile);
    expect(parseFileAddress(addr)).toEqual({
      scope: "session",
      sessionId: "s1",
      path: "/tmp/host-settings/after/nested/notes.md",
    });

    // POSIX root and Windows cross-drive child paths
    expect(childPath("/", "tmp")).toBe("/tmp");
    expect(childPath("D:\\", "logs")).toBe("D:/logs");
    expect(parseFileAddress(fileAddressFor("s1", "C:\\repo", "D:\\outside\\dir/a.txt"))).toEqual({
      scope: "session",
      sessionId: "s1",
      path: "D:/outside/dir/a.txt",
    });

    // Flattening outside-workspace loaded levels computes display paths relative to state.root while keeping absolute paths
    const flattened = flattenLoadedTreeEntries(outsideRoot!, {
      "/tmp/host-settings/after": {
        kind: "ready",
        level: {
          entries: [
            { name: "nested", type: "directory" },
            { name: "shot.png", type: "file" },
          ],
          truncated: false,
        },
      },
      "/tmp/host-settings/after/nested": {
        kind: "ready",
        level: {
          entries: [{ name: "notes.md", type: "file" }],
          truncated: false,
        },
      },
    });
    expect(flattened).toEqual([
      {
        path: "/tmp/host-settings/after/nested",
        relativePath: "nested",
        kind: "directory",
      },
      {
        path: "/tmp/host-settings/after/shot.png",
        relativePath: "shot.png",
        kind: "file",
      },
      {
        path: "/tmp/host-settings/after/nested/notes.md",
        relativePath: "nested/notes.md",
        kind: "file",
      },
    ]);

    // Searching outside workspace keeps short display paths while dragging absolute reference paths
    const outsideLevels = {
      "/tmp/host-settings/after": {
        kind: "ready" as const,
        level: {
          entries: [
            { name: "nested", type: "directory" as const },
            { name: "shot.png", type: "file" as const },
          ],
          truncated: false,
        },
      },
      "/tmp/host-settings/after/nested": {
        kind: "ready" as const,
        level: {
          entries: [{ name: "notes.md", type: "file" as const }],
          truncated: false,
        },
      },
    };
    expect(searchLoadedTreeEntries(outsideRoot!, cwd, outsideLevels, "notes")).toEqual([
      {
        path: "/tmp/host-settings/after/nested/notes.md",
        relativePath: "nested/notes.md",
        referencePath: "/tmp/host-settings/after/nested/notes.md",
        kind: "file",
      },
    ]);
    expect(
      searchLoadedTreeEntries(
        cwd,
        cwd,
        {
          [cwd]: {
            kind: "ready",
            level: {
              entries: [{ name: "notes.md", type: "file" }],
              truncated: false,
            },
          },
        },
        "notes",
      ),
    ).toEqual([
      {
        path: `${cwd}/notes.md`,
        relativePath: "notes.md",
        referencePath: "notes.md",
        kind: "file",
      },
    ]);
  });
});
