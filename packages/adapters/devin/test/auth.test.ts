import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessIdSchema } from "@codexhost/shared-contracts";

import { DevinAdapter } from "../src/adapter.js";
import { createDevinAuth, DEVIN_API_KEY_METHOD_ID } from "../src/auth.js";
import { devinApiKey, devinCredentialsPath } from "../src/credentials.js";
import { createHarnessAdapter } from "../src/plugin.js";

const harnessId = harnessIdSchema.parse("devin");
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createFakeDevinCli(dir: string, logPath: string): Promise<string> {
  const cli = path.join(dir, process.platform === "win32" ? "devin.cmd" : "devin");
  const scriptPath = path.join(dir, "fake-devin.mjs");
  const script = `
import fs from "node:fs";
import readline from "node:readline";

const logPath = ${JSON.stringify(logPath)};
const rl = readline.createInterface({ input: process.stdin });

function append(entry) {
  fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n");
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    append({ method: "initialize", envKey: process.env.DEVIN_API_KEY ?? null });
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        authMethods: [{ id: "devin-browser", name: "Browser" }],
      },
    });
    return;
  }
  if (req.method === "authenticate") {
    append({ method: "authenticate", params: req.params });
    send({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }
  if (req.method === "session/list") {
    append({ method: "session/list" });
    if (!process.env.DEVIN_API_KEY) {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    send({ jsonrpc: "2.0", id: req.id, result: { sessions: [] } });
    return;
  }
});
`;
  await writeFile(scriptPath, script, "utf8");
  if (process.platform === "win32") {
    await writeFile(cli, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
  } else {
    await writeFile(cli, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
    await chmod(cli, 0o755);
  }
  return cli;
}

describe("DevinAdapter auth & credentials", () => {
  it("reads Windows %APPDATA%\\devin\\credentials.toml in credentials.ts", async () => {
    const root = await makeTempDir("cx-devin-win-creds-");
    const appData = path.join(root, "AppDataRoaming");
    const credDir = path.join(appData, "devin");
    await mkdir(credDir, { recursive: true });
    await writeFile(
      path.join(credDir, "credentials.toml"),
      'windsurf_api_key = "cog_win_999"\n',
      "utf8",
    );

    expect(devinCredentialsPath({ APPDATA: appData }, "win32")).toBe(
      path.join(appData, "devin", "credentials.toml"),
    );
    expect(await devinApiKey({ APPDATA: appData }, "win32")).toBe("cog_win_999");
  });

  it("injects active slot DEVIN_API_KEY, switches slots, clears cache, and never calls devin-browser without a key", async () => {
    const root = await makeTempDir("cx-devin-auth-");
    const slotsDir = path.join(root, "auth-slots");
    const isolatedHome = path.join(root, "home");
    const logPath = path.join(root, "acp.ndjson");
    await mkdir(isolatedHome, { recursive: true });
    const fakeCli = await createFakeDevinCli(root, logPath);

    const adapter = new DevinAdapter({
      command: fakeCli,
      authSlotsDir: slotsDir,
      environment: {
        PATH: process.env.PATH,
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        XDG_DATA_HOME: path.join(isolatedHome, ".local", "share"),
        APPDATA: path.join(isolatedHome, "AppData", "Roaming"),
      },
    });

    // Without any key, availability inspect must NOT invoke ACP authenticate(devin-browser) or session/list.
    const unauth = await adapter.inspect({ cwd: root, purpose: "availability" });
    expect(unauth).toMatchObject({
      status: "unavailable",
      error: { code: "authenticationRequired" },
    });
    const entries0 = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; params?: Record<string, unknown> });
    expect(entries0.some((e) => e.method === "authenticate")).toBe(false);
    expect(entries0.some((e) => e.method === "session/list")).toBe(false);

    // Add Slot 1
    const s1 = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: DEVIN_API_KEY_METHOD_ID,
      options: { label: "Devin Work" },
      secrets: { apiKey: "cog_slot_one_secret_1111" },
    });
    expect(s1.authenticated).toBe(true);
    const id1 = s1.activeAccountId!;

    const indexRaw = await readFile(path.join(slotsDir, "devin", "index.json"), "utf8");
    expect(indexRaw).not.toContain("cog_slot_one_secret_1111");

    // Inspect picks up Slot 1 key (cache was cleared after loginStart)
    const ready1 = await adapter.inspect({ cwd: root, purpose: "availability" });
    expect(ready1.status).toBe("ready");

    // Add Slot 2
    const s2 = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: DEVIN_API_KEY_METHOD_ID,
      addAsNewSlot: true,
      options: { label: "Devin Personal" },
      secrets: { apiKey: "cog_slot_two_secret_2222" },
    });
    const id2 = s2.activeAccountId!;
    expect(id2).not.toBe(id1);

    const ready2 = await adapter.inspect({ cwd: root, purpose: "availability" });
    expect(ready2.status).toBe("ready");

    // Switch back to Slot 1
    await adapter.auth.handle({ harnessId, action: "switchAccount", accountId: id1 });
    await adapter.inspect({ cwd: root, purpose: "availability" });

    const allEntries = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map(
        (line) => JSON.parse(line) as { method: string; params?: { _meta?: { api_key?: string } } },
      );
    const authCalls = allEntries
      .filter((e) => e.method === "authenticate")
      .map((e) => e.params?._meta?.api_key);
    expect(authCalls).toEqual([
      "cog_slot_one_secret_1111",
      "cog_slot_two_secret_2222",
      "cog_slot_one_secret_1111",
    ]);

    // Logout removes active slot and plugin forwards authSlotsDir
    const afterLogout = await adapter.auth.handle({ harnessId, action: "logout" });
    expect(afterLogout.authenticated).toBe(false);
    expect(afterLogout.accounts).toHaveLength(1);
    expect(afterLogout.accounts[0]?.id).toBe(id2);

    const pluginAdapter = createHarnessAdapter({
      environment: {
        HOME: isolatedHome,
        XDG_DATA_HOME: path.join(isolatedHome, ".local", "share"),
      },
      platform: process.platform,
      managedRemoteHost: false,
      authSlotsDir: slotsDir,
    });
    const pluginStatus = await pluginAdapter.auth!.handle({ harnessId, action: "status" });
    expect(pluginStatus.accounts).toHaveLength(1);

    await pluginAdapter.close();
    await adapter.close();
  });

  it("propagates active auth slot env to DevinAccountQuota and catches slot resolution errors in inspect/open", async () => {
    const root = await makeTempDir("cx-devin-quota-and-errors-");
    const slotsDir = path.join(root, "auth-slots");
    const isolatedHome = path.join(root, "home");
    const xdgData = path.join(isolatedHome, ".local", "share");
    await mkdir(path.join(xdgData, "devin"), { recursive: true });
    await writeFile(
      path.join(xdgData, "devin", "credentials.toml"),
      'windsurf_api_key = "cog_native_account_a"\napi_server_url = "https://devin.example.com"\n',
      "utf8",
    );

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          userStatus: {
            email: "native-a@example.com",
            planStatus: {
              planInfo: {
                planName: "Pro",
                billingStrategy: "BILLING_STRATEGY_QUOTA",
              },
              dailyQuotaRemainingPercent: 75,
            },
          },
        }),
        { status: 200 },
      ),
    );

    const adapter = new DevinAdapter({
      authSlotsDir: slotsDir,
      environment: {
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        XDG_DATA_HOME: xdgData,
        APPDATA: path.join(isolatedHome, "AppData", "Roaming"),
      },
    });

    try {
      // With no active API-key slot, quota reads native credentials.toml (Account A).
      const before = await adapter.inspectAccount();
      expect(before?.email).toBe("native-a@example.com");
      expect(adapter.credits()?.usedPercent).toBe(25);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Activating an API-key slot (Account B) invalidates cached credits and suppresses Account A quota.
      const slotStatus = await adapter.auth.handle({
        harnessId,
        action: "loginStart",
        methodId: DEVIN_API_KEY_METHOD_ID,
        options: { label: "Account B" },
        secrets: { apiKey: "cog_slot_b_override" },
      });
      expect(adapter.credits()).toBeNull();
      expect(await adapter.inspectAccount()).toBeNull();
      expect(await adapter.refreshCredits()).toBeNull();
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Corrupt the active slot payload so #resolveTransportOptions() throws.
      const slotPayloadPath = path.join(
        slotsDir,
        "devin",
        "slots",
        slotStatus.activeAccountId!,
        "payload.json",
      );
      await writeFile(slotPayloadPath, "{not-valid-json", "utf8");

      const inspectRes = await adapter.inspect({ cwd: root });
      expect(inspectRes.status).toBe("unavailable");
      const openRes = await adapter.open({ kind: "create", cwd: root });
      expect(openRes.ok).toBe(false);
    } finally {
      fetchSpy.mockRestore();
      await adapter.close();
    }
  });

  it("ignores inherited WINDSURF_API_KEY in full env copies and honors explicit WINDSURF_API_KEY overrides", async () => {
    const root = await makeTempDir("cx-devin-windsurf-env-");
    const slotsDir = path.join(root, "auth-slots");
    const auth = createDevinAuth({ authSlotsDir: slotsDir });
    await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: DEVIN_API_KEY_METHOD_ID,
      options: { label: "Active Slot" },
      secrets: { apiKey: "S" },
    });

    const baseWithWindsurf = { WINDSURF_API_KEY: "W" };
    const fromHostCopy = await auth.resolveEnvironment(baseWithWindsurf, {
      ...baseWithWindsurf,
      CODEXHOST_DELEGATION_THREAD_ID: "t1",
    });
    expect(fromHostCopy.DEVIN_API_KEY).toBe("S");
    expect(fromHostCopy.WINDSURF_API_KEY).toBeUndefined();
    expect(fromHostCopy.CODEXHOST_DEVIN_API_KEY).toBeUndefined();
    expect(fromHostCopy.CODEXHOST_DELEGATION_THREAD_ID).toBe("t1");
    expect(await devinApiKey(fromHostCopy)).toBe("S");

    const baseWithDevinAlias = {
      CODEXHOST_DEVIN_API_KEY: "C",
      DEVIN_API_KEY: "A",
    };
    const explicitWindsurf = await auth.resolveEnvironment(baseWithDevinAlias, {
      WINDSURF_API_KEY: "B",
    });
    expect(explicitWindsurf.WINDSURF_API_KEY).toBe("B");
    expect(explicitWindsurf.DEVIN_API_KEY).toBeUndefined();
    expect(explicitWindsurf.CODEXHOST_DEVIN_API_KEY).toBeUndefined();
    expect(await devinApiKey(explicitWindsurf)).toBe("B");
  });
});
