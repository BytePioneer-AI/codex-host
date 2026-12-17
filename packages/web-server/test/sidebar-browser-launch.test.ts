import assert from "node:assert/strict";
import { it } from "node:test";
import { resolveBrowserCandidates } from "../src/sidebar-browser.ts";

it("uses CODEXHOST_BROWSER_EXECUTABLE exclusively when set", () => {
  const candidates = resolveBrowserCandidates(
    { CODEXHOST_BROWSER_EXECUTABLE: "/custom/chromium", PATH: "/usr/bin" },
    "linux",
    () => true,
  );
  assert.deepEqual(candidates, [{ executablePath: "/custom/chromium" }]);
});

it("detects system and PATH Chromium executables on Linux before Playwright fallback", () => {
  const available = new Set(["/usr/bin/chromium", "/opt/bin/chromium-browser"]);
  const candidates = resolveBrowserCandidates(
    { PATH: "/usr/bin:/opt/bin" },
    "linux",
    (candidate) => available.has(candidate),
  );
  assert.deepEqual(candidates, [
    { channel: "chrome" },
    { channel: "msedge" },
    { executablePath: "/usr/bin/chromium" },
    { executablePath: "/opt/bin/chromium-browser" },
    {},
  ]);
});

it("does not probe Linux Chromium paths on non-Linux platforms", () => {
  const candidates = resolveBrowserCandidates(
    { PATH: "/usr/bin" },
    "darwin",
    () => true,
  );
  assert.deepEqual(candidates, [{ channel: "chrome" }, { channel: "msedge" }, {}]);
});
