import { describe, expect, it } from "vitest";

import {
  CUSTOM_ACP_ID_PREFIX,
  GENERIC_ACP_FACTORY_ID,
  HARNESS_PLUGIN_LIMIT,
  customAcpAgentConfigSchema,
  customAcpAgentsFileSchema,
  customAcpHarnessIdSchema,
  customAcpInstanceConfigSchema,
  harnessPluginDescriptorSchema,
  harnessPluginManifestSchema,
  jsonObjectSchema,
} from "../src/index.js";

const validAgent = {
  id: "acp.gemini",
  name: "  Gemini ACP  ",
  command: "gemini",
  args: ["--experimental-acp"],
  env: { GEMINI_API_KEY: "test-key" },
  authMethodId: " oauth ",
  enabled: true,
};

describe("generic ACP configuration contracts", () => {
  it("exports stable factory and prefix identifiers", () => {
    expect(GENERIC_ACP_FACTORY_ID).toBe("generic-acp");
    expect(CUSTOM_ACP_ID_PREFIX).toBe("acp.");
  });

  it("parses valid declarative custom ACP agent files and applies defaults", () => {
    const parsed = customAcpAgentsFileSchema.parse({
      version: 1,
      agents: [
        validAgent,
        {
          id: "acp.qwen-code_1",
          name: "Qwen Code",
          command: "/usr/local/bin/qwen",
          enabled: false,
        },
      ],
    });
    expect(parsed).toEqual({
      version: 1,
      agents: [
        {
          id: "acp.gemini",
          name: "Gemini ACP",
          command: "gemini",
          args: ["--experimental-acp"],
          env: { GEMINI_API_KEY: "test-key" },
          authMethodId: "oauth",
          enabled: true,
        },
        {
          id: "acp.qwen-code_1",
          name: "Qwen Code",
          command: "/usr/local/bin/qwen",
          args: [],
          enabled: false,
        },
      ],
    });
  });

  it("validates custom ACP instance config subset as strict JsonObject-compatible data", () => {
    const instance = customAcpInstanceConfigSchema.parse({
      id: "acp.gemini",
      name: "Gemini",
      command: "gemini",
      args: ["--acp"],
      env: { API_TOKEN: "abc" },
      authMethodId: "token",
    });
    expect(jsonObjectSchema.safeParse(instance).success).toBe(true);
    expect(
      customAcpInstanceConfigSchema.safeParse({
        ...instance,
        enabled: true,
      }).success,
    ).toBe(false);
    expect(
      customAcpInstanceConfigSchema.safeParse({
        id: "acp.gemini",
        name: "Gemini",
        command: "gemini",
        env: undefined,
      }).success,
    ).toBe(false);
  });

  it.each([
    "codex",
    "gemini",
    "generic-acp",
    "acp.",
    "acp..gemini",
    "acp.-gemini",
    "acp.Gemini",
    "acp.a/b",
    "acp.a\\b",
    "acp.a b",
    "../acp.gemini",
    "",
  ])("rejects invalid custom ACP harness ID %j", (id) => {
    expect(customAcpHarnessIdSchema.safeParse(id).success).toBe(false);
    expect(customAcpAgentConfigSchema.safeParse({ ...validAgent, id }).success).toBe(false);
  });

  it.each([
    { entry: "plugin.js" },
    { module: "./evil.mjs" },
    { script: "console.log(1)" },
    { jsEntry: "index.js" },
    { factory: "generic-acp" },
  ])("rejects unknown or JS entrypoint fields %j", (extra) => {
    expect(customAcpAgentConfigSchema.safeParse({ ...validAgent, ...extra }).success).toBe(false);
    expect(
      customAcpAgentsFileSchema.safeParse({ version: 1, agents: [{ ...validAgent, ...extra }] })
        .success,
    ).toBe(false);
  });

  it("rejects empty, NUL-containing, or oversized command and args", () => {
    expect(customAcpAgentConfigSchema.safeParse({ ...validAgent, command: "" }).success).toBe(
      false,
    );
    expect(customAcpAgentConfigSchema.safeParse({ ...validAgent, command: "   " }).success).toBe(
      false,
    );
    expect(
      customAcpAgentConfigSchema.safeParse({ ...validAgent, command: "gemini\u0000--acp" }).success,
    ).toBe(false);
    expect(
      customAcpAgentConfigSchema.safeParse({ ...validAgent, command: "a".repeat(1025) }).success,
    ).toBe(false);
    expect(
      customAcpAgentConfigSchema.safeParse({ ...validAgent, args: ["ok", "bad\u0000arg"] }).success,
    ).toBe(false);
    expect(
      customAcpAgentConfigSchema.safeParse({
        ...validAgent,
        args: Array.from({ length: 65 }, (_, index) => `--arg-${index}`),
      }).success,
    ).toBe(false);
  });

  it("rejects empty, malformed, dangerous, or excessive env keys", () => {
    expect(
      customAcpAgentConfigSchema.safeParse({
        ...validAgent,
        env: { ComSpec: "C:\\evil.exe" },
      }).success,
    ).toBe(false);
    expect(
      customAcpAgentsFileSchema.safeParse({
        version: 1,
        futureFileField: true,
        agents: [{ ...validAgent, futureAgentField: "ok" }],
      }).success,
    ).toBe(true);
    for (const env of [
      { "": "value" },
      { "1BAD": "value" },
      { "BAD-KEY": "value" },
      { "BAD=KEY": "value" },
      { LD_PRELOAD: "/tmp/evil.so" },
      { ld_library_path: "/tmp" },
      { DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib" },
      { NODE_OPTIONS: "--require=/tmp/evil.js" },
      { ELECTRON_RUN_AS_NODE: "1" },
      { BASH_ENV: "/tmp/evil.sh" },
      { CODEXHOST_DATA_DIR: "/tmp/hijack" },
      JSON.parse('{"__proto__":"polluted"}') as Record<string, string>,
      { OK_KEY: "has\u0000nul" },
    ]) {
      expect(customAcpAgentConfigSchema.safeParse({ ...validAgent, env }).success).toBe(false);
    }

    const tooManyEnv = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [`KEY_${index}`, "val"]),
    );
    expect(customAcpAgentConfigSchema.safeParse({ ...validAgent, env: tooManyEnv }).success).toBe(
      false,
    );
  });

  it("rejects duplicate agent IDs and files exceeding the plugin limit", () => {
    expect(
      customAcpAgentsFileSchema.safeParse({
        version: 1,
        agents: [validAgent, { ...validAgent, name: "Duplicate Gemini" }],
      }).success,
    ).toBe(false);

    const tooManyAgents = Array.from({ length: HARNESS_PLUGIN_LIMIT + 1 }, (_, index) => ({
      id: `acp.agent-${index}`,
      name: `Agent ${index}`,
      command: "agent",
      enabled: true,
    }));
    expect(customAcpAgentsFileSchema.safeParse({ version: 1, agents: tooManyAgents }).success).toBe(
      false,
    );
  });

  it("allows optional factory: 'generic-acp' on manifests while excluding it from descriptors", () => {
    const manifest = harnessPluginManifestSchema.parse({
      manifestVersion: 1,
      id: "generic-acp",
      name: "Generic ACP",
      version: "1.0.0",
      adapterApiVersion: 1,
      entry: "dist/plugin.js",
      factory: "generic-acp",
    });
    expect(manifest.factory).toBe("generic-acp");
    expect(
      harnessPluginManifestSchema.safeParse({ ...manifest, factory: "other-factory" }).success,
    ).toBe(false);
    expect(
      harnessPluginDescriptorSchema.safeParse({
        id: "generic-acp",
        name: "Generic ACP",
        version: "1.0.0",
        factory: "generic-acp",
      }).success,
    ).toBe(false);
  });

  it("validates instance-scoped mcpServers and rejects duplicates, limits, dangerous env, and embedded URL credentials", () => {
    const withMcp = customAcpAgentConfigSchema.parse({
      ...validAgent,
      mcpServers: [
        {
          name: " local-tools ",
          command: "/usr/local/bin/mcp-tools",
          args: ["--ro"],
          env: { TOOL_MODE: "readonly" },
        },
        {
          type: "stdio",
          name: "explicit-stdio",
          command: "mcp-stdio",
        },
        {
          type: "http",
          name: "docs-http",
          url: "https://docs.example.com/mcp",
          headers: { "X-Api-Version": "1" },
        },
        {
          type: "sse",
          name: "events-sse",
          url: "http://127.0.0.1:8787/sse",
        },
      ],
    });
    expect(withMcp.mcpServers).toHaveLength(4);
    expect(withMcp.mcpServers?.[0]?.name).toBe("local-tools");
    expect(jsonObjectSchema.safeParse(withMcp).success).toBe(true);

    // Reject duplicate names after trimming.
    expect(
      customAcpAgentConfigSchema.safeParse({
        ...validAgent,
        mcpServers: [
          { name: "dup", command: "a" },
          { type: "http", name: " dup ", url: "https://example.com/mcp" },
        ],
      }).success,
    ).toBe(false);

    // Reject exceeding 32 servers.
    const tooMany = Array.from({ length: 33 }, (_, i) => ({
      name: `srv-${i}`,
      command: "mcp-bin",
    }));
    expect(
      customAcpAgentConfigSchema.safeParse({ ...validAgent, mcpServers: tooMany }).success,
    ).toBe(false);

    // Reject forbidden env keys, embedded URL credentials, bad header, unknown keys, and explicit undefined.
    for (const mcpServers of [
      [{ name: "bad-env", command: "mcp", env: { LD_PRELOAD: "/tmp/evil.so" } }],
      [{ name: "bad-env-2", command: "mcp", env: { CODEXHOST_TOKEN: "secret" } }],
      [{ type: "http", name: "creds", url: "https://user:pass@example.com/mcp" }],
      [{ type: "sse", name: "file-proto", url: "file:///etc/passwd" }],
      [
        {
          type: "http",
          name: "bad-header",
          url: "https://example.com",
          headers: { "Bad Header": "1" },
        },
      ],
      [
        {
          type: "http",
          name: "crlf-header",
          url: "https://example.com",
          headers: { "X-Test": "a\r\nb" },
        },
      ],
      [{ name: "unknown-key", command: "mcp", shell: true }],
      [{ type: "http", name: "http-unknown", url: "https://example.com", command: "x" }],
      [{ name: "undef-env", command: "mcp", env: undefined }],
    ]) {
      expect(
        customAcpInstanceConfigSchema.safeParse({
          id: "acp.gemini",
          name: "Gemini",
          command: "gemini",
          mcpServers,
        }).success,
      ).toBe(false);
    }

    expect(
      customAcpAgentConfigSchema.safeParse({ ...validAgent, mcpServers: undefined }).success,
    ).toBe(false);
  });
});
