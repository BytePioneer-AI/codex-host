import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessIdSchema } from "@codexhost/shared-contracts";

import { createHarnessAdapter } from "../src/plugin.js";
import { QWEN_API_KEY_METHOD_ID } from "../src/qwen-auth.js";
import { QwenCodeAdapter, type QwenCodeSdkTransportLike } from "../src/qwen-code-adapter.js";
import type { QwenCodeSdkTransportOptions } from "../src/sdk-transport.js";

const harnessId = harnessIdSchema.parse("qwen-code");
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeTransport(): QwenCodeSdkTransportLike {
  return {
    sessionId: "qwen-session-1",
    inspect: async () => ({
      models: {
        currentModelId: "qwen3-coder-plus",
        availableModels: [{ modelId: "qwen3-coder-plus", name: "Qwen3 Coder Plus" }],
      },
    }),
    open: async () => ({
      sessionId: "qwen-session-1",
      models: {
        currentModelId: "qwen3-coder-plus",
        availableModels: [{ modelId: "qwen3-coder-plus", name: "Qwen3 Coder Plus" }],
      },
      resumed: false,
    }),
    runTurn: async () => ({ status: "succeeded" }),
    setModel: async () => {},
    setPermissionMode: async () => {},
    cancel: async () => {},
    close: async () => {},
  };
}

describe("QwenCodeAdapter auth", () => {
  it("supports multi-preset secret-form slots, injects active env, clears inspection cache, and logs out", async () => {
    const root = await makeTempDir("cx-qwen-auth-");
    const slotsDir = path.join(root, "auth-slots");
    const observedEnvs: Array<NodeJS.ProcessEnv | undefined> = [];

    const createTransport = vi.fn((options: QwenCodeSdkTransportOptions) => {
      observedEnvs.push(options.environment);
      return createFakeTransport();
    });

    const adapter = new QwenCodeAdapter(
      {
        authSlotsDir: slotsDir,
        environment: {
          QWEN_HOME: root,
          DASHSCOPE_API_KEY: "sk-ambient-stale",
          OPENAI_BASE_URL: "https://stale.example/v1",
        },
      },
      { createTransport, randomUUID: () => "uuid-1" },
    );

    const initial = await adapter.auth.handle({ harnessId, action: "status" });
    expect(initial.mode).toBe("single-slot");
    expect(initial.methods).toHaveLength(1);
    expect(initial.methods[0]?.id).toBe(QWEN_API_KEY_METHOD_ID);
    expect(initial.methods[0]?.fields?.find((f) => f.id === "preset")?.options).toHaveLength(5);

    // Add Slot 1: Bailian CN Coding Plan
    const afterCn = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QWEN_API_KEY_METHOD_ID,
      options: { preset: "bailian-coding-plan-cn", label: "Work CN" },
      secrets: { apiKey: "sk-bailian-cn-secret-1111" },
    });
    expect(afterCn.authenticated).toBe(true);
    const slotCnId = afterCn.activeAccountId!;
    expect(slotCnId).toBeTruthy();

    // Ensure no plaintext secret in index.json and 0o600 permissions on slot file.
    const indexRaw = await readFile(path.join(slotsDir, "qwen-code", "index.json"), "utf8");
    expect(indexRaw).not.toContain("sk-bailian-cn-secret-1111");
    if (process.platform !== "win32") {
      const secretStat = await stat(
        path.join(slotsDir, "qwen-code", "slots", slotCnId, "payload.json"),
      );
      expect(secretStat.mode & 0o077).toBe(0);
    }

    // Inspect populates #inspectionCache and uses Bailian CN env (clearing stale ambient keys).
    const inspect1 = await adapter.inspect({ cwd: root });
    expect(inspect1.status).toBe("ready");
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(observedEnvs[0]?.BAILIAN_CODING_PLAN_API_KEY).toBe("sk-bailian-cn-secret-1111");
    expect(observedEnvs[0]?.OPENAI_BASE_URL).toBe("https://coding.dashscope.aliyuncs.com/v1");
    expect(observedEnvs[0]?.DASHSCOPE_API_KEY).toBe("");
    expect(observedEnvs[0]?.OPENAI_API_KEY).toBe("");

    // Cached inspect does not spawn a second transport.
    await adapter.inspect({ cwd: root });
    expect(createTransport).toHaveBeenCalledTimes(1);

    // Add Slot 2: Custom OpenAI compatible with custom baseUrl
    const afterCustom = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QWEN_API_KEY_METHOD_ID,
      addAsNewSlot: true,
      options: {
        preset: "openai-compatible",
        baseUrl: "https://custom.llm.example/v1",
        label: "Custom Proxy",
      },
      secrets: { apiKey: "sk-custom-openai-2222" },
    });
    const slotCustomId = afterCustom.activeAccountId!;
    expect(slotCustomId).not.toBe(slotCnId);
    expect(afterCustom.accounts).toHaveLength(2);

    // Auth change cleared #inspectionCache -> inspect runs again with Slot 2 env.
    await adapter.inspect({ cwd: root });
    expect(createTransport).toHaveBeenCalledTimes(2);
    expect(observedEnvs[1]?.OPENAI_API_KEY).toBe("sk-custom-openai-2222");
    expect(observedEnvs[1]?.OPENAI_BASE_URL).toBe("https://custom.llm.example/v1");
    expect(observedEnvs[1]?.BAILIAN_CODING_PLAN_API_KEY).toBe("");

    // Switch back to Slot 1 -> clears cache and switches env back.
    const switched = await adapter.auth.handle({
      harnessId,
      action: "switchAccount",
      accountId: slotCnId,
    });
    expect(switched.activeAccountId).toBe(slotCnId);
    await adapter.inspect({ cwd: root });
    expect(createTransport).toHaveBeenCalledTimes(3);
    expect(observedEnvs[2]?.BAILIAN_CODING_PLAN_API_KEY).toBe("sk-bailian-cn-secret-1111");

    // Logout removes active slot.
    const afterLogout = await adapter.auth.handle({
      harnessId,
      action: "logout",
      accountId: slotCnId,
    });
    expect(afterLogout.accounts.some((account) => account.id === slotCnId)).toBe(false);

    await adapter.close();
  });

  it("rejects invalid URLs without leaking secrets and forwards authSlotsDir from plugin", async () => {
    const root = await makeTempDir("cx-qwen-plugin-");
    const slotsDir = path.join(root, "auth-slots");
    const adapter = createHarnessAdapter({
      environment: { QWEN_HOME: root },
      platform: process.platform,
      managedRemoteHost: false,
      authSlotsDir: slotsDir,
    });

    await expect(
      adapter.auth.handle({
        harnessId,
        action: "loginStart",
        methodId: QWEN_API_KEY_METHOD_ID,
        options: { preset: "openai-compatible", baseUrl: "javascript:alert(1)" },
        secrets: { apiKey: "sk-must-not-leak-9999" },
      }),
    ).rejects.toThrow(/http or https/iu);

    const ok = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QWEN_API_KEY_METHOD_ID,
      options: { preset: "bailian-token-plan", label: "Token Plan" },
      secrets: { apiKey: "sk-token-plan-3333" },
    });
    expect(ok.authenticated).toBe(true);
    expect(ok.accounts[0]?.label).toBe("Token Plan");

    const loggedOut = await adapter.auth.handle({ harnessId, action: "logout" });
    expect(loggedOut.authenticated).toBe(false);
    expect(loggedOut.accounts).toEqual([]);

    await adapter.close();
  });

  it("returns { ok: false, error } from open() when active auth slot payload is missing or corrupted", async () => {
    const root = await makeTempDir("cx-qwen-open-err-");
    const slotsDir = path.join(root, "auth-slots");
    const adapter = new QwenCodeAdapter(
      { authSlotsDir: slotsDir, environment: { QWEN_HOME: root } },
      { createTransport: () => createFakeTransport() },
    );

    try {
      const slot = await adapter.auth.handle({
        harnessId,
        action: "loginStart",
        methodId: QWEN_API_KEY_METHOD_ID,
        options: { preset: "bailian-token-plan", label: "Corrupt Me" },
        secrets: { apiKey: "sk-corrupt-test" },
      });
      await writeFile(
        path.join(slotsDir, "qwen-code", "slots", slot.activeAccountId!, "payload.json"),
        "{bad-json",
        "utf8",
      );

      const res = await adapter.open({ kind: "create", cwd: root });
      expect(res.ok).toBe(false);
    } finally {
      await adapter.close();
    }
  });
});
