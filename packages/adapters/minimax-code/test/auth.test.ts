import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessIdSchema } from "@codexhost/shared-contracts";

import { MiniMaxCodeAdapter } from "../src/adapter.js";
import {
  MINIMAX_API_KEY_METHOD_ID,
  MINIMAX_OAUTH_METHOD_ID,
  createMiniMaxAuth,
  type MiniMaxLoginProcess,
} from "../src/auth.js";
import { createHarnessAdapter } from "../src/plugin.js";

const harnessId = harnessIdSchema.parse("minimax-code");
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeLoginProcess extends EventEmitter implements MiniMaxLoginProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: Array<NodeJS.Signals | number | undefined> = [];
  killed = false;

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.signals.push(signal);
    return true;
  }
}

describe("MiniMaxCodeAdapter auth", () => {
  it("stores region-scoped API keys, injects env without leaking into argv, clears cache, and switches/logs out", async () => {
    const root = await makeTempDir("cx-minimax-auth-");
    const slotsDir = path.join(root, "auth-slots");
    const captureFile = path.join(root, "captured.json");

    // Fake mcode executable that records argv + env on --version and exits 0.
    const fakeCli = path.join(root, process.platform === "win32" ? "mcode.cmd" : "mcode");
    const script =
      process.platform === "win32"
        ? `@echo off\r\n"${process.execPath}" -e "const fs=require('fs');fs.writeFileSync(process.env.CAPTURE_FILE,JSON.stringify({argv:process.argv.slice(1),env:{MCODE_PROVIDER_API_KEY:process.env.MCODE_PROVIDER_API_KEY,MINIMAX_API_KEY:process.env.MINIMAX_API_KEY,MCODE_REGION:process.env.MCODE_REGION}}));console.log('0.7.1');" %*\r\n`
        : `#!${process.execPath}\nconst fs = require("node:fs");\nfs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({ argv: process.argv.slice(2), env: { MCODE_PROVIDER_API_KEY: process.env.MCODE_PROVIDER_API_KEY, MINIMAX_API_KEY: process.env.MINIMAX_API_KEY, MCODE_REGION: process.env.MCODE_REGION } }));\nconsole.log("0.7.1");\n`;
    await writeFile(fakeCli, script, "utf8");
    if (process.platform !== "win32") await chmod(fakeCli, 0o755);

    const adapter = new MiniMaxCodeAdapter({ ...process.env, CAPTURE_FILE: captureFile }, fakeCli, {
      authSlotsDir: slotsDir,
    });

    const slot1 = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: MINIMAX_API_KEY_METHOD_ID,
      options: { region: "cn", label: "CN Key" },
      secrets: { apiKey: "sk-minimax-cn-secret-1111" },
    });
    expect(slot1.authenticated).toBe(true);
    const id1 = slot1.activeAccountId!;

    const indexRaw = await readFile(path.join(slotsDir, "minimax-code", "index.json"), "utf8");
    expect(indexRaw).not.toContain("sk-minimax-cn-secret-1111");

    // Inspect availability runs fakeCli with active slot env and never passes secret in argv.
    const insp1 = await adapter.inspect({ cwd: root, purpose: "availability" });
    expect(insp1.status).toBe("ready");
    const captured1 = JSON.parse(await readFile(captureFile, "utf8")) as {
      argv: string[];
      env: Record<string, string | undefined>;
    };
    expect(captured1.env.MCODE_PROVIDER_API_KEY).toBe("sk-minimax-cn-secret-1111");
    expect(captured1.env.MINIMAX_API_KEY).toBe("sk-minimax-cn-secret-1111");
    expect(captured1.env.MCODE_REGION).toBe("cn");
    expect(captured1.argv.join(" ")).not.toContain("sk-minimax-cn-secret-1111");

    // Add global slot -> clears availability cache so next inspect picks up new env.
    const slot2 = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: MINIMAX_API_KEY_METHOD_ID,
      addAsNewSlot: true,
      options: { region: "global", label: "Global Key" },
      secrets: { apiKey: "sk-minimax-global-2222" },
    });
    const id2 = slot2.activeAccountId!;
    expect(id2).not.toBe(id1);

    await adapter.inspect({ cwd: root, purpose: "availability" });
    const captured2 = JSON.parse(await readFile(captureFile, "utf8")) as {
      env: Record<string, string | undefined>;
    };
    expect(captured2.env.MCODE_PROVIDER_API_KEY).toBe("sk-minimax-global-2222");
    expect(captured2.env.MCODE_REGION).toBe("global");

    // Switch back to CN slot
    await adapter.auth.handle({ harnessId, action: "switchAccount", accountId: id1 });
    await adapter.inspect({ cwd: root, purpose: "availability" });
    const captured3 = JSON.parse(await readFile(captureFile, "utf8")) as {
      env: Record<string, string | undefined>;
    };
    expect(captured3.env.MCODE_PROVIDER_API_KEY).toBe("sk-minimax-cn-secret-1111");
    expect(captured3.env.MCODE_REGION).toBe("cn");

    // Logout removes active slot
    const afterLogout = await adapter.auth.handle({ harnessId, action: "logout" });
    expect(afterLogout.authenticated).toBe(false);
    expect(afterLogout.accounts).toHaveLength(1);
    expect(afterLogout.accounts[0]?.id).toBe(id2);

    await adapter.close();
  });

  it("spawns mcode login --region <r> for browser-oauth, extracts URL, and supports cancel", async () => {
    const root = await makeTempDir("cx-minimax-oauth-");
    const slotsDir = path.join(root, "auth-slots");
    const fakeCli = path.join(root, "mcode");
    await writeFile(fakeCli, "#!/bin/sh\necho 0.7.1\n", "utf8");
    if (process.platform !== "win32") await chmod(fakeCli, 0o755);

    const spawned: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const processes: FakeLoginProcess[] = [];

    const adapter = new MiniMaxCodeAdapter({}, fakeCli, {
      authSlotsDir: slotsDir,
      spawnLogin: vi.fn((_invocation, args, opts) => {
        spawned.push({ args, env: opts.env });
        const proc = new FakeLoginProcess();
        processes.push(proc);
        queueMicrotask(() => {
          proc.stdout.write("Visit https://auth.minimax.io/device?code=xyz to continue\n");
        });
        return proc;
      }),
    });

    const started = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: MINIMAX_OAUTH_METHOD_ID,
      options: { region: "global" },
    });
    expect(spawned[0]?.args).toEqual(["login", "--region", "global"]);
    expect(spawned[0]?.env.NO_BROWSER).toBe("1");
    expect(started.activeLogin?.state).toBe("waiting");
    expect(started.activeLogin?.verificationUri).toBe("https://auth.minimax.io/device?code=xyz");

    processes[0]!.emit("exit", 0, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const finished = await adapter.auth.handle({
      harnessId,
      action: "loginStatus",
      loginId: started.activeLogin!.loginId,
    });
    expect(finished.activeLogin?.state).toBe("succeeded");
    expect(finished.authenticated).toBe(true);
    expect(finished.activeAccountId).toBe("oauth-global");

    // Cancel flow
    const started2 = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: MINIMAX_OAUTH_METHOD_ID,
      options: { region: "cn" },
    });
    await adapter.auth.handle({
      harnessId,
      action: "loginCancel",
      loginId: started2.activeLogin!.loginId,
    });
    expect(processes[1]?.killed).toBe(true);

    // Plugin forwards authSlotsDir
    const pluginAdapter = createHarnessAdapter({
      environment: {},
      platform: process.platform,
      managedRemoteHost: false,
      authSlotsDir: slotsDir,
    });
    const pluginStatus = await pluginAdapter.auth!.handle({ harnessId, action: "status" });
    expect(pluginStatus.authenticated).toBe(true);
    await pluginAdapter.close();
    await adapter.close();
  });

  it("clears native OAuth credentials on logout, marks OAuth slots non-switchable, and escalates timeout to SIGKILL with exit guard", async () => {
    const root = await makeTempDir("cx-minimax-oauth-hardening-");
    const slotsDir = path.join(root, "auth-slots");
    const logoutCalls: string[][] = [];
    let failLogout = false;
    const processes: FakeLoginProcess[] = [];

    const auth = createMiniMaxAuth({
      authSlotsDir: slotsDir,
      environment: {},
      resolveInvocation: () => ({ executable: "/fake/mcode", args: [] }),
      loginTimeoutMs: 25,
      killGraceMs: 25,
      spawnLogin: () => {
        const proc = new FakeLoginProcess();
        processes.push(proc);
        queueMicrotask(() => {
          proc.stdout.write("Open https://auth.minimax.io/login\n");
        });
        return proc;
      },
      runLogout: async (_invocation, args) => {
        logoutCalls.push(args);
        if (failLogout) throw new Error("mcode logout failed");
      },
    });

    // Complete OAuth login, then add an API-key slot so the OAuth slot becomes inactive.
    const started = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: MINIMAX_OAUTH_METHOD_ID,
      options: { region: "cn" },
    });
    processes[0]!.emit("exit", 0, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await auth.handle({
      harnessId,
      action: "loginStatus",
      loginId: started.activeLogin!.loginId,
    });

    const withApiKey = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: MINIMAX_API_KEY_METHOD_ID,
      addAsNewSlot: true,
      options: { region: "global", label: "Global Key" },
      secrets: { apiKey: "sk-minimax-global" },
    });
    const oauthAccount = withApiKey.accounts.find((a) => a.authKind === "oauth");
    expect(oauthAccount?.switchable).toBe(false);

    // Attempting switchAccount to an unbacked OAuth slot must fail honestly.
    await expect(
      auth.handle({
        harnessId,
        action: "switchAccount",
        accountId: oauthAccount!.id,
      }),
    ).rejects.toThrow(/OAuth/i);

    // Failing native logout must NOT silently delete the OAuth stub.
    failLogout = true;
    await expect(
      auth.handle({
        harnessId,
        action: "logout",
        accountId: oauthAccount!.id,
      }),
    ).rejects.toThrow(/logout failed/i);
    const stillPresent = await auth.handle({ harnessId, action: "status" });
    expect(stillPresent.accounts.some((a) => a.id === oauthAccount!.id)).toBe(true);

    // Succeeding native logout runs `mcode logout` and removes the stub.
    failLogout = false;
    const afterOAuthLogout = await auth.handle({
      harnessId,
      action: "logout",
      accountId: oauthAccount!.id,
    });
    expect(logoutCalls).toContainEqual(["logout"]);
    expect(afterOAuthLogout.accounts.some((a) => a.id === oauthAccount!.id)).toBe(false);

    // Timeout sends SIGTERM -> SIGKILL, preserves timeout state on exit(0), and dispose kills unexited child even after loginStatus clears activeLogin.
    const hanging = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: MINIMAX_OAUTH_METHOD_ID,
      options: { region: "global" },
    });
    const hangingProc = processes[1]!;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(hangingProc.signals).toEqual(["SIGTERM", "SIGKILL"]);

    const polled = await auth.handle({
      harnessId,
      action: "loginStatus",
      loginId: hanging.activeLogin!.loginId,
    });
    expect(polled.activeLogin?.state).toBe("failed");
    expect(polled.activeLogin?.error).toContain("timed out");

    // Late exit(0) must NOT resurrect succeeded state or create an OAuth slot.
    hangingProc.emit("exit", 0, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const statusAfterExit = await auth.handle({ harnessId, action: "status" });
    expect(statusAfterExit.accounts.some((a) => a.authKind === "oauth")).toBe(false);

    await auth.dispose?.();
  });
});
