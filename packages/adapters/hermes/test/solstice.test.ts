import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  deriveGoogleUltraPhase,
  extractAuthHintsFromOutput,
  isHermesVersionSupportedForGoogleUltra,
  readDiskGooglePluginSnapshot,
  validateLoopbackCallbackUrl,
} from "../src/solstice.js";

describe("Hermes Google AI Ultra version and phase helpers", () => {
  it.each([
    ["0.23.5", false],
    ["0.23.6", true],
    ["v0.24.0", true],
    ["1.0.0", true],
    ["1.2.3-rc1", true],
    ["0.0.0", null],
    ["dev-nightly", null],
    ["", null],
    [undefined, null],
  ] as const)("evaluates version %s -> %s", (version, expected) => {
    expect(isHermesVersionSupportedForGoogleUltra(version)).toBe(expected);
  });

  it("derives setup phases in order", () => {
    expect(
      deriveGoogleUltraPhase({
        hermesInstalled: false,
        pluginInstalled: false,
        authenticated: false,
      }),
    ).toBe("hermes-not-installed");

    expect(
      deriveGoogleUltraPhase({
        hermesInstalled: true,
        hermesVersion: "0.23.1",
        pluginInstalled: false,
        authenticated: false,
      }),
    ).toBe("hermes-upgrade-required");

    expect(
      deriveGoogleUltraPhase({
        hermesInstalled: true,
        hermesVersion: "1.0.0",
        pluginInstalled: false,
        authenticated: false,
      }),
    ).toBe("plugin-not-installed");

    expect(
      deriveGoogleUltraPhase({
        hermesInstalled: true,
        hermesVersion: "1.0.0",
        pluginInstalled: true,
        authenticated: false,
      }),
    ).toBe("login-required");

    expect(
      deriveGoogleUltraPhase({
        hermesInstalled: true,
        hermesVersion: "1.0.0",
        pluginInstalled: true,
        authenticated: true,
      }),
    ).toBe("ready");
  });

  it("reads official google plugin metadata from HERMES_HOME", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "hermes-google-test-"));
    try {
      await mkdir(path.join(dir, "plugins", "google"), { recursive: true });
      await writeFile(
        path.join(dir, "plugins", "google", "plugin.yaml"),
        "name: google\nkind: model-provider\nversion: 1.0.0\n",
        "utf8",
      );

      const snapshot = await readDiskGooglePluginSnapshot({ HERMES_HOME: dir });
      expect(snapshot).toEqual({
        pluginInstalled: true,
        pluginVersion: "1.0.0",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("extracts Google OAuth URL and loopback redirect_uri safely", () => {
    const out =
      "Open https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Fcallback";
    expect(extractAuthHintsFromOutput(out)).toEqual({
      authUrl:
        "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A54321%2Fcallback",
      redirectUri: "http://127.0.0.1:54321/callback",
    });
  });

  it("validates loopback callback URLs strictly against the active redirect_uri", () => {
    const expected = "http://127.0.0.1:54321/callback";
    const ok = validateLoopbackCallbackUrl(
      "http://localhost:54321/callback?code=xyz&state=123",
      expected,
    );
    expect(ok?.toString()).toBe("http://127.0.0.1:54321/callback?code=xyz&state=123");
    expect(
      validateLoopbackCallbackUrl("http://127.0.0.1:9999/callback?code=xyz", expected),
    ).toBeNull();
    expect(
      validateLoopbackCallbackUrl("https://evil.example/callback?code=xyz", expected),
    ).toBeNull();
  });
});
