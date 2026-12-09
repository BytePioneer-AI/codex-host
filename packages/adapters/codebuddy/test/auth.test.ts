import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessIdSchema } from "@codexhost/shared-contracts";

import { CODEBUDDY_API_KEY_METHOD_ID, sanitizeCodeBuddyAuthError } from "../src/auth.js";
import { CodeBuddyAdapter } from "../src/codebuddy-adapter.js";
import { CODEBUDDY_RUNTIME_PROFILE } from "../src/common.js";
import { createHarnessAdapter } from "../src/plugin.js";
import type { CodeBuddyClient } from "../src/acp-client.js";

const harnessId = harnessIdSchema.parse("codebuddy");
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function fakeCodeBuddyClient(): CodeBuddyClient {
  return {
    initialize: async () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true } }),
    open: async () => ({
      sessionId: "cb-session-1",
      configOptions: [
        {
          id: "model",
          name: "Model",
          type: "select",
          currentValue: "auto",
          options: [{ value: "auto", name: "Auto" }],
        },
        {
          id: "mode",
          name: "Mode",
          type: "select",
          currentValue: "default",
          options: [{ value: "default", name: "Default" }],
        },
      ],
    }),
    configure: async () => ({}),
    prompt: async () => ({}),
    cancel: async () => {},
    answer: async () => {},
    close: async () => {},
  };
}

describe("CodeBuddyAdapter auth", () => {
  it("adds/switches API key slots with optional baseUrl, injects env, clears cache, and logs out", async () => {
    const root = await makeTempDir("cx-codebuddy-auth-");
    const slotsDir = path.join(root, "auth-slots");
    const observedEnvs: NodeJS.ProcessEnv[] = [];

    const clientFactory = vi.fn(({ environment }: { environment: NodeJS.ProcessEnv }) => {
      observedEnvs.push(environment);
      return fakeCodeBuddyClient();
    });

    const adapter = new CodeBuddyAdapter({
      authSlotsDir: slotsDir,
      environment: { CODEBUDDY_BASE_URL: "https://ambient.example" },
      clientFactory,
    });
    expect(adapter.auth).toBeDefined();

    // Add Slot 1 with custom baseUrl
    const slot1 = await adapter.auth!.handle({
      harnessId,
      action: "loginStart",
      methodId: CODEBUDDY_API_KEY_METHOD_ID,
      options: { baseUrl: "https://cb-proxy.example/v1", label: "Enterprise CB" },
      secrets: { apiKey: "cb_secret_key_alpha_1111" },
    });
    expect(slot1.authenticated).toBe(true);
    const id1 = slot1.activeAccountId!;

    // Verify no plaintext secret in index.json and 0o600 secret file permissions.
    const indexRaw = await readFile(path.join(slotsDir, "codebuddy", "index.json"), "utf8");
    expect(indexRaw).not.toContain("cb_secret_key_alpha_1111");
    if (process.platform !== "win32") {
      const secretStat = await stat(path.join(slotsDir, "codebuddy", "slots", id1, "payload.json"));
      expect(secretStat.mode & 0o077).toBe(0);
    }

    const insp1 = await adapter.inspect({ cwd: root });
    expect(insp1.status).toBe("ready");
    expect(clientFactory).toHaveBeenCalledTimes(1);
    expect(observedEnvs[0]?.CODEBUDDY_API_KEY).toBe("cb_secret_key_alpha_1111");
    expect(observedEnvs[0]?.CODEBUDDY_BASE_URL).toBe("https://cb-proxy.example/v1");

    // Cached inspect does not spawn a second client.
    await adapter.inspect({ cwd: root });
    expect(clientFactory).toHaveBeenCalledTimes(1);

    // Add Slot 2 without baseUrl -> clears cache and removes stale CODEBUDDY_BASE_URL.
    const slot2 = await adapter.auth!.handle({
      harnessId,
      action: "loginStart",
      methodId: CODEBUDDY_API_KEY_METHOD_ID,
      addAsNewSlot: true,
      options: { label: "Personal CB" },
      secrets: { apiKey: "cb_secret_key_beta_2222" },
    });
    const id2 = slot2.activeAccountId!;
    expect(id2).not.toBe(id1);

    await adapter.inspect({ cwd: root });
    expect(clientFactory).toHaveBeenCalledTimes(2);
    expect(observedEnvs[1]?.CODEBUDDY_API_KEY).toBe("cb_secret_key_beta_2222");
    expect(observedEnvs[1]?.CODEBUDDY_BASE_URL).toBeUndefined();

    // Switch back to Slot 1
    await adapter.auth!.handle({ harnessId, action: "switchAccount", accountId: id1 });
    await adapter.inspect({ cwd: root });
    expect(clientFactory).toHaveBeenCalledTimes(3);
    expect(observedEnvs[2]?.CODEBUDDY_API_KEY).toBe("cb_secret_key_alpha_1111");
    expect(observedEnvs[2]?.CODEBUDDY_BASE_URL).toBe("https://cb-proxy.example/v1");

    // Logout removes active slot
    const afterLogout = await adapter.auth!.handle({ harnessId, action: "logout" });
    expect(afterLogout.authenticated).toBe(false);
    expect(afterLogout.accounts).toHaveLength(1);
    expect(afterLogout.accounts[0]?.id).toBe(id2);

    await adapter.close();
  });

  it("never leaks plaintext secrets or raw credentials in auth error messages", async () => {
    const sanitized = sanitizeCodeBuddyAuthError(
      new Error(
        "stderr: CODEBUDDY_API_KEY=cb_raw_leak_999 Bearer eyJhbGciOiJIUzI1NiJ9.abc.def failed",
      ),
      ["cb_raw_leak_999"],
    );
    expect(sanitized.message).not.toContain("cb_raw_leak_999");
    expect(sanitized.message).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(sanitized.message).toContain("[redacted]");

    const root = await makeTempDir("cx-codebuddy-err-");
    const adapter = new CodeBuddyAdapter({ authSlotsDir: path.join(root, "slots") });
    await expect(
      adapter.auth!.handle({
        harnessId,
        action: "loginStart",
        methodId: CODEBUDDY_API_KEY_METHOD_ID,
        options: { baseUrl: "ftp://invalid.example" },
        secrets: { apiKey: "cb_secret_must_never_appear_1234" },
      }),
    ).rejects.toThrow(/http or https/iu);
    await adapter.close();
  });

  it("does not attach codebuddy API-key auth to non-codebuddy derived profiles (e.g. WorkBuddy)", async () => {
    const adapter = new CodeBuddyAdapter({
      profile: {
        ...CODEBUDDY_RUNTIME_PROFILE,
        harnessId: harnessIdSchema.parse("workbuddy"),
        displayName: "WorkBuddy",
      },
    });
    expect(adapter.auth).toBeUndefined();
    await adapter.close();
  });

  it("enables auth: true on BrokeredHarnessAdapter and forwards authSlotsDir on direct plugin adapter", async () => {
    const root = await makeTempDir("cx-codebuddy-plugin-");
    const brokered = createHarnessAdapter({
      environment: {},
      platform: "darwin",
      managedRemoteHost: true,
      authSlotsDir: path.join(root, "slots"),
    });
    expect(brokered.constructor.name).toBe("BrokeredHarnessAdapter");
    expect(brokered.auth).toBeDefined();
    await brokered.close();

    const direct = createHarnessAdapter({
      environment: {},
      platform: "linux",
      managedRemoteHost: false,
      authSlotsDir: path.join(root, "slots"),
    });
    expect(direct.auth).toBeDefined();
    const res = await direct.auth!.handle({
      harnessId,
      action: "loginStart",
      methodId: CODEBUDDY_API_KEY_METHOD_ID,
      secrets: { apiKey: "cb_plugin_test_key" },
    });
    expect(res.authenticated).toBe(true);
    await direct.close();
  });
});
