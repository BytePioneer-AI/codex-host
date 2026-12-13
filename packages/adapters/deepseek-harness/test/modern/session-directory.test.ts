import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { expect, it } from "vitest";

import { canonicalSessionDirectory } from "../../src/modern/session-directory.js";

it("resolves links, keeping the spelling of a directory that no longer exists", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "codexhost-dsh-directory-")));
  try {
    const project = path.join(root, "project");
    const link = path.join(root, "link");
    await mkdir(project);
    await symlink(project, link, "junction");

    expect(await canonicalSessionDirectory(project)).toBe(project);
    expect(await canonicalSessionDirectory(link)).toBe(project);
    expect(await canonicalSessionDirectory(path.join(link, "removed", "child"))).toBe(
      path.join(project, "removed", "child"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
