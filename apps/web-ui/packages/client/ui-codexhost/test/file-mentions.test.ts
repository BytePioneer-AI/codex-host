import { expect, it } from "vitest";
import { chatFileMentions, inlineFilePath } from "../src/client/file-mentions.ts";

it.each([
  "C:\\Temp\\demo.mp4",
  "Y:\\scratchpad\\样片 demo #1.mp4",
  "/tmp/demo.mp4",
  "C:/Temp/a.pdf",
  "/tmp/[id].tsx",
  "C:\\Temp\\样片 [1080p].mp4",
])("opens the exact absolute file spelling: %s", (path) => {
  expect(inlineFilePath(path)).toBe(path);
});

it.each([
  "ffmpeg -i in.mp4 out.mp4",
  "demo.mp4",
  "./demo.mp4",
  "https://example.com/a.mp4",
  "/tmp/*.mp4",
  "/tmp/a.mp4; rm x",
  "C:\\Temp\\",
  "/tmp/a.mp4\nnext",
  '"/tmp/a.mp4"',
  "\\\\server\\share\\demo.mp4",
  "\\\\demo.mp4",
  "//server/share/demo.mp4",
  "/\\server/share/demo.mp4",
  "\\/server/share/demo.mp4",
  "/opt/homebrew/bin/ffmpeg -i in.mp4 out.mp4",
  "/usr/bin/ffmpeg --input in.mp4 out.mp4",
  "C:\\Tools\\ffmpeg.exe -i in.mp4 out.mp4",
])("leaves ambiguous code tokens alone: %s", (token) => {
  expect(inlineFilePath(token)).toBeUndefined();
});

it("uses the viewed Thread's file opener without rewriting the path", () => {
  const paths: string[] = [];
  const resolver = chatFileMentions.forClosing(
    { openFile: (path) => paths.push(path) } as Parameters<typeof chatFileMentions.forClosing>[0],
    "example" as Parameters<typeof chatFileMentions.forClosing>[1],
  );
  const mention = resolver?.resolve("Y:\\scratchpad\\样片 demo #1.mp4");
  expect(mention?.label).toBe("样片 demo #1.mp4");
  expect(mention?.title).toBe("Y:\\scratchpad\\样片 demo #1.mp4");
  mention?.open();
  expect(paths).toEqual(["Y:\\scratchpad\\样片 demo #1.mp4"]);
});
