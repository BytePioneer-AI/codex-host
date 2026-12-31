import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpProcess } from "@codexhost/adapter-acp";
import { createAuthSlotStore } from "@codexhost/harness-adapter";
import { CursorTransport, type CursorCallbacks } from "../src/transport.js";
import { CursorAdapter } from "../src/adapter.js";
import { cursorNativeLogin } from "../src/login-status.js";
import { cursorSnapshot } from "../src/projection.js";

const state = vi.hoisted(() => ({ scenario: "normal", arguments: [] as string[][] }));
vi.mock("../src/command.js", () => ({
  cursorInvocation: (_environment: unknown, _command: unknown, args: string[]) => {
    state.arguments.push(args);
    return {
      command: process.execPath,
      arguments: [
        path.resolve("packages/adapters/cursor-cli/test/fixtures/acp.mjs"),
        state.scenario,
        ...args,
      ],
      windowsVerbatimArguments: false,
    };
  },
}));
const transports: CursorTransport[] = [];
const configRoots: string[] = [];
function isolatedEnvironment(
  approvalMode?: string,
): NodeJS.ProcessEnv & { CURSOR_CONFIG_DIR: string } {
  const root = mkdtempSync(path.join(os.tmpdir(), "codexhost-cursor-force-"));
  configRoots.push(root);
  if (approvalMode !== undefined) {
    mkdirSync(root, { recursive: true });
    writeFileSync(
      path.join(root, "cli-config.json"),
      JSON.stringify({ version: 1, approvalMode }),
      "utf8",
    );
  }
  return {
    ...process.env,
    CURSOR_CONFIG_DIR: root,
    CURSOR_API_KEY: undefined,
    CURSOR_AUTH_TOKEN: undefined,
  };
}
function transport(
  timeoutMs = 2_000,
  loadModelCatalog = true,
  executionPolicy?: "unattended-full-access",
  environment: NodeJS.ProcessEnv = isolatedEnvironment(),
  cwd = process.cwd(),
) {
  const result = new CursorTransport({
    cwd,
    environment,
    timeoutMs,
    loadModelCatalog,
    ...(executionPolicy ? { executionPolicy } : {}),
  });
  transports.push(result);
  return result;
}
afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.close()));
  for (const root of configRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  state.scenario = "normal";
  state.arguments = [];
});
const callbacks: CursorCallbacks = {
  update: () => {},
  permission: async () => ({ outcome: { outcome: "selected", optionId: "deny" } }),
  extension: async () => ({ outcome: { outcome: "cancelled" } }),
};
const marker = JSON.stringify({ storedIn: "os-secret-store" });

async function windowsBrowserSlot(email: string | undefined, storeMode?: string) {
  state.scenario = "os-store";
  const environment = isolatedEnvironment();
  environment.AGENT_CLI_CREDENTIAL_STORE = storeMode;
  const root = environment.CURSOR_CONFIG_DIR;
  const authSlotsDir = path.join(root, "slots");
  const store = createAuthSlotStore({ harnessId: "cursor-cli", authSlotsDir });
  await store.upsertSlot(
    {
      id: "oauth-test",
      label: "Test",
      authKind: "browser-oauth",
      ...(email ? { email } : {}),
      updatedAt: new Date().toISOString(),
    },
    { setActive: true },
  );
  const file = path.join(root, "auth.json");
  const adapter = new CursorAdapter({
    environment,
    authSlotsDir,
    authDependencies: { platform: "win32", authFilePath: () => file },
  });
  return { adapter, root, file, store };
}

describe("Cursor ACP process boundary", () => {
  it.each([
    ["User@example.com", undefined, "ready"],
    ["other@example.com", undefined, "unavailable"],
    [undefined, undefined, "unavailable"],
    ["user@example.com", "file", "unavailable"],
  ] as const)(
    "checks the Windows secure-store login against account %s and store %s on restart",
    async (email, mode, expected) => {
      const { adapter, root, file } = await windowsBrowserSlot(email, mode);
      writeFileSync(file, marker);
      try {
        const status = await adapter.auth.handle({ harnessId: "cursor-cli", action: "status" });
        const secondStatus = await adapter.auth.handle({
          harnessId: "cursor-cli",
          action: "status",
        });
        expect(status.authenticated).toBe(expected === "ready");
        expect(secondStatus.authenticated).toBe(expected === "ready");
        // Verify active os-secret-store slots once with caching; skip probes without email or in file mode.
        expect(state.arguments).toEqual(email && !mode ? [["status", "--format", "json"]] : []);
        const result = await adapter.inspect({ cwd: root, refresh: true });
        expect(result.status).toBe(expected);
        if (expected === "unavailable") expect(result.error?.code).toBe("authenticationRequired");
        expect(readFileSync(file, "utf8")).toBe(marker);
      } finally {
        await adapter.close();
      }
    },
  );

  it("follows a Windows store migration without saving the marker over the previous account", async () => {
    const { adapter, file, store } = await windowsBrowserSlot("user@example.com");
    const original = Buffer.from(JSON.stringify({ accessToken: "synthetic" }));
    try {
      await store.writeSlotFiles("oauth-test", { "auth.json": original });
      await store.upsertSlot({
        id: "other",
        label: "Other",
        authKind: "api-key",
        updatedAt: new Date().toISOString(),
      });
      await store.writeSlotJson("other", { apiKey: "synthetic-api-key" });
      writeFileSync(file, original);
      expect((await adapter.auth.ensureEnvironmentLoaded()).AGENT_CLI_CREDENTIAL_STORE).toBe(
        "file",
      );
      expect(state.arguments).toHaveLength(0);
      writeFileSync(file, marker);
      const concurrent = await Promise.all([
        adapter.auth.ensureEnvironmentLoaded(),
        adapter.auth.ensureEnvironmentLoaded(),
      ]);
      expect(concurrent.map((env) => env.AGENT_CLI_CREDENTIAL_STORE)).toEqual([
        undefined,
        undefined,
      ]);
      expect(state.arguments).toEqual([["status", "--format", "json"]]);
      state.scenario = "signed-out";
      expect((await adapter.auth.ensureEnvironmentLoaded()).AGENT_CLI_CREDENTIAL_STORE).toBe(
        "file",
      );
      await adapter.auth.handle({
        harnessId: "cursor-cli",
        action: "switchAccount",
        accountId: "other",
      });
      expect((await store.readSlotFiles("oauth-test"))["auth.json"]).toEqual(original);
      expect((await adapter.auth.ensureEnvironmentLoaded()).CURSOR_API_KEY).toBe(
        "synthetic-api-key",
      );
    } finally {
      await adapter.close();
    }
  });

  it("uses real stdio framing for handshake, native permission and terminal response", async () => {
    const native = transport();
    await native.open();
    const permission = vi.fn(callbacks.permission);
    expect(await native.prompt("synthetic", { ...callbacks, permission })).toEqual({
      stopReason: "end_turn",
    });
    expect(permission).toHaveBeenCalledTimes(1);
    await native.close();
    await native.close();
    await expect(native.prompt("closed", callbacks)).rejects.toThrow();
  });
  it("keeps replay and live updates in wire order and routes the native command catalog separately", async () => {
    state.scenario = "routing";
    const native = transport();
    const sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    await native.open(sessionId);
    await native.configure("mode", "plan");

    const history = [
      { id: "first-record", text: "first" },
      { id: "second-record", text: "second" },
    ];
    expect(native.replay).toHaveLength(3);
    expect(cursorSnapshot(sessionId, history, native.replay).turns).toMatchObject([
      { nativeTurnRef: { nativeTurnKey: "first-record" }, items: [] },
      {
        nativeTurnRef: { nativeTurnKey: "second-record" },
        items: [{ item: { type: "agentMessage", text: "replayed answer" } }],
      },
    ]);
    expect(native.availableCommands.map(({ name }) => name)).toEqual(["review"]);

    const updates: Parameters<CursorCallbacks["update"]>[0][] = [];
    expect(
      await native.prompt("synthetic", { ...callbacks, update: (event) => updates.push(event) }),
    ).toEqual({ stopReason: "end_turn" });
    expect(updates.map(({ update }) => update)).toEqual([
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "live answer" } },
    ]);
    expect(native.availableCommands.map(({ name }) => name)).toEqual(["copy-request-id"]);
    expect(native.replay).toHaveLength(3);
  });
  it("settles prompt when the owned process exits", async () => {
    state.scenario = "exit";
    const native = transport();
    await native.open();
    await expect(native.prompt("synthetic", callbacks)).rejects.toThrow();
  });
  it("bounds and closes a CLI that never initializes", async () => {
    state.scenario = "hang-startup";
    const native = transport(200);
    await expect(native.open()).rejects.toThrow(/timed out|closed/u);
    await expect(native.open()).rejects.toThrow("reopened");
  });
  it("poisons a timed-out configuration so a late response cannot affect another turn", async () => {
    state.scenario = "hang-config";
    const native = transport(1_000);
    await native.open();
    await expect(native.configure("mode", "plan")).rejects.toThrow(/timed out|closed/u);
    await expect(native.prompt("must not run", callbacks)).rejects.toThrow();
  });
});

it("prepares once and reuses native credentials without requesting interactive authentication", async () => {
  const native = transport();
  await Promise.all([native.prepare(), native.prepare()]);
  expect(native.sessionId).toBe("");
  expect(await native.open()).toMatchObject({ sessionId: expect.any(String) });
  await expect(native.open()).rejects.toThrow("reopened");
});

it("reuses a matching model catalog while keeping freshly loaded configuration", async () => {
  state.scenario = "cached-models";
  const cached = [{ value: "model", name: "Model", configOptions: [] }];
  const native = new CursorTransport(
    { cwd: process.cwd(), environment: process.env, timeoutMs: 500 },
    cached,
  );
  transports.push(native);
  const info = await native.open();
  expect(info.nativeModels).toEqual(cached);
  expect(info.nativeModels).not.toBe(cached);
  expect(info.configOptions).toMatchObject([{ id: "model", currentValue: "model" }]);
});

it("refreshes a cached catalog when the native session advertises different models", async () => {
  state.scenario = "changed-models";
  const native = new CursorTransport({ cwd: process.cwd(), environment: process.env }, [
    { value: "removed", name: "Removed", configOptions: [] },
  ]);
  transports.push(native);
  expect((await native.open()).nativeModels).toBeUndefined();
});

it("closes a process while initialization is pending without leaving a reusable transport", async () => {
  state.scenario = "hang-startup";
  const native = transport();
  const preparing = native.prepare();
  const failed = expect(preparing).rejects.toThrow(/closed|exited/u);
  await native.close();
  await failed;
  await expect(native.open()).rejects.toThrow("reopened");
});

it.each([undefined, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"])(
  "rejects an unauthenticated session without requesting login (session=%s)",
  async (sessionId) => {
    state.scenario = "unauthenticated";
    await expect(transport().open(sessionId)).rejects.toThrow("Authentication required");
  },
);

it.each([undefined, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"])(
  "recovers a signed-in CLI after an ACP auth rejection (session=%s)",
  async (sessionId) => {
    state.scenario = "login-required";
    const native = transport();
    await native.open(sessionId);
    expect(native.sessionId).toBe(sessionId ?? "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    expect(state.arguments.at(-1)).toEqual(["status", "--format", "json"]);
  },
);

it.each(["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"])(
  "does not fall back to browser login for a rejected %s",
  async (key) => {
    state.scenario = "login-required";
    const environment = { ...isolatedEnvironment(), [key]: "synthetic" };
    await expect(transport(2_000, false, undefined, environment).open()).rejects.toThrow(
      "Authentication required",
    );
    expect(state.arguments).toEqual([["--trust", "acp"]]);
  },
);

it.each(["signed-out", "expired-login", "empty-user-info"] as const)(
  "does not start browser login when the CLI status is %s",
  async (scenario) => {
    state.scenario = scenario;
    await expect(transport().open()).rejects.toThrow("Authentication required");
  },
);

it("requires valid userInfo from cursor status before treating native login as active", async () => {
  const environment = { ...isolatedEnvironment(), NO_OPEN_BROWSER: "0" };
  state.scenario = "normal";
  await expect(cursorNativeLogin(environment, undefined)).resolves.toEqual({
    email: "user@example.com",
  });
  state.scenario = "expired-login";
  await expect(cursorNativeLogin(environment, undefined)).resolves.toBeNull();
  state.scenario = "empty-user-info";
  await expect(cursorNativeLogin(environment, undefined)).resolves.toBeNull();
});

it("forces NO_OPEN_BROWSER=1 when spawning the ACP process", async () => {
  const environment = { ...isolatedEnvironment(), NO_OPEN_BROWSER: "0" };
  const native = transport(2_000, true, undefined, environment);
  await native.open();
  expect(native.sessionId).toBe("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
});

it("returns a second authentication error without retrying again", async () => {
  state.scenario = "login-rejected";
  await expect(transport().open()).rejects.toThrow("Authentication still required");
});

it("preserves the open error when cleanup close rejects", async () => {
  state.scenario = "unauthenticated";
  const close = vi
    .spyOn(AcpProcess.prototype, "close")
    .mockRejectedValue(new Error("taskkill failed (code=128, killed=false)"));
  try {
    await expect(transport().open()).rejects.toThrow("Authentication required");
  } finally {
    close.mockRestore();
  }
});

it("reports authenticationRequired during inspection without requesting login", async () => {
  state.scenario = "unauthenticated";
  const adapter = new CursorAdapter({ environment: isolatedEnvironment(), timeoutMs: 2_000 });
  try {
    expect(await adapter.inspect()).toMatchObject({
      status: "unavailable",
      error: { code: "authenticationRequired" },
    });
  } finally {
    await adapter.close();
  }
});

it("requests native Run Everything for unattended full access and for unrestricted CLI config", async () => {
  const unattended = transport(2_000, true, "unattended-full-access", isolatedEnvironment());
  await unattended.open();
  expect(state.arguments).toEqual([["--force", "acp"]]);

  const ordinary = transport(2_000, true, undefined, isolatedEnvironment());
  await ordinary.open();
  expect(state.arguments).toEqual([
    ["--force", "acp"],
    ["--trust", "acp"],
  ]);

  const allowlist = transport(2_000, true, undefined, isolatedEnvironment("allowlist"));
  await allowlist.open();
  expect(state.arguments.at(-1)).toEqual(["--trust", "acp"]);

  const brokenEnvironment = isolatedEnvironment();
  writeFileSync(path.join(brokenEnvironment.CURSOR_CONFIG_DIR, "cli-config.json"), "{");
  const broken = transport(2_000, true, undefined, brokenEnvironment);
  await broken.open();
  expect(state.arguments.at(-1)).toEqual(["--trust", "acp"]);

  const unrestricted = transport(2_000, true, undefined, isolatedEnvironment("unrestricted"));
  await unrestricted.open();
  expect(state.arguments.at(-1)).toEqual(["--force", "acp"]);

  // Interactive unrestricted still uses Host approval UI if native approvals arrive;
  // only unattended-full-access refuses them. Spawn --force must not change that policy.
  const unattendedWithUnrestricted = transport(
    2_000,
    true,
    "unattended-full-access",
    isolatedEnvironment("unrestricted"),
  );
  await unattendedWithUnrestricted.open();
  expect(state.arguments.at(-1)).toEqual(["--force", "acp"]);
});

it.each(["CURSOR_CONFIG_DIR", "XDG_CONFIG_HOME"] as const)(
  "reads relative %s from the child cwd, not the Host cwd",
  async (variable) => {
    const root = mkdtempSync(path.join(process.cwd(), ".cursor-config-test-"));
    configRoots.push(root);
    const cwd = path.join(root, "workspace");
    mkdirSync(cwd);
    const relative = path.relative(process.cwd(), root);
    const suffix = variable === "XDG_CONFIG_HOME" ? ["cursor"] : [];
    const hostConfig = path.join(root, ...suffix, "cli-config.json");
    const childConfig = path.resolve(cwd, relative, ...suffix, "cli-config.json");
    mkdirSync(path.dirname(hostConfig), { recursive: true });
    mkdirSync(path.dirname(childConfig), { recursive: true });
    const environment = Object.freeze({
      ...process.env,
      CURSOR_CONFIG_DIR: undefined,
      XDG_CONFIG_HOME: undefined,
      [variable]: relative,
    });
    for (const mode of ["allowlist", "unrestricted"]) {
      writeFileSync(
        hostConfig,
        JSON.stringify({ approvalMode: mode === "allowlist" ? "unrestricted" : "allowlist" }),
      );
      writeFileSync(childConfig, JSON.stringify({ approvalMode: mode }));
      const native = transport(2_000, true, undefined, environment, cwd);
      await native.open();
      expect(state.arguments.at(-1)).toEqual(
        mode === "unrestricted" ? ["--force", "acp"] : ["--trust", "acp"],
      );
      expect(native.options.executionPolicy).toBeUndefined();
      const permission = vi.fn(callbacks.permission);
      await native.prompt("synthetic", { ...callbacks, permission });
      expect(permission).toHaveBeenCalledTimes(1);
    }
    const unattended = transport(2_000, true, "unattended-full-access", environment, cwd);
    writeFileSync(childConfig, JSON.stringify({ approvalMode: "allowlist" }));
    await unattended.open();
    expect(state.arguments.at(-1)).toEqual(["--force", "acp"]);
    expect(unattended.options.executionPolicy).toBe("unattended-full-access");
  },
);
