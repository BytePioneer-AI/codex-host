import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { grokLegacySessionsRoot, locateGrokNativeSessionInStores } from "../src/native-storage.js";

describe("locateGrokNativeSessionInStores", () => {
  let root: string;
  let grokHome: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "grok-native-storage-"));
    grokHome = path.join(root, ".grok");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("skips malformed legacy directory names without info.cwd and still finds valid siblings", async () => {
    const sessionId = "session-decode-guard";
    const badDir = path.join(grokLegacySessionsRoot(grokHome), "100%invalid", sessionId);
    await mkdir(badDir, { recursive: true });
    await writeFile(path.join(badDir, "summary.json"), JSON.stringify({ info: {} }), "utf8");

    const options = { environment: { GROK_HOME: grokHome, HOME: root, USERPROFILE: root } };
    expect(await locateGrokNativeSessionInStores(options, sessionId)).toBeNull();

    const validCwd = path.join(root, "valid-project");
    const validDir = path.join(
      grokLegacySessionsRoot(grokHome),
      encodeURIComponent(path.resolve(validCwd)),
      sessionId,
    );
    await mkdir(validDir, { recursive: true });
    await writeFile(path.join(validDir, "summary.json"), JSON.stringify({ info: {} }), "utf8");

    expect(await locateGrokNativeSessionInStores(options, sessionId)).toEqual({
      cwd: path.resolve(validCwd),
    });
  });

  it("uses summary info.cwd when present even if the legacy directory name is malformed", async () => {
    const sessionId = "session-explicit-cwd";
    const explicitCwd = path.join(root, "explicit-project");
    const badDir = path.join(grokLegacySessionsRoot(grokHome), "100%invalid", sessionId);
    await mkdir(badDir, { recursive: true });
    await writeFile(
      path.join(badDir, "summary.json"),
      JSON.stringify({ info: { cwd: explicitCwd } }),
      "utf8",
    );

    const options = { environment: { GROK_HOME: grokHome, HOME: root, USERPROFILE: root } };
    expect(await locateGrokNativeSessionInStores(options, sessionId)).toEqual({
      cwd: path.resolve(explicitCwd),
    });
  });
});
