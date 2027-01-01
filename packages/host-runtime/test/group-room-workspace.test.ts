import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { inspectGroupWorkspaceCwd } from "../src/group-room-workspace.js";

describe("inspectGroupWorkspaceCwd (#3515)", () => {
  it("reports exists=true for an accessible directory and exists=false for missing or non-directory paths", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "codexhost-inspect-cwd-"));
    const filePath = path.join(root, "plain-file.txt");
    writeFileSync(filePath, "hello", "utf8");
    const missingPath = path.join(root, "does-not-exist");

    try {
      const existing = await inspectGroupWorkspaceCwd(root);
      expect(existing.exists).toBe(true);

      const missing = await inspectGroupWorkspaceCwd(missingPath);
      expect(missing).toEqual({
        exists: false,
        isGitRepo: false,
        hasCommits: false,
        hasHeadCommit: false,
        autoInitGitSupported: false,
      });

      const nonDir = await inspectGroupWorkspaceCwd(filePath);
      expect(nonDir.exists).toBe(false);

      const relative = await inspectGroupWorkspaceCwd("relative/dir");
      expect(relative.exists).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
