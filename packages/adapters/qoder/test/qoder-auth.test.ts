import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessIdSchema } from "@codexhost/shared-contracts";

import {
  QODER_CN_PAT_METHOD_ID,
  QODER_OAUTH_METHOD_ID,
  QODER_PAT_METHOD_ID,
  QoderAdapter,
  resolveQoderCommandInvocation,
  type QoderLoginProcess,
  type QoderOptions,
  type QoderQuery,
} from "../src/index.js";
import { createQoderAuth } from "../src/qoder-auth.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeLoginProcess extends EventEmitter implements QoderLoginProcess {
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

function fakeQuery(): QoderQuery {
  return {
    getAvailableModels: async () => [{ value: "auto", displayName: "Auto" }],
    close: async () => {},
  } as unknown as QoderQuery;
}

describe("QoderAdapter auth (global & cn)", () => {
  it("adds/switches PAT slots, injects QODER_PERSONAL_ACCESS_TOKEN, updates qoderAuthForEnvironment, and clears cache", async () => {
    const root = await makeTempDir("cx-qoder-auth-");
    const slotsDir = path.join(root, "auth-slots");
    const harnessId = harnessIdSchema.parse("qoder");
    const capturedOptions: QoderOptions[] = [];

    const adapter = new QoderAdapter({
      variant: "global",
      authSlotsDir: slotsDir,
      environment: {},
      resolveExecutable: () => "/fake/qodercli",
      queryFactory: ({ options }) => {
        capturedOptions.push(options ?? {});
        return fakeQuery();
      },
    });

    const slot1 = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_PAT_METHOD_ID,
      options: { label: "PAT One" },
      secrets: { token: "qoder-pat-secret-one" },
    });
    expect(slot1.authenticated).toBe(true);
    const id1 = slot1.activeAccountId!;

    const indexRaw = await readFile(path.join(slotsDir, "qoder", "index.json"), "utf8");
    expect(indexRaw).not.toContain("qoder-pat-secret-one");

    await adapter.inspect({ cwd: root });
    expect(capturedOptions).toHaveLength(1);
    expect(capturedOptions[0]?.env?.QODER_PERSONAL_ACCESS_TOKEN).toBe("qoder-pat-secret-one");
    expect(capturedOptions[0]?.auth?.type).toBe("accessToken");

    // Add second slot
    const slot2 = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_PAT_METHOD_ID,
      addAsNewSlot: true,
      options: { label: "PAT Two" },
      secrets: { token: "qoder-pat-secret-two" },
    });
    const id2 = slot2.activeAccountId!;
    expect(id2).not.toBe(id1);
    expect(slot2.accounts).toHaveLength(2);

    // Cache cleared -> inspect uses second PAT
    await adapter.inspect({ cwd: root });
    expect(capturedOptions).toHaveLength(2);
    expect(capturedOptions[1]?.env?.QODER_PERSONAL_ACCESS_TOKEN).toBe("qoder-pat-secret-two");

    // Switch back to Slot 1 -> cache cleared, env restored
    await adapter.auth.handle({ harnessId, action: "switchAccount", accountId: id1 });
    await adapter.inspect({ cwd: root });
    expect(capturedOptions).toHaveLength(3);
    expect(capturedOptions[2]?.env?.QODER_PERSONAL_ACCESS_TOKEN).toBe("qoder-pat-secret-one");

    // Logout removes active slot
    const afterLogout = await adapter.auth.handle({ harnessId, action: "logout" });
    expect(afterLogout.authenticated).toBe(false);
    expect(afterLogout.accounts).toHaveLength(1);
    expect(afterLogout.accounts[0]?.id).toBe(id2);

    await adapter.close();
  });

  it("runs non-blocking browser-oauth with NO_BROWSER=1, extracts URL, handles completion and cancellation, and isolates qoder-cn", async () => {
    const root = await makeTempDir("cx-qoder-cn-oauth-");
    const slotsDir = path.join(root, "auth-slots");
    const harnessId = harnessIdSchema.parse("qoder-cn");
    const spawned: Array<{ executable: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const processes: FakeLoginProcess[] = [];
    const capturedOptions: QoderOptions[] = [];

    const adapter = new QoderAdapter({
      variant: "cn",
      authSlotsDir: slotsDir,
      environment: { QODERCN_PERSONAL_ACCESS_TOKEN: "ambient-pat-cn" },
      resolveExecutable: () => "/fake/qoderclicn",
      queryFactory: ({ options }) => {
        capturedOptions.push(options ?? {});
        return fakeQuery();
      },
      spawnLogin: vi.fn((executable, args, opts) => {
        spawned.push({ executable, args, env: opts.env });
        const proc = new FakeLoginProcess();
        processes.push(proc);
        queueMicrotask(() => {
          proc.stdout.write(
            "\u001b[32mOpen https://auth.qoder.com.cn/oauth?code=abc to sign in\u001b[0m\n",
          );
        });
        return proc;
      }),
    });

    // Add CN PAT first
    const patStatus = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_CN_PAT_METHOD_ID,
      options: { label: "CN PAT" },
      secrets: { token: "cn-pat-9999" },
    });
    expect(patStatus.authenticated).toBe(true);

    // Start OAuth login (non-blocking)
    const started = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_OAUTH_METHOD_ID,
    });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.executable).toBe("/fake/qoderclicn");
    expect(spawned[0]?.args).toEqual(["login"]);
    expect(spawned[0]?.env.NO_BROWSER).toBe("1");
    expect(spawned[0]?.env.QODERCN_PERSONAL_ACCESS_TOKEN).toBeUndefined();
    expect(started.activeLogin?.state).toBe("waiting");
    expect(started.activeLogin?.verificationUri).toBe("https://auth.qoder.com.cn/oauth?code=abc");

    // Simulate login success
    processes[0]!.emit("exit", 0, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const completed = await adapter.auth.handle({
      harnessId,
      action: "loginStatus",
      loginId: started.activeLogin!.loginId,
    });
    expect(completed.activeLogin?.state).toBe("succeeded");
    expect(completed.activeAccountId).toBe("native-oauth");

    // Active OAuth slot suppresses PAT env so SDK uses qodercliAuth().
    await adapter.inspect({ cwd: root });
    expect(capturedOptions[0]?.env?.QODERCN_PERSONAL_ACCESS_TOKEN).toBeUndefined();
    expect(capturedOptions[0]?.auth?.type).toBe("qodercli");

    // Start another OAuth login and verify loginCancel kills child process.
    const second = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_OAUTH_METHOD_ID,
    });
    await adapter.auth.handle({
      harnessId,
      action: "loginCancel",
      loginId: second.activeLogin!.loginId,
    });
    expect(processes[1]?.killed).toBe(true);

    await adapter.close();
  });

  it("wraps .js entrypoints, clears native OAuth on logout, clamps long labels, and escalates timeout to SIGKILL with exit guard", async () => {
    expect(resolveQoderCommandInvocation("C:\\npm\\qodercli.js", ["login"])).toEqual({
      command: process.execPath,
      args: ["C:\\npm\\qodercli.js", "login"],
    });
    expect(resolveQoderCommandInvocation("/usr/local/bin/qodercli", ["login"])).toEqual({
      command: "/usr/local/bin/qodercli",
      args: ["login"],
    });

    const root = await makeTempDir("cx-qoder-hardening-");
    const slotsDir = path.join(root, "auth-slots");
    const harnessId = harnessIdSchema.parse("qoder");
    const logoutCalls: Array<{ executable: string; args: string[] }> = [];
    const processes: FakeLoginProcess[] = [];

    const auth = createQoderAuth({
      variant: "global",
      authSlotsDir: slotsDir,
      environment: {},
      resolveExecutable: () => "/fake/qodercli",
      loginTimeoutMs: 25,
      killGraceMs: 25,
      spawnLogin: () => {
        const proc = new FakeLoginProcess();
        processes.push(proc);
        queueMicrotask(() => {
          proc.stdout.write("Open https://auth.qoder.com/oauth\n");
        });
        return proc;
      },
      runLogout: async (executable, args) => {
        logoutCalls.push({ executable, args });
      },
    });

    // Long label (>320 chars) must be clamped so status never throws ZodError.
    const longLabel = "Q".repeat(600);
    const patStatus = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_PAT_METHOD_ID,
      options: { label: longLabel },
      secrets: { token: "qoder-pat-long-label" },
    });
    expect(patStatus.accounts[0]?.label.length).toBe(320);

    // Complete OAuth login, then logout -> must invoke native `qodercli logout`.
    const oauthStart = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_OAUTH_METHOD_ID,
    });
    processes[0]!.emit("exit", 0, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const oauthDone = await auth.handle({
      harnessId,
      action: "loginStatus",
      loginId: oauthStart.activeLogin!.loginId,
    });
    expect(oauthDone.activeAccountId).toBe("native-oauth");

    const afterLogout = await auth.handle({ harnessId, action: "logout" });
    expect(logoutCalls).toEqual([{ executable: "/fake/qodercli", args: ["logout"] }]);
    expect(afterLogout.accounts.some((a) => a.id === "native-oauth")).toBe(false);

    // Timeout sends SIGTERM -> SIGKILL and ignores late exit(0).
    const hanging = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QODER_OAUTH_METHOD_ID,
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

    hangingProc.emit("exit", 0, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const afterLateExit = await auth.handle({ harnessId, action: "status" });
    expect(afterLateExit.accounts.some((a) => a.id === "native-oauth")).toBe(false);

    await auth.dispose?.();
  });
});
