import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readOfficialCodexLoginState } from "../src/codex-runtime/official-login-state.js";

async function withHome(
  authJson: string | undefined,
  run: (home: string) => Promise<void>,
): Promise<void> {
  const home = await mkdtemp(path.join(tmpdir(), "codexhost-login-state-"));
  try {
    if (authJson !== undefined) {
      await writeFile(path.join(home, "auth.json"), authJson, "utf8");
    }
    await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

describe("readOfficialCodexLoginState", () => {
  it.each([
    ["missing auth.json", undefined, "notLoggedIn"],
    ["invalid JSON", "{not json", "notLoggedIn"],
    ["empty object", "{}", "notLoggedIn"],
    ["JSON array", "[]", "notLoggedIn"],
    [
      "complete ChatGPT tokens",
      JSON.stringify({
        tokens: { access_token: "access", refresh_token: "refresh", account_id: "account" },
      }),
      "loggedIn",
    ],
    [
      "partial tokens",
      JSON.stringify({ tokens: { access_token: "access", account_id: "account" } }),
      "notLoggedIn",
    ],
    [
      "empty token values",
      JSON.stringify({
        tokens: { access_token: "", refresh_token: "refresh", account_id: "account" },
      }),
      "notLoggedIn",
    ],
    ["API key only", JSON.stringify({ OPENAI_API_KEY: "sk-test" }), "loggedIn"],
    ["empty API key", JSON.stringify({ OPENAI_API_KEY: "" }), "notLoggedIn"],
  ])("%s", async (_name, authJson, expected) => {
    await withHome(authJson, async (home) => {
      await expect(readOfficialCodexLoginState(home)).resolves.toBe(expected);
    });
  });
});
