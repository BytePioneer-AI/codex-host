import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jsonObjectSchema, codexAccountListResultSchema } from "@codexhost/shared-contracts";
import type { JsonObject } from "@codexhost/protocol-core";
import type { OfficialAppServerExit } from "../src/official-app-server-connection.js";
import { createOwnedLoopbackBackend } from "../src/codex-runtime/owned-official-backends.js";
import { prepareLocalCodex, type PreparedLocalCodex } from "../src/native-account-host.js";
import { OfficialRuntimeClient } from "../src/codex-runtime/official-runtime-scope.js";
import { CodexRuntimeFilesRemovedError } from "../src/codex-runtime/backend-files.js";
import type { OfficialCodexDiscovery } from "../src/codex-runtime/command.js";

vi.mock("../src/codex-runtime/owned-official-backends.js", () => ({
  createOwnedLoopbackBackend: vi.fn(),
}));

const prepared = new Set<PreparedLocalCodex>();
const temporaryDirectories = new Set<string>();
const desktopConnectionVariables = [
  "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  "CODEX_APP_TOOLS_PIPE_PATH",
  "BROWSER_USE_ACCESS_EXECUTOR_ID",
  "BROWSER_USE_ACCESS_PIPE_PATH",
  "BROWSER_USE_ACCESS_VERIFYING_IDENTITY",
  "CODEXHOST_DESKTOP_BROWSER_MCP_ARGUMENTS",
];
afterEach(async () => {
  for (const local of prepared) await local.close();
  prepared.clear();
  for (const directory of temporaryDirectories)
    await rm(directory, { recursive: true, force: true });
  temporaryDirectories.clear();
  vi.clearAllMocks();
});

function configureStartup(
  local: PreparedLocalCodex,
  input: Parameters<PreparedLocalCodex["configureStartup"]>[0],
  attachment = new AbortController().signal,
) {
  return local.configureStartup(input, attachment);
}

function desktopDiscovery(executablePath: string | null): OfficialCodexDiscovery {
  return {
    executablePath,
    rawCandidatePath: null,
    version: executablePath ? "0.180.0-alpha.5" : null,
    source: executablePath ? "desktop" : "none",
    installChannel: executablePath ? "desktop" : "none",
    rejectedCandidate: null,
    canUpdateNpm: false,
  };
}

function failNextLaunchWithEnoent() {
  vi.mocked(createOwnedLoopbackBackend).mockReturnValueOnce({
    closed: Promise.resolve({ code: 1, signal: null }),
    async start() {
      throw Object.assign(new Error("sensitive startup details"), { code: "ENOENT" });
    },
    async connect() {
      throw new Error("Synthetic connection failure");
    },
    async stop() {},
  });
}

function nativeFixture() {
  const exit = Promise.withResolvers<OfficialAppServerExit>();
  const requests: JsonObject[] = [];
  const connections: Array<{ close(): void; stdout: PassThrough }> = [];
  let account: JsonObject | null = {
    type: "chatgpt",
    email: "current@example.com",
    planType: "pro",
  };
  const connect = vi.fn(async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const closed = Promise.withResolvers<OfficialAppServerExit>();
    let pending = "";
    let initialized = false;
    stdin.on("data", (chunk: Buffer) => {
      pending += chunk.toString();
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const request = jsonObjectSchema.parse(JSON.parse(pending.slice(0, newline)));
        pending = pending.slice(newline + 1);
        requests.push(request);
        if (request.method === "initialized") continue;
        let result: JsonObject;
        if (request.method === "initialize") {
          initialized = true;
          result = { userAgent: "synthetic" };
        } else {
          if (!initialized) throw new Error("Unexpected or uninitialized native request");
          if (request.method === "account/read") {
            result = { account, requiresOpenaiAuth: true };
          } else if (request.method === "thread/start" || request.method === "thread/resume") {
            result = { thread: { id: "voice-thread" } };
          } else if (request.method === "thread/realtime/start") {
            result = {};
          } else {
            throw new Error("Unexpected native request");
          }
        }
        stdout.write(`${JSON.stringify({ id: request.id, result })}\n`);
      }
    });
    const close = vi.fn(() => {
      stdin.end();
      stdout.end();
      stderr.end();
      closed.resolve({ code: 0, signal: null });
    });
    connections.push({ close, stdout });
    return { stdin, stdout, stderr, closed: closed.promise, close };
  });
  const stop = vi.fn(async () => {
    for (const connection of connections) connection.close();
    exit.resolve({ code: 0, signal: null });
  });
  const start = vi.fn(async () => {});
  vi.mocked(createOwnedLoopbackBackend).mockReturnValue({
    closed: exit.promise,
    start,
    connect,
    stop,
  });
  return {
    requests,
    connections,
    start,
    connect,
    stop,
    notify: (value: JsonObject) => {
      for (const connection of connections) connection.stdout.write(`${JSON.stringify(value)}\n`);
    },
    crash: () => exit.resolve({ code: 1, signal: null }),
    signOut: () => {
      account = null;
    },
  };
}

async function startLocal(
  deferStart = false,
  savedStartup?: { stockCodexPath: string; arguments: string[] },
  diagnosticOutput = new PassThrough(),
  stockCodexPath = "/synthetic/codex",
) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-native-account-host-"));
  temporaryDirectories.add(directory);
  if (savedStartup)
    await writeFile(path.join(directory, "official-startup-v1.json"), JSON.stringify(savedStartup));
  const local = await prepareLocalCodex({
    stockCodexPath,
    arguments: ["app-server"],
    environment: {
      CODEX_HOME: path.join(directory, "missing-codex-home"),
      CODEXHOST_DATA_DIR: directory,
    },
    diagnosticOutput,
    deferStart,
  });
  prepared.add(local);
  return local;
}

describe("local Codex read-only identity startup", () => {
  async function runtimeFiles(name: string, companion = true) {
    const directory = await mkdtemp(path.join(os.tmpdir(), `native-runtime-${name}-`));
    temporaryDirectories.add(directory);
    const executable = path.join(directory, "codex.exe");
    const tool = path.join(directory, "codex-code-mode-host.exe");
    await writeFile(executable, "backend fixture", { mode: 0o755 });
    if (companion) await writeFile(tool, "tool fixture");
    return { executable, tool };
  }

  it.each([true, false])(
    "replaces an idle backend after a same-path update (deferStart=%s)",
    async (deferStart) => {
      const { executable } = await runtimeFiles("idle-update");
      const first = nativeFixture();
      const local = await startLocal(deferStart, undefined, new PassThrough(), executable);
      const scope = local.officialRuntimeScope;
      const client = new OfficialRuntimeClient({ scope, output: async () => {} });
      await client.initialize();
      await client.initializeProtocol({ clientInfo: { name: "fixture", version: "1" } });

      await writeFile(executable, "updated backend fixture");
      const replacement = nativeFixture();
      for (let i = 0; i < 2; i++) {
        await expect(client.request("thread/start", {})).resolves.toMatchObject({
          result: { thread: { id: "voice-thread" } },
        });
        expect(scope.owner.generation).toBe(2);
      }
      expect(first.stop).toHaveBeenCalledOnce();
      expect(replacement.requests.filter(({ method }) => method === "thread/start")).toHaveLength(
        2,
      );
      await client.close();
    },
  );

  it.each([false, true])(
    "detects a same-path update on Desktop attachment (active Turn=%s)",
    async (active) => {
      const { executable } = await runtimeFiles("desktop-update");
      const first = nativeFixture();
      const local = await startLocal(true, undefined, new PassThrough(), executable);
      const scope = local.officialRuntimeScope;
      const client = new OfficialRuntimeClient({ scope, output: async () => {} });
      await client.initialize();
      await client.initializeProtocol({ clientInfo: { name: "fixture", version: "1" } });
      const started = {
        threadId: "active-thread",
        turn: { id: "active-turn", status: "inProgress" },
      };
      if (active) {
        first.notify({ method: "turn/started", params: started });
        await vi.waitFor(() => expect(scope.owner.hasActiveWork).toBe(true));
      }

      await writeFile(executable, "updated backend fixture");
      nativeFixture();
      await configureStartup(local, {
        stockCodexPath: executable,
        arguments: ["-c", "features.code_mode_host=true", "app-server"],
        environment: {},
      });
      if (active) {
        await expect(client.request("thread/start", {})).resolves.toMatchObject({
          result: { thread: { id: "voice-thread" } },
        });
        expect(scope.owner.generation).toBe(1);
        expect(first.stop).not.toHaveBeenCalled();
        first.notify({
          method: "turn/completed",
          params: { ...started, turn: { ...started.turn, status: "completed" } },
        });
        await vi.waitFor(() => expect(scope.owner.hasActiveWork).toBe(false));
        expect(scope.owner.generation).toBe(1);
      } else {
        expect(first.stop).toHaveBeenCalledOnce();
        expect(scope.gate.phase).toBe("unavailable");
        await client.initialize();
      }
      await expect(client.request("thread/start", {})).resolves.toMatchObject({
        result: { thread: { id: "voice-thread" } },
      });
      expect(first.stop).toHaveBeenCalledOnce();
      expect(scope.owner.generation).toBe(2);
      await client.close();
    },
  );

  it("replaces an idle backend after another program signed in to another account", async () => {
    const signedOut = nativeFixture();
    const local = await startLocal(true);
    const scope = local.officialRuntimeScope;
    const authFile = path.join(scope.permanentHome, "auth.json");
    const signIn = (account_id: string, access_token: string) =>
      writeFile(
        authFile,
        JSON.stringify({ tokens: { access_token, refresh_token: "fixture", account_id } }),
      );
    const changes: unknown[] = [];
    local.subscribeCodexAuthChanged((event) => changes.push(event));
    const client = new OfficialRuntimeClient({ scope, output: async () => {} });
    await client.initialize();
    await client.initializeProtocol({ clientInfo: { name: "fixture", version: "1" } });
    await client.request("thread/start", {});
    const first = nativeFixture();
    await signIn("account-a", "first");
    await client.request("thread/start", {});
    expect(signedOut.stop).toHaveBeenCalledOnce();

    // Codex renews its own tokens in this file all the time.
    await signIn("account-a", "renewed token");
    await client.request("thread/start", {});
    await rm(authFile);
    await client.request("thread/start", {});
    expect(first.stop).not.toHaveBeenCalled();

    await signIn("account-b", "first");
    first.notify({
      method: "turn/started",
      params: { threadId: "voice-thread", turn: { id: "turn", status: "inProgress" } },
    });
    await vi.waitFor(() => expect(scope.owner.hasActiveWork).toBe(true));
    await scope.refreshBeforeRequest();
    expect(first.stop).not.toHaveBeenCalled();
    first.notify({
      method: "turn/completed",
      params: { threadId: "voice-thread", turn: { id: "turn", status: "completed" } },
    });
    await vi.waitFor(() => expect(scope.owner.hasActiveWork).toBe(false));

    const second = nativeFixture();
    for (let i = 0; i < 2; i++) await client.request("thread/start", {});
    expect(first.stop).toHaveBeenCalledOnce();
    expect(second.start).toHaveBeenCalledOnce();
    expect(second.stop).not.toHaveBeenCalled();
    expect(second.requests.filter(({ method }) => method === "thread/start")).toHaveLength(2);
    expect(changes).toEqual([{ liveChanged: true }, { liveChanged: true }]);
    client.close();
  });

  it("rejects a retained generation whose executable was removed without stopping active work", async () => {
    const files = await runtimeFiles("active");
    const first = nativeFixture();
    const local = await startLocal(true, undefined, new PassThrough(), files.executable);
    const dataDir = local.codexRuntimeControl.currentStartup().environment.CODEXHOST_DATA_DIR!;
    await local.officialRuntimeScope.start();
    first.notify({
      method: "turn/started",
      params: { threadId: "active", turn: { id: "turn", status: "inProgress" } },
    });
    await vi.waitFor(() => expect(local.officialRuntimeScope.owner.hasActiveWork).toBe(true));
    await rm(files.executable);
    const proposed = await runtimeFiles("proposed");
    for (const executable of [files.executable, proposed.executable]) {
      await expect(
        configureStartup(local, {
          stockCodexPath: executable,
          arguments: ["-c", "features.code_mode_host=true", "app-server"],
          environment: {},
        }),
      ).rejects.toThrow(CodexRuntimeFilesRemovedError);
    }
    expect(first.stop).not.toHaveBeenCalled();
    expect(local.officialRuntimeScope.owner.hasActiveWork).toBe(true);
    expect(createOwnedLoopbackBackend).toHaveBeenCalledOnce();
    expect(
      JSON.parse(await readFile(path.join(dataDir, "official-startup-v1.json"), "utf8")),
    ).toMatchObject({ stockCodexPath: proposed.executable });
  });

  it.runIf(process.platform === "win32")(
    "tracks the current generation's companion after an idle runtime replacement",
    async () => {
      const a = await runtimeFiles("a");
      const b = await runtimeFiles("b");
      const first = nativeFixture();
      const local = await startLocal(true, undefined, new PassThrough(), a.executable);
      await local.officialRuntimeScope.start();
      await rm(a.executable);
      nativeFixture();
      const configuration = {
        stockCodexPath: b.executable,
        arguments: ["app-server"],
        environment: {},
      };
      await configureStartup(local, configuration);
      expect(first.stop).toHaveBeenCalledOnce();
      await local.officialRuntimeScope.start();
      await expect(configureStartup(local, configuration)).resolves.toBeUndefined();
      await rm(b.tool);
      await expect(configureStartup(local, configuration)).rejects.toThrow("codexhost stop");
    },
  );

  it("keeps a companion optional when it was absent at generation creation", async () => {
    const files = await runtimeFiles("custom", false);
    const first = nativeFixture();
    const local = await startLocal(true, undefined, new PassThrough(), files.executable);
    await local.officialRuntimeScope.start();
    await configureStartup(local, {
      stockCodexPath: files.executable,
      arguments: ["-c", "features.code_mode_host=true", "app-server"],
      environment: {},
    });
    expect(first.stop).not.toHaveBeenCalled();
  });

  it("records the Desktop invocation for subsequent Web-first startup", async () => {
    const f = nativeFixture();
    const local = await startLocal(true);
    expect(createOwnedLoopbackBackend).not.toHaveBeenCalled();
    expect(f.connect).not.toHaveBeenCalled();
    const home = local.officialRuntimeScope.permanentHome;
    const arguments_ = [
      "-c",
      "features.synthetic=true",
      "app-server",
      "--analytics-default-enabled",
    ];
    await configureStartup(local, {
      stockCodexPath: "/synthetic/desktop-codex",
      arguments: arguments_,
      environment: { CODEX_HOME: "/must-not-change-home", PATH: "/synthetic/path" },
    });
    arguments_.push("--must-not-leak");
    expect(
      JSON.parse(await readFile(path.join(path.dirname(home), "official-startup-v1.json"), "utf8")),
    ).toEqual({
      stockCodexPath: "/synthetic/desktop-codex",
      arguments: ["-c", "features.synthetic=true", "app-server", "--analytics-default-enabled"],
    });
    await local.officialRuntimeScope.start();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledOnce();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledWith({
      stockCodexPath: "/synthetic/desktop-codex",
      cwd: home,
      arguments: ["-c", "features.synthetic=true", "app-server", "--analytics-default-enabled"],
      environment: { CODEX_HOME: home, PATH: "/synthetic/path" },
    });
    await local.accountControl.refresh?.();
    expect(f.connect).toHaveBeenCalledOnce();
  });

  it("uses recorded Desktop arguments when Web starts first", async () => {
    nativeFixture();
    const arguments_ = ["-c", "features.saved=true", "app-server"];
    const local = await startLocal(true, {
      stockCodexPath: "/synthetic/desktop-codex",
      arguments: arguments_,
    });
    await local.officialRuntimeScope.start();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledWith(
      expect.objectContaining({ arguments: arguments_ }),
    );
  });

  it("uses baseline arguments without a startup record", async () => {
    nativeFixture();
    const local = await startLocal(true);
    await local.officialRuntimeScope.start();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledWith(
      expect.objectContaining({
        arguments: ["-c", "features.code_mode_host=true", "app-server"],
      }),
    );
  });

  it("accepts Desktop's valid configuration after a failed startup generation", async () => {
    nativeFixture();
    failNextLaunchWithEnoent();
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-recovery-startup-"));
    temporaryDirectories.add(directory);
    const diagnostics = new PassThrough();
    const local = await prepareLocalCodex({
      stockCodexPath: "/synthetic/broken",
      arguments: ["app-server"],
      environment: { CODEX_HOME: path.join(directory, "home"), CODEXHOST_DATA_DIR: directory },
      diagnosticOutput: diagnostics,
      deferStart: true,
      remoteControl: true,
      discoverOfficialCodex: async () => desktopDiscovery(null),
    });
    prepared.add(local);
    await configureStartup(local, {
      stockCodexPath: "/synthetic/broken",
      arguments: ["app-server"],
      environment: { BROWSER_USE_ACCESS_PIPE_PATH: "first" },
    });
    await expect(local.officialRuntimeScope.start()).rejects.toThrow("unavailable");
    const log = diagnostics.read()?.toString();
    expect(log).toContain("ENOENT");
    expect(log).not.toContain("sensitive startup details");
    const attachment = new AbortController();
    const configuration = {
      stockCodexPath: "/synthetic/desktop-codex",
      arguments: ["-c", "features.recovered=true", "app-server"],
      environment: { BROWSER_USE_ACCESS_PIPE_PATH: "recovered" },
    };
    await configureStartup(local, configuration, attachment.signal);
    await local.officialRuntimeScope.start();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledTimes(2);
    attachment.abort();
    nativeFixture();
    await local.officialRuntimeScope.refreshBeforeRequest();
    expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        stockCodexPath: configuration.stockCodexPath,
        arguments: configuration.arguments,
        environment: expect.objectContaining({ BROWSER_USE_ACCESS_PIPE_PATH: "first" }),
      }),
    );
  });

  it.each([false, true])(
    "recovers from a backend factory failure without a generation (factory throws: %s)",
    async (factoryThrows) => {
      nativeFixture();
      if (factoryThrows)
        vi.mocked(createOwnedLoopbackBackend).mockImplementationOnce(() => {
          throw Object.assign(new Error("sensitive factory details"), { code: "EACCES" });
        });
      const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-factory-recovery-"));
      temporaryDirectories.add(directory);
      const diagnostics = new PassThrough();
      const local = await prepareLocalCodex({
        stockCodexPath: factoryThrows ? "/synthetic/broken" : path.resolve("codexhost-shim"),
        arguments: ["app-server"],
        environment: { CODEX_HOME: path.join(directory, "home") },
        diagnosticOutput: diagnostics,
        deferStart: true,
        remoteControl: true,
      });
      prepared.add(local);
      await expect(local.officialRuntimeScope.start()).rejects.toThrow("unavailable");
      const log = diagnostics.read()?.toString();
      expect(log).toContain(factoryThrows ? "EACCES" : "no compatible Codex executable found");
      expect(log).not.toContain("sensitive factory details");
      expect(local.officialRuntimeScope.owner.generation).toBe(0);
      const configuration = {
        stockCodexPath: "/synthetic/desktop-codex",
        arguments: ["-c", "features.recovered=true", "app-server"],
        environment: {},
      };
      await configureStartup(local, configuration);
      await local.officialRuntimeScope.start();
      expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
        expect.objectContaining({
          stockCodexPath: configuration.stockCodexPath,
          arguments: configuration.arguments,
        }),
      );
      expect(local.officialRuntimeScope.owner.running).toBe(true);
      await expect(local.accountControl.refresh?.()).resolves.toMatchObject({ phase: "ready" });
    },
  );

  it("preserves Remote Control configuration while its backend is starting", async () => {
    const first = nativeFixture();
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    first.start.mockImplementationOnce(async () => {
      entered.resolve(undefined);
      await release.promise;
    });
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-starting-config-"));
    temporaryDirectories.add(directory);
    const local = await prepareLocalCodex({
      stockCodexPath: "/synthetic/codex",
      arguments: ["app-server"],
      environment: { CODEX_HOME: path.join(directory, "home") },
      diagnosticOutput: new PassThrough(),
      deferStart: true,
      remoteControl: true,
      discoverOfficialCodex: async () => desktopDiscovery(null),
    });
    prepared.add(local);
    const starting = local.officialRuntimeScope.start();
    try {
      await entered.promise;
      expect(local.officialRuntimeScope.owner.running).toBe(false);
      await configureStartup(local, {
        stockCodexPath: "/synthetic/replacement",
        arguments: ["app-server", "--analytics-default-enabled"],
        environment: {},
      });
      expect(first.stop).not.toHaveBeenCalled();
    } finally {
      release.resolve(undefined);
      await starting;
    }
    await local.officialRuntimeScope.stop();
    nativeFixture();
    await local.officialRuntimeScope.start();
    expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
      expect.objectContaining({ stockCodexPath: "/synthetic/codex", arguments: ["app-server"] }),
    );
  });

  it("keeps the Remote Control invocation while Desktop context attaches and detaches", async () => {
    nativeFixture();
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-remote-tools-"));
    temporaryDirectories.add(directory);
    const local = await prepareLocalCodex({
      stockCodexPath: "/synthetic/remote-codex",
      arguments: ["app-server", "--analytics-default-enabled"],
      environment: { CODEX_HOME: directory },
      diagnosticOutput: new PassThrough(),
      deferStart: true,
      remoteControl: true,
      discoverOfficialCodex: async () => desktopDiscovery(null),
    });
    prepared.add(local);
    const scope = local.officialRuntimeScope;
    await scope.start();
    const attach = async (pipe: string, originator: string) => {
      const attachment = new AbortController();
      await configureStartup(
        local,
        {
          stockCodexPath: "/synthetic/desktop-codex",
          arguments: ["app-server"],
          environment: {
            BROWSER_USE_ACCESS_PIPE_PATH: pipe,
            CODEX_INTERNAL_ORIGINATOR_OVERRIDE: originator,
          },
        },
        attachment.signal,
      );
      return attachment;
    };
    const verify = (pipe?: string, originator?: string) => {
      const options = vi.mocked(createOwnedLoopbackBackend).mock.lastCall?.[0];
      expect(options?.stockCodexPath).toBe("/synthetic/remote-codex");
      expect(options?.arguments).toEqual(["app-server", "--analytics-default-enabled"]);
      expect(options?.environment.BROWSER_USE_ACCESS_PIPE_PATH).toBe(pipe);
      expect(options?.environment.CODEX_INTERNAL_ORIGINATOR_OVERRIDE).toBe(originator);
    };
    const first = await attach("first", "first-native-desktop");
    const second = await attach("second", "second-native-desktop");
    nativeFixture();
    await scope.start();
    verify("second", "second-native-desktop");
    second.abort();
    nativeFixture();
    await scope.refreshBeforeRequest();
    verify("first", "first-native-desktop");
    first.abort();
    nativeFixture();
    await scope.refreshBeforeRequest();
    verify();
  });

  it.each([false, true])(
    "preserves Remote Control startup without reading, writing or replacing recorded startup (configure first: %s)",
    async (configureFirst) => {
      const first = nativeFixture();
      const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-remote-startup-"));
      temporaryDirectories.add(directory);
      const startupFile = path.join(directory, "official-startup-v1.json");
      const saved = JSON.stringify({
        stockCodexPath: "/synthetic/saved",
        arguments: ["-c", "features.saved=true", "app-server"],
      });
      await writeFile(startupFile, saved);
      const arguments_ = ["app-server", "--analytics-default-enabled"];
      const local = await prepareLocalCodex({
        stockCodexPath: "/synthetic/codex",
        arguments: arguments_,
        environment: { CODEX_HOME: path.join(directory, "home"), CODEXHOST_DATA_DIR: directory },
        diagnosticOutput: new PassThrough(),
        deferStart: true,
        remoteControl: true,
        discoverOfficialCodex: async () => desktopDiscovery(null),
      });
      prepared.add(local);
      const configuration = {
        stockCodexPath: "/synthetic/desktop-codex",
        arguments: ["-c", "features.remote=true", "app-server"],
        environment: {},
      };
      if (configureFirst) {
        await configureStartup(local, configuration);
        await configureStartup(local, { ...configuration, arguments: ["app-server"] });
      }
      await local.officialRuntimeScope.start();
      expect(createOwnedLoopbackBackend).toHaveBeenCalledWith(
        expect.objectContaining({
          arguments: configureFirst ? configuration.arguments : arguments_,
        }),
      );
      await configureStartup(local, { ...configuration, arguments: ["app-server"] });
      expect(first.stop).not.toHaveBeenCalled();
      expect(createOwnedLoopbackBackend).toHaveBeenCalledOnce();
      expect(await readFile(startupFile, "utf8")).toBe(saved);
    },
  );

  it("uses Desktop arguments even when a request starts before idle retirement returns", async () => {
    const first = nativeFixture();
    const local = await startLocal(true);
    await local.officialRuntimeScope.start();
    nativeFixture();
    const stop = local.officialRuntimeScope.stop.bind(local.officialRuntimeScope);
    vi.spyOn(local.officialRuntimeScope, "stop").mockImplementationOnce(async () => {
      await stop();
      await local.officialRuntimeScope.start();
    });
    const configuration = {
      stockCodexPath: "/synthetic/codex",
      arguments: ["app-server", "--analytics-default-enabled"],
      environment: {},
    };
    await configureStartup(local, configuration);
    await configureStartup(local, configuration);
    expect(first.stop).toHaveBeenCalledOnce();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledTimes(2);
    await local.officialRuntimeScope.start();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledTimes(2);
    expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
      expect.objectContaining({ arguments: configuration.arguments }),
    );
  });

  it("continues Desktop startup after recording its arguments fails", async () => {
    nativeFixture();
    const diagnostics = new PassThrough();
    const local = await startLocal(true, undefined, diagnostics);
    const startupFile = path.join(
      path.dirname(local.officialRuntimeScope.permanentHome),
      "official-startup-v1.json",
    );
    await mkdir(startupFile);
    const arguments_ = ["app-server", "--analytics-default-enabled"];
    await expect(
      configureStartup(local, {
        stockCodexPath: "/synthetic/desktop-codex",
        arguments: arguments_,
        environment: {},
      }),
    ).resolves.toBeUndefined();
    await local.officialRuntimeScope.start();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledWith(
      expect.objectContaining({ arguments: arguments_ }),
    );
    expect(diagnostics.read()?.toString()).toContain(
      "could not record official Codex startup arguments",
    );
  });

  it("applies ephemeral Desktop MCP arguments without persisting their credentials", async () => {
    nativeFixture();
    const local = await startLocal(true);
    const overrides = ["-c", 'mcp_servers.node_repl.args=["synthetic-local-capability"]'];
    await configureStartup(local, {
      stockCodexPath: "/synthetic/codex",
      arguments: ["app-server"],
      environment: { CODEXHOST_DESKTOP_BROWSER_MCP_ARGUMENTS: JSON.stringify(overrides) },
    });
    await local.officialRuntimeScope.start();
    const invocation = vi.mocked(createOwnedLoopbackBackend).mock.calls.at(-1)?.[0];
    expect(invocation?.arguments).toEqual(["app-server", ...overrides]);
    const directory = path.dirname(String(invocation?.environment.CODEX_HOME));
    const saved = JSON.parse(
      await readFile(path.join(directory, "official-startup-v1.json"), "utf8"),
    ) as { arguments: string[] };
    expect(saved.arguments).toEqual(["app-server"]);
  });

  it("drops Desktop browser MCP arguments and access context after the last disconnect", async () => {
    nativeFixture();
    const local = await startLocal(true);
    const attachment = new AbortController();
    const overrides = ["-c", 'mcp_servers.node_repl.args=["fixture"]'];
    await configureStartup(
      local,
      {
        stockCodexPath: "/synthetic/codex",
        arguments: ["app-server"],
        environment: {
          CODEXHOST_DESKTOP_BROWSER_MCP_ARGUMENTS: JSON.stringify(overrides),
          BROWSER_USE_ACCESS_EXECUTOR_ID: "executor",
          BROWSER_USE_ACCESS_PIPE_PATH: "pipe",
          BROWSER_USE_ACCESS_VERIFYING_IDENTITY: "identity",
        },
      },
      attachment.signal,
    );
    await local.officialRuntimeScope.start();
    expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        arguments: ["app-server", ...overrides],
        environment: expect.objectContaining({
          BROWSER_USE_ACCESS_EXECUTOR_ID: "executor",
          BROWSER_USE_ACCESS_PIPE_PATH: "pipe",
          BROWSER_USE_ACCESS_VERIFYING_IDENTITY: "identity",
        }),
      }),
    );
    attachment.abort();
    nativeFixture();
    await local.officialRuntimeScope.refreshBeforeRequest();
    const invocation = vi.mocked(createOwnedLoopbackBackend).mock.calls.at(-1)?.[0];
    expect(invocation?.arguments).toEqual(["app-server"]);
    expect(invocation?.environment).not.toHaveProperty("BROWSER_USE_ACCESS_EXECUTOR_ID");
    expect(invocation?.environment).not.toHaveProperty("BROWSER_USE_ACCESS_PIPE_PATH");
    expect(invocation?.environment).not.toHaveProperty("BROWSER_USE_ACCESS_VERIFYING_IDENTITY");
  });

  it.each(desktopConnectionVariables)("refreshes idle backend on %s", async (key) => {
    const first = nativeFixture();
    const local = await startLocal(true);
    const configuration = {
      stockCodexPath: "/synthetic/codex",
      arguments: ["-c", "features.code_mode_host=true", "app-server"],
      environment: { [key]: "/synthetic/connection-1" },
    };
    await configureStartup(local, configuration);
    await local.officialRuntimeScope.start();
    expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environment: expect.objectContaining({
          [key]: "/synthetic/connection-1",
        }),
      }),
    );
    nativeFixture();
    // A reopened Desktop creates new connection settings; retire the stale idle backend.
    await configureStartup(local, {
      ...configuration,
      environment: { [key]: "/synthetic/connection-2" },
    });
    expect(first.stop).toHaveBeenCalledOnce();
    await local.officialRuntimeScope.start();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledTimes(2);
    expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environment: expect.objectContaining({
          [key]: "/synthetic/connection-2",
        }),
      }),
    );
  });

  it("refreshes native requests with the remaining Desktop's context after disconnect", async () => {
    const initial = nativeFixture();
    const local = await startLocal(true);
    const first = new AbortController();
    const second = new AbortController();
    const configuration = { stockCodexPath: "/synthetic/codex", arguments: ["app-server"] };
    await configureStartup(
      local,
      {
        ...configuration,
        environment: {
          BROWSER_USE_ACCESS_PIPE_PATH: "/synthetic/first",
          CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "first-native-desktop",
        },
      },
      first.signal,
    );
    await configureStartup(
      local,
      {
        ...configuration,
        environment: {
          BROWSER_USE_ACCESS_PIPE_PATH: "/synthetic/second",
          CODEX_APP_TOOLS_PIPE_PATH: "/synthetic/second-app-tools",
          CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "second-native-desktop",
        },
      },
      second.signal,
    );
    const events: JsonObject[] = [];
    const client = new OfficialRuntimeClient({
      scope: local.officialRuntimeScope,
      output: async ({ value }) => {
        const event = jsonObjectSchema.safeParse(value);
        if (event.success) events.push(event.data);
      },
    });
    await client.initialize();
    await client.initializeProtocol({ clientInfo: { name: "fixture", version: "1" } });
    expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environment: expect.objectContaining({
          BROWSER_USE_ACCESS_PIPE_PATH: "/synthetic/second",
          CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "second-native-desktop",
        }),
      }),
    );

    initial.notify({ method: "turn/started", params: { threadId: "active" } });
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        method: "turn/started",
        params: { threadId: "active" },
      }),
    );
    second.abort();
    await client.request("thread/start", {});
    expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environment: expect.objectContaining({
          BROWSER_USE_ACCESS_PIPE_PATH: "/synthetic/second",
          CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "second-native-desktop",
        }),
      }),
    );

    initial.notify({ method: "turn/completed", params: { threadId: "active" } });
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        method: "turn/completed",
        params: { threadId: "active" },
      }),
    );
    nativeFixture();
    await expect(client.request("thread/start", {})).resolves.toMatchObject({
      result: { thread: { id: "voice-thread" } },
    });
    expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environment: {
          CODEX_HOME: local.officialRuntimeScope.permanentHome,
          BROWSER_USE_ACCESS_PIPE_PATH: "/synthetic/first",
          CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "first-native-desktop",
        },
      }),
    );

    first.abort();
    nativeFixture();
    await client.send({ id: 7, method: "thread/start", params: {} });
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        id: 7,
        result: { thread: { id: "voice-thread" } },
      }),
    );
    expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environment: { CODEX_HOME: local.officialRuntimeScope.permanentHome },
      }),
    );
    await client.close();
  });

  it.each(desktopConnectionVariables)("keeps active Turn on %s change", async (key) => {
    const first = nativeFixture();
    const diagnostics = new PassThrough();
    const local = await startLocal(true, undefined, diagnostics);
    const configuration = {
      stockCodexPath: "/synthetic/codex",
      arguments: ["-c", "features.code_mode_host=true", "app-server"],
      environment: { [key]: "/synthetic/connection-1" },
    };
    await configureStartup(local, configuration);
    await local.officialRuntimeScope.start();
    first.notify({
      method: "turn/started",
      params: { threadId: "active-thread", turn: { id: "active-turn", status: "inProgress" } },
    });
    await vi.waitFor(() => expect(local.officialRuntimeScope.owner.hasActiveWork).toBe(true));
    await configureStartup(local, {
      ...configuration,
      environment: { [key]: "/synthetic/connection-2" },
    });
    expect(first.stop).not.toHaveBeenCalled();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledOnce();
    expect(diagnostics.read()?.toString()).toContain("preserving active official Codex work");
  });

  it.each(desktopConnectionVariables)("recovers with latest %s", async (key) => {
    const first = nativeFixture();
    const local = await startLocal(true);
    const configuration = {
      stockCodexPath: "/synthetic/codex",
      arguments: ["-c", "features.code_mode_host=true", "app-server"],
      environment: { [key]: "/synthetic/connection-1" },
    };
    await configureStartup(local, configuration);
    await local.officialRuntimeScope.start();
    first.notify({
      method: "turn/started",
      params: { threadId: "active-thread", turn: { id: "active-turn", status: "inProgress" } },
    });
    await vi.waitFor(() => expect(local.officialRuntimeScope.owner.hasActiveWork).toBe(true));
    await configureStartup(local, {
      ...configuration,
      environment: { [key]: "/synthetic/connection-2" },
    });
    expect(first.stop).not.toHaveBeenCalled();
    // The preserved generation ends on its own; its replacement must use the new settings.
    nativeFixture();
    first.crash();
    await vi.waitFor(() => expect(createOwnedLoopbackBackend).toHaveBeenCalledTimes(2), {
      timeout: 3000,
    });
    expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environment: expect.objectContaining({
          [key]: "/synthetic/connection-2",
        }),
      }),
    );
  });

  it("preserves an active Turn when Desktop arguments differ", async () => {
    const first = nativeFixture();
    const diagnostics = new PassThrough();
    const local = await startLocal(true, undefined, diagnostics);
    await local.officialRuntimeScope.start();
    first.notify({
      method: "turn/started",
      params: { threadId: "active-thread", turn: { id: "active-turn", status: "inProgress" } },
    });
    await vi.waitFor(() => expect(local.officialRuntimeScope.owner.hasActiveWork).toBe(true));
    await configureStartup(local, {
      stockCodexPath: "/synthetic/codex",
      arguments: ["app-server", "--analytics-default-enabled"],
      environment: {},
    });
    expect(first.stop).not.toHaveBeenCalled();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledOnce();
    expect(local.officialRuntimeScope.owner.hasActiveWork).toBe(true);
    expect(diagnostics.read()?.toString()).toContain("preserving active official Codex work");
  });

  it("replaces an idle backend with updated Desktop arguments after an active Turn", async () => {
    const first = nativeFixture();
    const diagnostics = new PassThrough();
    const local = await startLocal(true, undefined, diagnostics);
    const scope = local.officialRuntimeScope;
    const client = new OfficialRuntimeClient({ scope, output: async () => {} });
    await client.initialize();
    await client.initializeProtocol({ clientInfo: { name: "fixture", version: "1" } });
    const turn = {
      threadId: "active-thread",
      turn: { id: "active-turn", status: "inProgress" },
    };
    first.notify({ method: "turn/started", params: turn });
    await vi.waitFor(() => expect(scope.owner.hasActiveWork).toBe(true));
    const configuration = {
      stockCodexPath: "/synthetic/codex",
      arguments: ["app-server", "--analytics-default-enabled"],
      environment: {},
    };
    await configureStartup(local, configuration);
    expect(first.stop).not.toHaveBeenCalled();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledOnce();
    expect(scope.owner.generation).toBe(1);
    expect(diagnostics.read()?.toString()).toContain("preserving active official Codex work");

    first.notify({
      method: "turn/completed",
      params: { ...turn, turn: { ...turn.turn, status: "completed" } },
    });
    await vi.waitFor(() => expect(scope.owner.hasActiveWork).toBe(false));
    const replacement = nativeFixture();
    await expect(client.request("thread/start", {})).resolves.toMatchObject({
      result: { thread: { id: "voice-thread" } },
    });
    expect(first.stop).toHaveBeenCalledOnce();
    expect(scope.owner.generation).toBe(2);
    expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
      expect.objectContaining({ arguments: configuration.arguments }),
    );
    await expect(client.request("thread/start", {})).resolves.toMatchObject({
      result: { thread: { id: "voice-thread" } },
    });
    expect(scope.owner.generation).toBe(2);
    expect(first.stop).toHaveBeenCalledOnce();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledTimes(2);
    expect(replacement.requests.filter(({ method }) => method === "thread/start")).toHaveLength(2);
    await client.close();
  });

  it("replaces an idle backend with an updated stock Codex path after an active Turn", async () => {
    const first = nativeFixture();
    const diagnostics = new PassThrough();
    const local = await startLocal(true, undefined, diagnostics);
    const scope = local.officialRuntimeScope;
    const client = new OfficialRuntimeClient({ scope, output: async () => {} });
    await client.initialize();
    await client.initializeProtocol({ clientInfo: { name: "fixture", version: "1" } });
    const turn = {
      threadId: "active-thread",
      turn: { id: "active-turn", status: "inProgress" },
    };
    first.notify({ method: "turn/started", params: turn });
    await vi.waitFor(() => expect(scope.owner.hasActiveWork).toBe(true));
    const configuration = {
      stockCodexPath: "/synthetic/replacement-codex",
      arguments: ["-c", "features.code_mode_host=true", "app-server"],
      environment: {},
    };
    await configureStartup(local, configuration);
    expect(first.stop).not.toHaveBeenCalled();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledOnce();
    expect(scope.owner.generation).toBe(1);
    expect(diagnostics.read()?.toString()).toContain("preserving active official Codex work");

    first.notify({
      method: "turn/completed",
      params: { ...turn, turn: { ...turn.turn, status: "completed" } },
    });
    await vi.waitFor(() => expect(scope.owner.hasActiveWork).toBe(false));
    const replacement = nativeFixture();
    await expect(client.request("thread/start", {})).resolves.toMatchObject({
      result: { thread: { id: "voice-thread" } },
    });
    expect(first.stop).toHaveBeenCalledOnce();
    expect(scope.owner.generation).toBe(2);
    expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
      expect.objectContaining({ stockCodexPath: configuration.stockCodexPath }),
    );
    await expect(client.request("thread/start", {})).resolves.toMatchObject({
      result: { thread: { id: "voice-thread" } },
    });
    expect(scope.owner.generation).toBe(2);
    expect(first.stop).toHaveBeenCalledOnce();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledTimes(2);
    expect(replacement.requests.filter(({ method }) => method === "thread/start")).toHaveLength(2);
    await client.close();
  });

  it("keeps the Remote Control invocation when refreshing for attached Desktop context", async () => {
    const first = nativeFixture();
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-remote-refresh-"));
    temporaryDirectories.add(directory);
    const local = await prepareLocalCodex({
      stockCodexPath: "/synthetic/remote-codex",
      arguments: ["app-server"],
      environment: { CODEX_HOME: path.join(directory, "home") },
      diagnosticOutput: new PassThrough(),
      deferStart: true,
      remoteControl: true,
      discoverOfficialCodex: async () => desktopDiscovery(null),
    });
    prepared.add(local);
    const scope = local.officialRuntimeScope;
    const client = new OfficialRuntimeClient({ scope, output: async () => {} });
    await client.initialize();
    await client.initializeProtocol({ clientInfo: { name: "fixture", version: "1" } });
    const turn = {
      threadId: "active-thread",
      turn: { id: "active-turn", status: "inProgress" },
    };
    first.notify({ method: "turn/started", params: turn });
    await vi.waitFor(() => expect(scope.owner.hasActiveWork).toBe(true));
    await configureStartup(local, {
      stockCodexPath: "/synthetic/desktop-codex",
      arguments: ["app-server", "--analytics-default-enabled"],
      environment: { BROWSER_USE_ACCESS_PIPE_PATH: "pipe-2" },
    });
    expect(first.stop).not.toHaveBeenCalled();
    expect(scope.owner.generation).toBe(1);

    first.notify({
      method: "turn/completed",
      params: { ...turn, turn: { ...turn.turn, status: "completed" } },
    });
    await vi.waitFor(() => expect(scope.owner.hasActiveWork).toBe(false));
    nativeFixture();
    await expect(client.request("thread/start", {})).resolves.toMatchObject({
      result: { thread: { id: "voice-thread" } },
    });
    expect(first.stop).toHaveBeenCalledOnce();
    expect(scope.owner.generation).toBe(2);
    expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        stockCodexPath: "/synthetic/remote-codex",
        arguments: ["app-server"],
        environment: expect.objectContaining({ BROWSER_USE_ACCESS_PIPE_PATH: "pipe-2" }),
      }),
    );
    await expect(client.request("thread/start", {})).resolves.toMatchObject({
      result: { thread: { id: "voice-thread" } },
    });
    expect(scope.owner.generation).toBe(2);
    expect(first.stop).toHaveBeenCalledOnce();
    expect(createOwnedLoopbackBackend).toHaveBeenCalledTimes(2);
    await client.close();
  });

  it("recovers the local backend so an existing client can explicitly retry voice startup", async () => {
    const first = nativeFixture();
    const local = await startLocal();
    await local.accountControl.refresh?.();
    const desktop = new OfficialRuntimeClient({
      scope: local.officialRuntimeScope,
      output: async () => {},
    });
    try {
      await desktop.initializeProtocol({
        clientInfo: { name: "codex_desktop", version: "synthetic" },
      });
      await desktop.request("thread/start", { cwd: "/synthetic" });
      const replacement = nativeFixture();
      first.crash();
      await vi.waitFor(() => expect(local.officialRuntimeScope.gate.phase).toBe("unavailable"));
      await expect(
        desktop.request("thread/realtime/start", { threadId: "voice-thread" }),
      ).rejects.toThrow("unavailable");
      await vi.waitFor(() => expect(local.officialRuntimeScope.gate.phase).toBe("ready"), {
        timeout: 3000,
      });
      expect(first.stop).toHaveBeenCalledOnce();
      expect(local.officialRuntimeScope.owner.generation).toBe(2);
      expect(
        replacement.requests.some((request) => request.method === "thread/realtime/start"),
      ).toBe(false);

      await expect(
        desktop.request("thread/realtime/start", { threadId: "voice-thread" }),
      ).resolves.toMatchObject({ result: {} });
      expect(replacement.requests.map((request) => request.method)).toEqual([
        "initialize",
        "initialized",
        "initialize",
        "initialized",
        "thread/resume",
        "thread/realtime/start",
      ]);
      expect(await local.accountControl.refresh?.()).toMatchObject({ phase: "ready" });
    } finally {
      await desktop.close();
    }
  });

  it("closes the owned backend when identity connection initialization fails", async () => {
    const f = nativeFixture();
    f.connect.mockRejectedValueOnce(new Error("Synthetic connection failure"));
    await expect(startLocal()).rejects.toThrow();
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.requests).toEqual([]);
  });

  it("prepares the native connection without prefetching identity, then reads it on demand", async () => {
    const f = nativeFixture();
    const local = await startLocal();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.requests.map((r) => r.method)).toEqual(["initialize", "initialized"]);
    expect(local.accountControl.snapshot()).toMatchObject({
      phase: "ready",
      currentAccountId: null,
      accounts: [],
    });
    const result = codexAccountListResultSchema.parse(await local.accountControl.refresh?.());
    expect(result).toMatchObject({
      phase: "ready",
      currentAccountId: "current",
      accounts: [{ accountId: "current", email: "current@example.com", planType: "pro" }],
    });
    expect(f.connect).toHaveBeenCalledOnce();
    expect(f.requests.map((r) => r.method)).toEqual(["initialize", "initialized", "account/read"]);
    expect(
      f.requests
        .filter((r) => r.method === "account/read")
        .every((r) => JSON.stringify(r.params) === JSON.stringify({ refreshToken: false })),
    ).toBe(true);
    await local.close();
    expect(f.stop).toHaveBeenCalledOnce();
    await expect(local.accountControl.refresh?.()).rejects.toThrow("unavailable");
  });

  it("projects native sign-out without restoring a saved identity or starting login", async () => {
    const f = nativeFixture();
    const local = await startLocal();
    await local.accountControl.refresh?.();
    f.signOut();
    expect(await local.accountControl.refresh?.()).toMatchObject({
      currentAccountId: null,
      accounts: [],
      phase: "ready",
    });
    expect(
      f.requests.every((r) =>
        ["initialize", "initialized", "account/read"].includes(String(r.method)),
      ),
    ).toBe(true);
    expect(f.connect).toHaveBeenCalledOnce();
  });

  it("finishes an in-flight account refresh before releasing Desktop registration", async () => {
    const fakeHome = await mkdtemp(path.join(os.tmpdir(), "codexhost-rc-refresh-"));
    temporaryDirectories.add(fakeHome);
    vi.stubEnv("HOME", fakeHome);
    vi.stubEnv("USERPROFILE", fakeHome);
    try {
      const startup = {
        stockCodexPath: "/synthetic/codex",
        arguments: ["app-server"],
        environment: {},
      };
      const local = await prepareLocalCodex({
        ...startup,
        diagnosticOutput: new PassThrough(),
        deferStart: true,
      });
      prepared.add(local);
      const desktop = new AbortController();
      await configureStartup(local, startup, desktop.signal);
      const backend = nativeFixture();
      const scope = local.officialRuntimeScope;
      await scope.start();
      const { stdout } = backend.connections[0]!;
      stdout.cork();
      const refresh = local.accountControl.refresh?.().catch((error: unknown) => error);
      await vi.waitFor(() => expect(backend.requests.at(-1)?.method).toBe("account/read"));
      expect(scope.gate.busy).toBe(false);
      desktop.abort();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(backend.stop).not.toHaveBeenCalled();
      stdout.uncork();
      expect(await refresh).toMatchObject({ phase: "ready" });
      await vi.waitFor(() => expect(backend.stop).toHaveBeenCalledOnce());
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([false, true])(
    "reconciles shared-home Remote Control without another request (active Turn=%s)",
    async (active) => {
      const fakeHome = await mkdtemp(path.join(os.tmpdir(), "codexhost-rc-attach-"));
      temporaryDirectories.add(fakeHome);
      vi.stubEnv("HOME", fakeHome);
      vi.stubEnv("USERPROFILE", fakeHome);
      try {
        const startup = {
          stockCodexPath: "/synthetic/codex",
          arguments: ["-c", "features.code_mode_host=true", "app-server"],
          environment: {},
        };
        const local = await prepareLocalCodex({
          ...startup,
          diagnosticOutput: new PassThrough(),
          deferStart: true,
        });
        prepared.add(local);
        const scope = local.officialRuntimeScope;
        const disabled = () =>
          vi.mocked(createOwnedLoopbackBackend).mock.lastCall?.[0].environment
            .CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED;
        const web = nativeFixture();
        await scope.start();
        expect(disabled()).toBe("1");
        const turn = { threadId: "shared", turn: { id: "turn", status: "inProgress" } };
        const beginWork = async (backend: ReturnType<typeof nativeFixture>) => {
          backend.notify({ method: "turn/started", params: turn });
          await vi.waitFor(() => expect(scope.owner.hasActiveWork).toBe(true));
        };
        const finishWork = (backend: ReturnType<typeof nativeFixture>) => {
          expect(backend.stop).not.toHaveBeenCalled();
          backend.notify({
            method: "turn/completed",
            params: { ...turn, turn: { ...turn.turn, status: "completed" } },
          });
        };
        if (active) await beginWork(web);
        const first = new AbortController();
        const desktop = nativeFixture();
        await configureStartup(local, startup, first.signal);
        if (active) {
          finishWork(web);
          await vi.waitFor(() => expect(scope.owner.generation).toBe(2));
        } else {
          await scope.start();
        }
        expect(web.stop).toHaveBeenCalledOnce();
        expect(disabled()).toBeUndefined();
        const second = new AbortController();
        await configureStartup(local, startup, second.signal);
        first.abort();
        await scope.refreshBeforeRequest();
        expect(desktop.stop).not.toHaveBeenCalled();
        await scope.stop();
        const restarted = nativeFixture();
        await scope.start();
        expect(disabled()).toBeUndefined();
        if (active) await beginWork(restarted);
        second.abort();
        if (active) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          finishWork(restarted);
        }
        await vi.waitFor(() => expect(restarted.stop).toHaveBeenCalledOnce());
        expect(scope.owner.running).toBe(false);
        nativeFixture();
        await scope.start();
        expect(disabled()).toBe("1");
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    ["direct Desktop", false, false, undefined, true],
    ["default ~/.codex", false, undefined, "1", false],
    ["default ~/.codex with remoteControl: false", false, false, "1", false],
    ["default ~/.codex with remoteControl: true", false, true, undefined, false],
    ["custom CODEX_HOME", true, undefined, undefined, false],
  ] as const)(
    "wires Remote Control disable env for %s",
    async (_label, customHome, remoteControl, disabled, directDesktop) => {
      nativeFixture();
      const fakeHome = await mkdtemp(path.join(os.tmpdir(), "codexhost-rc-env-"));
      temporaryDirectories.add(fakeHome);
      vi.stubEnv("HOME", fakeHome);
      vi.stubEnv("USERPROFILE", fakeHome);
      try {
        const local = await prepareLocalCodex({
          stockCodexPath: "/synthetic/codex",
          arguments: ["app-server"],
          environment: customHome ? { CODEX_HOME: path.join(fakeHome, "custom") } : {},
          diagnosticOutput: new PassThrough(),
          directDesktop,
          ...(remoteControl !== undefined ? { remoteControl } : {}),
        });
        prepared.add(local);
        expect(createOwnedLoopbackBackend).toHaveBeenCalledOnce();
        const env = vi.mocked(createOwnedLoopbackBackend).mock.lastCall?.[0].environment;
        expect(env?.CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED).toBe(disabled);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(["idle", "stoppedAfterEnoent"] as const)(
    "accepts Desktop context but only a Host-discovered replacement for a missing Remote Control binary (%s)",
    async (mode) => {
      const oldFiles = await runtimeFiles("rc-old");
      const newFiles = await runtimeFiles("rc-new");
      const first = nativeFixture();
      const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-rc-upgrade-"));
      temporaryDirectories.add(directory);
      let replacement: string | null = null;
      const local = await prepareLocalCodex({
        stockCodexPath: oldFiles.executable,
        arguments: ["app-server"],
        environment: { CODEX_HOME: path.join(directory, "home"), CODEXHOST_DATA_DIR: directory },
        diagnosticOutput: new PassThrough(),
        deferStart: true,
        remoteControl: true,
        discoverOfficialCodex: async () => desktopDiscovery(replacement),
      });
      prepared.add(local);
      await local.officialRuntimeScope.start();
      expect(local.officialRuntimeScope.owner.hasStartedSuccessfully).toBe(true);

      await rm(oldFiles.executable);
      if (mode === "stoppedAfterEnoent") {
        await local.officialRuntimeScope.stop();
        failNextLaunchWithEnoent();
        await expect(local.officialRuntimeScope.start()).rejects.toThrow("unavailable");
      }

      const configuration = {
        stockCodexPath: mode === "idle" ? process.execPath : path.join(directory, "codexhost-shim"),
        arguments: ["-c", "features.code_mode_host=true", "app-server"],
        environment: { BROWSER_USE_ACCESS_PIPE_PATH: "upgraded-pipe" },
      };
      await configureStartup(local, configuration);
      expect(local.codexRuntimeControl.currentStartup()).toMatchObject({
        stockCodexPath: oldFiles.executable,
        environment: configuration.environment,
      });
      replacement = newFiles.executable;
      nativeFixture();
      await configureStartup(local, configuration);
      if (mode === "idle") {
        expect(first.stop).toHaveBeenCalledOnce();
      }
      await local.officialRuntimeScope.start();
      expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
        expect.objectContaining({
          stockCodexPath: newFiles.executable,
          arguments: ["app-server"],
          environment: expect.objectContaining({ BROWSER_USE_ACCESS_PIPE_PATH: "upgraded-pipe" }),
        }),
      );
      expect(local.codexRuntimeControl.currentStartup().stockCodexPath).toBe(newFiles.executable);
    },
  );

  it("rediscovers and switches to an updated Desktop binary on ENOENT without restarting Host", async () => {
    const oldFiles = await runtimeFiles("enoent-old");
    const newFiles = await runtimeFiles("enoent-new");
    const diagnostics = new PassThrough();
    const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-enoent-recover-"));
    temporaryDirectories.add(directory);
    nativeFixture();
    const discoverOfficialCodex = vi.fn(async () => desktopDiscovery(newFiles.executable));
    const local = await prepareLocalCodex({
      stockCodexPath: oldFiles.executable,
      arguments: ["app-server"],
      environment: { CODEX_HOME: path.join(directory, "home"), CODEXHOST_DATA_DIR: directory },
      diagnosticOutput: diagnostics,
      deferStart: true,
      remoteControl: true,
      discoverOfficialCodex,
    });
    prepared.add(local);
    await local.officialRuntimeScope.start();
    await local.officialRuntimeScope.stop();
    await rm(oldFiles.executable);

    failNextLaunchWithEnoent();
    nativeFixture();
    await expect(local.officialRuntimeScope.start()).resolves.toBeUndefined();
    expect(discoverOfficialCodex).toHaveBeenCalledOnce();
    expect(createOwnedLoopbackBackend).toHaveBeenLastCalledWith(
      expect.objectContaining({ stockCodexPath: newFiles.executable }),
    );
    expect(local.codexRuntimeControl.currentStartup()).toMatchObject({
      stockCodexPath: newFiles.executable,
      fromDesktop: true,
    });
    const log = diagnostics.read()?.toString() ?? "";
    expect(log).toContain("refreshed official Codex executable after missing binary");
    expect(log).not.toContain(newFiles.executable);

    // Clearing a missing path during an upgrade gap must still allow lazy rediscovery on start().
    await local.officialRuntimeScope.stop();
    const { revision } = local.codexRuntimeControl.currentStartup();
    await expect(local.codexRuntimeControl.applyDiscoveredExecutable("")).resolves.toEqual({
      applied: true,
      revision: revision + 1,
    });
    expect(local.codexRuntimeControl.currentStartup().stockCodexPath).toBe("");
    discoverOfficialCodex.mockResolvedValueOnce(desktopDiscovery(null));
    nativeFixture();
    vi.useFakeTimers();
    try {
      await expect(local.officialRuntimeScope.start()).rejects.toThrow("unavailable");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(local.officialRuntimeScope.gate.phase).toBe("ready");
      expect(local.codexRuntimeControl.currentStartup()).toMatchObject({
        stockCodexPath: newFiles.executable,
        fromDesktop: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
