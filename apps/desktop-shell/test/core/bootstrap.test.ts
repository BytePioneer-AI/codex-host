import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveShellEntry } from "../../src/main/bootstrap.js";
import { buildUserAgent } from "../../src/main/core/shell-paths.js";
import { ENV_SHELL_APP_DIR } from "../../src/shared/contracts.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "codexhost-bootstrap-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("bootstrap resolveShellEntry", () => {
  it("loads default ./main.cjs or packaged ./shell/main.cjs when CODEXHOST_SHELL_APP_DIR is unset", () => {
    const dir = makeTempDir();
    const direct = path.join(dir, "main.cjs");
    fs.writeFileSync(direct, "module.exports = {};\n", { mode: 0o600 });
    expect(resolveShellEntry({}, direct, "darwin")).toBe(fs.realpathSync(direct));

    const packagedDir = makeTempDir();
    const shellSubdir = path.join(packagedDir, "shell");
    fs.mkdirSync(shellSubdir, { recursive: true });
    const packagedMain = path.join(shellSubdir, "main.cjs");
    fs.writeFileSync(packagedMain, "module.exports = {};\n", { mode: 0o600 });
    expect(resolveShellEntry({}, path.join(packagedDir, "main.cjs"), "darwin")).toBe(
      fs.realpathSync(packagedMain),
    );
  });

  it("loads a valid absolute non-world-writable CODEXHOST_SHELL_APP_DIR", () => {
    const dir = makeTempDir();
    if (process.platform !== "win32") {
      fs.chmodSync(dir, 0o755);
    }
    const entry = path.join(dir, "main.cjs");
    fs.writeFileSync(entry, "module.exports = {};\n", { mode: 0o644 });

    const resolved = resolveShellEntry(
      { [ENV_SHELL_APP_DIR]: dir },
      path.join(dir, "unused.cjs"),
      process.platform,
    );
    expect(resolved).toBe(fs.realpathSync(entry));
  });

  it("rejects relative paths, NUL bytes, missing directories, and non-directory targets", () => {
    const dir = makeTempDir();
    const fileAsDir = path.join(dir, "not-a-dir");
    fs.writeFileSync(fileAsDir, "x");

    expect(() =>
      resolveShellEntry({ [ENV_SHELL_APP_DIR]: "relative/shell" }, "/unused/main.cjs", "darwin"),
    ).toThrow(/absolute path/i);

    expect(() =>
      resolveShellEntry({ [ENV_SHELL_APP_DIR]: `${dir}\0bad` }, "/unused/main.cjs", "darwin"),
    ).toThrow(/NUL/i);

    expect(() =>
      resolveShellEntry(
        { [ENV_SHELL_APP_DIR]: path.join(dir, "does-not-exist") },
        "/unused/main.cjs",
        "darwin",
      ),
    ).toThrow(/does not exist|cannot be resolved/i);

    expect(() =>
      resolveShellEntry({ [ENV_SHELL_APP_DIR]: fileAsDir }, "/unused/main.cjs", "darwin"),
    ).toThrow(/must be a directory/i);
  });

  it("rejects main.cjs symlink escaping CODEXHOST_SHELL_APP_DIR", () => {
    if (process.platform === "win32") {
      return;
    }
    const appDir = makeTempDir();
    const outsideDir = makeTempDir();
    fs.chmodSync(appDir, 0o755);
    const outsideFile = path.join(outsideDir, "evil.cjs");
    fs.writeFileSync(outsideFile, "module.exports = {};\n", { mode: 0o600 });
    fs.symlinkSync(outsideFile, path.join(appDir, "main.cjs"));

    expect(() =>
      resolveShellEntry({ [ENV_SHELL_APP_DIR]: appDir }, "/unused/main.cjs", "darwin"),
    ).toThrow(/escapes|outside/i);
  });

  it("rejects world-writable directories and world-writable main.cjs on Unix", () => {
    if (process.platform === "win32") {
      return;
    }
    const writableDir = makeTempDir();
    const entryInWritableDir = path.join(writableDir, "main.cjs");
    fs.writeFileSync(entryInWritableDir, "module.exports = {};\n", { mode: 0o644 });
    fs.chmodSync(writableDir, 0o777);

    expect(() =>
      resolveShellEntry({ [ENV_SHELL_APP_DIR]: writableDir }, "/unused/main.cjs", "darwin"),
    ).toThrow(/world-writable directory/i);

    const safeDir = makeTempDir();
    fs.chmodSync(safeDir, 0o755);
    const writableEntry = path.join(safeDir, "main.cjs");
    fs.writeFileSync(writableEntry, "module.exports = {};\n");
    fs.chmodSync(writableEntry, 0o666);

    expect(() =>
      resolveShellEntry({ [ENV_SHELL_APP_DIR]: safeDir }, "/unused/main.cjs", "linux"),
    ).toThrow(/world-writable shell entry/i);
  });
});

describe("buildUserAgent", () => {
  it("reports Chromium Chrome/<ver> token plus CodexHostShell/<ver> on all desktop platforms", () => {
    for (const [platform, osFragment] of [
      ["darwin", "Macintosh; Intel Mac OS X"],
      ["win32", "Windows NT 10.0; Win64; x64"],
      ["linux", "X11; Linux x86_64"],
    ] as const) {
      const ua = buildUserAgent("0.57.0", platform, "144.0.7559.133");
      expect(ua).toContain(osFragment);
      expect(ua).toContain("Chrome/144.0.7559.133 Safari/537.36");
      expect(ua).toContain("CodexHostShell/0.57.0");
    }
  });
});
