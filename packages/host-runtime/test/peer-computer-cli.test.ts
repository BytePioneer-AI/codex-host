import { readFile, rm } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import { saveImageContent } from "../src/peer-computer-cli.js";

describe("computer CLI output", () => {
  it("writes screenshots to local files and keeps only their path in the result", async () => {
    const pixels = Buffer.from("not really a png");
    const saved = (await saveImageContent(
      {
        content: [
          { type: "text", text: "window state" },
          { type: "image", data: pixels.toString("base64"), mimeType: "image/png" },
        ],
        structuredContent: { windows: 1 },
      },
      "remote-peer:abc/../x",
    )) as { content: Array<Record<string, unknown>>; structuredContent: unknown };

    expect(saved.structuredContent).toEqual({ windows: 1 });
    expect(saved.content[0]).toEqual({ type: "text", text: "window state" });
    const image = saved.content[1] as { path: string };
    expect(saved.content[1]).toMatchObject({
      type: "image",
      mimeType: "image/png",
      bytes: pixels.byteLength,
    });
    expect(saved.content[1]).not.toHaveProperty("data");
    expect(image.path).toMatch(/[\\/]codexhost-computer[\\/]remote-peer_abc____x-\d+-0\.png$/u);
    expect(await readFile(image.path)).toEqual(pixels);
    await rm(image.path, { force: true });
  });
});
