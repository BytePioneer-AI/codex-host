import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessAuthStatusSchema, harnessIdSchema } from "@codexhost/shared-contracts";

import { DoubaoAdapter, doubaoAllowedQrRoots, parseDoubaoQrLine } from "../src/index.js";
import { alive } from "./helpers.js";

const DOUBAO_ID = harnessIdSchema.parse("doubao");
const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const tempDirs: string[] = [];
const adapters: DoubaoAdapter[] = [];

afterEach(async () => {
  await Promise.allSettled(adapters.splice(0).map((adapter) => adapter.close()));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createMockDoubaoCli(dir: string): Promise<{
  command: string;
  stateFile: string;
  logFile: string;
  pidFile: string;
}> {
  const stateFile = path.join(dir, "auth-state.json");
  const logFile = path.join(dir, "invocations.jsonl");
  const pidFile = path.join(dir, "login.pid");
  const scriptPath = path.join(dir, "mock-doubao.mjs");

  await writeFile(stateFile, JSON.stringify({ authenticated: false, user: null }), "utf8");

  await writeFile(
    scriptPath,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const stateFile = ${JSON.stringify(stateFile)};
const logFile = ${JSON.stringify(logFile)};
const pidFile = ${JSON.stringify(pidFile)};
const validPng = Buffer.from(${JSON.stringify([...VALID_PNG_BYTES])});

appendFileSync(logFile, JSON.stringify({
  args,
  noUpdateCheck: process.env.DOUBAO_CLI_NO_UPDATE_CHECK,
}) + "\\n");

const readState = () => JSON.parse(readFileSync(stateFile, "utf8"));
const writeState = (next) => writeFileSync(stateFile, JSON.stringify(next));

if (args[0] === "--version") {
  process.stdout.write("doubao 2.39.2\\n");
  process.exit(0);
}

if (args[0] === "auth" && args[1] === "status") {
  const state = readState();
  if (!state.authenticated) {
    process.stderr.write("login_required: 当前未登录\\n");
    process.exit(4);
  }
  process.stdout.write("已登录 账号: " + (state.user || "Doubao User") + "\\n");
  process.exit(0);
}

if (args[0] === "model" && args[1] === "list") {
  const state = readState();
  if (!state.authenticated) {
    process.stderr.write("login_required: 需要登录\\n");
    process.exit(4);
  }
  process.stdout.write(JSON.stringify({
    ok: true,
    result: {
      type: "model_list",
      models: [{ id: "doubao-seed-code", name: "Doubao Seed Code", is_default: true, efforts: [] }],
    },
  }) + "\\n");
  process.exit(0);
}

if (args[0] === "logout") {
  writeState({ authenticated: false, user: null });
  process.stdout.write("已退出登录\\n");
  process.exit(0);
}

if (args[0] === "login" && args.includes("--qr=png")) {
  writeFileSync(pidFile, String(process.pid));
  const mode = process.env.MOCK_DOUBAO_LOGIN_MODE || "succeed";
  const nextUser = process.env.MOCK_DOUBAO_NEXT_USER || "Alice";
  const qrPath = process.env.MOCK_DOUBAO_QR_PATH || path.join(${JSON.stringify(dir)}, "qr-" + process.pid + ".png");

  if (mode === "bad-png") {
    writeFileSync(qrPath, Buffer.from("NOT_A_PNG_HEADER"));
    process.stdout.write("QR_IMAGE=" + qrPath + "\\n");
    setInterval(() => {}, 10_000);
  } else if (mode === "outside-root") {
    process.stdout.write("QR_IMAGE=" + qrPath + "\\n");
    setInterval(() => {}, 10_000);
  } else if (mode === "hang") {
    writeFileSync(qrPath, validPng);
    process.stdout.write("QR_IMAGE=" + qrPath + "\\n");
    process.stdout.write("请使用豆包 App 扫描二维码\\n");
    setInterval(() => {}, 10_000);
  } else {
    writeFileSync(qrPath, validPng);
    process.stdout.write("QR_IMAGE=" + qrPath + "\\n");
    setTimeout(() => {
      process.stdout.write("已扫描二维码，正在等待手机确认...\\n");
    }, 120);
    setTimeout(() => {
      writeState({ authenticated: true, user: nextUser });
      // Real CLI deletes the QR file immediately before exiting.
      rmSync(qrPath, { force: true });
      process.stdout.write("登录成功\\n");
      process.exit(0);
    }, 280);
  }
} else {
  process.stderr.write("invalid_arguments: unknown command\\n");
  process.exit(2);
}
`,
    "utf8",
  );

  const launcherPath =
    process.platform === "win32" ? path.join(dir, "doubao.cmd") : path.join(dir, "doubao");
  await writeFile(
    launcherPath,
    process.platform === "win32"
      ? `@"${process.execPath}" "${scriptPath}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
  );
  await chmod(launcherPath, 0o755);
  return { command: launcherPath, stateFile, logFile, pidFile };
}

describe("Doubao auth helpers", () => {
  it("parses QR_IMAGE path and scan confirmation instructions", () => {
    expect(parseDoubaoQrLine("QR_IMAGE=/tmp/doubao-qr.png")).toEqual({
      qrImagePath: "/tmp/doubao-qr.png",
    });
    expect(parseDoubaoQrLine("\u001b[32m已扫描二维码，正在等待手机确认...\u001b[0m")).toEqual({
      instructions: "已扫描二维码，正在等待手机确认...",
    });
  });

  it("includes os.tmpdir and Doubao app data directories in allowedQrRoots", () => {
    const roots = doubaoAllowedQrRoots({ HOME: "/Users/example" });
    expect(roots).toContain(path.resolve(os.tmpdir()));
    expect(roots).toContain(path.resolve("/Users/example/.doubao"));
    expect(roots).toContain(path.resolve("/Users/example/Library/Application Support/doubao"));
  });
});

describe("DoubaoAdapter.auth capability", () => {
  it("streams validated QR PNG before CLI deletes it, updates instructions, logs out before re-login, and clears all #inspections keys", async () => {
    const root = await makeTempDir("codexhost-doubao-auth-");
    const { command, logFile } = await createMockDoubaoCli(root);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CODEXHOST_DOUBAO_COMMAND: command,
      MOCK_DOUBAO_NEXT_USER: "Alice",
    };

    const adapter = new DoubaoAdapter({ environment: env });
    adapters.push(adapter);

    // 1. Initial status is signed out.
    const initial = await adapter.auth.handle({ harnessId: DOUBAO_ID, action: "status" });
    expect(harnessAuthStatusSchema.parse(initial)).toMatchObject({
      harnessId: "doubao",
      mode: "single-slot",
      authenticated: false,
      accounts: [],
    });

    // 2. Start QR login -> immediately returns PNG data URL and tracks scan instruction updates.
    const started = await adapter.auth.handle({
      harnessId: DOUBAO_ID,
      action: "loginStart",
      methodId: "doubao-qr",
    });
    expect(started.activeLogin?.qrDataUrl).toBe(
      `data:image/png;base64,${VALID_PNG_BYTES.toString("base64")}`,
    );
    const loginId = started.activeLogin!.loginId;

    let sawConfirmInstruction = false;
    const completed = await vi.waitFor(
      async () => {
        const polled = await adapter.auth.handle({
          harnessId: DOUBAO_ID,
          action: "loginStatus",
          loginId,
        });
        if (polled.activeLogin?.instructions?.includes("已扫描二维码")) {
          sawConfirmInstruction = true;
        }
        expect(polled.activeLogin?.state).toBe("succeeded");
        return polled;
      },
      { interval: 25, timeout: 5_000 },
    );
    expect(completed.authenticated).toBe(true);
    expect(completed.accounts[0]?.label).toBe("Alice");
    expect(sawConfirmInstruction).toBe(true);

    // 3. Populate BOTH "availability" and "full" inspection caches.
    const availBefore = await adapter.inspect({ cwd: root, purpose: "availability" });
    const fullBefore = await adapter.inspect({ cwd: root });
    expect(availBefore.status).toBe("ready");
    expect(fullBefore.status).toBe("ready");

    // 4. Logout -> must clear BOTH "availability" and "full" inspection caches!
    const loggedOut = await adapter.auth.handle({ harnessId: DOUBAO_ID, action: "logout" });
    expect(loggedOut.authenticated).toBe(false);

    const availAfter = await adapter.inspect({ cwd: root, purpose: "availability" });
    const fullAfter = await adapter.inspect({ cwd: root });
    expect(availAfter).toMatchObject({
      status: "unavailable",
      error: { code: "authenticationRequired" },
    });
    expect(fullAfter).toMatchObject({
      status: "unavailable",
      error: { code: "authenticationRequired" },
    });

    // 5. Sign in as Alice, then initiate switch-account re-login as Bob -> must run `doubao logout` first!
    const aliceRelogin = await adapter.auth.handle({
      harnessId: DOUBAO_ID,
      action: "loginStart",
      methodId: "doubao-qr",
    });
    await vi.waitFor(async () => {
      const polled = await adapter.auth.handle({
        harnessId: DOUBAO_ID,
        action: "loginStatus",
        loginId: aliceRelogin.activeLogin!.loginId,
      });
      expect(polled.activeLogin?.state).toBe("succeeded");
    });

    env.MOCK_DOUBAO_NEXT_USER = "Bob";
    const switchStart = await adapter.auth.handle({
      harnessId: DOUBAO_ID,
      action: "loginStart",
      methodId: "doubao-qr",
      addAsNewSlot: true,
    });
    const bobDone = await vi.waitFor(async () => {
      const polled = await adapter.auth.handle({
        harnessId: DOUBAO_ID,
        action: "loginStatus",
        loginId: switchStart.activeLogin!.loginId,
      });
      expect(polled.activeLogin?.state).toBe("succeeded");
      return polled;
    });
    expect(bobDone.accounts[0]?.label).toBe("Bob");

    const invocations = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[]; noUpdateCheck?: string });
    expect(invocations.every((entry) => entry.noUpdateCheck === "1")).toBe(true);
    const lastLoginIdx = invocations.findLastIndex((entry) => entry.args[0] === "login");
    const logoutBeforeLastLogin = invocations
      .slice(0, lastLoginIdx)
      .some((entry) => entry.args[0] === "logout");
    expect(logoutBeforeLastLogin).toBe(true);
  }, 15_000);

  it("rejects non-PNG files and paths outside allowedRoots and terminates the login process", async () => {
    const root = await makeTempDir("codexhost-doubao-qr-sec-");
    const { command, pidFile } = await createMockDoubaoCli(root);

    // 1. Invalid PNG header
    const badPngAdapter = new DoubaoAdapter({
      environment: {
        ...process.env,
        CODEXHOST_DOUBAO_COMMAND: command,
        MOCK_DOUBAO_LOGIN_MODE: "bad-png",
      },
    });
    adapters.push(badPngAdapter);
    const badStart = await badPngAdapter.auth.handle({
      harnessId: DOUBAO_ID,
      action: "loginStart",
      methodId: "doubao-qr",
    });
    expect(badStart.activeLogin?.state).toBe("failed");
    expect(badStart.activeLogin?.error).toMatch(/PNG/iu);
    const badPid = Number(await readFile(pidFile, "utf8"));
    await vi.waitFor(() => expect(alive(badPid)).toBe(false));

    // 2. Path outside allowedRoots (explicitly pass an unrelated allowed root directory)
    const outsideDir = path.join(root, "outside");
    await mkdir(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, "qr.png");
    await writeFile(outsideFile, VALID_PNG_BYTES);

    // Override TMPDIR & pass a file inside cwd (not in os.tmpdir()) by writing into a subdir outside os.tmpdir()
    // Here we verify the error when QR_IMAGE points to an existing non-PNG or forbidden file like package.json.
    const repoPackageJson = path.resolve("package.json");
    const outsideAdapter = new DoubaoAdapter({
      environment: {
        ...process.env,
        CODEXHOST_DOUBAO_COMMAND: command,
        MOCK_DOUBAO_LOGIN_MODE: "outside-root",
        MOCK_DOUBAO_QR_PATH: repoPackageJson,
      },
    });
    adapters.push(outsideAdapter);
    const outsideStart = await outsideAdapter.auth.handle({
      harnessId: DOUBAO_ID,
      action: "loginStart",
      methodId: "doubao-qr",
    });
    expect(outsideStart.activeLogin?.state).toBe("failed");
    expect(outsideStart.activeLogin?.error).toMatch(/outside allowed directories/iu);
  }, 15_000);

  it("terminates active QR login subprocess on loginCancel and adapter close()", async () => {
    const root = await makeTempDir("codexhost-doubao-cancel-");
    const { command, pidFile } = await createMockDoubaoCli(root);
    const adapter = new DoubaoAdapter({
      environment: {
        ...process.env,
        CODEXHOST_DOUBAO_COMMAND: command,
        MOCK_DOUBAO_LOGIN_MODE: "hang",
      },
    });
    adapters.push(adapter);

    const started = await adapter.auth.handle({
      harnessId: DOUBAO_ID,
      action: "loginStart",
      methodId: "doubao-qr",
    });
    expect(started.activeLogin?.state).toBe("waiting");
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(alive(pid)).toBe(true);

    await adapter.auth.handle({
      harnessId: DOUBAO_ID,
      action: "loginCancel",
      loginId: started.activeLogin!.loginId,
    });
    await vi.waitFor(() => expect(alive(pid)).toBe(false));

    // Also verify adapter.close() calls auth.dispose() and terminates an active login.
    const started2 = await adapter.auth.handle({
      harnessId: DOUBAO_ID,
      action: "loginStart",
      methodId: "doubao-qr",
    });
    expect(started2.activeLogin?.state).toBe("waiting");
    const pid2 = Number(await readFile(pidFile, "utf8"));
    expect(alive(pid2)).toBe(true);
    await adapter.close();
    await vi.waitFor(() => expect(alive(pid2)).toBe(false));
  }, 15_000);
});
