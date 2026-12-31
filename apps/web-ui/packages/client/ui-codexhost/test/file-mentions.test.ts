import { expect, it } from "vitest";
import {
  chatFileMentions,
  inlineFilePath,
  parseInlineFilePath,
} from "../src/client/file-mentions.ts";

it.each([
  "C:\\Temp\\demo.mp4",
  "Y:\\scratchpad\\样片 demo #1.mp4",
  "/tmp/demo.mp4",
  "C:/Temp/a.pdf",
  "/tmp/[id].tsx",
  "C:\\Temp\\样片 [1080p].mp4",
  "apps/web-ui/packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx",
  "./demo.ts",
  "./src/a.ts",
  "../docs/readme.md",
  "src\\a.ts",
  ".github/workflows/ci.yml",
  "apps/web-ui/.env.local",
  "docs/my file.md",
  "src/@types/env.d.ts",
  "src/archive.7z",
])("recognizes local absolute and separator-qualified relative file paths: %s", (path) => {
  expect(inlineFilePath(path)).toBe(path);
  expect(parseInlineFilePath(path)).toEqual({ path });
});

it.each([
  ["@src/app.ts", { path: "src/app.ts" }],
  ["@README.md", { path: "README.md" }],
  ["@README.md:3", { path: "README.md", line: 3 }],
  ["@src/app.ts#L4-L6", { path: "src/app.ts", line: 4, endLine: 6 }],
  ["src/a.ts:42", { path: "src/a.ts", line: 42 }],
  ["src/a.ts:42:10", { path: "src/a.ts", line: 42 }],
  ["src/a.ts:42-50", { path: "src/a.ts", line: 42, endLine: 50 }],
  ["src/a.ts:42-42", { path: "src/a.ts", line: 42 }],
  ["src/a.ts#L42", { path: "src/a.ts", line: 42 }],
  ["src/a.ts#L42-L50", { path: "src/a.ts", line: 42, endLine: 50 }],
  ["./src/a.ts:12", { path: "./src/a.ts", line: 12 }],
  ["../docs/readme.md#L8", { path: "../docs/readme.md", line: 8 }],
  ["/tmp/app.tsx:100:4", { path: "/tmp/app.tsx", line: 100 }],
  ["/repo/c#proj/Program.cs#L12-L34", { path: "/repo/c#proj/Program.cs", line: 12, endLine: 34 }],
  ["C:\\Temp\\a.ts:12", { path: "C:\\Temp\\a.ts", line: 12 }],
  ["C:/Temp/a.ts#L10-L20", { path: "C:/Temp/a.ts", line: 10, endLine: 20 }],
] as const)("parses file paths with line suffixes: %s", (token, expected) => {
  expect(parseInlineFilePath(token)).toEqual(expected);
  expect(inlineFilePath(token)).toBe(expected.path);
});

it.each([
  // Directories and trailing separators
  "apps/web-ui/packages/client/ui-workspace",
  "/tmp/dir/",
  "./src/",
  "C:\\Temp\\",
  "foo/bar",
  "foo/bar:8080",
  "repo/.git",
  "repo/.github",
  // Bare filenames without path separators
  "WorkspaceBrowser.tsx",
  "demo.mp4",
  "foo.bar",
  "a.ts:42",
  // URLs and non-drive schemes
  "https://example.com/a.mp4",
  "https://example.com/a.ts:10",
  "http://a/b.ts",
  "file:///a/b.ts",
  "foo://a/b.ts",
  "git@github.com:org/repo.git",
  "origin/main:src/a.ts",
  // UNC / network paths and backslash-rooted paths
  "\\\\server\\share\\demo.mp4",
  "\\\\demo.mp4",
  "//server/share/demo.mp4",
  "/\\server/share/demo.mp4",
  "\\/server/share/demo.mp4",
  "\\foo\\bar.ts",
  // Commands, flags, assignments, multi-token snippets, scoped packages, and version strings
  "ffmpeg -i in.mp4 out.mp4",
  "git diff a/b.ts",
  "node ./a.ts --watch",
  "cat src/a.ts",
  "src/a.ts src/b.ts",
  "./run.sh src/a.ts",
  "/tmp/a.ts /tmp/b.ts",
  "@scope/pkg",
  "@types/lodash.merge",
  "@liuxxxu",
  "@文本",
  "@src/",
  "@first.last",
  "@https://example.com/a.ts",
  "@//server/file.ts",
  "@user@example.com",
  "@cat src/a.ts",
  "@README.md:0",
  "FOO=src/a.ts",
  "--config=src/a.json",
  "-I/usr/include/a.h",
  "HTTP/1.1",
  "api/v1.2",
  "/api/v1.2",
  "/opt/homebrew/bin/ffmpeg -i in.mp4 out.mp4",
  "/usr/bin/ffmpeg --input in.mp4 out.mp4",
  "C:\\Tools\\ffmpeg.exe -i in.mp4 out.mp4",
  // Wildcards, control chars, shell operators, quotes, and outer whitespace
  "/tmp/*.mp4",
  "src/*.ts",
  "/tmp/a.mp4; rm x",
  "a/b.ts; rm x",
  "/tmp/a.mp4\nnext",
  '"/tmp/a.mp4"',
  "'src/a.ts'",
  " src/a.ts",
  "src/a.ts ",
  // Invalid line suffixes
  "src/a.ts:0",
  "src/a.ts:50-10",
  "src/a.ts#L0",
  "src/a.ts#L50-L10",
  "src/a.ts:42#L10",
  "src/a.ts :42",
  "src/a.ts:99999999999999999999",
])("leaves non-files and ambiguous code tokens alone: %s", (token) => {
  expect(parseInlineFilePath(token)).toBeUndefined();
  expect(inlineFilePath(token)).toBeUndefined();
});

it("uses the viewed Thread's file opener without rewriting the path and forwards parsed line numbers", () => {
  const calls: Array<{ path: string; options: unknown }> = [];
  const resolver = chatFileMentions.forClosing(
    {
      openFile: (path: string, options?: unknown) => calls.push({ path, options }),
    } as Parameters<typeof chatFileMentions.forClosing>[0],
    "example" as Parameters<typeof chatFileMentions.forClosing>[1],
  );

  const absolute = resolver?.resolve("Y:\\scratchpad\\样片 demo #1.mp4");
  expect(absolute?.path).toBe("Y:\\scratchpad\\样片 demo #1.mp4");
  expect(absolute?.label).toBe("样片 demo #1.mp4");
  expect(absolute?.title).toBe("Y:\\scratchpad\\样片 demo #1.mp4");
  absolute?.open();

  const relativeWithLine = resolver?.resolve(
    "apps/web-ui/packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx:42:10",
  );
  expect(relativeWithLine?.path).toBe(
    "apps/web-ui/packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx",
  );
  expect(relativeWithLine?.label).toBe("WorkspaceBrowser.tsx");
  expect(relativeWithLine?.title).toBe(
    "apps/web-ui/packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx:42:10",
  );
  relativeWithLine?.open();

  const hashRange = resolver?.resolve("src/a.ts#L42-L50");
  expect(hashRange?.path).toBe("src/a.ts");
  expect(hashRange?.label).toBe("a.ts");
  expect(hashRange?.title).toBe("src/a.ts#L42-L50");
  hashRange?.open();

  const mention = resolver?.resolve("@README.md:3");
  expect(mention?.title).toBe("@README.md:3");
  mention?.open();

  expect(calls).toEqual([
    { path: "Y:\\scratchpad\\样片 demo #1.mp4", options: undefined },
    {
      path: "apps/web-ui/packages/client/ui-workspace/src/client/rows/WorkspaceBrowser.tsx",
      options: { line: 42 },
    },
    { path: "src/a.ts", options: { line: 42 } },
    { path: "README.md", options: { line: 3 } },
  ]);
});
