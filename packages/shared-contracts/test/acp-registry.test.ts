import { describe, expect, it } from "vitest";

import {
  ACP_REGISTRY_BINARY_MAX_BYTES,
  ACP_REGISTRY_INSTALL_START_METHOD,
  ACP_REGISTRY_INSTALL_STATUS_METHOD,
  ACP_REGISTRY_LIST_METHOD,
  ACP_REGISTRY_MAX_BYTES,
  ACP_REGISTRY_PLATFORMS,
  ACP_REGISTRY_UNINSTALL_METHOD,
  ACP_REGISTRY_UNPACKED_MAX_BYTES,
  CONSOLE_HOST_METHODS,
  CUSTOM_ACP_AGENTS_LIST_METHOD,
  CUSTOM_ACP_AGENTS_REMOVE_METHOD,
  CUSTOM_ACP_AGENTS_UPSERT_METHOD,
  OFFICIAL_ACP_REGISTRY_URL,
  acpRegistryBinaryTargetSchema,
  acpRegistryDocumentSchema,
  acpRegistryInstallConfirmationSchema,
  acpRegistryInstallStartParamsSchema,
  acpRegistryInstallStatusParamsSchema,
  acpRegistryInstallTaskSchema,
  acpRegistryInstalledRecordSchema,
  acpRegistryListParamsSchema,
  acpRegistryListResultSchema,
  acpRegistryNpxPackageSpecSchema,
  acpRegistryUvxPackageSpecSchema,
  acpRegistryPackageTargetSchema,
  acpRegistryUninstallParamsSchema,
  acpRegistryUninstallResultSchema,
  customAcpAgentsListParamsSchema,
  customAcpAgentsListResultSchema,
  customAcpAgentsRemoveParamsSchema,
  customAcpAgentsRemoveResultSchema,
  customAcpAgentsUpsertParamsSchema,
  customAcpAgentsUpsertResultSchema,
  findUnsafeAcpRegistryEnvKeys,
  isAcpRegistryRpcMethod,
  registryHarnessIdFor,
} from "../src/index.js";

const VALID_SHA256 = "a".repeat(64);

const OFFICIAL_STYLE_DOCUMENT = {
  version: "1.0.0",
  extraTopLevelField: "ignored-safely",
  agents: [
    {
      id: "goose",
      name: "Goose",
      version: "1.2.3",
      description: "Open-source AI developer agent",
      repository: "https://github.com/block/goose",
      website: "https://block.github.io/goose",
      authors: ["Block"],
      license: "Apache-2.0",
      license_url: "https://www.apache.org/licenses/LICENSE-2.0",
      icon: "https://cdn.agentclientprotocol.com/registry/v1/latest/goose.svg",
      futureDisplayBadge: "verified",
      distribution: {
        binary: {
          "darwin-aarch64": {
            archive:
              "https://github.com/block/goose/releases/download/v1.2.3/goose-darwin-arm64.tar.gz",
            cmd: "./goose",
            sha256: VALID_SHA256,
            args: ["acp"],
            env: { GOOSE_MODE: "acp" },
          },
          "linux-x86_64": {
            archive:
              "https://github.com/block/goose/releases/download/v1.2.3/goose-linux-x86_64.tar.gz",
            cmd: "./bin/goose",
            // Intentionally omitted sha256 to mirror real official registry entries.
          },
          "windows-x86_64": {
            archive:
              "https://github.com/block/goose/releases/download/v1.2.3/goose-windows-x86_64.zip",
            cmd: "./goose.exe",
            sha256: VALID_SHA256.toUpperCase(),
          },
        },
        futureChannel: { ignored: true },
      },
    },
    {
      id: "gemini",
      name: "Gemini CLI",
      version: "0.9.0-beta.1",
      distribution: {
        npx: {
          package: "@google/gemini-cli@0.9.0-beta.1",
          args: ["--experimental-acp"],
        },
      },
    },
    {
      id: "kimi_agent",
      name: "Kimi Agent",
      version: "0.4.2",
      distribution: {
        uvx: {
          package: "kimi-cli[acp]==0.4.2",
          args: ["acp"],
        },
      },
    },
  ],
};

describe("ACP Registry shared contracts", () => {
  it("exports stable registry constants and official platform identifiers", () => {
    expect(OFFICIAL_ACP_REGISTRY_URL).toBe(
      "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
    );
    expect(ACP_REGISTRY_MAX_BYTES).toBe(4 * 1024 * 1024);
    expect(ACP_REGISTRY_BINARY_MAX_BYTES).toBe(256 * 1024 * 1024);
    expect(ACP_REGISTRY_UNPACKED_MAX_BYTES).toBe(512 * 1024 * 1024);
    expect(ACP_REGISTRY_PLATFORMS).toEqual([
      "darwin-aarch64",
      "darwin-x86_64",
      "linux-aarch64",
      "linux-aarch64-musl",
      "linux-x86_64",
      "linux-x86_64-musl",
      "windows-aarch64",
      "windows-x86_64",
    ]);
  });

  it("parses official registry.json documents including missing binary sha256 and unknown display fields", () => {
    const parsed = acpRegistryDocumentSchema.parse(OFFICIAL_STYLE_DOCUMENT);
    expect(parsed.version).toBe("1.0.0");
    expect(parsed.agents).toHaveLength(3);
    expect(parsed.agents[0]?.distribution.binary?.["darwin-aarch64"]?.sha256).toBe(VALID_SHA256);
    expect(parsed.agents[0]?.distribution.binary?.["linux-x86_64"]?.sha256).toBeUndefined();
    expect(parsed.agents[1]?.distribution.npx?.package).toBe("@google/gemini-cli@0.9.0-beta.1");
    expect(parsed.agents[2]?.distribution.uvx?.package).toBe("kimi-cli[acp]==0.4.2");
    expect("extraTopLevelField" in parsed).toBe(false);
    expect("futureDisplayBadge" in (parsed.agents[0] ?? {})).toBe(false);
  });

  it("rejects duplicate agent IDs in a registry document", () => {
    expect(
      acpRegistryDocumentSchema.safeParse({
        version: "1.0.0",
        agents: [
          { id: "goose", name: "Goose", version: "1.0.0", distribution: {} },
          { id: "Goose", name: "Goose Duplicate", version: "1.0.0", distribution: {} },
        ],
      }).success,
    ).toBe(false);
  });

  it.each([
    "http://cdn.agentclientprotocol.com/agent.tar.gz",
    "https://user:pass@cdn.agentclientprotocol.com/agent.tar.gz",
    "https://token@cdn.agentclientprotocol.com/agent.tar.gz",
    "file:///tmp/agent.tar.gz",
    "javascript:alert(1)",
    "https://cdn.agentclientprotocol.com/agent .tar.gz",
    "https://cdn.agentclientprotocol.com/agent\\evil.tar.gz",
  ])("rejects unsafe archive URL %j", (archive) => {
    expect(
      acpRegistryBinaryTargetSchema.safeParse({
        archive,
        cmd: "./agent",
        sha256: VALID_SHA256,
      }).success,
    ).toBe(false);
  });

  it.each([
    "",
    "   ",
    "/usr/bin/agent",
    "\\windows\\agent.exe",
    "C:/agent.exe",
    "../agent",
    "./../agent",
    "bin/../../agent",
    "agent\u0000--acp",
    "bin/",
    ".",
    "./",
    "CON",
    "bin/NUL.exe",
  ])("rejects unsafe binary cmd %j", (cmd) => {
    expect(
      acpRegistryBinaryTargetSchema.safeParse({
        archive: "https://cdn.agentclientprotocol.com/agent.tar.gz",
        cmd,
        sha256: VALID_SHA256,
      }).success,
    ).toBe(false);
  });

  it("rejects malformed SHA-256 digests", () => {
    for (const sha256 of ["", "deadbeef", "g".repeat(64), "a".repeat(63), "a".repeat(65)]) {
      expect(
        acpRegistryBinaryTargetSchema.safeParse({
          archive: "https://cdn.agentclientprotocol.com/agent.tar.gz",
          cmd: "./agent",
          sha256,
        }).success,
      ).toBe(false);
    }
  });

  it.each([
    "",
    "-x",
    "--eval=evil",
    "pkg --flag",
    "pkg\targ",
    "pkg\nnewline",
    "pkg\u0000nul",
    "../local-pkg",
    "./local-pkg",
    "/abs/pkg",
    "file:./evil",
    "https://evil.example/pkg.tgz",
    "git+https://evil.example/repo.git",
    "owner/repo#main",
    "github:owner/repo",
    "agent@https://evil.example/agent.whl",
    "pkg:colon",
  ])("rejects unsafe package spec %j", (pkg) => {
    expect(acpRegistryPackageTargetSchema.safeParse({ package: pkg }).success).toBe(false);
    expect(acpRegistryNpxPackageSpecSchema.safeParse(pkg).success).toBe(false);
    expect(acpRegistryUvxPackageSpecSchema.safeParse(pkg).success).toBe(false);
  });

  it("enforces separate strict npx and uvx package spec rules", () => {
    expect(acpRegistryNpxPackageSpecSchema.safeParse("@google/gemini-cli@0.9.0").success).toBe(
      true,
    );
    expect(acpRegistryNpxPackageSpecSchema.safeParse("my-agent@^1.2.3").success).toBe(true);
    expect(acpRegistryNpxPackageSpecSchema.safeParse("owner/repo").success).toBe(false);
    expect(acpRegistryNpxPackageSpecSchema.safeParse("kimi-cli[acp]==0.4.2").success).toBe(false);

    expect(acpRegistryUvxPackageSpecSchema.safeParse("kimi-cli[acp]==0.4.2").success).toBe(true);
    expect(acpRegistryUvxPackageSpecSchema.safeParse("minion-code@0.1.44").success).toBe(true);
    expect(acpRegistryUvxPackageSpecSchema.safeParse("minion-code[acp]@0.1.44").success).toBe(true);
    expect(acpRegistryUvxPackageSpecSchema.safeParse("agent_pkg>=1.0,<2.0").success).toBe(true);
    expect(acpRegistryUvxPackageSpecSchema.safeParse("@google/gemini-cli@0.9.0").success).toBe(
      false,
    );
    expect(
      acpRegistryUvxPackageSpecSchema.safeParse("agent@https://evil.example/pkg.whl").success,
    ).toBe(false);
    expect(
      acpRegistryUvxPackageSpecSchema.safeParse("agent@git+https://evil.example/repo.git").success,
    ).toBe(false);
    expect(acpRegistryUvxPackageSpecSchema.safeParse("agent@file:///tmp/evil.whl").success).toBe(
      false,
    );
    expect(acpRegistryUvxPackageSpecSchema.safeParse("agent@git+local").success).toBe(false);
  });

  it.each([
    "@google/gemini-cli@0.9.0",
    "my-agent@^1.2.3",
    "kimi-cli[acp]==0.4.2",
    "minion-code@0.1.44",
    "agent_pkg>=1.0,<2.0",
  ])("accepts valid package spec %j", (pkg) => {
    expect(acpRegistryPackageTargetSchema.safeParse({ package: pkg }).success).toBe(true);
  });

  it("validates install confirmations and installed records strictly", () => {
    const confirmation = acpRegistryInstallConfirmationSchema.parse({
      sourceUrl: OFFICIAL_ACP_REGISTRY_URL,
      agentId: "goose",
      version: "1.2.3",
      distributionKind: "binary",
      platform: "darwin-aarch64",
      targetSpec: "https://example.com/goose.tar.gz",
      command: "./goose",
      sha256: VALID_SHA256,
    });
    expect(confirmation.distributionKind).toBe("binary");

    expect(
      acpRegistryInstallConfirmationSchema.safeParse({
        sourceUrl: OFFICIAL_ACP_REGISTRY_URL,
        agentId: "goose",
        version: "1.2.3",
        distributionKind: "binary",
        targetSpec: "https://example.com/goose.tar.gz",
        command: "./goose",
      }).success,
    ).toBe(false);

    expect(
      acpRegistryInstallConfirmationSchema.safeParse({
        sourceUrl: OFFICIAL_ACP_REGISTRY_URL,
        agentId: "gemini",
        version: "0.9.0",
        distributionKind: "npx",
        targetSpec: "@google/gemini-cli@0.9.0",
        command: "gemini-cli",
        sha256: undefined,
      }).success,
    ).toBe(false);

    const record = acpRegistryInstalledRecordSchema.parse({
      schemaVersion: 1,
      sourceUrl: OFFICIAL_ACP_REGISTRY_URL,
      agentId: "goose",
      harnessId: "acp.goose",
      name: "Goose",
      version: "1.2.3",
      distributionKind: "binary",
      platform: "darwin-aarch64",
      targetSpec: "https://example.com/goose.tar.gz",
      installPath: "/tmp/acp-agents/goose/versions/1.2.3",
      command: "/tmp/acp-agents/goose/versions/1.2.3/goose",
      sha256: VALID_SHA256,
      installedAt: "2026-12-30T00:00:00.000Z",
      futureMetadataField: "ignored-forward-compatibly",
    });
    expect(record.harnessId).toBe("acp.goose");
  });

  it("maps valid registry agent IDs to custom ACP harness IDs without collisions and rejects unsafe IDs", () => {
    expect(registryHarnessIdFor("gemini")).toBe("acp.gemini");
    expect(registryHarnessIdFor("Claude-ACP")).toBe("acp.claude-acp");
    expect(registryHarnessIdFor("kimi_agent")).toBe("acp.kimi_agent");
    expect(registryHarnessIdFor("agent.v2")).toBe("acp.agent.v2");

    // Lossy separator folding must never collide with canonical IDs or with each other.
    const collapsedDash = registryHarnessIdFor("foo--bar");
    const collapsedMixed = registryHarnessIdFor("foo-_bar");
    expect(collapsedDash).not.toBe("acp.foo-bar");
    expect(collapsedMixed).not.toBe("acp.foo-bar");
    expect(collapsedDash).not.toBe(collapsedMixed);
    expect(registryHarnessIdFor("foo--bar")).toBe(collapsedDash);

    for (const invalid of [
      "",
      "   ",
      "../evil",
      "a/b",
      "a\\b",
      "foo..bar",
      "CON",
      "a".repeat(125),
    ]) {
      expect(() => registryHarnessIdFor(invalid)).toThrow();
    }
  });

  it("identifies forbidden or malformed registry environment variable keys", () => {
    expect(
      findUnsafeAcpRegistryEnvKeys({
        SAFE_KEY: "1",
        LD_PRELOAD: "/tmp/evil.so",
        DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
        CODEXHOST_TOKEN: "secret",
        NODE_OPTIONS: "--require=evil",
        "BAD-KEY": "1",
      }),
    ).toEqual([
      "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES",
      "CODEXHOST_TOKEN",
      "NODE_OPTIONS",
      "BAD-KEY",
    ]);
  });

  it("exports ACP Registry and custom ACP RPC methods and validates strict request/response schemas", () => {
    const methods = [
      ACP_REGISTRY_LIST_METHOD,
      ACP_REGISTRY_INSTALL_START_METHOD,
      ACP_REGISTRY_INSTALL_STATUS_METHOD,
      ACP_REGISTRY_UNINSTALL_METHOD,
      CUSTOM_ACP_AGENTS_LIST_METHOD,
      CUSTOM_ACP_AGENTS_UPSERT_METHOD,
      CUSTOM_ACP_AGENTS_REMOVE_METHOD,
    ];
    for (const method of methods) {
      expect(isAcpRegistryRpcMethod(method)).toBe(true);
      expect(CONSOLE_HOST_METHODS).toContain(method);
    }
    expect(isAcpRegistryRpcMethod("codexhost/harness/plugins/list")).toBe(false);

    expect(acpRegistryListParamsSchema.parse({ refresh: true })).toEqual({ refresh: true });
    expect(acpRegistryListParamsSchema.safeParse({ refresh: undefined }).success).toBe(false);
    expect(acpRegistryListParamsSchema.safeParse({ extra: 1 }).success).toBe(false);

    const confirmation = acpRegistryInstallConfirmationSchema.parse({
      sourceUrl: OFFICIAL_ACP_REGISTRY_URL,
      agentId: "goose",
      version: "1.2.3",
      distributionKind: "binary",
      platform: "darwin-aarch64",
      targetSpec: "https://example.com/goose.tar.gz",
      command: "./goose",
      sha256: VALID_SHA256,
    });

    const listResult = acpRegistryListResultSchema.parse({
      writable: true,
      sourceUrl: OFFICIAL_ACP_REGISTRY_URL,
      fetchedAt: "2026-12-30T10:00:00.000Z",
      agents: [
        {
          id: "goose",
          harnessId: "acp.goose",
          name: "Goose",
          version: "1.2.3",
          updateAvailable: false,
          resolution: {
            supported: true,
            kind: "binary",
            platform: "darwin-aarch64",
            targetSpec: "https://example.com/goose.tar.gz",
            command: "./goose",
            canAutoInstall: true,
            confirmation,
          },
        },
      ],
    });
    expect(listResult.agents[0]?.harnessId).toBe("acp.goose");

    expect(
      acpRegistryInstallStartParamsSchema.parse({ agentId: "goose", confirmation }).agentId,
    ).toBe("goose");
    const taskId = "123e4567-e89b-42d3-a456-426614174000";
    expect(acpRegistryInstallStatusParamsSchema.parse({ taskId }).taskId).toBe(taskId);
    expect(acpRegistryInstallTaskSchema.parse({ taskId, status: "running" }).status).toBe(
      "running",
    );
    expect(
      acpRegistryInstallTaskSchema.parse({
        taskId,
        status: "failed",
        error: { code: -32077, message: "download failed" },
      }).status,
    ).toBe("failed");

    expect(acpRegistryUninstallParamsSchema.parse({ agentId: "goose" }).agentId).toBe("goose");
    expect(
      acpRegistryUninstallResultSchema.parse({
        harnessId: "acp.goose",
        removedConfig: true,
        removedFiles: true,
        restartRequired: true,
      }).restartRequired,
    ).toBe(true);

    expect(customAcpAgentsListParamsSchema.parse({})).toEqual({});
    expect(customAcpAgentsListResultSchema.parse({ writable: false, agents: [] }).writable).toBe(
      false,
    );
    expect(
      customAcpAgentsUpsertParamsSchema.parse({
        agent: {
          id: "acp.custom",
          name: "Custom",
          command: "/bin/custom",
          enabled: true,
          mcpServers: [{ type: "http", name: "docs", url: "https://docs.example.com/mcp" }],
        },
      }).agent.id,
    ).toBe("acp.custom");
    expect(
      customAcpAgentsUpsertResultSchema.parse({
        agent: {
          id: "acp.custom",
          name: "Custom",
          command: "/bin/custom",
          args: [],
          enabled: true,
        },
        restartRequired: false,
      }).restartRequired,
    ).toBe(false);
    expect(customAcpAgentsRemoveParamsSchema.parse({ id: "acp.custom" }).id).toBe("acp.custom");
    expect(
      customAcpAgentsRemoveResultSchema.parse({ removed: true, restartRequired: true }).removed,
    ).toBe(true);
  });
});
