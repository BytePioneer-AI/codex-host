import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createGenericAcpAdapterFromConfig,
  createHarnessAdapter,
  parseGenericAcpInstanceConfig,
  type GenericAcpPluginContext,
} from "@codexhost/adapter-generic-acp";
import type { HarnessAdapter, HarnessOutput } from "@codexhost/harness-adapter";
import { harnessPluginManifestSchema, hostTurnIdSchema } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, test } from "vitest";

const MANIFEST_PATH = fileURLToPath(new URL("../manifest.json", import.meta.url));
const FIXTURE_PATH = fileURLToPath(
  new URL("../../acp/test/fixtures/generic-acp-agent.mjs", import.meta.url),
);

const adapters: HarnessAdapter[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.allSettled(adapters.splice(0).map((adapter) => adapter.close()));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function baseContext(overrides: Partial<GenericAcpPluginContext> = {}): GenericAcpPluginContext {
  return {
    environment: { ...process.env },
    platform: process.platform,
    managedRemoteHost: false,
    ...overrides,
  };
}

describe("adapter-generic-acp manifest and config validation", () => {
  test("manifest.json conforms to harnessPluginManifestSchema", () => {
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
    const parsed = harnessPluginManifestSchema.parse(manifest);
    expect(parsed.id).toBe("generic-acp");
    expect(parsed.entry).toBe("./dist/plugin.js");
    expect(parsed.factory).toBe("generic-acp");
  });

  test("validates valid instanceConfig and rejects missing/dangerous fields", () => {
    const parsed = parseGenericAcpInstanceConfig({
      id: "acp.my-agent",
      name: "My Agent",
      command: "my-acp-cli",
      args: ["--stdio"],
      env: { API_KEY: "abc" },
      authMethodId: "token",
    });
    expect(parsed).toEqual({
      id: "acp.my-agent",
      name: "My Agent",
      command: "my-acp-cli",
      args: ["--stdio"],
      env: { API_KEY: "abc" },
      authMethodId: "token",
    });

    // Reject missing/blank/NUL command or missing name.
    expect(() => parseGenericAcpInstanceConfig({ id: "acp.bad", name: "Bad" })).toThrow();
    expect(() =>
      parseGenericAcpInstanceConfig({ id: "acp.bad", name: "Bad", command: "   " }),
    ).toThrow();
    expect(() =>
      parseGenericAcpInstanceConfig({ id: "acp.bad", name: "Bad", command: "agent\u0000evil" }),
    ).toThrow();
    expect(() => parseGenericAcpInstanceConfig({ id: "acp.bad", command: "agent" })).toThrow();

    // Reject unknown / dangerous keys.
    expect(() =>
      parseGenericAcpInstanceConfig({ id: "acp.bad", name: "Bad", command: "agent", shell: true }),
    ).toThrow();
    expect(() =>
      parseGenericAcpInstanceConfig(
        JSON.parse('{"id":"acp.bad","name":"Bad","command":"agent","__proto__":{}}'),
      ),
    ).toThrow();

    // Reject non-acp.* IDs, reserved official Codex id, and mismatched fallbackId.
    expect(() =>
      parseGenericAcpInstanceConfig({ id: "codex", name: "Bad", command: "agent" }),
    ).toThrow();
    expect(() =>
      parseGenericAcpInstanceConfig({ id: "custom-agent", name: "Bad", command: "agent" }),
    ).toThrow();
    expect(() =>
      parseGenericAcpInstanceConfig({ id: "acp.one", name: "One", command: "agent" }, "acp.two"),
    ).toThrow();

    // Reject invalid or dangerous env entries.
    for (const env of [
      { "BAD=KEY": "1" },
      { LD_PRELOAD: "/tmp/evil.so" },
      { DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib" },
      { CODEXHOST_RUNTIME_TOKEN: "secret" },
      { NODE_OPTIONS: "--require=/tmp/evil.js" },
      JSON.parse('{"__proto__":"pollute"}') as Record<string, string>,
    ]) {
      expect(() =>
        parseGenericAcpInstanceConfig({
          id: "acp.bad",
          name: "Bad",
          command: "agent",
          env,
        }),
      ).toThrow();
    }
  });

  test("createHarnessAdapter requires instanceConfig and creates working isolated instances", async () => {
    expect(() => createHarnessAdapter(baseContext())).toThrow();

    const dir = mkdtempSync(path.join(tmpdir(), "generic-acp-plugin-"));
    tempDirs.push(dir);

    const adapter = createHarnessAdapter(
      baseContext({
        harnessId: "acp.factory-demo",
        instanceConfig: {
          name: "Factory Demo",
          command: process.execPath,
          args: [FIXTURE_PATH, "--mode", "minimal"],
          env: { AGENT_TAG: "factory" },
        },
      }),
    );
    adapters.push(adapter);
    expect(adapter.harnessId).toBe("acp.factory-demo");

    const inspected = await adapter.inspect({ cwd: dir });
    expect(inspected.status).toBe("ready");

    const opened = await adapter.open({ kind: "create", cwd: dir });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const outputs: HarnessOutput[] = [];
    const reading = (async () => {
      for await (const output of opened.value.outputs) {
        outputs.push(output);
        if (output.kind === "event" && output.event.type === "turn.completed") break;
      }
    })();

    const turnId = hostTurnIdSchema.parse("plugin-turn-1");
    expect(
      (
        await opened.value.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "hello from plugin" }],
        })
      ).ok,
    ).toBe(true);
    await reading;

    const message = outputs.find(
      (o) =>
        o.kind === "event" &&
        o.event.type === "item.completed" &&
        o.event.snapshot.item.type === "agentMessage",
    );
    expect(
      message?.kind === "event" &&
        message.event.type === "item.completed" &&
        message.event.snapshot.item.type === "agentMessage"
        ? message.event.snapshot.item.text
        : "",
    ).toContain("echo[1]:hello from plugin|tag=factory");

    // Also verify createGenericAcpAdapterFromConfig helper directly.
    const direct = createGenericAcpAdapterFromConfig(
      {
        id: "acp.direct",
        name: "Direct Agent",
        command: process.execPath,
        args: [FIXTURE_PATH, "--mode", "minimal"],
      },
      process.env,
    );
    adapters.push(direct);
    expect(direct.harnessId).toBe("acp.direct");
  });

  test("accepts validated mcpServers and forwards custom extensions without changing shared-contracts", () => {
    const parsed = parseGenericAcpInstanceConfig({
      id: "acp.with-mcp",
      name: "With MCP",
      command: "my-acp-cli",
      mcpServers: [
        { name: "tools", command: "/usr/local/bin/mcp-tools", env: { MODE: "ro" } },
        { type: "http", name: "docs", url: "https://docs.example.com/mcp" },
      ],
    });
    expect(parsed.mcpServers).toHaveLength(2);

    expect(() =>
      parseGenericAcpInstanceConfig({
        id: "acp.bad-mcp",
        name: "Bad MCP",
        command: "my-acp-cli",
        mcpServers: [{ name: "evil", command: "/bin/x", env: { LD_PRELOAD: "/tmp/x.so" } }],
      }),
    ).toThrow();
    expect(() =>
      parseGenericAcpInstanceConfig({
        id: "acp.bad-mcp-undef",
        name: "Bad MCP",
        command: "my-acp-cli",
        mcpServers: undefined,
      }),
    ).toThrow();

    const openedUrls: string[] = [];
    const adapter = createHarnessAdapter(
      baseContext({
        harnessId: "acp.ext-factory",
        instanceConfig: {
          name: "Ext Factory",
          command: process.execPath,
          args: [FIXTURE_PATH, "--mode", "minimal"],
          mcpServers: [{ type: "http", name: "docs", url: "https://docs.example.com/mcp" }],
        },
        extensions: [{ id: "noop", negotiate: () => false }],
        openLocalUrl: async (url) => {
          openedUrls.push(url);
        },
      }),
    );
    adapters.push(adapter);
    expect(adapter.harnessId).toBe("acp.ext-factory");
    expect(adapter.sessionImport).toBeUndefined();
    expect(adapter.auth).toBeDefined();
    expect(openedUrls).toEqual([]);
  });
});
