import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";
import { sidebarBrowserCandidates } from "../src/sidebar-browser-candidates.ts";

it("keeps the existing channels and fallback for non-Linux platforms", () => {
  for (const platform of ["darwin", "win32"] as const) {
    const candidates = sidebarBrowserCandidates({
      platform,
      executable: "",
      envPath: "/usr/bin:/snap/bin",
      isExecutableFile: () => true,
    });
    assert.deepEqual(candidates, [{ channel: "chrome" }, { channel: "msedge" }, {}]);
  }
});

it("returns only the configured executable when CODEXHOST_BROWSER_EXECUTABLE is set", () => {
  const candidates = sidebarBrowserCandidates({
    platform: "linux",
    executable: "/opt/google/chrome/chrome",
    envPath: "/usr/bin",
    isExecutableFile: () => true,
  });
  assert.deepEqual(candidates, [{ executablePath: "/opt/google/chrome/chrome" }]);
});

it("treats an empty executable variable as unset", () => {
  const candidates = sidebarBrowserCandidates({
    platform: "linux",
    executable: "",
    envPath: "",
    isExecutableFile: () => false,
  });
  assert.deepEqual(candidates, [{ channel: "chrome" }, { channel: "msedge" }, {}]);
});

it("probes common Linux Chromium locations and PATH before the managed fallback", () => {
  const existing = new Set([
    "/usr/bin/chromium",
    "/snap/bin/chromium",
    "/usr/local/bin/chromium-browser",
    "/usr/local/bin/google-chrome",
  ]);
  const candidates = sidebarBrowserCandidates({
    platform: "linux",
    executable: "",
    envPath: "/usr/local/bin:/usr/bin",
    isExecutableFile: (file) => existing.has(file),
  });
  assert.deepEqual(candidates, [
    { channel: "chrome" },
    { channel: "msedge" },
    { executablePath: "/usr/bin/chromium" },
    { executablePath: "/snap/bin/chromium" },
    { executablePath: "/usr/local/bin/chromium-browser" },
    { executablePath: "/usr/local/bin/google-chrome" },
    {},
  ]);
});

it("falls back to the Playwright browser on Linux when no system Chromium is found", () => {
  const candidates = sidebarBrowserCandidates({
    platform: "linux",
    executable: "",
    envPath: "/usr/bin::/snap/bin:",
    isExecutableFile: () => false,
  });
  assert.deepEqual(candidates, [{ channel: "chrome" }, { channel: "msedge" }, {}]);
});

it("deduplicates identical Linux candidate paths", () => {
  const candidates = sidebarBrowserCandidates({
    platform: "linux",
    executable: "",
    envPath: "/usr/bin:/usr/bin",
    isExecutableFile: (file) => file === "/usr/bin/chromium",
  });
  assert.deepEqual(candidates, [
    { channel: "chrome" },
    { channel: "msedge" },
    { executablePath: "/usr/bin/chromium" },
    {},
  ]);
});

it(
  "detects a real executable file on PATH using the default file check",
  { skip: process.platform === "win32" },
  () => {
    const directory = mkdtempSync(path.join(tmpdir(), "codexhost-browser-"));
    try {
      const chromium = path.join(directory, "chromium");
      writeFileSync(chromium, "");
      chmodSync(chromium, 0o755);
      const candidates = sidebarBrowserCandidates({
        platform: "linux",
        executable: "",
        envPath: directory,
      });
      const expected = path.posix.join(directory, "chromium");
      const index = candidates.findIndex((candidate) => candidate.executablePath === expected);
      assert.ok(index >= 0, `expected ${expected} among candidates`);
      assert.ok(index < candidates.length - 1);
      assert.deepEqual(candidates.at(-1), {});
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it("skips a non-executable file on PATH", { skip: process.platform === "win32" }, () => {
  const directory = mkdtempSync(path.join(tmpdir(), "codexhost-browser-"));
  try {
    const chromium = path.join(directory, "chromium");
    writeFileSync(chromium, "");
    chmodSync(chromium, 0o644);
    const candidates = sidebarBrowserCandidates({
      platform: "linux",
      executable: "",
      envPath: directory,
    });
    const expected = path.posix.join(directory, "chromium");
    assert.ok(candidates.every((candidate) => candidate.executablePath !== expected));
    assert.deepEqual(candidates.at(-1), {});
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
