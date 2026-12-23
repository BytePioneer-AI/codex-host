import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { subdirectoryNames } from "../src/environment.ts";

describe("subdirectoryNames", () => {
  it("includes symlinks pointing to directories and skips broken or file symlinks", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-discovery-subdirs-"));
    try {
      const cellarDir = path.join(root, "Cellar", "node@22");
      const optDir = path.join(root, "opt");
      const plainDir = path.join(optDir, "plain");
      const targetFile = path.join(root, "file.txt");
      fs.mkdirSync(cellarDir, { recursive: true });
      fs.mkdirSync(plainDir, { recursive: true });
      fs.writeFileSync(targetFile, "x");

      const dirLinkType = process.platform === "win32" ? "junction" : "dir";
      fs.symlinkSync(cellarDir, path.join(optDir, "node@22"), dirLinkType);
      if (process.platform !== "win32") {
        fs.symlinkSync(targetFile, path.join(optDir, "file-link"), "file");
        fs.symlinkSync(path.join(root, "missing"), path.join(optDir, "broken-link"), "dir");
      }

      expect(subdirectoryNames(optDir).sort()).toEqual(["node@22", "plain"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
