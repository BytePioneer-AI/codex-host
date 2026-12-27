import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { FakeHarnessAdapter } from "@codexhost/harness-adapter/testing";
import { MappingStore } from "@codexhost/mapping-store";
import { HostClientChannel } from "@codexhost/desktop-control";
import {
  CONSOLE_OPEN_METHOD,
  DESKTOP_SHELL_OPEN_METHOD,
  HOST_EXTENSIONS_RPC,
  RELATED_THREADS_HOST_READ_METHOD,
  encodeHarnessPluginRoute,
  harnessIdSchema,
  hostThreadIdSchema,
  THREAD_TREE_WATCH_METHOD,
  THREAD_TREE_SNAPSHOT_METHOD,
  threadTreeWatchResultSchema,
} from "@codexhost/shared-contracts";
import { OfficialRuntimeClient } from "../src/codex-runtime/official-runtime-scope.js";
import { PINNED_THREAD_SECTION_ID } from "../src/external-thread-pins.js";
import type { JsonObject } from "@codexhost/protocol-core";
import { AppServerHost } from "../src/app-server-host.js";
import { SharedThreadOwner } from "../src/shared-thread-owner.js";
import { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import {
  connectLocalSharedHost,
  connectLocalSharedExternalHost,
  runLocalDesktopBridge,
} from "../src/local-shared-host.js";
import {
  CODEX_RUNTIME_REMOVED_MESSAGE,
  CodexRuntimeFilesRemovedError,
} from "../src/codex-runtime/backend-files.js";
import { startClientChannelServer } from "../src/client-channel-server.js";
import { runSharedHostService } from "../src/shared-host-service.js";
import { sharedHostDesktop } from "../src/shared-host-desktop.js";
import { prepareLocalCodex } from "../src/native-account-host.js";
import { ModelPriceCatalog } from "../src/model-prices.js";
import { readNativeWorkspaceSnapshot } from "../src/native-workspace-snapshot.js";
import { resolveDelegatedProjectId } from "../src/delegation-project.js";
import {
  createFixture,
  JsonLineCollector,
  writeRequest,
  stopFixture,
} from "./app-server-host-fixture.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

async function setup(
  desktopSession?: Parameters<typeof startClientChannelServer>[0]["desktopSession"],
  environment: NodeJS.ProcessEnv = {},
) {
  const root = mkdtempSync(path.join(tmpdir(), "local-shared-owner-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new MappingStore({ directory: path.join(root, "mapping-store") });
  await store.initialize();
  const owner = new SharedThreadOwner();
  const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
  const host = new AppServerHost({
    stockCodexPath: "/unused",
    arguments: [],
    externalOnly: true,
    environment: {
      HOME: root,
      CODEX_HOME: path.join(root, ".codex"),
      CODEXHOST_DATA_DIR: root,
      ...environment,
    },
    desktopInput: owner.input,
    desktopOutput: owner.output,
    diagnosticOutput: new PassThrough(),
    mappingStore: store,
    externalAdapters: new Map([["pi", adapter]]),
  });
  const running = host.run();
  cleanup.push(async () => {
    host.close();
    owner.close();
    await running;
    owner.output.end();
  });
  const stop = vi.fn();
  const server = await startClientChannelServer({
    target: host,
    environment: { CODEXHOST_DATA_DIR: root },
    owner: "service",
    externalSession: (streams) => owner.createSession(streams),
    shutdown: { runningTasks: () => new Set(host.runningThreadIds()).size, stop },
    desktopSession: desktopSession ?? ((streams) => owner.createSession(streams)),
  });
  cleanup.push(() => server.close());
  const web = new HostClientChannel(path.join(root, "client-hosts"), server.descriptor);
  cleanup.push(() => web.close());
  await web.start();
  function gui() {
    const bridge = new SharedThreadBridge({
      connect: () =>
        connectLocalSharedHost({ launcher: "/unused", runtime: "/unused", dataDirectory: root }),
      delegateCreates: true,
      diagnose: () => undefined,
    });
    const viewer = createFixture({
      sharedThreads: bridge,
      mappingStore: store,
      closeMappingStoreOnExit: false,
      externalAdapters: new Map(),
    });
    const official = new JsonLineCollector(viewer.official.stdin);
    viewer.official.stdin.on("data", () => {
      for (const request of official.messages.splice(0))
        viewer.official.stdout.write(
          JSON.stringify({ id: request.id, result: { data: [], nextCursor: null } }) + "\n",
        );
    });
    cleanup.push(() => stopFixture(viewer));
    return { viewer, bridge };
  }
  return { root, owner, adapter, host, server, web, store, gui, stop };
}

it("reads a related side chat through the shared owner from Web and Desktop", async () => {
  const { web, adapter, gui } = await setup();
  const model = encodeHarnessPluginRoute({ harnessId: harnessIdSchema.parse("pi") });
  const parent = await web.request<{ thread: { id: string } }>("thread/start", {
    model,
    cwd: "/synthetic",
    historyMode: "paginated",
  });
  const parentId = parent.thread.id;
  const child = await web.request<{ thread: { id: string } }>("thread/fork", {
    threadId: parentId,
    attachToSource: true,
    excludeTurns: true,
  });
  const childId = child.thread.id;
  await web.request("turn/start", {
    threadId: childId,
    input: [{ type: "text", text: "Side input" }],
  });
  const session = adapter.sessions[1]!;
  session.appendText("Only the owner has this live reply");
  const target = { mode: "readHistory", parentId, childId, kind: "sidechat" };
  await vi.waitFor(async () => {
    const page = await web.request(RELATED_THREADS_HOST_READ_METHOD, target);
    expect(JSON.stringify(page)).toContain("Only the owner has this live reply");
  });

  const { viewer } = gui();
  await viewer.ready;
  const fromDesktop = await viewer.host.handleClientRequest(
    RELATED_THREADS_HOST_READ_METHOD,
    target,
  );
  expect(fromDesktop).toMatchObject({ result: { owner: "external", bodyAvailable: true } });
  expect(JSON.stringify(fromDesktop)).toContain("Only the owner has this live reply");
  session.succeedTurn();
});
it("lists Host extensions through the local shared Host client channel", async () => {
  const { web } = await setup();
  await expect(web.request(HOST_EXTENSIONS_RPC.list, {})).resolves.toMatchObject({
    configuration: { revision: 0, enabled: [] },
    extensions: [],
  });
});

it("rejects extension management through the SSH-managed shared Host client channel", async () => {
  const { web } = await setup(undefined, { CODEXHOST_REMOTE_SSH_MANAGED: "1" });
  await expect(web.request(HOST_EXTENSIONS_RPC.list, {})).rejects.toMatchObject({
    code: -32601,
    message: "Extension management is only available on the local Host",
  });
});

it("keeps unlisted Desktop methods unavailable on the shared Host", async () => {
  const { owner } = await setup();
  const desktop = owner.connect();
  cleanup.push(() => desktop.close());
  for (const method of [CONSOLE_OPEN_METHOD, "codexhost/extensions/unknown"]) {
    await expect(desktop.request(method, {})).resolves.toMatchObject({
      error: { code: -32601, message: "Method is unavailable on the shared Thread service" },
    });
  }
});

it("returns an actionable failure when authenticated Desktop admission finds a removed runtime", async () => {
  const register = vi.fn();
  const connected = new Set<AppServerHost>();
  const running = new Set<Promise<number>>();
  const f = await setup((streams, request) => {
    expect(request.headers["x-codexhost-desktop-context"]).toBeTypeOf("string");
    return sharedHostDesktop(
      {
        environment: { CODEXHOST_DATA_DIR: f.root },
        runtimeUrl: import.meta.url,
        stockCodex: path.join(f.root, "codex.exe"),
        official,
        owner: f.owner,
        store: f.store,
        prices: new ModelPriceCatalog({
          directory: path.join(f.root, "prices"),
          diagnose: () => {},
        }),
        delegation: () => undefined,
        register,
        connected,
        running,
      },
      streams,
      request,
    );
  });
  const official = await prepareLocalCodex({
    stockCodexPath: path.join(f.root, "codex.exe"),
    arguments: ["app-server"],
    environment: { CODEX_HOME: path.join(f.root, "native-home"), CODEXHOST_DATA_DIR: f.root },
    diagnosticOutput: new PassThrough(),
    deferStart: true,
  });
  vi.spyOn(official, "configureStartup").mockRejectedValue(new CodexRuntimeFilesRemovedError());
  const stdin = vi.spyOn(process.stdin, "pipe").mockImplementation((destination) => destination);
  const pause = vi.spyOn(process.stdin, "pause");
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const result = await runLocalDesktopBridge(
      {
        CODEXHOST_LAUNCHER_EXECUTABLE: path.join(f.root, "unused-launcher"),
        CODEXHOST_DATA_DIR: f.root,
      },
      path.join(f.root, "unused-runtime.mjs"),
      path.join(f.root, "codex.exe"),
      ["app-server"],
    );
    expect(result).toBe(1);
    expect(pause).toHaveBeenCalled();
    expect(stderr.mock.calls.map(([message]) => String(message)).join("")).toContain(
      CODEX_RUNTIME_REMOVED_MESSAGE,
    );
    expect(f.stop).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    expect(connected.size).toBe(0);
    expect(running.size).toBe(0);
    await expect(f.web.request("thread/list", {})).resolves.toMatchObject({ data: [] });
  } finally {
    stdin.mockRestore();
    pause.mockRestore();
    stderr.mockRestore();
    await official.close();
  }
});

it.each([true, false])("forwards current Desktop runtime context (%s)", async (enabled) => {
  const pipe = path.join(tmpdir(), "codex-app-tools-synthetic.sock");
  const desktopContext = {
    CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "native-desktop-fixture",
    BROWSER_USE_ACCESS_EXECUTOR_ID: "synthetic-executor",
    BROWSER_USE_ACCESS_PIPE_PATH: path.join(tmpdir(), "browser-access-synthetic.sock"),
    BROWSER_USE_ACCESS_VERIFYING_IDENTITY: "synthetic-verifying-identity",
    CODEXHOST_DESKTOP_BROWSER_MCP_ARGUMENTS: "[]",
  };
  const f = await setup((streams, request) =>
    sharedHostDesktop(
      {
        environment: {
          CODEXHOST_DATA_DIR: f.root,
          CODEXHOST_SYSTEM_HTTP_PROXY: "service-marker",
          ...Object.fromEntries(
            Object.keys(desktopContext).map((key) => [key, "stale-service-value"]),
          ),
        },
        runtimeUrl: import.meta.url,
        stockCodex: path.join(f.root, "codex.exe"),
        official,
        owner: f.owner,
        store: f.store,
        prices: new ModelPriceCatalog({
          directory: path.join(f.root, "prices"),
          diagnose: () => {},
        }),
        delegation: () => undefined,
        register: () => undefined,
        connected: new Set<AppServerHost>(),
        running: new Set<Promise<number>>(),
      },
      streams,
      request,
    ),
  );
  const official = await prepareLocalCodex({
    stockCodexPath: path.join(f.root, "codex.exe"),
    arguments: ["app-server"],
    environment: { CODEX_HOME: path.join(f.root, "native-home"), CODEXHOST_DATA_DIR: f.root },
    diagnosticOutput: new PassThrough(),
    deferStart: true,
  });
  const configured: NodeJS.ProcessEnv[] = [];
  vi.spyOn(official, "configureStartup").mockImplementation(async ({ environment }) => {
    configured.push(environment);
    // Stop after admission; only the forwarded startup environment matters here.
    throw new CodexRuntimeFilesRemovedError();
  });
  const stdin = vi.spyOn(process.stdin, "pipe").mockImplementation((destination) => destination);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await runLocalDesktopBridge(
      {
        CODEXHOST_LAUNCHER_EXECUTABLE: path.join(f.root, "unused-launcher"),
        CODEXHOST_DATA_DIR: f.root,
        CODEX_APP_TOOLS_PIPE_PATH: pipe,
        ...(enabled ? desktopContext : {}),
        BROWSER_USE_ACCESS_UNRELATED: "must-not-cross",
        CODEXHOST_SYSTEM_HTTP_PROXY: "desktop-marker",
        CODEXHOST_SYSTEM_HTTPS_PROXY: "desktop-only",
        CODEX_UNRELATED_CLIENT_SETTING: "must-not-cross",
        NODE_OPTIONS: "must-not-cross",
        UNRELATED_DESKTOP_SECRET: "must-not-cross",
      },
      path.join(f.root, "unused-runtime.mjs"),
      path.join(f.root, "codex.exe"),
      ["app-server"],
    );
    expect(configured).toHaveLength(1);
    expect(configured[0]?.CODEX_APP_TOOLS_PIPE_PATH).toBe(pipe);
    expect(configured[0]?.CODEXHOST_SYSTEM_HTTP_PROXY).toBe("service-marker");
    expect(configured[0]).not.toHaveProperty("CODEXHOST_SYSTEM_HTTPS_PROXY");
    for (const [key, value] of Object.entries(desktopContext)) {
      if (enabled) expect(configured[0]?.[key]).toBe(value);
      else expect(configured[0]).not.toHaveProperty(key);
    }
    expect(configured[0]).not.toHaveProperty("BROWSER_USE_ACCESS_UNRELATED");
    expect(configured[0]).not.toHaveProperty("CODEX_UNRELATED_CLIENT_SETTING");
    expect(configured[0]).not.toHaveProperty("NODE_OPTIONS");
    expect(configured[0]).not.toHaveProperty("UNRELATED_DESKTOP_SECRET");
  } finally {
    stdin.mockRestore();
    stderr.mockRestore();
    await official.close();
  }
});

it("forwards Windows Desktop browser MCP arguments through the local bridge", async () => {
  const f = await setup((streams, request) =>
    sharedHostDesktop(
      {
        environment: { CODEXHOST_DATA_DIR: f.root },
        runtimeUrl: import.meta.url,
        stockCodex: path.join(f.root, "codex.exe"),
        official,
        owner: f.owner,
        store: f.store,
        prices: new ModelPriceCatalog({
          directory: path.join(f.root, "prices"),
          diagnose: () => {},
        }),
        delegation: () => undefined,
        register: () => undefined,
        connected: new Set<AppServerHost>(),
        running: new Set<Promise<number>>(),
      },
      streams,
      request,
    ),
  );
  const official = await prepareLocalCodex({
    stockCodexPath: path.join(f.root, "codex.exe"),
    arguments: ["app-server"],
    environment: { CODEX_HOME: path.join(f.root, "native-home"), CODEXHOST_DATA_DIR: f.root },
    diagnosticOutput: new PassThrough(),
    deferStart: true,
  });
  const configured: NodeJS.ProcessEnv[] = [];
  vi.spyOn(official, "configureStartup").mockImplementation(async ({ environment }) => {
    configured.push(environment);
    throw new CodexRuntimeFilesRemovedError();
  });

  const localAppData = path.join(f.root, "local-app-data");
  const cuaBin = path.join(
    localAppData,
    "OpenAI",
    "Codex",
    "runtimes",
    "cua_node",
    "f16c2a9e4b7d4031",
    "bin",
  );
  const wrapper = path.join(f.root, "libexec", "codexhost-node-repl.exe");
  const codexHome = path.join(f.root, "native-home");
  const pluginDirectory = path.join(
    codexHome,
    "plugins",
    "cache",
    "openai-bundled",
    "codex-app-tools",
    "26.1209.22210",
  );
  mkdirSync(cuaBin, { recursive: true });
  mkdirSync(path.dirname(wrapper), { recursive: true });
  mkdirSync(path.join(pluginDirectory, "scripts"), { recursive: true });
  writeFileSync(path.join(cuaBin, "node.exe"), "");
  writeFileSync(path.join(cuaBin, "node_repl.exe"), "");
  writeFileSync(wrapper, "");
  writeFileSync(path.join(pluginDirectory, "scripts", "launch_codex_app_tools_mcp.cmd"), "");
  writeFileSync(path.join(pluginDirectory, "server.mjs"), "");
  const servers = [
    {
      name: "cua_repl",
      enabled: true,
      transport: {
        type: "stdio",
        command: path.join(cuaBin, "node_repl.exe"),
        args: [],
        env: {
          NODE_REPL_NODE_PATH: path.join(cuaBin, "node.exe"),
          NODE_REPL_TRUSTED_SERVICES: "{}",
        },
        env_vars: [
          "BROWSER_USE_ACCESS_EXECUTOR_ID",
          "BROWSER_USE_ACCESS_PIPE_PATH",
          "BROWSER_USE_ACCESS_VERIFYING_IDENTITY",
          "CODEX_WINDOWS_REGISTERED_CORE",
        ],
        cwd: null,
      },
      startup_timeout_sec: null,
      tool_timeout_sec: null,
    },
    {
      name: "codex_app",
      enabled: true,
      transport: {
        type: "stdio",
        command: "cmd.exe",
        cwd: pluginDirectory,
        args: [
          "/d",
          "/s",
          "/c",
          "call",
          "./scripts/launch_codex_app_tools_mcp.cmd",
          "./server.mjs",
        ],
        env: {},
        env_vars: ["CODEX_APP_TOOLS_PIPE_PATH", "CODEX_MCP_NODE_PATH"],
      },
      startup_timeout_sec: 10,
      tool_timeout_sec: 3600,
    },
  ];
  const fixture = path.join(f.root, "list-mcp.cjs");
  writeFileSync(
    fixture,
    `const servers = ${JSON.stringify(servers)};\n` +
      "process.stdout.write(JSON.stringify(servers));\nprocess.exit(0);\n",
  );
  const stdin = vi.spyOn(process.stdin, "pipe").mockImplementation((destination) => destination);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    await runLocalDesktopBridge(
      {
        ...process.env,
        CODEXHOST_LAUNCHER_EXECUTABLE: path.join(f.root, "bin", "codexhost.exe"),
        CODEXHOST_DATA_DIR: f.root,
        CODEX_HOME: codexHome,
        LOCALAPPDATA: localAppData,
        CODEX_APP_TOOLS_PIPE_PATH: "fixture-app-tools-pipe",
        BROWSER_USE_ACCESS_EXECUTOR_ID: "fixture-executor",
        BROWSER_USE_ACCESS_PIPE_PATH: "fixture-browser-pipe",
        BROWSER_USE_ACCESS_VERIFYING_IDENTITY: "fixture-identity",
        NODE_OPTIONS: `--require ${JSON.stringify(fixture)}`,
      },
      path.join(f.root, "app", "host-runtime.mjs"),
      process.execPath,
      ["app-server"],
      "win32",
    );
    expect(configured).toHaveLength(1);
    const overrides = String(configured[0]?.CODEXHOST_DESKTOP_BROWSER_MCP_ARGUMENTS ?? "");
    expect(overrides).toContain("mcp_servers.cua_repl.command");
    expect(overrides).toContain("mcp_servers.codex_app.command");
    expect(configured[0]?.BROWSER_USE_ACCESS_PIPE_PATH).toBe("fixture-browser-pipe");
    expect(configured[0]?.CODEX_APP_TOOLS_PIPE_PATH).toBe("fixture-app-tools-pipe");
  } finally {
    stdin.mockRestore();
    stderr.mockRestore();
    await official.close();
  }
});

// Installed Desktops reach the shared Host service; the CodexHost window is opened there.
it.skipIf(process.platform === "win32")(
  "opens the CodexHost window from a shared Host Desktop session",
  async () => {
    const f = await setup();
    const runtime = path.join(f.root, "app", "host-runtime.mjs");
    mkdirSync(path.dirname(runtime), { recursive: true });
    writeFileSync(
      path.join(f.root, "app", "codexhost-distribution.json"),
      JSON.stringify({
        schemaVersion: 1,
        version: "0.29.2",
        distribution: "installer",
        target: "macos-arm64",
      }),
    );
    const launcherArguments = path.join(f.root, "launcher-arguments");
    const launcher = path.join(f.root, "codexhost");
    writeFileSync(launcher, `#!/bin/sh\nprintf '%s\\n' "$@" > '${launcherArguments}'\n`, {
      mode: 0o700,
    });
    const official = await prepareLocalCodex({
      stockCodexPath: path.join(f.root, "codex.exe"),
      arguments: ["app-server"],
      environment: { CODEX_HOME: path.join(f.root, "native-home"), CODEXHOST_DATA_DIR: f.root },
      diagnosticOutput: new PassThrough(),
      deferStart: true,
    });
    cleanup.push(() => official.close());
    const input = new PassThrough();
    const output = new PassThrough();
    const replies = new JsonLineCollector(output);
    const session = sharedHostDesktop(
      {
        environment: {
          CODEXHOST_DATA_DIR: f.root,
          CODEXHOST_LAUNCHER_EXECUTABLE: launcher,
          CODEXHOST_HOST_RUNTIME_PATH: runtime,
        },
        runtimeUrl: import.meta.url,
        stockCodex: path.join(f.root, "codex.exe"),
        official,
        owner: f.owner,
        store: f.store,
        prices: new ModelPriceCatalog({
          directory: path.join(f.root, "prices"),
          diagnose: () => {},
        }),
        delegation: () => undefined,
        register: () => undefined,
        connected: new Set<AppServerHost>(),
        running: new Set<Promise<number>>(),
      },
      { input, output, diagnosticOutput: new PassThrough() },
    );
    const running = session.run();
    cleanup.push(async () => {
      session.close();
      await running;
    });
    writeRequest(input, { id: 1, method: DESKTOP_SHELL_OPEN_METHOD, params: {} });
    await expect(replies.waitFor((message) => message.id === 1, 10_000)).resolves.toMatchObject({
      id: 1,
      result: {},
    });
    expect(readFileSync(launcherArguments, "utf8")).toBe("app\n");
  },
);

it("SSH and local clients create and resume the same external sessions across separate stores", async () => {
  const { root, web, adapter, store } = await setup();
  const bridge = new SharedThreadBridge({
    connect: () =>
      connectLocalSharedExternalHost({
        launcher: "/unused",
        runtime: "/unused",
        dataDirectory: root,
      }),
    delegateCreates: true,
    diagnose: () => undefined,
  });
  const remote = createFixture({ externalOnly: true, sharedThreads: bridge });
  cleanup.push(() => stopFixture(remote));
  const model = encodeHarnessPluginRoute({ harnessId: harnessIdSchema.parse("pi") });
  const local = await web.request<{ thread: { id: string } }>("thread/start", {
    cwd: "/synthetic",
    model,
  });
  writeRequest(remote.desktopInput, { id: 1, method: "thread/list", params: {} });
  expect(await remote.collector.waitFor((m) => m.id === 1)).toMatchObject({
    result: { data: [{ id: local.thread.id }] },
  });
  writeRequest(remote.desktopInput, {
    id: 2,
    method: "thread/start",
    params: { request: { cwd: "/synthetic", model }, daybreakProgramPropagationEnrolled: false },
  });
  const created = await remote.collector.waitFor((m) => m.id === 2);
  expect(created).toMatchObject({ result: { thread: { modelProvider: "codexhost" } } });
  const id = ((created.result as JsonObject).thread as JsonObject).id as string;
  expect(await web.request("thread/list", {})).toMatchObject({
    data: expect.arrayContaining([expect.objectContaining({ id })]),
  });
  expect((await store.listThreads()).map((t) => t.hostThreadId)).toContain(id);
  expect(await remote.mappingStore.listThreads()).toHaveLength(0);
  writeRequest(remote.desktopInput, {
    id: 3,
    method: "thread/resume",
    params: { threadId: local.thread.id },
  });
  expect(await remote.collector.waitFor((m) => m.id === 3)).toMatchObject({
    result: { thread: { id: local.thread.id } },
  });
  expect(adapter.sessions).toHaveLength(2);
});

it.each(["Web", "Desktop"])(
  "%s may join first; viewers share one execution and one writable store",
  async (first) => {
    const { web, store, adapter, gui, server } = await setup();
    const { viewer, bridge } = gui();
    await viewer.ready;
    await bridge.list({});
    const model = encodeHarnessPluginRoute({ harnessId: harnessIdSchema.parse("pi") });
    let threadId: string;
    if (first === "Web") {
      const result = await web.request<{ thread: { id: string } }>("thread/start", {
        model,
        cwd: "/synthetic",
      });
      threadId = result.thread.id;
    } else {
      writeRequest(viewer.desktopInput, {
        id: 30,
        method: "thread/start",
        params: { model, cwd: "/synthetic" },
      });
      const reply = await viewer.collector.waitFor((message) => message.id === 30);
      expect(reply.error).toBeUndefined();
      threadId = ((reply.result as JsonObject).thread as JsonObject).id as string;
    }
    await web.request("turn/start", {
      threadId,
      input: [{ type: "text", text: "shared input" }],
      clientUserMessageId: "one-input",
    });
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
    const session = adapter.sessions[0];
    if (!session) throw new Error("Missing canonical Session");
    session.appendText("still running");
    await viewer.collector.waitFor((message) => message.method === "item/agentMessage/delta");
    expect(await viewer.mappingStore.listThreads()).toEqual(await store.listThreads());
    expect(viewer.mappingStore).toBe(store);
    await expect(web.request("codexhost/private/store", {})).rejects.toThrow("not available");
    // Closing Desktop does not close the canonical Session or terminate its Turn.
    viewer.host.close();
    await viewer.running;
    web.close();
    session.appendText(" after both viewers closed");
    session.succeedTurn();
    const reconnect = new HostClientChannel(path.dirname(server.descriptorPath), server.descriptor);
    cleanup.push(() => reconnect.close());
    await reconnect.start();
    await vi.waitFor(async () =>
      expect(JSON.stringify((await reconnect.snapshot(threadId)).turnsPage)).toContain(
        "after both viewers closed",
      ),
    );
    expect(adapter.sessions).toHaveLength(1);
    expect(await store.listThreads()).toHaveLength(1);
  },
);

it("projects the shared owner's Turn state without forwarding owner subscription IDs", async () => {
  const { web, adapter, store, gui } = await setup();
  const { viewer, bridge } = gui();
  await viewer.ready;
  const native = vi
    .spyOn(OfficialRuntimeClient.prototype, "request")
    .mockImplementation(async (method, params): Promise<JsonObject> => {
      if (method === "threadSection/list")
        return {
          result: {
            data: [{ id: PINNED_THREAD_SECTION_ID, name: "Pinned", appearance: null }],
            nextCursor: null,
          },
        };
      if (method === "thread/read") {
        if (typeof params.threadId !== "string") throw new Error("Missing native Thread ID");
        return { result: { thread: { id: params.threadId, status: { type: "notLoaded" } } } };
      }
      return { result: { data: [], nextCursor: null } };
    });
  try {
    const { thread } = await web.request<{ thread: { id: string } }>("thread/start", {
      model: encodeHarnessPluginRoute({ harnessId: harnessIdSchema.parse("pi") }),
      cwd: "/synthetic",
    });
    const child = hostThreadIdSchema.parse(thread.id);
    await store.createDelegation({
      delegationId: hostThreadIdSchema.parse("delegated"),
      parentHostThreadId: hostThreadIdSchema.parse("native-parent"),
      childHostThreadId: child,
      taskDigest: "a".repeat(64),
      sourceHarnessId: harnessIdSchema.parse("codex"),
      targetHarnessId: harnessIdSchema.parse("pi"),
    });
    writeRequest(viewer.desktopInput, { id: 99, method: THREAD_TREE_WATCH_METHOD, params: {} });
    const { subscriptionId, snapshot } = threadTreeWatchResultSchema.parse(
      (await viewer.collector.waitFor((m) => m.id === 99)).result,
    );
    let revision = snapshot.revision;
    const next = async (status: string) => {
      const msg = await viewer.collector.waitFor((m) => {
        if (m.method !== THREAD_TREE_SNAPSHOT_METHOD) return false;
        const result = threadTreeWatchResultSchema.parse(m.params);
        return (
          result.subscriptionId === subscriptionId &&
          result.snapshot.revision > revision &&
          result.snapshot.nodes[child]?.status === status
        );
      });
      revision = threadTreeWatchResultSchema.parse(msg.params).snapshot.revision;
    };
    await web.request("turn/start", {
      threadId: child,
      input: [{ type: "text", text: "A shared Turn" }],
    });
    await next("running");
    const session = adapter.sessions[0];
    if (!session) throw new Error("Missing shared Session");
    session.succeedTurn();
    await next("idle");
    bridge.close();
    await next("unknown");
    expect(
      viewer.collector.messages
        .filter((m) => m.method === THREAD_TREE_SNAPSHOT_METHOD)
        .map((m) => threadTreeWatchResultSchema.parse(m.params).subscriptionId),
    ).toEqual(expect.arrayContaining([subscriptionId]));
    expect(
      new Set(
        viewer.collector.messages
          .filter((m) => m.method === THREAD_TREE_SNAPSHOT_METHOD)
          .map((m) => threadTreeWatchResultSchema.parse(m.params).subscriptionId),
      ),
    ).toEqual(new Set([subscriptionId]));
  } finally {
    native.mockRestore();
  }
});

it.each([0, 2])("shutdown reports %i running tasks before stopping", async (count) => {
  const { root, web, adapter, stop } = await setup();
  for (let index = 0; index < count; index += 1) {
    const { thread } = await web.request<{ thread: { id: string } }>("thread/start", {
      model: encodeHarnessPluginRoute({ harnessId: harnessIdSchema.parse("pi") }),
      cwd: root,
    });
    await web.request("turn/start", {
      threadId: thread.id,
      input: [{ type: "text", text: `running task ${index + 1}` }],
    });
  }
  if (count > 0) {
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(count));
  }
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    expect(await runSharedHostService(["--data", root, "--stop"], {}, import.meta.url)).toBe(0);
    expect(stdout).toHaveBeenCalledWith(
      count > 0
        ? `Shared Host stopped; interrupted ${count} running task(s)\n`
        : "Shared Host stopped\n",
    );
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
  } finally {
    stdout.mockRestore();
  }
});

it("prints only stopped for an old Host response without a task count", async () => {
  const { root } = await setup();
  const fetch = globalThis.fetch;
  const request = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (String(input).endsWith("/v1/shutdown"))
      return Promise.resolve(Response.json({ result: { stopping: true } }));
    return fetch(input, init);
  });
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    expect(await runSharedHostService(["--data", root, "--stop"], {}, import.meta.url)).toBe(0);
    expect(stdout).toHaveBeenCalledWith("Shared Host stopped\n");
  } finally {
    request.mockRestore();
    stdout.mockRestore();
  }
});

it("reads projects and pins with no Desktop and never rewrites native metadata", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "workspace-snapshot-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const environment = { CODEX_HOME: root };
  expect(await readNativeWorkspaceSnapshot(environment)).toEqual({
    projects: [],
    assignments: {},
    projectless: [],
    pinned: [],
  });
  mkdirSync(root, { recursive: true });
  const file = path.join(root, ".codex-global-state.json");
  const selected = { id: "selected", name: "Project", rootPaths: ["/real/project"] };
  const first = { id: "first", name: "First", rootPaths: ["/first"] };
  const hidden = { id: "hidden", name: "Hidden", rootPaths: ["/other"] };
  const foreign = { id: "foreign", name: "Foreign", rootPaths: ["/foreign"] };
  const state = {
    "project-order": ["remote-project", "first", "selected", "first"],
    "local-projects": { a: selected, b: hidden, c: first, duplicate: hidden, foreign },
    "thread-project-assignments": {
      thread: { projectKind: "local", projectId: "selected" },
      remote: { projectKind: "remote", projectId: "remote" },
    },
    "projectless-thread-ids": ["unselected"],
    "pinned-thread-ids": ["thread"],
    privateData: "must not be projected",
  };
  const text = JSON.stringify(state);
  writeFileSync(file, text);
  expect(await readNativeWorkspaceSnapshot(environment)).toEqual({
    projects: [first, selected],
    assignments: { thread: "selected" },
    projectless: ["unselected"],
    pinned: [],
  });
  expect(readFileSync(file, "utf8")).toBe(text);
  // Desktop keeps project members of custom sections only in the signed-in owner's atoms.
  const sections = (entries: unknown) => ({
    "sidebar-custom-sections-v3": {
      account: { sections: entries, collapsedSectionIds: [], sectionOrder: [] },
    },
  });
  const sectioned = {
    ...state,
    "electron-renderer-content-owner": "owner",
    "electron-owner-atoms:previous-owner": sections([
      { id: "old", name: "Old", hostSectionIds: { local: "stale" }, itemKeys: ["codex:project:a"] },
    ]),
    "electron-owner-atoms:owner": sections([
      { hostSectionIds: { local: "official-papers" }, itemKeys: [] },
      {
        id: "papers",
        name: "Papers",
        hostSectionIds: { local: "official-papers" },
        itemKeys: [
          "codex:project:selected",
          "codex:thread:local:thread",
          "chatgpt:project:g-p-cloud",
          "codex:project:first",
        ],
      },
      {
        id: "remote",
        name: "Remote",
        hostSectionIds: { "remote-control:env": "remote-section" },
        itemKeys: ["codex:project:hidden"],
      },
      { hostSectionIds: { local: "malformed" }, itemKeys: null },
      { hostSectionIds: { local: "unknown-items" }, itemKeys: [null] },
      { hostSectionIds: { local: "empty" }, itemKeys: [] },
      {
        id: "threads",
        name: "Threads",
        hostSectionIds: { local: "official-threads" },
        itemKeys: ["codex:thread:local:thread"],
      },
    ]),
  };
  writeFileSync(file, JSON.stringify(sectioned));
  expect((await readNativeWorkspaceSnapshot(environment)).sectionProjects).toEqual({
    "official-papers": ["selected", "first"],
    "official-threads": [],
    empty: [],
  });
  writeFileSync(
    file,
    JSON.stringify({ ...sectioned, "electron-owner-atoms:owner": sections("reshaped") }),
  );
  expect(await readNativeWorkspaceSnapshot(environment)).toEqual({
    projects: [first, selected],
    assignments: { thread: "selected" },
    projectless: ["unselected"],
    pinned: [],
  });
  const migrated = {
    ...state,
    "app-server-project-id-by-legacy-project-id-by-host": {
      [`local:${path.resolve(root)}`]: {
        hidden: "native-hidden",
        first: "native-first",
        selected: "native-selected",
      },
      "remote-ssh:other": { foreign: "native-foreign" },
    },
  };
  writeFileSync(file, JSON.stringify(migrated));
  expect((await readNativeWorkspaceSnapshot(environment)).projects).toEqual([
    first,
    selected,
    hidden,
  ]);
  const native = { id: "native-selected", name: "Native renamed", rootPaths: selected.rootPaths };
  expect(await readNativeWorkspaceSnapshot(environment, [native])).toEqual({
    projects: [native],
    nativeProjects: true,
    assignments: { thread: native.id },
    projectless: ["unselected"],
    pinned: [],
  });
  await expect(readNativeWorkspaceSnapshot(environment, [])).resolves.toEqual({
    projects: [],
    nativeProjects: true,
    assignments: {},
    projectless: ["unselected"],
    pinned: [],
  });
  await expect(
    resolveDelegatedProjectId({
      environment,
      parentThreadId: "thread",
      parent: { cwd: selected.rootPaths[0] },
      selectedCwd: path.join(root, "outside-worktree"),
      listNativeProjects: async () => [],
    }),
  ).resolves.toBeUndefined();
  expect(readFileSync(file, "utf8")).toBe(JSON.stringify(migrated));
  const pinnedState = {
    ...migrated,
    "pinned-project-ids": ["selected", 123, null, "", "first", "selected", { bad: true }],
  };
  writeFileSync(file, JSON.stringify(pinnedState));
  expect((await readNativeWorkspaceSnapshot(environment)).pinnedProjects).toEqual([
    "selected",
    "first",
  ]);
  expect((await readNativeWorkspaceSnapshot(environment, [native])).pinnedProjects).toEqual([
    native.id,
  ]);
  expect(readFileSync(file, "utf8")).toBe(JSON.stringify(pinnedState));
  writeFileSync(file, JSON.stringify({ ...migrated, "pinned-project-ids": [] }));
  expect((await readNativeWorkspaceSnapshot(environment)).pinnedProjects).toEqual([]);
  writeFileSync(file, JSON.stringify({ ...migrated, "pinned-project-ids": "not-an-array" }));
  expect((await readNativeWorkspaceSnapshot(environment)).pinnedProjects).toBeUndefined();
  writeFileSync(file, JSON.stringify(migrated));
  for (const key of ["a", "duplicate"] as const) {
    writeFileSync(
      file,
      JSON.stringify({
        ...migrated,
        "local-projects": {
          ...state["local-projects"],
          [key]: { ...state["local-projects"][key], rootPaths: [123] },
        },
      }),
    );
    await expect(readNativeWorkspaceSnapshot(environment)).rejects.toThrow(/rootPaths/u);
  }
  for (const invalid of ["{bad", "[]", "null", '"wrong"', '{"project-order":[123]}']) {
    writeFileSync(file, invalid);
    await expect(readNativeWorkspaceSnapshot(environment)).rejects.toThrow();
  }
});
