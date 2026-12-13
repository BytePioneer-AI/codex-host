import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessAuthStatusSchema } from "@codexhost/shared-contracts";

import { CopilotAdapter } from "../src/adapter.js";
import {
  parseCopilotDeviceOutput,
  parseGhAuthStatusOutput,
  resolveCopilotProcessInvocation,
  type CopilotAuthProcess,
} from "../src/auth.js";
import { createHarnessAdapter } from "../src/plugin.js";

class FakeProcess extends EventEmitter implements CopilotAuthProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly killedSignals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    return true;
  }
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ch-copilot-auth-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("Copilot auth parsers", () => {
  it("extracts verification URI and 8-char device code with ANSI stripped", () => {
    const parsed = parseCopilotDeviceOutput(
      "\u001b[1mFirst copy your one-time code:\u001b[0m \u001b[32mABCD-1234\u001b[0m\nOpen https://github.com/login/device to continue.",
    );
    expect(parsed).toEqual({
      verificationUri: "https://github.com/login/device",
      userCode: "ABCD-1234",
    });
  });

  it("parses multi-account gh auth status output across hosts", () => {
    const output = `
github.com
  ✓ Logged in to github.com account octocat (keyring)
  - Active account: true
  - Token: gho_****

  ✓ Logged in to github.com account work-octo (keyring)
  - Active account: false

ghe.example.com
  ✓ Logged in to ghe.example.com account enterprise-dev (keyring)
  - Active account: true
`;
    expect(parseGhAuthStatusOutput(output)).toEqual([
      { host: "github.com", username: "octocat", active: true },
      { host: "github.com", username: "work-octo", active: false },
      { host: "ghe.example.com", username: "enterprise-dev", active: true },
    ]);
  });
});

describe("CopilotAdapter auth capability", () => {
  it("runs non-blocking device-code login, streams URI + code, and refreshes on exit", async () => {
    const slotsDir = await makeTempDir();
    const spawned: Array<{ command: string; args: string[] }> = [];
    let proc: FakeProcess | undefined;
    let ghLoggedIn = false;

    const adapter = new CopilotAdapter(
      { PATH: "" },
      {
        authSlotsDir: slotsDir,
        authDependencies: {
          initialWaitMs: 200,
          resolveCopilotCommand: () => "/usr/local/bin/copilot",
          runCommand: async (command, args) => {
            if (command === "gh" && args[0] === "auth" && args[1] === "status") {
              return {
                exitCode: ghLoggedIn ? 0 : 1,
                stdout: ghLoggedIn
                  ? "github.com\n  ✓ Logged in to github.com account octocat (keyring)\n  - Active account: true\n"
                  : "",
                stderr: "",
              };
            }
            return { exitCode: 0, stdout: "", stderr: "" };
          },
          spawnLogin: (command, args) => {
            spawned.push({ command, args });
            proc = new FakeProcess();
            setImmediate(() => {
              proc?.stdout.write(
                "Please visit https://ghe.corp.test/login/device and enter code WXYZ-5678\n",
              );
            });
            return proc;
          },
        },
      },
    );

    try {
      const started = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "copilot",
          action: "loginStart",
          methodId: "copilot-device",
          options: { host: "ghe.corp.test" },
        }),
      );
      expect(spawned).toEqual([
        {
          command: "/usr/local/bin/copilot",
          args: ["login", "--device-code", "--host", "ghe.corp.test"],
        },
      ]);
      expect(started.mode).toBe("single-slot");
      expect(started.activeLogin).toMatchObject({
        methodId: "copilot-device",
        primitive: "device-code",
        state: "waiting",
        verificationUri: "https://ghe.corp.test/login/device",
        userCode: "WXYZ-5678",
      });

      ghLoggedIn = true;
      proc!.emit("exit", 0, null);
      await new Promise((resolve) => setTimeout(resolve, 20));

      const completed = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "copilot",
          action: "loginStatus",
          loginId: started.activeLogin!.loginId,
        }),
      );
      expect(completed.authenticated).toBe(true);
      expect(completed.activeLogin?.state).toBe("succeeded");
      expect(completed.activeAccountId).toBe("gh:github.com:octocat");
    } finally {
      await adapter.close();
    }
  });

  it("rejects classic ghp_ PATs, stores Fine-grained PATs in AuthSlotStore, and switches with gh CLI", async () => {
    const slotsDir = await makeTempDir();
    const ghCalls: string[][] = [];
    let activeGhUser = "octocat";

    const adapter = new CopilotAdapter(
      { PATH: "" },
      {
        authSlotsDir: slotsDir,
        authDependencies: {
          resolveCopilotCommand: () => "/usr/local/bin/copilot",
          runCommand: async (command, args) => {
            if (command === "gh") {
              ghCalls.push(args);
              if (args[1] === "switch") {
                const idx = args.indexOf("--user");
                if (idx >= 0 && args[idx + 1]) activeGhUser = args[idx + 1]!;
                return { exitCode: 0, stdout: "", stderr: "" };
              }
              return {
                exitCode: 0,
                stdout: `github.com
  ✓ Logged in to github.com account octocat (keyring)
  - Active account: ${activeGhUser === "octocat"}
  ✓ Logged in to github.com account work-octo (keyring)
  - Active account: ${activeGhUser === "work-octo"}
`,
                stderr: "",
              };
            }
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      },
    );

    try {
      await expect(
        adapter.auth.handle({
          harnessId: "copilot",
          action: "loginStart",
          methodId: "copilot-pat",
          secrets: { token: "ghp_classicTokenShouldBeRejected123" },
        }),
      ).rejects.toThrow(/Fine-grained PAT/i);

      const secretPat = "github_pat_11FAKE_TEST_TOKEN_SECRET_999";
      const withPat = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "copilot",
          action: "loginStart",
          methodId: "copilot-pat",
          options: { label: "CI Copilot" },
          secrets: { token: secretPat },
        }),
      );
      expect(withPat.authenticated).toBe(true);
      expect(JSON.stringify(withPat)).not.toContain(secretPat);
      expect(adapter.auth.effectiveEnvironment().COPILOT_GITHUB_TOKEN).toBe(secretPat);
      const patSlotId = withPat.activeAccountId!;
      expect(patSlotId).toMatch(/^pat-/);

      const switchedToGh = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "copilot",
          action: "switchAccount",
          accountId: "gh:github.com:work-octo",
        }),
      );
      expect(ghCalls).toContainEqual(["auth", "switch", "--user", "work-octo"]);
      expect(switchedToGh.activeAccountId).toBe("gh:github.com:work-octo");
      expect(adapter.auth.effectiveEnvironment().COPILOT_GITHUB_TOKEN).toBeUndefined();

      const switchedBackToPat = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "copilot",
          action: "switchAccount",
          accountId: patSlotId,
        }),
      );
      expect(switchedBackToPat.activeAccountId).toBe(patSlotId);
      expect(adapter.auth.effectiveEnvironment().COPILOT_GITHUB_TOKEN).toBe(secretPat);

      const loggedOut = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "copilot",
          action: "logout",
          accountId: patSlotId,
        }),
      );
      expect(loggedOut.accounts.some((a) => a.id === patSlotId)).toBe(false);
      expect(adapter.auth.effectiveEnvironment().COPILOT_GITHUB_TOKEN).toBeUndefined();
    } finally {
      await adapter.close();
    }
  });

  it("terminates active device login child process on cancel and forwards authSlotsDir from plugin", async () => {
    const slotsDir = await makeTempDir();
    let proc: FakeProcess | undefined;

    const adapter = new CopilotAdapter(
      { PATH: "" },
      {
        authSlotsDir: slotsDir,
        authDependencies: {
          initialWaitMs: 50,
          resolveCopilotCommand: () => "/usr/local/bin/copilot",
          runCommand: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
          spawnLogin: () => {
            proc = new FakeProcess();
            return proc;
          },
        },
      },
    );
    const pluginAdapter = createHarnessAdapter({
      environment: {},
      platform: "darwin",
      managedRemoteHost: false,
      authSlotsDir: slotsDir,
    });

    try {
      const started = await adapter.auth.handle({
        harnessId: "copilot",
        action: "loginStart",
        methodId: "copilot-device",
      });
      const cancelled = await adapter.auth.handle({
        harnessId: "copilot",
        action: "loginCancel",
        loginId: started.activeLogin!.loginId,
      });
      expect(cancelled.activeLogin).toBeUndefined();
      expect(proc?.killedSignals).toContain("SIGTERM");
      expect(pluginAdapter.auth).toBeDefined();
      const status = await pluginAdapter.auth.handle({ harnessId: "copilot", action: "status" });
      expect(status.mode).toBe("single-slot");
    } finally {
      vi.restoreAllMocks();
      await adapter.close();
      await pluginAdapter.close();
    }
  });

  it("prevents stale device-login exit callback from clearing a newly activated PAT slot and shares #envLoadPromise (P1-6)", async () => {
    const slotsDir = await makeTempDir();
    let proc: FakeProcess | undefined;

    const adapter = new CopilotAdapter(
      { PATH: "" },
      {
        authSlotsDir: slotsDir,
        authDependencies: {
          initialWaitMs: 20,
          resolveCopilotCommand: () => "/usr/local/bin/copilot",
          runCommand: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
          spawnLogin: () => {
            proc = new FakeProcess();
            return proc;
          },
        },
      },
    );

    const patSecret = "github_pat_11STAY_ACTIVE_TOKEN_777";
    try {
      const started = await adapter.auth.handle({
        harnessId: "copilot",
        action: "loginStart",
        methodId: "copilot-device",
      });
      expect(started.activeLogin).toBeDefined();

      // Emit exit 0 and immediately replace with a PAT slot in the same tick before async exit finalizer completes.
      proc!.emit("exit", 0, null);
      const patStatus = await adapter.auth.handle({
        harnessId: "copilot",
        action: "loginStart",
        methodId: "copilot-pat",
        secrets: { token: patSecret },
      });
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(adapter.auth.effectiveEnvironment().COPILOT_GITHUB_TOKEN).toBe(patSecret);
      const latest = await adapter.auth.handle({ harnessId: "copilot", action: "status" });
      expect(latest.activeAccountId).toBe(patStatus.activeAccountId);
    } finally {
      await adapter.close();
    }

    // Concurrent cold-start ensureEnvironmentLoaded() calls must both see persisted COPILOT_GITHUB_TOKEN.
    const coldAdapter = new CopilotAdapter({ PATH: "" }, { authSlotsDir: slotsDir });
    try {
      const [env1, env2] = await Promise.all([
        coldAdapter.auth.ensureEnvironmentLoaded(),
        coldAdapter.auth.ensureEnvironmentLoaded(),
      ]);
      expect(env1.COPILOT_GITHUB_TOKEN).toBe(patSecret);
      expect(env2.COPILOT_GITHUB_TOKEN).toBe(patSecret);
    } finally {
      await coldAdapter.close();
    }
  });

  it("wraps Windows .js entrypoints with process.execPath, detects Copilot CLI config.json, guards non-PAT logout, suppresses ambient tokens on gh switch, and escalates timeout to SIGKILL", async () => {
    expect(
      resolveCopilotProcessInvocation(
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@github\\copilot\\cli.js",
        ["login", "--device-code"],
        "win32",
      ),
    ).toEqual({
      command: process.execPath,
      args: [
        "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@github\\copilot\\cli.js",
        "login",
        "--device-code",
      ],
    });
    expect(resolveCopilotProcessInvocation("/usr/local/bin/copilot", ["logout"], "darwin")).toEqual(
      {
        command: "/usr/local/bin/copilot",
        args: ["logout"],
      },
    );

    const root = await makeTempDir();
    const slotsDir = path.join(root, "slots");
    const copilotHome = path.join(root, "copilot-home");
    await mkdir(copilotHome, { recursive: true });
    await writeFile(
      path.join(copilotHome, "config.json"),
      JSON.stringify({
        logged_in_users: [{ host: "github.com", login: "cli-octo" }],
        last_logged_in_user: { host: "github.com", login: "cli-octo" },
      }),
      "utf8",
    );

    const commandsRun: Array<{ command: string; args: string[] }> = [];
    let proc: FakeProcess | undefined;

    const adapter = new CopilotAdapter(
      {
        PATH: "",
        COPILOT_HOME: copilotHome,
        COPILOT_GITHUB_TOKEN: "github_pat_ambient_env",
        GITHUB_TOKEN: "gho_ambient_github",
        GH_TOKEN: "gho_ambient_gh",
      },
      {
        authSlotsDir: slotsDir,
        authDependencies: {
          initialWaitMs: 10,
          loginTimeoutMs: 25,
          killGraceMs: 25,
          resolveCopilotCommand: () => "/usr/local/bin/copilot",
          runCommand: async (command, args) => {
            commandsRun.push({ command, args });
            if (command === "gh" && args[0] === "auth" && args[1] === "status") {
              return { exitCode: 1, stdout: "", stderr: "" };
            }
            return { exitCode: 0, stdout: "", stderr: "" };
          },
          spawnLogin: () => {
            proc = new FakeProcess();
            return proc;
          },
        },
      },
    );

    try {
      // Detects Copilot CLI OAuth session from config.json even when gh CLI has no accounts.
      const cliStatus = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({ harnessId: "copilot", action: "status" }),
      );
      expect(cliStatus.authenticated).toBe(true);
      expect(cliStatus.activeAccountId).toBe("copilot:cli:github.com:cli-octo");

      // Activate a PAT slot, then attempt logout on non-PAT/unknown IDs -> must NOT wipe PAT or run `copilot logout`.
      const patSecret = "github_pat_11PROTECTED_PAT_1234";
      const withPat = await adapter.auth.handle({
        harnessId: "copilot",
        action: "loginStart",
        methodId: "copilot-pat",
        secrets: { token: patSecret },
      });
      const patSlotId = withPat.activeAccountId!;
      commandsRun.length = 0;

      await expect(
        adapter.auth.handle({
          harnessId: "copilot",
          action: "logout",
          accountId: "gh:github.com:octocat",
        }),
      ).rejects.toThrow(/gh auth logout/i);
      await expect(
        adapter.auth.handle({
          harnessId: "copilot",
          action: "logout",
          accountId: "copilot:env-token",
        }),
      ).rejects.toThrow(/environment variable/i);
      await expect(
        adapter.auth.handle({
          harnessId: "copilot",
          action: "logout",
          accountId: "pat-nonexistent",
        }),
      ).rejects.toThrow(/does not exist/i);

      expect(commandsRun.some((c) => c.args[0] === "logout")).toBe(false);
      expect(adapter.auth.effectiveEnvironment().COPILOT_GITHUB_TOKEN).toBe(patSecret);
      const stillPat = await adapter.auth.handle({ harnessId: "copilot", action: "status" });
      expect(stillPat.activeAccountId).toBe(patSlotId);

      // Switching to gh:* must explicitly unset ambient COPILOT_GITHUB_TOKEN / GITHUB_TOKEN / GH_TOKEN.
      await adapter.auth.handle({
        harnessId: "copilot",
        action: "switchAccount",
        accountId: "gh:github.com:octocat",
      });
      const envAfterGh = adapter.auth.effectiveEnvironment();
      expect(envAfterGh.COPILOT_GITHUB_TOKEN).toBeUndefined();
      expect(envAfterGh.GITHUB_TOKEN).toBeUndefined();
      expect(envAfterGh.GH_TOKEN).toBeUndefined();

      // Login timeout sends SIGTERM, escalates to SIGKILL, and ignores late exit(0).
      const started = await adapter.auth.handle({
        harnessId: "copilot",
        action: "loginStart",
        methodId: "copilot-device",
      });
      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(proc?.killedSignals).toEqual(["SIGTERM", "SIGKILL"]);
      proc?.emit("exit", 0, null);
      const timedOut = await adapter.auth.handle({
        harnessId: "copilot",
        action: "loginStatus",
        loginId: started.activeLogin!.loginId,
      });
      expect(timedOut.activeLogin?.state).toBe("failed");
      expect(timedOut.activeLogin?.error).toContain("timed out");
    } finally {
      await adapter.close();
    }
  });
});
