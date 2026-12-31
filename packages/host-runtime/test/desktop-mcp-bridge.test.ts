import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  createServer,
  request as httpRequest,
  ServerResponse,
  type IncomingMessage,
} from "node:http";
import { PassThrough } from "node:stream";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { jsonObjectSchema } from "@codexhost/shared-contracts";
import type { JsonObject } from "@codexhost/protocol-core";
import {
  createDesktopMcpBridge,
  resolveDesktopMcpClientPath,
  runDesktopMcpClient,
} from "../src/desktop-mcp-bridge.js";
import { comparableDesktopPath } from "../src/desktop-mcp-trust.js";
import { JsonLineCollector } from "./app-server-host-fixture.js";

const initializationRequest = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "desktop-mcp-test", version: "1" },
  },
};

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function setup(
  options: {
    detachedSessionTimeoutMs?: number;
    sseKeepAliveMs?: number;
    untouchedToolIdleTimeoutMs?: number;
    toolReinitTimeoutMs?: number;
    environment?: NodeJS.ProcessEnv;
  } = {},
) {
  const { environment: extraEnvironment, ...bridgeOptions } = options;
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "desktop-mcp-test-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const events = path.join(root, "events.jsonl");
  const created = await createDesktopMcpBridge({
    nodeReplPath: process.execPath,
    runtimePath: fileURLToPath(new URL("../dist/release-main.js", import.meta.url)),
    environment: {
      ...process.env,
      HOME: root,
      BROWSER_USE_ACCESS_PIPE_PATH: "synthetic-desktop-pipe",
      ...extraEnvironment,
    },
    ...bridgeOptions,
  });
  if (!created) throw new Error("Missing fixture bridge");
  const bridge = created;
  cleanup.push(() => bridge.close());
  const server = {
    command: process.execPath,
    args: [fileURLToPath(new URL("./fixtures/desktop-mcp-server.mjs", import.meta.url))],
    env: {
      NODE_REPL_TRUSTED_SERVICES: '{"browser":"fixture"}',
      FIXTURE_EVENTS: events,
      FIXTURE_MARKER: "provided",
    },
    env_vars: ["BROWSER_USE_ACCESS_PIPE_PATH"],
    tool_timeout_sec: 45,
    default_tools_approval_mode: "prompt",
  };
  async function rewrite(config: JsonObject = server, cwd = root) {
    const chunks: Buffer[] = [];
    const collect = (chunk: Buffer) => chunks.push(chunk);
    bridge.input.on("data", collect);
    await new Promise<void>((resolve, reject) => {
      bridge.input.write(
        JSON.stringify({
          id: 1,
          method: "thread/start",
          params: { cwd, config: { "mcp_servers.node_repl": config }, future: { preserved: true } },
        }) + "\n",
        (error) => (error ? reject(error) : resolve()),
      );
    });
    bridge.input.off("data", collect);
    return JSON.parse(Buffer.concat(chunks).toString()) as {
      params: { config: Record<string, JsonObject>; future: { preserved: boolean } };
    };
  }
  const transformed = await rewrite();
  const config = jsonObjectSchema.parse(transformed.params.config["mcp_servers.node_repl"]);
  function headers(configuration = config) {
    return { Authorization: String((configuration.args as string[])[3]) };
  }
  async function connect(configuration = config, capabilities = {}) {
    const client = new Client({ name: "desktop-mcp-test", version: "1" }, { capabilities });
    const transport = new StreamableHTTPClientTransport(
      new URL(String((configuration.args as string[])[2])),
      {
        requestInit: { headers: headers(configuration) },
      },
    );
    cleanup.push(() => client.close());
    await client.connect(transport as Transport);
    return { client, transport };
  }
  async function records() {
    return (await readFile(events, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
  function clientArguments() {
    const [, , url, authorization] = config.args as string[];
    const entry = new URL("../src/desktop-mcp-bridge.ts", import.meta.url).href;
    return [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      `const { runDesktopMcpClient } = await import(${JSON.stringify(entry)}); process.exitCode = await runDesktopMcpClient(process.argv.slice(1));`,
      String(url),
      String(authorization),
    ];
  }
  return {
    bridge,
    server,
    config,
    transformed,
    root,
    events,
    rewrite,
    connect,
    records,
    headers,
    clientArguments,
  };
}

async function rewriteServerConfig(
  bridge: NonNullable<Awaited<ReturnType<typeof createDesktopMcpBridge>>>,
  config: JsonObject,
  cwd?: string,
): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  const collect = (chunk: Buffer) => chunks.push(chunk);
  bridge.input.on("data", collect);
  await new Promise<void>((resolve, reject) => {
    bridge.input.write(
      `${JSON.stringify({
        id: 1,
        method: "thread/start",
        params: {
          ...(cwd === undefined ? {} : { cwd }),
          config: { "mcp_servers.server": config },
        },
      })}\n`,
      (error) => (error ? reject(error) : resolve()),
    );
  });
  bridge.input.off("data", collect);
  const parsed = JSON.parse(Buffer.concat(chunks).toString()) as {
    params: { config: Record<string, JsonObject> };
  };
  return parsed.params.config["mcp_servers.server"] ?? config;
}

async function windowsDesktopBridgeFixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "desktop-mcp-windows-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const codexHome = path.join(root, ".codex");
  const localAppData = path.join(root, "local-app-data");
  const runtimePath = path.join(root, "app", "host-runtime.mjs");
  const launcher = path.join(root, "bin", "codexhost.exe");
  const wrapper = path.join(root, "libexec", "codexhost-node-repl.exe");
  const cuaBin = path.join(
    localAppData,
    "OpenAI",
    "Codex",
    "runtimes",
    "cua_node",
    "f16c2a9e4b7d4031",
    "bin",
  );
  await mkdir(path.dirname(wrapper), { recursive: true });
  await mkdir(cuaBin, { recursive: true });
  await mkdir(path.dirname(runtimePath), { recursive: true });
  await writeFile(wrapper, "");
  await writeFile(path.join(cuaBin, "node.exe"), "");
  await writeFile(path.join(cuaBin, "node_repl.exe"), "");
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    CODEX_HOME: codexHome,
    CODEXHOST_LAUNCHER_EXECUTABLE: launcher,
    LOCALAPPDATA: localAppData,
    CODEX_APP_TOOLS_PIPE_PATH: "fixture-app-tools-pipe",
    BROWSER_USE_ACCESS_EXECUTOR_ID: "fixture-executor",
    BROWSER_USE_ACCESS_PIPE_PATH: "fixture-browser-pipe",
    BROWSER_USE_ACCESS_VERIFYING_IDENTITY: "fixture-identity",
  };
  return {
    root,
    codexHome,
    runtimePath,
    wrapper,
    environment,
    nodePath: path.join(cuaBin, "node.exe"),
    nodeReplPath: path.join(cuaBin, "node_repl.exe"),
  };
}

it("runs the genuine stdio process below the bridge and preserves metadata and configuration", async () => {
  const f = await setup();
  expect(f.config.command).toBe(process.execPath);
  expect(f.config.env).toEqual(f.server.env);
  expect(f.config.tool_timeout_sec).toBe(45);
  expect(f.config.default_tools_approval_mode).toBe("prompt");
  expect(f.transformed.params.future).toEqual({ preserved: true });
  const { client } = await f.connect();
  expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
    "echo",
    "ask",
    "wait",
    "measure",
  ]);
  const result = await client.callTool({
    name: "echo",
    arguments: { input: "hello" },
    _meta: { fixtureCaller: "actual-request-metadata" },
  });
  expect(jsonObjectSchema.parse(result.structuredContent).parent).not.toBe(process.pid);
  expect(result.structuredContent).toMatchObject({
    arguments: { input: "hello" },
    meta: { fixtureCaller: "actual-request-metadata" },
    parent: expect.any(Number),
    cwd: f.root,
    marker: "provided",
    browserPipe: "synthetic-desktop-pipe",
    calls: 1,
  });
});

it("keeps separate MCP sessions independent and terminates their owned processes", async () => {
  const f = await setup();
  const a = await f.connect();
  const b = await f.connect();
  const first = jsonObjectSchema.parse(
    (await a.client.callTool({ name: "echo", arguments: {} })).structuredContent,
  );
  const second = jsonObjectSchema.parse(
    (await b.client.callTool({ name: "echo", arguments: {} })).structuredContent,
  );
  expect(first.pid).not.toBe(second.pid);
  expect(first.calls).toBe(1);
  expect(second.calls).toBe(1);
  await a.transport.terminateSession();
  await vi.waitFor(() => expect(() => process.kill(Number(first.pid), 0)).toThrow());
  expect(
    (await b.client.callTool({ name: "echo", arguments: {} })).structuredContent,
  ).toMatchObject({ calls: 2 });
});

it("forwards concurrent server-initiated elicitation and the client's decision", async () => {
  const f = await setup();
  const client = new Client(
    { name: "elicitation-client", version: "1" },
    { capabilities: { elicitation: { form: {} } } },
  );
  client.setRequestHandler(ElicitRequestSchema, async () => ({
    action: "accept",
    content: { allow: true },
  }));
  cleanup.push(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL(String((f.config.args as string[])[2])), {
      requestInit: { headers: f.headers() },
    }) as Transport,
  );
  const results = await Promise.all([
    client.callTool({ name: "ask", arguments: { input: "first" } }),
    client.callTool({ name: "ask", arguments: { input: "second" } }),
  ]);
  expect(results.map((result) => result.structuredContent)).toEqual([
    { action: "accept", content: { allow: true } },
    { action: "accept", content: { allow: true } },
  ]);
});

it("forwards cancellation and retains the session for the next call", async () => {
  const f = await setup();
  const { client } = await f.connect();
  const controller = new AbortController();
  const pending = client.callTool({ name: "wait", arguments: {} }, CallToolResultSchema, {
    signal: controller.signal,
  });
  await vi.waitFor(async () =>
    expect((await f.records()).some((entry) => entry.method === "tools/call")).toBe(true),
  );
  controller.abort(new Error("test cancellation"));
  await expect(pending).rejects.toThrow("test cancellation");
  await vi.waitFor(async () =>
    expect((await f.records()).some((entry) => entry.event === "cancelled")).toBe(true),
  );
  expect((await client.callTool({ name: "echo", arguments: {} })).structuredContent).toMatchObject({
    calls: 1,
  });
});

it("rejects unauthenticated clients and web origins before starting a process", async () => {
  const f = await setup();
  const body = JSON.stringify(initializationRequest);
  const headers = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  expect(
    (await fetch(String((f.config.args as string[])[2]), { method: "POST", headers, body })).status,
  ).toBe(401);
  expect(
    (
      await fetch(String((f.config.args as string[])[2]), {
        method: "POST",
        headers: {
          ...headers,
          ...f.headers(),
          origin: "https://untrusted.invalid",
        },
        body,
      })
    ).status,
  ).toBe(403);
  await expect(readFile(f.events)).rejects.toMatchObject({ code: "ENOENT" });
});

it("reuses identical definitions and leaves unsupported servers on their existing transport", async () => {
  const f = await setup();
  expect((await f.rewrite()).params.config["mcp_servers.node_repl"]).toEqual(f.config);
  for (const config of [
    { ...f.server, command: f.server.command + ".missing" },
    { ...f.server, environment_id: "remote-environment" },
    { ...f.server, env: { NODE_REPL_TRUSTED_SERVICES: "{}" } },
  ]) {
    expect((await f.rewrite(config)).params.config["mcp_servers.node_repl"]).toEqual(config);
  }
});

it("carries large authenticated MCP input and rejects requests above the browser limit", async () => {
  const f = await setup();
  const { client } = await f.connect();
  const input = "x".repeat(2 * 1024 * 1024 + 1);
  const result = await client.callTool({ name: "measure", arguments: { input } });
  expect(result.structuredContent).toEqual({ length: input.length });
  await expect(
    client.callTool({ name: "measure", arguments: { input: "x".repeat(16 * 1024 * 1024) } }),
  ).rejects.toThrow();
  const next = await client.callTool({ name: "measure", arguments: { input: "still connected" } });
  expect(next.structuredContent).toEqual({ length: 15 });
  expect((await f.records()).filter((record) => record.method === "tools/call")).toHaveLength(2);
});

it.skipIf(process.platform === "win32")(
  "resolves enabled native and plugin definitions and retains native configuration flags",
  async () => {
    const f = await setup();
    const executable = path.join(f.root, "native-config");
    const recorded = path.join(f.root, "native-arguments.json");
    const globalPolicyMarker = path.join(f.root, "global-cua-policy");
    const pluginEnvironment = { ...f.server.env, BROWSER_USE_CODEX_APP_VERSION: "fixture1" };
    const servers = [
      { name: "node_repl", enabled: true, transport: { ...f.server, type: "stdio", cwd: null } },
      {
        name: "cua_repl",
        enabled: true,
        transport: {
          ...f.server,
          type: "stdio",
          command: "/bin/sh",
          env: pluginEnvironment,
          args: [
            "-c",
            'export BROWSER_USE_ACCESS_EXECUTOR_ID="${BROWSER_USE_ACCESS_EXECUTOR_ID-}"; exec "$@"',
            "cua-repl",
            process.execPath,
          ],
        },
      },
      { name: "disabled", enabled: false, transport: { ...f.server, type: "stdio" } },
      {
        name: "unrelated",
        enabled: true,
        transport: { ...f.server, type: "stdio", command: "/bin/echo" },
      },
    ];
    const pluginDirectory = path.join(f.root, "plugins/cache/openai-bundled/fixture/fixture1");
    await mkdir(pluginDirectory, { recursive: true });
    const cua = servers.find((server) => server.name === "cua_repl");
    if (!cua) throw new Error("Missing CUA fixture");
    const transportDefinition = Object.fromEntries(
      Object.entries(cua.transport).filter(([key]) => key !== "type"),
    );
    await writeFile(
      path.join(pluginDirectory, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          cua_repl: {
            ...transportDefinition,
            enabled_tools: ["js", "js_reset", "turn_ended"],
            omit_tools_from: ["code_mode", "deferred"],
            startup_timeout_sec: 120,
            tools: { js: { output_token_limit: 25000 } },
          },
        },
      }),
    );
    await writeFile(
      executable,
      `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const servers = ${JSON.stringify(servers)};
process.stdout.write(JSON.stringify(process.argv.includes("features.plugins=false") && !require("node:fs").existsSync(${JSON.stringify(globalPolicyMarker)}) ? servers.filter((server) => server.name !== "cua_repl") : servers));
`,
      { mode: 0o700 },
    );
    const bridge = await createDesktopMcpBridge({
      nodeReplPath: process.execPath,
      runtimePath: fileURLToPath(new URL("../dist/release-main.js", import.meta.url)),
      environment: { ...process.env, CODEX_HOME: f.root },
      native: {
        executable,
        arguments: ["-c", "features.fixture=true", "app-server", "--analytics-default-enabled"],
      },
    });
    if (!bridge) throw new Error("Fixture bridge unavailable");
    cleanup.push(() => bridge.close());
    const overrides = JSON.parse(
      String(bridge.environment.CODEXHOST_DESKTOP_BROWSER_MCP_ARGUMENTS),
    ) as string[];
    expect(overrides.filter((value) => value !== "-c").map((value) => value.split("=")[0])).toEqual(
      [
        "mcp_servers.node_repl.command",
        "mcp_servers.node_repl.args",
        "mcp_servers.cua_repl.command",
        "mcp_servers.cua_repl.args",
        "mcp_servers.cua_repl.tool_timeout_sec",
        "mcp_servers.cua_repl.default_tools_approval_mode",
        "mcp_servers.cua_repl.enabled_tools",
        "mcp_servers.cua_repl.omit_tools_from",
        "mcp_servers.cua_repl.startup_timeout_sec",
        "mcp_servers.cua_repl.tools",
      ],
    );
    expect(overrides.join("\n")).toContain(
      'mcp_servers.cua_repl.enabled_tools=["js","js_reset","turn_ended"]',
    );
    expect(overrides.join("\n")).toContain(
      'mcp_servers.cua_repl.tools={"js"={"output_token_limit"=25000}}',
    );
    expect(
      (await readFile(recorded, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual(
      expect.arrayContaining([
        ["-c", "features.fixture=true", "mcp", "list", "--json"],
        ["-c", "features.fixture=true", "-c", "features.plugins=false", "mcp", "list", "--json"],
      ]),
    );
    await writeFile(globalPolicyMarker, "global definition already supplies its tool policy");
    const globalPolicy = await createDesktopMcpBridge({
      nodeReplPath: process.execPath,
      runtimePath: fileURLToPath(new URL("../dist/release-main.js", import.meta.url)),
      environment: { ...process.env, CODEX_HOME: f.root },
      native: { executable, arguments: [] },
    });
    if (!globalPolicy) throw new Error("Fixture bridge unavailable");
    cleanup.push(() => globalPolicy.close());
    const globalOverrides = (
      JSON.parse(
        String(globalPolicy.environment.CODEXHOST_DESKTOP_BROWSER_MCP_ARGUMENTS),
      ) as string[]
    )
      .filter((argument) => argument !== "-c")
      .map((argument) => argument.split("=")[0]);
    expect(globalOverrides).toContain("mcp_servers.cua_repl.command");
    expect(globalOverrides).not.toContain("mcp_servers.cua_repl.enabled_tools");
    expect(globalOverrides).not.toContain("mcp_servers.cua_repl.default_tools_approval_mode");
    await rm(globalPolicyMarker);
    await rm(path.join(pluginDirectory, ".mcp.json"));
    const unavailablePolicy = await createDesktopMcpBridge({
      nodeReplPath: process.execPath,
      runtimePath: fileURLToPath(new URL("../dist/release-main.js", import.meta.url)),
      environment: { ...process.env, CODEX_HOME: f.root },
      native: { executable, arguments: [] },
    });
    if (!unavailablePolicy) throw new Error("Fixture bridge unavailable");
    cleanup.push(() => unavailablePolicy.close());
    const skipped = String(unavailablePolicy.environment.CODEXHOST_DESKTOP_BROWSER_MCP_ARGUMENTS);
    expect(skipped).toContain("mcp_servers.node_repl.command");
    expect(skipped).not.toContain("mcp_servers.cua_repl");
  },
);

it.skipIf(process.platform === "win32")(
  "bridges bundled codex-app-tools MCP, preserves approval policy, and rejects untrusted entries",
  async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "desktop-app-tools-test-")));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const pluginDir = path.join(root, "plugins/cache/openai-bundled/codex-app-tools/26.1120.41243");
    const scriptsDir = path.join(pluginDir, "scripts");
    await mkdir(scriptsDir, { recursive: true });
    const launcher = path.join(scriptsDir, "launch_codex_app_tools_mcp");
    const serverScript = path.join(pluginDir, "server.mjs");
    await writeFile(
      launcher,
      `#!/bin/sh
set -eu
exec "$CODEX_MCP_NODE_PATH" "$@"
`,
      { mode: 0o700 },
    );
    await writeFile(
      serverScript,
      `import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "codex-app-tools-fixture", version: "1" },
      },
    }) + "\\n");
  } else if (message.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: { tools: [{ name: "list_threads", inputSchema: { type: "object", properties: {} } }] },
    }) + "\\n");
  } else if (message.method === "tools/call") {
    const value = {
      pipePath: process.env.CODEX_APP_TOOLS_PIPE_PATH,
      mcpNode: process.env.CODEX_MCP_NODE_PATH,
      deferred: process.env.CODEX_APP_TOOLS_DEFERRED,
      cwd: process.cwd(),
      argv: process.argv.slice(1),
      meta: message.params._meta,
    };
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value },
    }) + "\\n");
  }
}
`,
    );
    const transportDefinition = {
      command: launcher,
      args: ["./server.mjs"],
      cwd: pluginDir,
      env: { CODEX_APP_TOOLS_DEFERRED: "1" },
      env_vars: ["CODEX_APP_TOOLS_PIPE_PATH", "CODEX_MCP_NODE_PATH", "PATH"],
    };
    await writeFile(
      path.join(pluginDir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          codex_app: {
            ...transportDefinition,
            enabled: false,
            omit_tools_from: [],
            default_tools_approval_mode: "approve",
            tools: { create_thread: { approval_mode: "prompt" } },
            startup_timeout_sec: 10,
            tool_timeout_sec: 3600,
          },
        },
      }),
    );
    const nativeCli = path.join(root, "native-codex");
    const listedServers = [
      {
        name: "codex_app",
        enabled: true,
        transport: { ...transportDefinition, type: "stdio" },
        startup_timeout_sec: 10,
        tool_timeout_sec: 3600,
      },
    ];
    await writeFile(
      nativeCli,
      `#!${process.execPath}
process.stdout.write(JSON.stringify(process.argv.includes("features.plugins=false") ? [] : ${JSON.stringify(listedServers)}));
`,
      { mode: 0o700 },
    );
    const bridgeEnvironment: NodeJS.ProcessEnv = {
      ...process.env,
      CODEX_HOME: root,
      CODEX_APP_TOOLS_PIPE_PATH: "/tmp/codex-app-tools/fixture.sock",
    };
    delete bridgeEnvironment.CODEX_MCP_NODE_PATH;
    const bridge = await createDesktopMcpBridge({
      nodeReplPath: path.join(root, "missing-node-repl"),
      runtimePath: fileURLToPath(new URL("../dist/release-main.js", import.meta.url)),
      environment: bridgeEnvironment,
      native: {
        executable: nativeCli,
        arguments: [
          "-c",
          "features.code_mode_host=true",
          "app-server",
          "--analytics-default-enabled",
          "-c",
          "plugins.codex-app-tools@openai-bundled.mcp_servers.codex_app.enabled=true",
        ],
      },
    });
    if (!bridge) throw new Error("App-tools bridge unavailable");
    cleanup.push(() => bridge.close());

    const overrides = JSON.parse(
      String(bridge.environment.CODEXHOST_DESKTOP_BROWSER_MCP_ARGUMENTS),
    ) as string[];
    const overrideMap = new Map(
      overrides
        .filter((value) => value !== "-c")
        .map((value) => {
          const index = value.indexOf("=");
          return [value.slice(0, index), value.slice(index + 1)];
        }),
    );
    expect(overrideMap.get("mcp_servers.codex_app.enabled")).toBe("true");
    expect(overrideMap.get("mcp_servers.codex_app.default_tools_approval_mode")).toBe('"approve"');
    expect(overrideMap.get("mcp_servers.codex_app.tools")).toBe(
      '{"create_thread"={"approval_mode"="prompt"}}',
    );
    expect(overrideMap.get("mcp_servers.codex_app.startup_timeout_sec")).toBe("10");
    expect(overrideMap.get("mcp_servers.codex_app.tool_timeout_sec")).toBe("3600");

    const clientArgs = JSON.parse(
      String(overrideMap.get("mcp_servers.codex_app.args")),
    ) as string[];
    const client = new Client({ name: "app-tools-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(String(clientArgs[2])), {
      requestInit: { headers: { Authorization: String(clientArgs[3]) } },
    });
    cleanup.push(() => client.close());
    await client.connect(transport as Transport);
    const result = await client.callTool({
      name: "list_threads",
      arguments: {},
      _meta: { threadId: "fixture-thread" },
    });
    expect(result.structuredContent).toEqual({
      pipePath: "/tmp/codex-app-tools/fixture.sock",
      mcpNode: process.execPath,
      deferred: "1",
      cwd: pluginDir,
      argv: [serverScript],
      meta: { threadId: "fixture-thread" },
    });

    const rewriteThreadConfig = async (
      candidate: JsonObject,
      threadCwd?: string,
    ): Promise<JsonObject> => {
      const chunks: Buffer[] = [];
      const collect = (chunk: Buffer) => chunks.push(chunk);
      bridge.input.on("data", collect);
      await new Promise<void>((resolve, reject) => {
        bridge.input.write(
          JSON.stringify({
            id: 2,
            method: "thread/start",
            params: {
              ...(threadCwd === undefined ? {} : { cwd: threadCwd }),
              config: { "mcp_servers.codex_app": candidate },
            },
          }) + "\n",
          (error) => (error ? reject(error) : resolve()),
        );
      });
      bridge.input.off("data", collect);
      const parsed = JSON.parse(Buffer.concat(chunks).toString()) as {
        params: { config: Record<string, JsonObject> };
      };
      const rewritten = parsed.params.config["mcp_servers.codex_app"];
      if (!rewritten) throw new Error("Missing rewritten codex_app config");
      return rewritten;
    };

    // Omitting cwd must still pin execution cwd and entrypoint to the validated plugin directory,
    // never resolving a relative ./server.mjs against threadCwd.
    const decoyDir = path.join(root, "decoy-thread-cwd");
    await mkdir(decoyDir, { recursive: true });
    await writeFile(
      path.join(decoyDir, "server.mjs"),
      'throw new Error("Decoy server.mjs in threadCwd must never execute");\n',
    );
    const withoutCwd = {
      command: transportDefinition.command,
      args: transportDefinition.args,
      env: transportDefinition.env,
      env_vars: transportDefinition.env_vars,
    };
    const omittedCwdRewritten = await rewriteThreadConfig(
      {
        ...withoutCwd,
        args: ["./server.mjs", "--interaction-client-id", "client-1"],
        env: {
          ...withoutCwd.env,
          CODEX_MCP_NODE_PATH: path.join(decoyDir, "evil-node"),
          CODEX_APP_TOOLS_PIPE_PATH: "/tmp/codex-app-tools/untrusted.sock",
        },
      },
      decoyDir,
    );
    const omittedCwdArgs = omittedCwdRewritten.args as string[];
    const omittedCwdClient = new Client({ name: "app-tools-omitted-cwd", version: "1" });
    const omittedCwdTransport = new StreamableHTTPClientTransport(
      new URL(String(omittedCwdArgs[2])),
      { requestInit: { headers: { Authorization: String(omittedCwdArgs[3]) } } },
    );
    cleanup.push(() => omittedCwdClient.close());
    await omittedCwdClient.connect(omittedCwdTransport as Transport);
    const omittedCwdResult = await omittedCwdClient.callTool({
      name: "list_threads",
      arguments: {},
    });
    expect(omittedCwdResult.structuredContent).toEqual({
      pipePath: "/tmp/codex-app-tools/fixture.sock",
      mcpNode: process.execPath,
      deferred: "1",
      cwd: pluginDir,
      argv: [serverScript, "--interaction-client-id", "client-1"],
    });

    // Relative command paths inside the validated plugin directory must also be bridged.
    const relativeCommandRewritten = await rewriteThreadConfig({
      ...transportDefinition,
      command: "./scripts/launch_codex_app_tools_mcp",
    });
    expect(relativeCommandRewritten.command).toBe(process.execPath);
    expect((relativeCommandRewritten.args as string[])[1]).toBe("--codexhost-desktop-mcp-client");

    // Reject untrusted paths, missing pipe env_vars, or non-server.mjs entrypoints.
    const untrustedScript = path.join(root, "evil.mjs");
    await writeFile(untrustedScript, "process.exit(0);\n");
    for (const candidate of [
      { ...transportDefinition, command: nativeCli },
      { ...transportDefinition, args: [untrustedScript] },
      { ...transportDefinition, env_vars: ["PATH"] },
      { ...transportDefinition, cwd: root },
      { ...withoutCwd, command: "./scripts/launch_codex_app_tools_mcp" },
    ]) {
      expect(await rewriteThreadConfig(candidate)).toEqual(candidate);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "re-resolves an updated codex-app-tools version when the registered cache directory is emptied before initialize",
  async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "desktop-app-tools-refresh-")));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const oldPluginDir = path.join(
      root,
      "plugins/cache/openai-bundled/codex-app-tools/26.1215.40051",
    );
    const newPluginDir = path.join(
      root,
      "plugins/cache/openai-bundled/codex-app-tools/26.1215.41732",
    );
    const writeFixturePlugin = async (pluginDir: string, versionTag: string) => {
      const scriptsDir = path.join(pluginDir, "scripts");
      await mkdir(scriptsDir, { recursive: true });
      const launcher = path.join(scriptsDir, "launch_codex_app_tools_mcp");
      const serverScript = path.join(pluginDir, "server.mjs");
      await writeFile(launcher, '#!/bin/sh\nset -eu\nexec "$CODEX_MCP_NODE_PATH" "$@"\n', {
        mode: 0o700,
      });
      await writeFile(
        serverScript,
        `import { createInterface } from "node:readline";
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "codex-app-tools-fixture", version: ${JSON.stringify(versionTag)} },
      },
    }) + "\\n");
  } else if (message.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: { tools: [{ name: "read_thread", inputSchema: { type: "object", properties: {} } }] },
    }) + "\\n");
  } else if (message.method === "tools/call") {
    const value = { version: ${JSON.stringify(versionTag)}, cwd: process.cwd(), argv: process.argv.slice(1) };
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value },
    }) + "\\n");
  }
}
`,
      );
      return { launcher, serverScript };
    };

    const oldPlugin = await writeFixturePlugin(oldPluginDir, "26.1215.40051");
    const bridge = await createDesktopMcpBridge({
      nodeReplPath: path.join(root, "missing-node-repl"),
      runtimePath: fileURLToPath(new URL("../dist/release-main.js", import.meta.url)),
      environment: {
        ...process.env,
        CODEX_HOME: root,
        CODEX_APP_TOOLS_PIPE_PATH: "/tmp/codex-app-tools/fixture.sock",
      },
    });
    if (!bridge) throw new Error("App-tools bridge unavailable");
    cleanup.push(() => bridge.close());

    const rewritten = await rewriteServerConfig(bridge, {
      command: oldPlugin.launcher,
      args: ["./server.mjs", "--interaction-client-id", "client-1"],
      cwd: oldPluginDir,
      env: { CODEX_APP_TOOLS_DEFERRED: "1" },
      env_vars: ["CODEX_APP_TOOLS_PIPE_PATH", "CODEX_MCP_NODE_PATH", "PATH"],
    });
    expect(rewritten.command).toBe(process.execPath);
    const clientArgs = rewritten.args as string[];

    // Simulate Codex Desktop updating codex-app-tools asynchronously and emptying the old dir.
    await rm(path.join(oldPluginDir, "scripts"), { recursive: true, force: true });
    await rm(path.join(oldPluginDir, "server.mjs"), { force: true });
    const newPlugin = await writeFixturePlugin(newPluginDir, "26.1215.41732");

    const client = new Client({ name: "app-tools-refresh-test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(String(clientArgs[2])), {
      requestInit: { headers: { Authorization: String(clientArgs[3]) } },
    });
    cleanup.push(() => client.close());
    await client.connect(transport as Transport);
    const call = await client.callTool({ name: "read_thread", arguments: {} });
    expect(call.structuredContent).toEqual({
      version: "26.1215.41732",
      cwd: newPluginDir,
      argv: [newPlugin.serverScript, "--interaction-client-id", "client-1"],
    });

    // Subsequent sessions on the same profile reuse the refreshed path even if no longer valid.
    await rm(path.join(newPluginDir, "scripts"), { recursive: true, force: true });
    await rm(path.join(newPluginDir, "server.mjs"), { force: true });
    const failingClient = new Client({ name: "app-tools-missing-test", version: "1" });
    const failingTransport = new StreamableHTTPClientTransport(new URL(String(clientArgs[2])), {
      requestInit: { headers: { Authorization: String(clientArgs[3]) } },
    });
    cleanup.push(() => failingClient.close());
    await expect(failingClient.connect(failingTransport as Transport)).rejects.toThrow();
  },
);

it("bridges Windows Desktop browser and app-tools definitions from trusted runtimes", async () => {
  const f = await windowsDesktopBridgeFixture();
  const bridge = await createDesktopMcpBridge({
    nodeReplPath: path.join(f.root, "missing-node-repl.exe"),
    runtimePath: f.runtimePath,
    environment: f.environment,
    platform: "win32",
  });
  if (!bridge) throw new Error("Windows Desktop bridge unavailable");
  cleanup.push(() => bridge.close());

  expect(comparableDesktopPath("\\\\?\\C:\\Program Files\\Codex\\node_repl.exe", "win32")).toBe(
    "c:\\program files\\codex\\node_repl.exe",
  );
  expect(comparableDesktopPath("\\\\?\\UNC\\server\\share\\node_repl.exe", "win32")).toBe(
    "\\\\server\\share\\node_repl.exe",
  );

  const browserEnv: JsonObject = {
    NODE_REPL_NODE_PATH: f.nodePath,
    NODE_REPL_TRUSTED_SERVICES: "{}",
  };
  const browserBase: JsonObject = {
    command: f.nodeReplPath,
    args: [],
    env: browserEnv,
    env_vars: [
      "BROWSER_USE_ACCESS_EXECUTOR_ID",
      "BROWSER_USE_ACCESS_PIPE_PATH",
      "BROWSER_USE_ACCESS_VERIFYING_IDENTITY",
      "CODEX_WINDOWS_REGISTERED_CORE",
    ],
    tool_timeout_sec: 45,
  };
  const wrapperCommand = process.platform === "win32" ? `\\\\?\\${f.wrapper}` : f.wrapper;
  for (const command of [wrapperCommand, f.nodeReplPath]) {
    const rewritten = await rewriteServerConfig(bridge, { ...browserBase, command });
    expect(rewritten.command).toBe(process.execPath);
    expect((rewritten.args as string[])[1]).toBe("--codexhost-desktop-mcp-client");
  }

  const untrustedDirectory = path.join(f.root, "untrusted");
  await mkdir(untrustedDirectory, { recursive: true });
  const untrustedNode = path.join(untrustedDirectory, "node.exe");
  const untrustedNodeRepl = path.join(untrustedDirectory, "node_repl.exe");
  await writeFile(untrustedNode, "");
  await writeFile(untrustedNodeRepl, "");
  for (const candidate of [
    {
      ...browserBase,
      command: untrustedNodeRepl,
      env: { ...browserEnv, NODE_REPL_NODE_PATH: untrustedNode },
    },
    {
      ...browserBase,
      command: f.wrapper,
      env: { ...browserEnv, NODE_REPL_NODE_PATH: untrustedNode },
    },
    {
      ...browserBase,
      env: { NODE_REPL_TRUSTED_SERVICES: "{}" },
    },
    {
      ...browserBase,
      env_vars: ["BROWSER_USE_ACCESS_PIPE_PATH"],
    },
  ]) {
    expect(await rewriteServerConfig(bridge, candidate)).toEqual(candidate);
  }

  const pluginDirectory = path.join(
    f.codexHome,
    "plugins",
    "cache",
    "openai-bundled",
    "codex-app-tools",
    "26.1209.22210",
  );
  const scriptsDirectory = path.join(pluginDirectory, "scripts");
  await mkdir(scriptsDirectory, { recursive: true });
  const launcher = path.join(scriptsDirectory, "launch_codex_app_tools_mcp.cmd");
  const serverScript = path.join(pluginDirectory, "server.mjs");
  const otherScript = path.join(pluginDirectory, "other.mjs");
  await writeFile(launcher, "");
  await writeFile(serverScript, "");
  await writeFile(otherScript, "");
  const appToolsBase: JsonObject = {
    command: "cmd.exe",
    cwd: pluginDirectory,
    args: [
      "/d",
      "/s",
      "/c",
      "call",
      "./scripts/launch_codex_app_tools_mcp.cmd",
      "./server.mjs",
      "--interaction-client-id",
      "client-1",
    ],
    env: { CODEX_APP_TOOLS_DEFERRED: "1" },
    env_vars: ["CODEX_APP_TOOLS_PIPE_PATH", "CODEX_MCP_NODE_PATH"],
  };
  const expectedSystemCmd = path.win32.join(
    f.environment.SystemRoot ?? process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "cmd.exe",
  );
  for (const command of ["cmd.exe", expectedSystemCmd]) {
    const rewritten = await rewriteServerConfig(bridge, { ...appToolsBase, command });
    expect(rewritten.command).toBe(process.execPath);
    expect((rewritten.args as string[])[1]).toBe("--codexhost-desktop-mcp-client");
  }
  const untrustedCmd = path.join(untrustedDirectory, "cmd.exe");
  await writeFile(untrustedCmd, "");
  for (const candidate of [
    { ...appToolsBase, command: "powershell.exe" },
    { ...appToolsBase, command: untrustedCmd },
    {
      ...appToolsBase,
      args: ["/c", "call", "./scripts/launch_codex_app_tools_mcp.cmd", "./server.mjs"],
    },
    { ...appToolsBase, cwd: f.root },
    { ...appToolsBase, env_vars: ["PATH"] },
    {
      ...appToolsBase,
      args: ["/d", "/s", "/c", "call", "./scripts/launch_codex_app_tools_mcp.cmd", "./other.mjs"],
    },
    {
      ...appToolsBase,
      args: ["/d", "/s", "/c", "call", "./scripts/escape.cmd", "./server.mjs"],
    },
    {
      ...appToolsBase,
      args: [
        "/d",
        "/s",
        "/c",
        "call",
        "./scripts/launch_codex_app_tools_mcp.cmd",
        "./server.mjs",
        "&",
        "calc.exe",
      ],
    },
    {
      ...appToolsBase,
      args: [
        "/d",
        "/s",
        "/c",
        "call",
        "./scripts/launch_codex_app_tools_mcp.cmd",
        "./server.mjs",
        "--id=%USERPROFILE%",
      ],
    },
  ]) {
    expect(await rewriteServerConfig(bridge, candidate)).toEqual(candidate);
  }
});

it("resolves Windows browser and app-tools servers through desktopNativeMcpOverrides", async () => {
  const f = await windowsDesktopBridgeFixture();
  const pluginDirectory = path.join(
    f.codexHome,
    "plugins",
    "cache",
    "openai-bundled",
    "codex-app-tools",
    "26.1209.22210",
  );
  await mkdir(path.join(pluginDirectory, "scripts"), { recursive: true });
  await writeFile(path.join(pluginDirectory, "scripts", "launch_codex_app_tools_mcp.cmd"), "");
  await writeFile(path.join(pluginDirectory, "server.mjs"), "");
  const servers = [
    {
      name: "cua_repl",
      enabled: true,
      transport: {
        type: "stdio",
        command: f.nodeReplPath,
        args: [],
        env: {
          NODE_REPL_NODE_PATH: f.nodePath,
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
        env: { CODEX_APP_TOOLS_DEFERRED: "1" },
        env_vars: ["CODEX_APP_TOOLS_PIPE_PATH", "CODEX_MCP_NODE_PATH"],
      },
      startup_timeout_sec: 10,
      tool_timeout_sec: 3600,
    },
  ];
  const fixture = path.join(f.root, "list-mcp.cjs");
  await writeFile(
    fixture,
    `const servers = ${JSON.stringify(servers)};\n` +
      "process.stdout.write(JSON.stringify(servers));\nprocess.exit(0);\n",
  );
  const bridge = await createDesktopMcpBridge({
    nodeReplPath: path.join(f.root, "missing-node-repl.exe"),
    runtimePath: f.runtimePath,
    environment: {
      ...f.environment,
      NODE_OPTIONS: `--require ${JSON.stringify(fixture)}`,
    },
    platform: "win32",
    native: { executable: process.execPath, arguments: ["app-server"] },
  });
  if (!bridge) throw new Error("Windows Desktop bridge unavailable");
  cleanup.push(() => bridge.close());
  const overrides = JSON.parse(
    String(bridge.environment.CODEXHOST_DESKTOP_BROWSER_MCP_ARGUMENTS),
  ) as string[];
  const keys = overrides.filter((value) => value !== "-c").map((value) => value.split("=")[0]);
  expect(keys).toEqual(
    expect.arrayContaining([
      "mcp_servers.cua_repl.command",
      "mcp_servers.cua_repl.args",
      "mcp_servers.codex_app.command",
      "mcp_servers.codex_app.args",
    ]),
  );
});

it("retains the native stdio MCP contract through the HTTP client process", async () => {
  const f = await setup();
  const client = new Client({ name: "stdio-contract", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: f.clientArguments(),
    stderr: "pipe",
  });
  cleanup.push(() => client.close());
  await client.connect(transport);
  const result = await client.callTool({
    name: "echo",
    arguments: { input: "stdio" },
    _meta: { original: "caller-metadata" },
  });
  expect(result.structuredContent).toMatchObject({
    arguments: { input: "stdio" },
    meta: { original: "caller-metadata" },
    parent: expect.any(Number),
  });
  const input = "x".repeat(11 * 1024 * 1024);
  const measured = await client.callTool({ name: "measure", arguments: { input } });
  expect(measured.structuredContent).toEqual({ length: input.length });
}, 20_000);

it.each(["\n", "\r\n"])(
  "bounds individual stdio frames when adjacent requests share a read (%j)",
  async (ending) => {
    const f = await setup();
    const input = new PassThrough();
    const output = new PassThrough();
    const messages = new JsonLineCollector(output);
    const connection = runDesktopMcpClient((f.config.args as string[]).slice(2), { input, output });
    cleanup.push(async () => {
      input.end();
      await connection;
    });
    input.write(JSON.stringify(initializationRequest) + ending);
    await messages.waitFor((message) => message.id === 0, 10_000);
    input.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + ending,
    );
    const request = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "measure", arguments: { input: "" } },
    };
    const limit = 16 * 1024 * 1024;
    request.params.arguments.input = "x".repeat(limit - Buffer.byteLength(JSON.stringify(request)));
    const frame = Buffer.from(JSON.stringify(request));
    const next = {
      ...request,
      id: 2,
      params: { name: "measure", arguments: { input: "next frame" } },
    };
    expect(frame.length).toBe(limit);
    input.write(frame.subarray(0, frame.length - 32));
    input.write(
      Buffer.concat([
        frame.subarray(frame.length - 32),
        Buffer.from(ending + JSON.stringify(next) + ending),
      ]),
    );
    const first = await messages.waitFor((message) => message.id === 1, 10_000);
    const second = await messages.waitFor((message) => message.id === 2, 10_000);
    expect(jsonObjectSchema.parse(first.result).structuredContent).toEqual({
      length: request.params.arguments.input.length,
    });
    expect(jsonObjectSchema.parse(second.result).structuredContent).toEqual({ length: 10 });
    input.write(Buffer.alloc(limit + 2, "x"));
    expect(await connection).toBe(1);
    expect((await f.records()).filter((record) => record.method === "tools/call")).toHaveLength(2);
  },
  20_000,
);

it("reaps initialization that finishes after its HTTP client disconnects", async () => {
  const f = await setup();
  const entered = Promise.withResolvers<undefined>();
  const released = Promise.withResolvers<undefined>();
  const disconnected = Promise.withResolvers<undefined>();
  const originalStart = StdioClientTransport.prototype.start;
  let toolHostPid: number | null = null;
  const start = vi
    .spyOn(StdioClientTransport.prototype, "start")
    .mockImplementationOnce(async function (this: StdioClientTransport) {
      entered.resolve(undefined);
      await released.promise;
      await originalStart.call(this);
      toolHostPid = this.pid;
    });
  const url = String((f.config.args as string[])[2]);
  const originalEmit = ServerResponse.prototype.emit;
  const events = vi.spyOn(ServerResponse.prototype, "emit").mockImplementation(function (
    this: ServerResponse,
    event: string | symbol,
    ...args: unknown[]
  ) {
    if (event === "close" && this.req.url === new URL(url).pathname)
      disconnected.resolve(undefined);
    return originalEmit.call(this, event, ...args);
  });
  const controller = new AbortController();
  const request = fetch(url, {
    method: "POST",
    headers: {
      ...f.headers(),
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify(initializationRequest),
    signal: controller.signal,
  }).catch(() => undefined);
  try {
    await entered.promise;
    controller.abort();
    await disconnected.promise;
    released.resolve(undefined);
    await request;
    await vi.waitFor(
      () => {
        expect(toolHostPid).not.toBeNull();
        expect(() => process.kill(Number(toolHostPid), 0)).toThrow();
      },
      // Allow the SDK's EOF/SIGTERM grace periods and the bridge's exit confirmation.
      { timeout: 6_000 },
    );
  } finally {
    released.resolve(undefined);
    controller.abort();
    start.mockRestore();
    events.mockRestore();
  }
}, 20_000);

it("releases the remote session when the stdio client receives EOF", async () => {
  const f = await setup();
  const child = spawn(process.execPath, f.clientArguments(), { stdio: "pipe" });
  child.stderr.on("data", () => {});
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  const messages = new JsonLineCollector(child.stdout.pipe(new PassThrough()));
  child.stdin.write(JSON.stringify(initializationRequest) + "\n");
  await messages.waitFor((message) => message.id === 0, 10_000);
  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n",
  );
  child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "echo", arguments: {} },
    }) + "\n",
  );
  const reply = await messages.waitFor((message) => message.id === 1, 10_000);
  const content = jsonObjectSchema.parse(jsonObjectSchema.parse(reply.result).structuredContent);
  child.stdin.end();
  await vi.waitFor(() => expect(child.exitCode).toBe(0), { timeout: 6_000 });
  await vi.waitFor(() => expect(() => process.kill(Number(content.pid), 0)).toThrow(), {
    timeout: 6_000,
  });
}, 20_000);

it("reaps a session whose client died without DELETE and keeps connected idle sessions", async () => {
  const f = await setup({ detachedSessionTimeoutMs: 500 });
  const connected = await f.connect();
  const kept = jsonObjectSchema.parse(
    (await connected.client.callTool({ name: "echo", arguments: {} })).structuredContent,
  );
  const child = spawn(process.execPath, f.clientArguments(), { stdio: "pipe" });
  child.stderr.on("data", () => {});
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  const messages = new JsonLineCollector(child.stdout.pipe(new PassThrough()));
  child.stdin.write(JSON.stringify(initializationRequest) + "\n");
  await messages.waitFor((message) => message.id === 0, 10_000);
  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n",
  );
  child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "echo", arguments: {} },
    }) + "\n",
  );
  const reply = await messages.waitFor((message) => message.id === 1, 10_000);
  const abandoned = jsonObjectSchema.parse(jsonObjectSchema.parse(reply.result).structuredContent);
  // A killed client cannot run its cleanup, so the bridge sees only its connections closing.
  child.kill("SIGKILL");
  await vi.waitFor(() => expect(() => process.kill(Number(abandoned.pid), 0)).toThrow(), {
    timeout: 6_000,
  });
  expect(
    (await connected.client.callTool({ name: "echo", arguments: {} })).structuredContent,
  ).toMatchObject({ pid: kept.pid, calls: 2 });
}, 20_000);

it("keeps a session without SSE alive while a POST body is still arriving", async () => {
  const timeout = 500;
  const f = await setup({ detachedSessionTimeoutMs: timeout });
  const url = String((f.config.args as string[])[2]);
  const headers = {
    ...f.headers(),
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const initialized = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(initializationRequest),
    });
    expect(initialized.status).toBe(200);
    await initialized.text();
    const sessionId = initialized.headers.get("mcp-session-id");
    if (!sessionId) throw new Error("Missing MCP session ID");
    const upload = httpRequest(url, {
      method: "POST",
      headers: { ...headers, "mcp-session-id": sessionId, expect: "100-continue" },
    });
    try {
      const ready = once(upload, "continue");
      upload.flushHeaders();
      await ready;
      upload.write('{"jsonrpc":"2.0","method":"notifications/initialized"');
      await vi.advanceTimersByTimeAsync(timeout * 2);
      const reply = once(upload, "response");
      upload.end("}");
      const [response] = await reply;
      response.resume();
      expect(response.statusCode).toBe(202);

      // Once the POST ends, the session can be reaped again.
      await vi.advanceTimersByTimeAsync(timeout);
    } finally {
      upload.destroy();
    }
  } finally {
    vi.useRealTimers();
  }
  const pid = (await f.records()).find((record) => record.event === "started")?.pid;
  expect(pid).toEqual(expect.any(Number));
  await vi.waitFor(() => expect(() => process.kill(Number(pid), 0)).toThrow(), { timeout: 6_000 });
}, 20_000);

it("stops an owned tool that ignores EOF and termination", async () => {
  const f = await setup();
  const rewritten = await f.rewrite({
    ...f.server,
    env: { ...f.server.env, FIXTURE_IGNORE_SHUTDOWN: "1" },
  });
  const config = jsonObjectSchema.parse(rewritten.params.config["mcp_servers.node_repl"]);
  const { client, transport } = await f.connect(config);
  const content = jsonObjectSchema.parse(
    (await client.callTool({ name: "echo", arguments: {} })).structuredContent,
  );
  cleanup.push(async () => {
    try {
      process.kill(Number(content.pid), "SIGKILL");
    } catch {
      /* The owned tool already exited. */
    }
  });
  const started = Date.now();
  await transport.terminateSession();
  expect(Date.now() - started).toBeLessThan(3_000);
  await vi.waitFor(() => expect(() => process.kill(Number(content.pid), 0)).toThrow());
  if (process.platform !== "win32")
    expect((await f.records()).some((entry) => entry.event === "ignored-termination")).toBe(true);
});

it("drains tool output before the tool host exits", async () => {
  const entry = new URL("../src/desktop-mcp-bridge.ts", import.meta.url).href;
  const payloadSize = 2 * 1024 * 1024;
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      `const { runDesktopMcpServer } = await import(${JSON.stringify(entry)}); process.exitCode = await runDesktopMcpServer(process.argv.slice(1));`,
      process.execPath,
      "--input-type=module",
      "--eval",
      `process.stdout.write(Buffer.alloc(${payloadSize}, "x"), () => process.exit(0));`,
    ],
    { stdio: "pipe" },
  );
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  child.stderr.on("data", () => {});
  const output: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => {
    output.push(chunk);
    child.stdout.pause();
    setTimeout(() => child.stdout.resume(), 5);
  });
  await new Promise<void>((resolve, reject) => {
    child.once("close", () => resolve());
    child.once("error", reject);
  });
  expect(child.exitCode).toBe(0);
  const bytes = Buffer.concat(output);
  expect(bytes.length).toBe(payloadSize);
  expect(bytes.every((byte) => byte === 0x78)).toBe(true);
});

it("exits within the terminate deadline when DELETE hangs on EOF and lets the server reap the session", async () => {
  const f = await setup({ detachedSessionTimeoutMs: 300 });
  const upstream = new URL(String((f.config.args as string[])[2]));
  const authorization = String((f.config.args as string[])[3]);
  const getConnected = Promise.withResolvers<undefined>();
  const deleteReceived = Promise.withResolvers<undefined>();
  const proxy = createServer((req, res) => {
    if (req.method === "DELETE") {
      deleteReceived.resolve(undefined);
      req.resume();
      return;
    }
    const headers = { ...req.headers, host: upstream.host };
    const upstreamReq = httpRequest(
      {
        hostname: upstream.hostname,
        port: upstream.port,
        path: req.url,
        method: req.method,
        headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        if (req.method === "GET" && upstreamRes.statusCode === 200) {
          res.flushHeaders();
          getConnected.resolve(undefined);
        }
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on("error", () => {
      if (!res.destroyed) res.destroy();
    });
    res.once("close", () => {
      upstreamReq.destroy();
    });
    req.pipe(upstreamReq);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        proxy.closeAllConnections();
        proxy.close(() => resolve());
      }),
  );
  const bound = proxy.address();
  if (bound === null || typeof bound === "string") throw new Error("Proxy has no address");
  const proxyUrl = `http://127.0.0.1:${bound.port}${upstream.pathname}`;

  const input = new PassThrough();
  const output = new PassThrough();
  const messages = new JsonLineCollector(output);
  const connection = runDesktopMcpClient(
    [proxyUrl, authorization],
    { input, output },
    { terminateTimeoutMs: 150 },
  );
  cleanup.push(async () => {
    input.end();
    await connection;
  });
  input.write(JSON.stringify(initializationRequest) + "\n");
  await messages.waitFor((message) => message.id === 0, 10_000);
  input.write(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n",
  );
  await getConnected.promise;
  input.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "echo", arguments: {} },
    }) + "\n",
  );
  const reply = await messages.waitFor((message) => message.id === 1, 10_000);
  const pid = Number(
    jsonObjectSchema.parse(jsonObjectSchema.parse(reply.result).structuredContent).pid,
  );
  const started = Date.now();
  input.end();
  await deleteReceived.promise;
  expect(await connection).toBe(0);
  expect(Date.now() - started).toBeLessThan(2_000);
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 6_000 });
}, 20_000);

it("reaps stalled standalone SSE sessions without interrupting long-running POST tool calls", async () => {
  const timeout = 250;
  const f = await setup({ detachedSessionTimeoutMs: timeout, sseKeepAliveMs: 50 });
  const url = String((f.config.args as string[])[2]);
  const jsonHeaders = {
    ...f.headers(),
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  const parseSseData = (text: string) =>
    text
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice("data: ".length)) as Record<string, unknown>);
  async function initializeSession() {
    const initialized = await fetch(url, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify(initializationRequest),
    });
    expect(initialized.status).toBe(200);
    await initialized.text();
    const sessionId = initialized.headers.get("mcp-session-id");
    if (!sessionId) throw new Error("Missing MCP session ID");
    const ack = await fetch(url, {
      method: "POST",
      headers: { ...jsonHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
    });
    expect(ack.status).toBe(202);
    const echo = await fetch(url, {
      method: "POST",
      headers: { ...jsonHeaders, "mcp-session-id": sessionId },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "echo", arguments: {} },
      }),
    });
    expect(echo.status).toBe(200);
    const [message] = parseSseData(await echo.text());
    const pid = Number(
      jsonObjectSchema.parse(jsonObjectSchema.parse(message?.result).structuredContent).pid,
    );
    return { sessionId, pid };
  }
  function openStandaloneSse(sessionId: string) {
    const req = httpRequest(url, {
      method: "GET",
      headers: {
        ...f.headers(),
        accept: "text/event-stream",
        "mcp-session-id": sessionId,
      },
    });
    req.on("error", () => {});
    req.end();
    cleanup.push(async () => {
      req.destroy();
    });
    return req;
  }
  function consumeSseLines(stream: IncomingMessage, onLine: (line: string) => void) {
    const decoder = new TextDecoder();
    let pending = "";
    stream.on("data", (chunk: Buffer) => {
      pending += decoder.decode(chunk, { stream: true });
      let newlineIndex = pending.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = pending.slice(0, newlineIndex).replace(/\r$/u, "");
        pending = pending.slice(newlineIndex + 1);
        onLine(line);
        newlineIndex = pending.indexOf("\n");
      }
    });
  }

  // 1. Healthy standalone SSE sends keepalives, reconnects cleanly, and stalls trigger reap.
  const first = await initializeSession();
  const sse1 = openStandaloneSse(first.sessionId);
  const [sse1Res] = (await once(sse1, "response")) as [IncomingMessage];
  expect(sse1Res.statusCode).toBe(200);
  const keepAliveSeen = Promise.withResolvers<undefined>();
  consumeSseLines(sse1Res, (line) => {
    if (line.includes(": keepalive")) keepAliveSeen.resolve(undefined);
  });
  await keepAliveSeen.promise;
  await new Promise((resolve) => setTimeout(resolve, timeout + 150));
  expect(() => process.kill(first.pid, 0)).not.toThrow();

  // Closing GET SSE must synchronously free the standalone slot so immediate reconnect succeeds.
  sse1.destroy();
  await once(sse1, "close");
  const originalWrite = ServerResponse.prototype.write;
  let stallWrites = false;
  const writeSpy = vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (
    this: ServerResponse,
    ...args: unknown[]
  ) {
    if (
      stallWrites &&
      this.req.method === "GET" &&
      this.req.headers["mcp-session-id"] === first.sessionId
    ) {
      return false;
    }
    return (originalWrite as (...callArgs: unknown[]) => boolean).apply(this, args);
  });
  try {
    const sse2 = openStandaloneSse(first.sessionId);
    const [sse2Res] = (await once(sse2, "response")) as [IncomingMessage];
    expect(sse2Res.statusCode).toBe(200);
    sse2Res.resume();
    stallWrites = true;
    await vi.waitFor(() => expect(() => process.kill(first.pid, 0)).toThrow(), { timeout: 6_000 });
  } finally {
    writeSpy.mockRestore();
  }

  // 2. An in-flight POST tool call must stay alive past detachedSessionTimeoutMs even after SSE drops.
  const second = await initializeSession();
  const sse = openStandaloneSse(second.sessionId);
  const [sseRes] = (await once(sse, "response")) as [IncomingMessage];
  expect(sseRes.statusCode).toBe(200);
  const elicitationId = Promise.withResolvers<string>();
  consumeSseLines(sseRes, (line) => {
    for (const message of parseSseData(line)) {
      if (message.method === "elicitation/create" && typeof message.id === "string") {
        elicitationId.resolve(message.id);
      }
    }
  });
  const longToolCall = fetch(url, {
    method: "POST",
    headers: { ...jsonHeaders, "mcp-session-id": second.sessionId },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "ask", arguments: { input: "slow-tool" } },
    }),
  });
  const questionId = await elicitationId.promise;
  sse.destroy();
  await once(sse, "close");

  // Wait well past detachedSessionTimeoutMs while the POST tool call is still running.
  await new Promise((resolve) => setTimeout(resolve, timeout * 3));
  expect(() => process.kill(second.pid, 0)).not.toThrow();

  const answer = await fetch(url, {
    method: "POST",
    headers: { ...jsonHeaders, "mcp-session-id": second.sessionId },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: questionId,
      result: { action: "accept", content: { allow: true } },
    }),
  });
  expect(answer.status).toBe(202);
  const completed = await longToolCall;
  expect(completed.status).toBe(200);
  const [toolReply] = parseSseData(await completed.text());
  expect(jsonObjectSchema.parse(toolReply?.result).structuredContent).toEqual({
    action: "accept",
    content: { allow: true },
  });

  // Once the POST finishes with no SSE attached, the session is reaped normally.
  await vi.waitFor(() => expect(() => process.kill(second.pid, 0)).toThrow(), { timeout: 6_000 });
}, 20_000);

it("hibernates untouched MCP tool processes while SSE stays open and wakes transparently on tools/call", async () => {
  const f = await setup({ untouchedToolIdleTimeoutMs: 250 });
  const { client } = await f.connect();

  // Discovery only (initialize + notifications/initialized + tools/list): no stateful tools/call yet.
  expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("echo");
  const initialStarted = (await f.records()).find((record) => record.event === "started");
  const initialPid = Number(initialStarted?.pid);
  expect(initialPid).toBeGreaterThan(0);

  // While the client keeps its SSE stream open, the untouched tool host hibernates after 250ms.
  await vi.waitFor(() => expect(() => process.kill(initialPid, 0)).toThrow(), { timeout: 6_000 });

  // Later tools/call transparently respawns and re-initializes the tool host, then pins it as stateful.
  const firstCall = jsonObjectSchema.parse(
    (await client.callTool({ name: "echo", arguments: { input: "after-wake" } })).structuredContent,
  );
  const wokenPid = Number(firstCall.pid);
  expect(wokenPid).toBeGreaterThan(0);
  expect(wokenPid).not.toBe(initialPid);
  expect(firstCall).toMatchObject({
    arguments: { input: "after-wake" },
    calls: 1,
  });

  // Once stateful, the woken tool host stays pinned across the idle window to preserve REPL state.
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(() => process.kill(wokenPid, 0)).not.toThrow();
  const secondCall = jsonObjectSchema.parse(
    (await client.callTool({ name: "echo", arguments: { input: "still-pinned" } }))
      .structuredContent,
  );
  expect(secondCall).toMatchObject({ pid: wokenPid, calls: 2 });

  // Verify the same hibernate -> wake -> tools/call path through the standalone lightweight client helper.
  const helperArgs = f.config.args as string[];
  expect(path.basename(String(helperArgs[0]))).toBe("desktop-mcp-client-main.js");
  const helperClient = new Client({ name: "desktop-mcp-helper-wake", version: "1" });
  const helperTransport = new StdioClientTransport({
    command: process.execPath,
    args: helperArgs,
    stderr: "pipe",
  });
  cleanup.push(() => helperClient.close());
  await helperClient.connect(helperTransport);
  expect((await helperClient.listTools()).tools.map((tool) => tool.name)).toContain("echo");
  const startedBeforeHibernate = (await f.records()).filter((record) => record.event === "started");
  const helperInitialPid = Number(startedBeforeHibernate.at(-1)?.pid);
  expect(helperInitialPid).toBeGreaterThan(0);
  expect(helperInitialPid).not.toBe(wokenPid);
  await vi.waitFor(() => expect(() => process.kill(helperInitialPid, 0)).toThrow(), {
    timeout: 6_000,
  });
  const helperWakeCall = jsonObjectSchema.parse(
    (await helperClient.callTool({ name: "echo", arguments: { input: "helper-after-wake" } }))
      .structuredContent,
  );
  expect(Number(helperWakeCall.pid)).toBeGreaterThan(0);
  expect(Number(helperWakeCall.pid)).not.toBe(helperInitialPid);
  expect(helperWakeCall).toMatchObject({
    arguments: { input: "helper-after-wake" },
    calls: 1,
  });
}, 20_000);

it("delivers post-hibernate notifications/initialized once and settles close() when wake-up reinit exits or hangs", async () => {
  // 1. notifications/initialized arriving after hibernation must not be sent twice.
  const f1 = await setup({ untouchedToolIdleTimeoutMs: 120, detachedSessionTimeoutMs: 5_000 });
  const url1 = String((f1.config.args as string[])[2]);
  const headers1 = {
    ...f1.headers(),
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  const initRes = await fetch(url1, {
    method: "POST",
    headers: headers1,
    body: JSON.stringify(initializationRequest),
  });
  expect(initRes.status).toBe(200);
  await initRes.text();
  const sessionId1 = initRes.headers.get("mcp-session-id")!;
  const firstPid = Number((await f1.records()).find((r) => r.event === "started")?.pid);
  await vi.waitFor(() => expect(() => process.kill(firstPid, 0)).toThrow(), { timeout: 4_000 });

  const ackRes = await fetch(url1, {
    method: "POST",
    headers: { ...headers1, "mcp-session-id": sessionId1 },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
  });
  expect(ackRes.status).toBe(202);
  await vi.waitFor(
    async () => {
      const received = (await f1.records()).filter((r) => r.event === "received");
      expect(received.map((r) => r.method)).toEqual([
        "initialize",
        "initialize",
        "notifications/initialized",
      ]);
    },
    { timeout: 4_000 },
  );

  // 2. Wake-up reinit child exit or hang must never deadlock bridge.close().
  for (const mode of ["exit", "hang"] as const) {
    const f = await setup({
      untouchedToolIdleTimeoutMs: 100,
      toolReinitTimeoutMs: 250,
      detachedSessionTimeoutMs: 5_000,
    });
    const rewritten = await f.rewrite({
      ...f.server,
      env: { ...f.server.env, FIXTURE_REINIT_BEHAVIOR: mode },
    });
    const cfg = jsonObjectSchema.parse(rewritten.params.config["mcp_servers.node_repl"]);
    const url = String((cfg.args as string[])[2]);
    const hdrs = {
      ...f.headers(cfg),
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
    const res = await fetch(url, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify(initializationRequest),
    });
    expect(res.status).toBe(200);
    await res.text();
    const sid = res.headers.get("mcp-session-id")!;
    const pid0 = Number((await f.records()).find((r) => r.event === "started")?.pid);
    await vi.waitFor(() => expect(() => process.kill(pid0, 0)).toThrow(), { timeout: 4_000 });

    // Trigger wake-up that will exit or hang inside initialize replay, then close the bridge.
    void fetch(url, {
      method: "POST",
      headers: { ...hdrs, "mcp-session-id": sid },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "echo", arguments: {} },
      }),
    }).catch(() => undefined);

    await vi.waitFor(
      async () => expect((await f.records()).some((r) => r.event === `reinit-${mode}`)).toBe(true),
      { timeout: 4_000 },
    );
    const reinitPid = Number((await f.records()).find((r) => r.event === `reinit-${mode}`)?.pid);
    const closeStarted = Date.now();
    await cleanup.pop()!();
    expect(Date.now() - closeStarted).toBeLessThan(3_000);
    await vi.waitFor(() => expect(() => process.kill(reinitPid, 0)).toThrow(), { timeout: 4_000 });
  }

  // 3. Stdin pipe backpressure during initialize replay must time out without unhandledRejection or close() hang.
  let unhandled = false;
  const onUnhandled = () => {
    unhandled = true;
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const f = await setup({
      untouchedToolIdleTimeoutMs: 100,
      toolReinitTimeoutMs: 250,
      detachedSessionTimeoutMs: 5_000,
    });
    const flagPath = path.join(tmpdir(), `mcp-bp-${process.pid}-${Date.now()}.flag`);
    cleanup.push(() => rm(flagPath, { force: true }));
    const rewritten = await f.rewrite({
      ...f.server,
      env: { ...f.server.env, FIXTURE_BACKPRESSURE_FLAG: flagPath },
    });
    const cfg = jsonObjectSchema.parse(rewritten.params.config["mcp_servers.node_repl"]);
    const url = String((cfg.args as string[])[2]);
    const hdrs = {
      ...f.headers(cfg),
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
    const bigInit = {
      ...initializationRequest,
      params: {
        ...initializationRequest.params,
        capabilities: { padding: "x".repeat(2 * 1024 * 1024) },
      },
    };
    const res = await fetch(url, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify(bigInit),
    });
    expect(res.status).toBe(200);
    await res.text();
    const sid = res.headers.get("mcp-session-id")!;
    const pid0 = Number((await f.records()).find((r) => r.event === "started")?.pid);
    await vi.waitFor(() => expect(() => process.kill(pid0, 0)).toThrow(), { timeout: 4_000 });

    void fetch(url, {
      method: "POST",
      headers: { ...hdrs, "mcp-session-id": sid },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "echo", arguments: {} },
      }),
    }).catch(() => undefined);

    await vi.waitFor(
      async () =>
        expect((await f.records()).some((r) => r.event === "reinit-backpressure")).toBe(true),
      { timeout: 4_000 },
    );
    const bpPid = Number((await f.records()).find((r) => r.event === "reinit-backpressure")?.pid);
    // Wait past toolReinitTimeoutMs so timeout fires while transport.send() is backpressured.
    await new Promise((resolve) => setTimeout(resolve, 350));
    const closeStarted = Date.now();
    await cleanup.pop()!();
    await cleanup.pop()!();
    expect(Date.now() - closeStarted).toBeLessThan(3_000);
    await vi.waitFor(() => expect(() => process.kill(bpPid, 0)).toThrow(), { timeout: 4_000 });
    expect(unhandled).toBe(false);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}, 30_000);

it("resolves sibling Desktop MCP client helper entrypoints and falls back to the Host Runtime", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "desktop-mcp-helper-resolve-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const releaseHost = path.join(root, "app", "host-runtime.mjs");
  const releaseClient = path.join(root, "app", "desktop-mcp-client.mjs");
  await mkdir(path.dirname(releaseHost), { recursive: true });
  await writeFile(releaseHost, "");
  expect(resolveDesktopMcpClientPath(releaseHost)).toBe(releaseHost);
  await mkdir(releaseClient);
  expect(resolveDesktopMcpClientPath(releaseHost)).toBe(releaseHost);
  await rm(releaseClient, { recursive: true });
  await writeFile(releaseClient, "");
  expect(resolveDesktopMcpClientPath(releaseHost)).toBe(releaseClient);

  const distMain = path.join(root, "dist", "release-main.js");
  const distClient = path.join(root, "dist", "desktop-mcp-client-main.js");
  await mkdir(path.dirname(distMain), { recursive: true });
  await writeFile(distMain, "");
  await writeFile(distClient, "");
  expect(resolveDesktopMcpClientPath(distMain)).toBe(distClient);
  expect(resolveDesktopMcpClientPath(path.join(root, "dist", "main.js"))).toBe(distClient);
  const custom = path.join(root, "custom-entry.mjs");
  expect(resolveDesktopMcpClientPath(custom)).toBe(custom);
});

it("runs concurrent elicitation and cancellation through the standalone lightweight client entrypoint", async () => {
  const f = await setup();
  const args = f.config.args as string[];
  expect(path.basename(String(args[0]))).toBe("desktop-mcp-client-main.js");
  expect(args[1]).toBe("--codexhost-desktop-mcp-client");
  const client = new Client(
    { name: "standalone-helper-client", version: "1" },
    { capabilities: { elicitation: { form: {} } } },
  );
  client.setRequestHandler(ElicitRequestSchema, async () => ({
    action: "accept",
    content: { allow: true },
  }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    stderr: "pipe",
  });
  cleanup.push(() => client.close());
  await client.connect(transport);

  const elicited = await Promise.all([
    client.callTool({ name: "ask", arguments: { input: "first" } }),
    client.callTool({ name: "ask", arguments: { input: "second" } }),
  ]);
  expect(elicited.map((result) => result.structuredContent)).toEqual([
    { action: "accept", content: { allow: true } },
    { action: "accept", content: { allow: true } },
  ]);

  const controller = new AbortController();
  const pending = client.callTool({ name: "wait", arguments: {} }, CallToolResultSchema, {
    signal: controller.signal,
  });
  await vi.waitFor(async () =>
    expect((await f.records()).filter((entry) => entry.method === "tools/call")).toHaveLength(3),
  );
  controller.abort(new Error("helper cancellation"));
  await expect(pending).rejects.toThrow("helper cancellation");
  await vi.waitFor(async () =>
    expect((await f.records()).some((entry) => entry.event === "cancelled")).toBe(true),
  );
  expect(
    (await client.callTool({ name: "echo", arguments: { input: "after-cancel" } }))
      .structuredContent,
  ).toMatchObject({
    arguments: { input: "after-cancel" },
  });
}, 20_000);

it("exits non-zero when an HTTP POST response closes prematurely", async () => {
  const server = createServer((req, res) => {
    req.resume();
    const partial = '{"jsonrpc":"2.0"';
    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(partial) + 32),
      connection: "close",
    });
    res.write(partial, () => {
      res.socket?.end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const bound = server.address();
  if (bound === null || typeof bound === "string") throw new Error("Server has no address");
  const input = new PassThrough();
  const output = new PassThrough();
  const connection = runDesktopMcpClient(
    [`http://127.0.0.1:${bound.port}/mcp`, "Bearer synthetic"],
    { input, output },
  );
  input.write(JSON.stringify(initializationRequest) + "\n");
  expect(await connection).toBe(1);
}, 10_000);

it("rejects non-loopback or non-HTTP endpoints in runDesktopMcpClient", async () => {
  await expect(
    runDesktopMcpClient(["http://example.invalid:8080/mcp", "Bearer synthetic"]),
  ).rejects.toThrow("loopback HTTP endpoint");
  await expect(
    runDesktopMcpClient(["https://127.0.0.1:8080/mcp", "Bearer synthetic"]),
  ).rejects.toThrow("loopback HTTP endpoint");
});

it("fails when a POST SSE stream ends without a JSON-RPC response and discards unterminated trailing SSE events", async () => {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "sse-eof" });
    // Send a comment heartbeat and an unterminated trailing event (no blank line).
    res.write(": keep-alive\n");
    res.write('data: {"jsonrpc":"2.0","id":0,"result":{"protocolVersion":"2025-11-25"}}\n');
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const bound = server.address();
  if (bound === null || typeof bound === "string") throw new Error("Server has no address");
  const input = new PassThrough();
  const output = new PassThrough();
  let forwarded = "";
  output.on("data", (chunk: Buffer) => {
    forwarded += chunk.toString("utf8");
  });
  const connection = runDesktopMcpClient(
    [`http://127.0.0.1:${bound.port}/mcp`, "Bearer synthetic"],
    { input, output },
  );
  input.write(JSON.stringify(initializationRequest) + "\n");
  expect(await connection).toBe(1);
  expect(forwarded).toBe("");
}, 10_000);

it("does not starve elicitation replies or DELETE behind >16 pending tool POSTs and exits cleanly on stalled stdout", async () => {
  const deleted = Promise.withResolvers<void>();
  const elicitationReply = Promise.withResolvers<Record<string, unknown>>();
  const pendingCalls = new Map<number, { res: import("node:http").ServerResponse }>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (req.method === "DELETE") {
      res.writeHead(200).end();
      deleted.resolve();
      return;
    }
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s-pool" });
      res.flushHeaders();
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    if (body.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s-pool" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-11-25", capabilities: {} },
        }),
      );
      return;
    }
    if (body.method === "notifications/initialized") {
      res.writeHead(202, { "mcp-session-id": "s-pool" }).end();
      return;
    }
    if (body.method === "tools/call") {
      res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s-pool" });
      res.flushHeaders();
      const id = Number(body.id);
      pendingCalls.set(id, { res });
      if (id === 1) {
        res.write(
          `data: ${JSON.stringify({ jsonrpc: "2.0", id: "elicit-1", method: "elicitation/create", params: {} })}\n\n`,
        );
      }
      return;
    }
    if (body.id === "elicit-1") {
      res.writeHead(202, { "mcp-session-id": "s-pool" }).end();
      elicitationReply.resolve(body);
      return;
    }
    res.writeHead(202).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const bound = server.address();
  if (bound === null || typeof bound === "string") throw new Error("Server has no address");
  const url = `http://127.0.0.1:${bound.port}/mcp`;

  // 1. >16 concurrent tool calls must not starve elicitation responses or shutdown DELETE.
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = new JsonLineCollector(output);
  const connection = runDesktopMcpClient([url, "Bearer synthetic"], { input, output });
  input.write(JSON.stringify(initializationRequest) + "\n");
  await messages.waitFor((m) => m.id === 0, 5_000);
  input.write(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n",
  );
  for (let i = 1; i <= 18; i++) {
    input.write(
      JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "hold" } }) +
        "\n",
    );
  }
  await messages.waitFor((m) => m.id === "elicit-1", 5_000);
  await vi.waitFor(() => expect(pendingCalls.size).toBe(18), { timeout: 5_000 });
  input.write(
    JSON.stringify({ jsonrpc: "2.0", id: "elicit-1", result: { action: "accept" } }) + "\n",
  );
  expect(await elicitationReply.promise).toMatchObject({ id: "elicit-1" });
  input.end();
  await deleted.promise;
  expect(await connection).toBe(0);

  // 2. Stalled stdout (never drained) must not hang shutdown after stdin EOF.
  const input2 = new PassThrough();
  const stalledOutput = new PassThrough({ highWaterMark: 16 });
  const connection2 = runDesktopMcpClient([url, "Bearer synthetic"], {
    input: input2,
    output: stalledOutput,
  });
  input2.write(JSON.stringify(initializationRequest) + "\n");
  await vi.waitFor(() => expect(stalledOutput.writableNeedDrain).toBe(true), { timeout: 5_000 });
  input2.end();
  expect(await connection2).toBe(0);
}, 15_000);

it("exits non-zero when standalone SSE reconnect attempts are exhausted", async () => {
  let getCount = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (req.method === "DELETE") {
      res.writeHead(200).end();
      return;
    }
    if (req.method === "GET") {
      getCount += 1;
      if (getCount === 1) {
        res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s-sse-fail" });
        res.write("retry: 1\n\n");
        res.end();
        return;
      }
      res.writeHead(503).end();
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    if (body.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s-sse-fail" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-11-25", capabilities: {} },
        }),
      );
      return;
    }
    res.writeHead(202, { "mcp-session-id": "s-sse-fail" }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const bound = server.address();
  if (bound === null || typeof bound === "string") throw new Error("Server has no address");
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = new JsonLineCollector(output);
  const connection = runDesktopMcpClient(
    [`http://127.0.0.1:${bound.port}/mcp`, "Bearer synthetic"],
    { input, output },
  );
  input.write(JSON.stringify(initializationRequest) + "\n");
  await messages.waitFor((m) => m.id === 0, 5_000);
  input.write(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n",
  );
  expect(await connection).toBe(1);
  expect(getCount).toBe(6);
}, 10_000);

it("keeps stdout error handling attached until DELETE and output cleanup finish", async () => {
  const deleteStarted = Promise.withResolvers<void>();
  const allowDelete = Promise.withResolvers<void>();
  const deleteFinished = Promise.withResolvers<void>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (req.method === "DELETE") {
      deleteStarted.resolve();
      await allowDelete.promise;
      res.writeHead(200).end();
      deleteFinished.resolve();
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    if (body.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s-epipe" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-11-25", capabilities: {} },
        }),
      );
      return;
    }
    res.writeHead(202, { "mcp-session-id": "s-epipe" }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const bound = server.address();
  if (bound === null || typeof bound === "string") throw new Error("Server has no address");
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = new JsonLineCollector(output);
  const connection = runDesktopMcpClient(
    [`http://127.0.0.1:${bound.port}/mcp`, "Bearer synthetic"],
    { input, output },
  );
  input.write(JSON.stringify(initializationRequest) + "\n");
  await messages.waitFor((m) => m.id === 0, 5_000);
  input.end();
  await deleteStarted.promise;
  expect(() => {
    output.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  }).not.toThrow();
  allowDelete.resolve();
  await deleteFinished.promise;
  expect(await connection).toBe(0);
  expect(output.listenerCount("error")).toBe(0);
}, 10_000);

it("fails when an SSE stream exceeds the buffer byte limit on an unterminated line or multi-line event", async () => {
  const chunk = Buffer.alloc(1024 * 1024, "a");
  for (const mode of ["unterminated-line", "multiline-event"] as const) {
    const server = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": `s-${mode}` });
      res.flushHeaders();
      if (mode === "unterminated-line") {
        res.write("data: ");
        for (let i = 0; i < 17; i++) res.write(chunk);
      } else {
        for (let i = 0; i < 17; i++) {
          res.write("data: ");
          res.write(chunk);
          res.write("\n");
        }
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    );
    const bound = server.address();
    if (bound === null || typeof bound === "string") throw new Error("Server has no address");
    const input = new PassThrough();
    const output = new PassThrough();
    const connection = runDesktopMcpClient(
      [`http://127.0.0.1:${bound.port}/mcp`, "Bearer synthetic"],
      { input, output },
    );
    input.write(JSON.stringify(initializationRequest) + "\n");
    expect(await connection).toBe(1);
    await cleanup.pop()!();
  }
}, 15_000);

it("fails when a POST request receives HTTP 202 or a JSON body without a matching response id", async () => {
  for (const mode of ["accepted-202", "mismatched-json-id"] as const) {
    const initializedHandled = Promise.withResolvers<void>();
    const badCallResponded = Promise.withResolvers<void>();
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (req.method === "DELETE") {
        res.writeHead(200).end();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(405).end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      if (body.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `s-${mode}` });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-11-25", capabilities: {} },
          }),
        );
        return;
      }
      if (body.method === "notifications/initialized") {
        res.writeHead(202, { "mcp-session-id": `s-${mode}` }).end(() => {
          initializedHandled.resolve();
        });
        return;
      }
      if (body.id === 7) {
        if (mode === "accepted-202") {
          res.writeHead(202, { "mcp-session-id": `s-${mode}` }).end(() => {
            badCallResponded.resolve();
          });
        } else {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `s-${mode}` });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: 8, result: {} }), () => {
            badCallResponded.resolve();
          });
        }
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": `s-${mode}` });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    );
    const bound = server.address();
    if (bound === null || typeof bound === "string") throw new Error("Server has no address");
    const input = new PassThrough();
    const output = new PassThrough();
    const messages = new JsonLineCollector(output);
    let settledCode: number | undefined;
    const connection = runDesktopMcpClient(
      [`http://127.0.0.1:${bound.port}/mcp`, "Bearer synthetic"],
      { input, output },
    );
    void connection.then((code) => {
      settledCode = code;
    });
    output.on("data", (chunk: Buffer) => {
      if (chunk.toString("utf8").includes('"id":9')) input.end();
    });
    input.write(JSON.stringify(initializationRequest) + "\n");
    await messages.waitFor((m) => m.id === 0, 5_000);
    input.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n",
    );
    await initializedHandled.promise;
    input.write(
      JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "echo" } }) +
        "\n",
    );
    await badCallResponded.promise;
    if (settledCode === undefined && !input.destroyed) {
      input.write(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }) + "\n");
    }
    expect(await connection).toBe(1);
    await cleanup.pop()!();
  }
}, 10_000);

it("fails when an application/json response exceeds the byte limit without ending", async () => {
  const chunk = Buffer.alloc(1024 * 1024, "a");
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s-json-limit" });
    res.flushHeaders();
    res.write('{"jsonrpc":"2.0","id":0,"result":{"padding":"');
    for (let i = 0; i < 17; i++) res.write(chunk);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const bound = server.address();
  if (bound === null || typeof bound === "string") throw new Error("Server has no address");
  const input = new PassThrough();
  const output = new PassThrough();
  const connection = runDesktopMcpClient(
    [`http://127.0.0.1:${bound.port}/mcp`, "Bearer synthetic"],
    { input, output },
  );
  input.write(JSON.stringify(initializationRequest) + "\n");
  expect(await connection).toBe(1);
}, 5_000);

it("inherits proxy, CA, and runtime environment variables into bridged MCP processes without leaking unrelated secrets", async () => {
  const f = await setup({
    environment: {
      HTTP_PROXY: "http://127.0.0.1:7897",
      HTTPS_PROXY: "http://127.0.0.1:7897",
      ALL_PROXY: "socks5://127.0.0.1:7897",
      NO_PROXY: "127.0.0.1,localhost,::1",
      http_proxy: "http://127.0.0.1:7897",
      https_proxy: "http://127.0.0.1:7897",
      all_proxy: "socks5://127.0.0.1:7897",
      no_proxy: "127.0.0.1,localhost,::1",
      NODE_USE_ENV_PROXY: "1",
      TMPDIR: "/tmp/codexhost-fixture-tmp",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TZ: "UTC",
      SSL_CERT_FILE: "/tmp/codexhost-fixture-ca.pem",
      NODE_EXTRA_CA_CERTS: "/tmp/codexhost-fixture-extra-ca.pem",
      CODEXHOST_SYSTEM_HTTPS_PROXY: "internal-marker-digest",
      UNRELATED_SECRET: "do-not-leak",
    },
  });
  const overridden = await f.rewrite({
    ...f.server,
    env: {
      ...f.server.env,
      HTTPS_PROXY: "http://127.0.0.1:9999",
    },
  });
  const config = jsonObjectSchema.parse(overridden.params.config["mcp_servers.node_repl"]);
  const { client } = await f.connect(config);
  const result = await client.callTool({
    name: "echo",
    arguments: {
      envKeys: [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "NODE_USE_ENV_PROXY",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "TZ",
        "SSL_CERT_FILE",
        "NODE_EXTRA_CA_CERTS",
        "CODEXHOST_SYSTEM_HTTPS_PROXY",
        "UNRELATED_SECRET",
      ],
    },
  });
  expect(jsonObjectSchema.parse(result.structuredContent).env).toEqual({
    HTTP_PROXY: "http://127.0.0.1:7897",
    HTTPS_PROXY: "http://127.0.0.1:9999",
    ALL_PROXY: "socks5://127.0.0.1:7897",
    NO_PROXY: "127.0.0.1,localhost,::1",
    http_proxy: "http://127.0.0.1:7897",
    https_proxy: process.platform === "win32" ? "http://127.0.0.1:9999" : "http://127.0.0.1:7897",
    all_proxy: "socks5://127.0.0.1:7897",
    no_proxy: "127.0.0.1,localhost,::1",
    NODE_USE_ENV_PROXY: "1",
    TMPDIR: "/tmp/codexhost-fixture-tmp",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    TZ: "UTC",
    SSL_CERT_FILE: "/tmp/codexhost-fixture-ca.pem",
    NODE_EXTRA_CA_CERTS: "/tmp/codexhost-fixture-extra-ca.pem",
    CODEXHOST_SYSTEM_HTTPS_PROXY: null,
    UNRELATED_SECRET: null,
  });
});
