import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { KimiAdapter } from "../src/kimi-adapter.js";
import { KIMI_USAGES_ENDPOINT } from "../src/account-identity.js";

const payload = {
  user: { nickname: "Moon", membership: { level: "LEVEL_ULTRA" } },
  usage: { limit: 100, used: 25, resetTime: "2026-10-01T00:00:00.000Z" },
};

/** The Kimi OAuth server and the usages endpoint: only a refreshed token is accepted. */
function fakeKimi() {
  return vi.fn(async (url: string, init: RequestInit) => {
    if (url !== KIMI_USAGES_ENDPOINT) {
      return new Response(
        JSON.stringify({ access_token: "refreshed", refresh_token: "rotated", expires_in: 900 }),
      );
    }
    return new Headers(init.headers).get("authorization") === "Bearer refreshed"
      ? new Response(JSON.stringify(payload))
      : new Response(null, { status: 401 });
  });
}

describe("KimiAdapter account probe", () => {
  const homes: string[] = [];
  const credentialFile = (home: string) => join(home, "credentials", "kimi-code.json");

  /** A private Home whose native token already expired. */
  async function expiredHome(): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), "codexhost-kimi-adapter-account-"));
    homes.push(home);
    await mkdir(join(home, "credentials"));
    const stored = JSON.stringify({
      access_token: "expired",
      refresh_token: "native-refresh",
      expires_at: Date.now() / 1000 - 10,
    });
    await writeFile(credentialFile(home), stored, { mode: 0o600 });
    return home;
  }

  /** The adapter merges `process.env` in: drop any developer API key so the native file is read. */
  const nativeOnly = (home: string): NodeJS.ProcessEnv => ({
    KIMI_CODE_HOME: home,
    KIMI_CODE_API_KEY: undefined,
    KIMI_API_KEY: undefined,
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
  });

  it("lets an ordinary probe refresh the expired native token, as the settings page always did", async () => {
    const home = await expiredHome();
    const fetch = fakeKimi();
    vi.stubGlobal("fetch", fetch);
    const adapter = new KimiAdapter({ environment: nativeOnly(home) });

    await expect(adapter.inspectAccount()).resolves.toMatchObject({ label: "Moon" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(await readFile(credentialFile(home), "utf8"))).toMatchObject({
      access_token: "refreshed",
      refresh_token: "rotated",
    });
  });

  it("leaves the expired native token untouched when the Host forbids a credential refresh", async () => {
    const home = await expiredHome();
    const stored = await readFile(credentialFile(home), "utf8");
    const fetch = fakeKimi();
    vi.stubGlobal("fetch", fetch);
    const adapter = new KimiAdapter({ environment: nativeOnly(home) });

    await expect(adapter.inspectAccount({ allowCredentialRefresh: false })).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
    expect(await readFile(credentialFile(home), "utf8")).toBe(stored);
  });
});
