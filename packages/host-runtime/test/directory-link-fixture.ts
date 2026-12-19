import assert from "node:assert/strict";
import { lstatSync, realpathSync, symlinkSync } from "node:fs";

/** Exercise real directory traversal on Windows runners without native symlink privileges. */
export function createDirectoryLinkFixture(target: string, link: string): void {
  try {
    symlinkSync(target, link, "dir");
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") {
      throw error;
    }
    symlinkSync(target, link, "junction");
  }
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(realpathSync.native(link), realpathSync.native(target));
}
