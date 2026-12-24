import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessIdSchema } from "@codexhost/shared-contracts";

import { readCredentialRef, readDeepSeekApiKey } from "../src/account-balance.js";
import {
  createDeepSeekAuth,
  DSH_API_KEY_METHOD_ID,
  updateDshCredentialsYaml,
} from "../src/auth.js";
import { DeepSeekHarnessAdapter } from "../src/deepseek-harness-adapter.js";
import { createHarnessAdapter } from "../src/plugin.js";

const harnessId = harnessIdSchema.parse("deepseek-harness");
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const INITIAL_CREDENTIALS_YAML = [
  "version: 1",
  "refs:",
  "  OTHER_KEY: keep-this-value",
  '  DEEPSEEK_API_KEY: "sk-initial-live-key"',
  "  OPENAI_API_KEY: keep-openai",
  "records:",
  "  deepseek-account-platform/default:",
  "    kind: grant",
  "    payload:",
  "      DEEPSEEK_API_KEY: sk-nested-must-stay",
  "",
].join("\n");

describe("DeepSeekHarnessAdapter auth & .credentials.yaml atomic switching", () => {
  it("surgically updates and removes refs.DEEPSEEK_API_KEY while preserving version: 1, other refs, and records", () => {
    const updated = updateDshCredentialsYaml(
      INITIAL_CREDENTIALS_YAML,
      "DEEPSEEK_API_KEY",
      "sk-new-key-123",
    );
    expect(updated).toBeDefined();
    expect(updated).toContain("version: 1");
    expect(readCredentialRef(updated!, "DEEPSEEK_API_KEY")).toBe("sk-new-key-123");
    expect(readCredentialRef(updated!, "OTHER_KEY")).toBe("keep-this-value");
    expect(readCredentialRef(updated!, "OPENAI_API_KEY")).toBe("keep-openai");
    expect(updated).toContain("DEEPSEEK_API_KEY: sk-nested-must-stay");

    const removed = updateDshCredentialsYaml(updated, "DEEPSEEK_API_KEY", undefined);
    expect(removed).toBeDefined();
    expect(removed).toContain("version: 1");
    expect(readCredentialRef(removed!, "DEEPSEEK_API_KEY")).toBeUndefined();
    expect(readCredentialRef(removed!, "OTHER_KEY")).toBe("keep-this-value");
    expect(readCredentialRef(removed!, "OPENAI_API_KEY")).toBe("keep-openai");
    expect(removed).toContain("DEEPSEEK_API_KEY: sk-nested-must-stay");
  });

  it("uses saveBeforeSwitch to preserve live edits, updates .credentials.yaml with 0o600, and clears adapter & balance caches", async () => {
    const root = await makeTempDir("cx-dsh-auth-");
    const dshHome = path.join(root, ".dsh");
    const slotsDir = path.join(root, "auth-slots");
    const credentialsPath = path.join(dshHome, ".credentials.yaml");
    await mkdir(dshHome, { recursive: true });
    await writeFile(credentialsPath, INITIAL_CREDENTIALS_YAML, "utf8");

    const probeExecutable = vi.fn(async () => {
      throw new Error("not installed");
    });

    const adapter = new DeepSeekHarnessAdapter(
      {
        authSlotsDir: slotsDir,
        environment: { DSH_HOME: dshHome },
      },
      { probeExecutable },
    );

    // Populate selection failure cache first.
    await adapter.inspect();
    expect(probeExecutable).toHaveBeenCalledTimes(1);
    await adapter.inspect();
    expect(probeExecutable).toHaveBeenCalledTimes(1);

    // Login Slot 1 (replaces live key in .credentials.yaml while preserving other keys)
    const s1 = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: DSH_API_KEY_METHOD_ID,
      options: { label: "Account A" },
      secrets: { apiKey: "sk-deepseek-slot-a-1111" },
    });
    expect(s1.authenticated).toBe(true);
    const idA = s1.activeAccountId!;

    // Selection failure cache was cleared by auth mutation.
    await adapter.inspect();
    expect(probeExecutable).toHaveBeenCalledTimes(2);

    const yamlA = await readFile(credentialsPath, "utf8");
    expect(readCredentialRef(yamlA, "DEEPSEEK_API_KEY")).toBe("sk-deepseek-slot-a-1111");
    expect(readCredentialRef(yamlA, "OTHER_KEY")).toBe("keep-this-value");
    expect(readCredentialRef(yamlA, "OPENAI_API_KEY")).toBe("keep-openai");
    expect(yamlA).toContain("DEEPSEEK_API_KEY: sk-nested-must-stay");
    if (process.platform !== "win32") {
      const credStat = await stat(credentialsPath);
      expect(credStat.mode & 0o077).toBe(0);
    }

    // No plaintext key in index.json.
    const indexRaw = await readFile(path.join(slotsDir, "deepseek-harness", "index.json"), "utf8");
    expect(indexRaw).not.toContain("sk-deepseek-slot-a-1111");

    // Add Slot B
    const s2 = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: DSH_API_KEY_METHOD_ID,
      addAsNewSlot: true,
      options: { label: "Account B" },
      secrets: { apiKey: "sk-deepseek-slot-b-2222" },
    });
    const idB = s2.activeAccountId!;
    expect(idB).not.toBe(idA);
    expect(readCredentialRef(await readFile(credentialsPath, "utf8"), "DEEPSEEK_API_KEY")).toBe(
      "sk-deepseek-slot-b-2222",
    );

    // Simulate external rotation of live .credentials.yaml while Slot B is active.
    const rotatedYaml = updateDshCredentialsYaml(
      await readFile(credentialsPath, "utf8"),
      "DEEPSEEK_API_KEY",
      "sk-deepseek-slot-b-rotated-3333",
    )!;
    await writeFile(credentialsPath, rotatedYaml, "utf8");

    // Switch to Slot A -> saveBeforeSwitch captures rotated Slot B key first, then writes Slot A.
    await adapter.auth.handle({ harnessId, action: "switchAccount", accountId: idA });
    const afterSwitchToA = await readFile(credentialsPath, "utf8");
    expect(readCredentialRef(afterSwitchToA, "DEEPSEEK_API_KEY")).toBe("sk-deepseek-slot-a-1111");
    expect(readCredentialRef(afterSwitchToA, "OTHER_KEY")).toBe("keep-this-value");

    // Switch back to Slot B -> restores rotated key!
    await adapter.auth.handle({ harnessId, action: "switchAccount", accountId: idB });
    const afterSwitchToB = await readFile(credentialsPath, "utf8");
    expect(readCredentialRef(afterSwitchToB, "DEEPSEEK_API_KEY")).toBe(
      "sk-deepseek-slot-b-rotated-3333",
    );
    expect(readCredentialRef(afterSwitchToB, "OTHER_KEY")).toBe("keep-this-value");

    // Logout removes active slot and removes refs.DEEPSEEK_API_KEY while preserving other refs.
    const afterLogout = await adapter.auth.handle({ harnessId, action: "logout" });
    expect(afterLogout.authenticated).toBe(false);
    const afterLogoutYaml = await readFile(credentialsPath, "utf8");
    expect(readCredentialRef(afterLogoutYaml, "DEEPSEEK_API_KEY")).toBeUndefined();
    expect(readCredentialRef(afterLogoutYaml, "OTHER_KEY")).toBe("keep-this-value");
    expect(afterLogoutYaml).toContain("DEEPSEEK_API_KEY: sk-nested-must-stay");

    // Balance cache is null after auth invalidation.
    expect(adapter.balance()).toBeNull();

    // Error paths never leak plaintext API key.
    await expect(
      adapter.auth.handle({
        harnessId,
        action: "loginStart",
        methodId: "unknown-method",
        secrets: { apiKey: "sk-must-never-leak-8888" },
      }),
    ).rejects.toThrow(/Unsupported DeepSeek auth method/iu);

    // Plugin forwards context.authSlotsDir.
    const pluginAdapter = createHarnessAdapter({
      environment: { DSH_HOME: dshHome },
      platform: process.platform,
      managedRemoteHost: false,
      authSlotsDir: slotsDir,
    });
    const pluginStatus = await pluginAdapter.auth.handle({ harnessId, action: "status" });
    expect(pluginStatus.accounts).toHaveLength(1);
    expect(pluginStatus.accounts[0]?.id).toBe(idA);

    await pluginAdapter.close();
    await adapter.close();
  });

  it("handles inline refs flow mappings, preserves non-refs sections in version-less files, and backs up unslotted live keys even when slots already exist", async () => {
    // 1. Inline flow mapping update & removal without duplicating `refs:`.
    const flowYaml = [
      "version: 1",
      'refs: { DEEPSEEK_API_KEY: "sk-inline-1", OTHER_KEY: "keep-me" }',
      "records:",
      "  sample:",
      "    kind: grant",
      "",
    ].join("\n");
    expect(readCredentialRef(flowYaml, "DEEPSEEK_API_KEY")).toBe("sk-inline-1");
    expect(readCredentialRef(flowYaml, "OTHER_KEY")).toBe("keep-me");

    const updatedFlow = updateDshCredentialsYaml(flowYaml, "DEEPSEEK_API_KEY", "sk-inline-2")!;
    expect(updatedFlow.match(/^refs\s*:/gmu)).toHaveLength(1);
    expect(readCredentialRef(updatedFlow, "DEEPSEEK_API_KEY")).toBe("sk-inline-2");
    expect(readCredentialRef(updatedFlow, "OTHER_KEY")).toBe("keep-me");
    expect(updatedFlow).toContain("records:\n  sample:\n    kind: grant");

    const removedFlow = updateDshCredentialsYaml(flowYaml, "DEEPSEEK_API_KEY", undefined)!;
    expect(removedFlow.match(/^refs\s*:/gmu)).toHaveLength(1);
    expect(readCredentialRef(removedFlow, "DEEPSEEK_API_KEY")).toBeUndefined();
    expect(readCredentialRef(removedFlow, "OTHER_KEY")).toBe("keep-me");

    // 2. Version-less file with non-refs section keeps `records:` at top level (not nested under refs).
    const versionless = ["records:", "  entry:", "    DEEPSEEK_API_KEY: nested-value", ""].join(
      "\n",
    );
    const updatedVersionless = updateDshCredentialsYaml(
      versionless,
      "DEEPSEEK_API_KEY",
      "sk-top-level",
    )!;
    expect(readCredentialRef(updatedVersionless, "DEEPSEEK_API_KEY")).toBe("sk-top-level");
    expect(updatedVersionless).toMatch(/^records:\n  entry:\n    DEEPSEEK_API_KEY: nested-value/mu);

    // 3. Preserve unslotted live key when activeSlotId is unset and slots.length > 0 on both loginStart(addAsNewSlot) and switchAccount().
    const root = await makeTempDir("cx-dsh-unslotted-");
    const dshHome = path.join(root, ".dsh");
    const slotsDir = path.join(root, "auth-slots");
    const credentialsPath = path.join(dshHome, ".credentials.yaml");
    await mkdir(dshHome, { recursive: true });

    const adapter = new DeepSeekHarnessAdapter({
      authSlotsDir: slotsDir,
      environment: { DSH_HOME: dshHome },
    });

    try {
      const s1 = await adapter.auth.handle({
        harnessId,
        action: "loginStart",
        methodId: DSH_API_KEY_METHOD_ID,
        options: { label: "Slot 1" },
        secrets: { apiKey: "sk-slot-1" },
      });
      const id1 = s1.activeAccountId!;
      await adapter.auth.handle({
        harnessId,
        action: "loginStart",
        methodId: DSH_API_KEY_METHOD_ID,
        addAsNewSlot: true,
        options: { label: "Slot 2" },
        secrets: { apiKey: "sk-slot-2" },
      });
      // Logout active Slot 2 -> activeSlotId is now unset while Slot 1 still exists in index.slots!
      await adapter.auth.handle({ harnessId, action: "logout" });

      // User writes a native key directly to .credentials.yaml.
      await writeFile(
        credentialsPath,
        'version: 1\nrefs:\n  DEEPSEEK_API_KEY: "sk-native-unslotted-a"\n',
        "utf8",
      );

      // loginStart({ addAsNewSlot: true }) must back up sk-native-unslotted-a before writing Slot 3.
      const afterAdd = await adapter.auth.handle({
        harnessId,
        action: "loginStart",
        methodId: DSH_API_KEY_METHOD_ID,
        addAsNewSlot: true,
        options: { label: "Slot 3" },
        secrets: { apiKey: "sk-slot-3" },
      });
      const preserved1 = afterAdd.accounts.find((a) => a.label === "Existing DeepSeek API Key");
      expect(preserved1).toBeDefined();

      // Switch to preserved1 to prove its key was saved intact.
      await adapter.auth.handle({
        harnessId,
        action: "switchAccount",
        accountId: preserved1!.id,
      });
      expect(readCredentialRef(await readFile(credentialsPath, "utf8"), "DEEPSEEK_API_KEY")).toBe(
        "sk-native-unslotted-a",
      );

      // Logout again (activeSlotId unset, slots.length > 0), write another native key, then switchAccount(id1).
      await adapter.auth.handle({ harnessId, action: "logout" });
      await writeFile(
        credentialsPath,
        'version: 1\nrefs:\n  DEEPSEEK_API_KEY: "sk-native-unslotted-b"\n',
        "utf8",
      );
      const afterSwitch = await adapter.auth.handle({
        harnessId,
        action: "switchAccount",
        accountId: id1,
      });
      const preserved2 = afterSwitch.accounts.find((a) => a.label === "Existing DeepSeek API Key");
      expect(preserved2).toBeDefined();
      expect(readCredentialRef(await readFile(credentialsPath, "utf8"), "DEEPSEEK_API_KEY")).toBe(
        "sk-slot-1",
      );

      await adapter.auth.handle({
        harnessId,
        action: "switchAccount",
        accountId: preserved2!.id,
      });
      expect(readCredentialRef(await readFile(credentialsPath, "utf8"), "DEEPSEEK_API_KEY")).toBe(
        "sk-native-unslotted-b",
      );
    } finally {
      await adapter.close();
    }
  });

  it("reports a DSH browser sign-in as read-only without treating its grant as an API key", async () => {
    const home = await makeTempDir("cx-dsh-account-");
    const file = path.join(home, ".credentials.yaml");
    const environment = { DSH_HOME: home };
    const auth = createDeepSeekAuth({ environment });
    const status = () => auth.handle({ harnessId, action: "status" });
    const credentials = [
      "version: 1",
      "refs: {}",
      "records:",
      "  deepseek-account-platform/default:",
      "    kind: grant",
      "    payload:",
      "      version: 1",
      "      issuer: https://platform.deepseek.com",
      "      token: test-browser-grant",
      "",
    ].join("\n");
    await writeFile(file, credentials);
    const signedIn = await status();
    expect(signedIn).toMatchObject({
      authenticated: true,
      activeAccountId: "dsh-account",
      accounts: [{ id: "dsh-account", active: true, removable: false, switchable: false }],
    });
    expect(JSON.stringify(signedIn)).not.toContain("test-browser-grant");
    expect(await readDeepSeekApiKey(environment)).toBeUndefined();
    expect(await readFile(file, "utf8")).toBe(credentials);

    await writeFile(file, credentials.replace("refs: {}", "refs: { DEEPSEEK_API_KEY: sk-test }"));
    expect((await status()).activeAccountId).toBe("native");
    await writeFile(file, credentials.replace("test-browser-grant", "''"));
    expect((await status()).authenticated).toBe(false);
    await writeFile(file, credentials.replace("/default:", "/device:"));
    expect((await status()).authenticated).toBe(false);
    await writeFile(file, credentials.replace("platform.deepseek.com", "other.example"));
    expect((await status()).authenticated).toBe(false);
  });

  it("recognizes DEEPSEEK_API_KEY in ~/.dsh/.env consistently with account-balance precedence and logout", async () => {
    const root = await makeTempDir("cx-dsh-dotenv-");
    const dshHome = path.join(root, ".dsh");
    const slotsDir = path.join(root, "auth-slots");
    const envPath = path.join(dshHome, ".env");
    const credentialsPath = path.join(dshHome, ".credentials.yaml");
    await mkdir(dshHome, { recursive: true });
    await writeFile(envPath, "DEEPSEEK_API_KEY=sk-from-dotenv\n", "utf8");

    const envOnlyAdapter = new DeepSeekHarnessAdapter({
      authSlotsDir: slotsDir,
      environment: { DSH_HOME: dshHome },
    });
    const processEnvAdapter = new DeepSeekHarnessAdapter({
      authSlotsDir: slotsDir,
      environment: { DSH_HOME: dshHome, DEEPSEEK_API_KEY: "sk-from-process-env" },
    });

    try {
      // 1. Only ~/.dsh/.env configured -> authenticated with read-only native-env account, matching readDeepSeekApiKey.
      expect(await readDeepSeekApiKey({ DSH_HOME: dshHome })).toBe("sk-from-dotenv");
      const dotEnvStatus = await envOnlyAdapter.auth.handle({ harnessId, action: "status" });
      expect(dotEnvStatus.authenticated).toBe(true);
      expect(dotEnvStatus.activeAccountId).toBe("native-env");
      expect(dotEnvStatus.accounts).toEqual([
        {
          id: "native-env",
          label: "DeepSeek API Key (DSH .env)",
          provider: "DeepSeek",
          authKind: "env",
          active: true,
          removable: false,
          switchable: false,
        },
      ]);

      // 2. Process env takes precedence over ~/.dsh/.env.
      expect(
        await readDeepSeekApiKey({ DSH_HOME: dshHome, DEEPSEEK_API_KEY: "sk-from-process-env" }),
      ).toBe("sk-from-process-env");
      const processEnvStatus = await processEnvAdapter.auth.handle({ harnessId, action: "status" });
      expect(processEnvStatus.activeAccountId).toBe("env");
      expect(processEnvStatus.accounts[0]).toMatchObject({
        id: "env",
        authKind: "env",
        active: true,
        removable: false,
        switchable: false,
      });

      // 3. Managed slot login writes .credentials.yaml and supersedes ~/.dsh/.env; logout removes slot & .credentials.yaml
      //    while leaving ~/.dsh/.env intact so both auth status and readDeepSeekApiKey fall back to .env consistently.
      const loggedIn = await envOnlyAdapter.auth.handle({
        harnessId,
        action: "loginStart",
        methodId: DSH_API_KEY_METHOD_ID,
        options: { label: "Managed Slot" },
        secrets: { apiKey: "sk-managed-slot" },
      });
      expect(loggedIn.authenticated).toBe(true);
      expect(loggedIn.activeAccountId).not.toBe("native-env");
      expect(loggedIn.accounts.some((account) => account.id === "native-env")).toBe(false);
      expect(await readDeepSeekApiKey({ DSH_HOME: dshHome })).toBe("sk-managed-slot");

      const afterLogout = await envOnlyAdapter.auth.handle({ harnessId, action: "logout" });
      expect(
        readCredentialRef(await readFile(credentialsPath, "utf8"), "DEEPSEEK_API_KEY"),
      ).toBeUndefined();
      expect(afterLogout.authenticated).toBe(true);
      expect(afterLogout.activeAccountId).toBe("native-env");
      expect(await readDeepSeekApiKey({ DSH_HOME: dshHome })).toBe("sk-from-dotenv");
    } finally {
      await envOnlyAdapter.close();
      await processEnvAdapter.close();
    }
  });
});
