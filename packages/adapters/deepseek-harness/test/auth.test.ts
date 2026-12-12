import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessIdSchema } from "@codexhost/shared-contracts";

import { readCredentialRef } from "../src/account-balance.js";
import { DSH_API_KEY_METHOD_ID, updateDshCredentialsYaml } from "../src/auth.js";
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
});
