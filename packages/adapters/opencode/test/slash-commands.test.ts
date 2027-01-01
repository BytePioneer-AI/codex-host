import { describe, expect, it, vi } from "vitest";
import { COMMON_EXCLUDED_LIVE_COMMANDS } from "@codexhost/harness-adapter";

import { OpenCodeAdapter as VersionedOpenCodeAdapter } from "../src/versioned-adapter.js";
import { OpenCodeAdapter as V1Adapter } from "../src/opencode-adapter.js";
import { V2Adapter } from "../src/v2/adapter.js";
import {
  OPENCODE_COMPACT_COMMAND_ID,
  OPENCODE_STATIC_COMMAND_CATALOG,
  OpenCodeLiveCommandCatalog,
  parseLiveCommandArguments,
  refreshOpenCodeCommandCatalog,
} from "../src/slash-commands.js";

describe("OpenCode live slash command catalog", () => {
  it("declares liveCommandCatalog on versioned, v1, and v2 adapters with immutable static catalog", async () => {
    const adapters = [new VersionedOpenCodeAdapter(), new V1Adapter(), new V2Adapter({})];
    try {
      for (const adapter of adapters) {
        expect(adapter.liveCommandCatalog).toBe(true);
        expect(adapter.commandCatalog).toEqual(OPENCODE_STATIC_COMMAND_CATALOG);
        expect(adapter.commandCatalog.source).toBe("static");
        expect(adapter.commandCatalog.commands).toEqual([
          expect.objectContaining({
            id: OPENCODE_COMPACT_COMMAND_ID,
            invocation: "/compact",
            argumentMode: "none",
          }),
        ]);
      }
    } finally {
      await Promise.all(adapters.map((adapter) => adapter.close()));
    }
  });

  it("filters common excluded commands, prefixes, and native skills while preserving built-ins", () => {
    const catalog = new OpenCodeLiveCommandCatalog();
    const updated = catalog.update(
      [
        { name: "compact", description: "Native compact should not override built-in" },
        { name: "/review", description: "Review the diff" },
        { name: "deploy-check", description: "Run deploy checks" },
        { name: "clear", description: "Session reset" },
        { name: "model", description: "Model switcher" },
        { name: "permissions", description: "Permissions" },
        { name: "loop", description: "Loop" },
        { name: "__internal", description: "Internal" },
        { name: "hooks-edit", description: "Hook management" },
        { name: "frontend-design", description: "Skill via source", source: "skill" },
        { name: "code-review", description: "Skill via skill list" },
        { name: "deploy", description: "Explicit command sharing skill name", source: "command" },
        { name: "mcp-tool", description: "MCP command sharing skill name", source: "mcp" },
        { name: "has space", description: "Invalid token" },
      ],
      ["/code-review", "deploy", "mcp-tool"],
    );

    expect(updated.source).toBe("live");
    expect(
      updated.commands.map(({ id, invocation, argumentMode }) => [id, invocation, argumentMode]),
    ).toEqual([
      [OPENCODE_COMPACT_COMMAND_ID, "/compact", "none"],
      ["opencode.slash.review", "/review", "text"],
      ["opencode.slash.deploy-check", "/deploy-check", "text"],
      ["opencode.slash.deploy", "/deploy", "text"],
      ["opencode.slash.mcp-tool", "/mcp-tool", "text"],
    ]);
    expect(catalog.resolveCommand("opencode.slash.review")).toEqual({ name: "review" });
    expect(catalog.resolveCommand("opencode.slash.deploy")).toEqual({ name: "deploy" });
    expect(catalog.resolveCommand("opencode.slash.mcp-tool")).toEqual({ name: "mcp-tool" });
    expect(catalog.resolveCommand("opencode.slash.frontend-design")).toBeNull();
    expect(catalog.resolveCommand("opencode.slash.code-review")).toBeNull();
    expect(catalog.resolveCommand("opencode.slash.clear")).toBeNull();
    expect(catalog.resolveCommand(OPENCODE_COMPACT_COMMAND_ID)).toBeNull();

    // Every common excluded command name is dropped.
    const excludedCheck = new OpenCodeLiveCommandCatalog().update(
      [...COMMON_EXCLUDED_LIVE_COMMANDS].map((name) => ({ name })),
    );
    expect(excludedCheck.source).toBe("live");
    expect(excludedCheck.commands.map(({ invocation }) => invocation)).toEqual(["/compact"]);

    // Static catalog stays unchanged.
    expect(OPENCODE_STATIC_COMMAND_CATALOG.source).toBe("static");
    expect(OPENCODE_STATIC_COMMAND_CATALOG.commands).toHaveLength(1);
  });

  it("keeps live catalogs isolated across independent sessions/workspaces", () => {
    const workspaceA = new OpenCodeLiveCommandCatalog();
    const workspaceB = new OpenCodeLiveCommandCatalog();

    const catalogA = workspaceA.update([{ name: "alpha", description: "Workspace A command" }]);
    const catalogB = workspaceB.update([{ name: "beta", description: "Workspace B command" }]);

    expect(catalogA.commands.map(({ invocation }) => invocation)).toEqual(["/compact", "/alpha"]);
    expect(catalogB.commands.map(({ invocation }) => invocation)).toEqual(["/compact", "/beta"]);
    expect(workspaceA.resolveCommand("opencode.slash.beta")).toBeNull();
    expect(workspaceB.resolveCommand("opencode.slash.alpha")).toBeNull();
    expect(OPENCODE_STATIC_COMMAND_CATALOG.commands.map(({ invocation }) => invocation)).toEqual([
      "/compact",
    ]);
  });

  it("degrades to static catalog on discovery error or timeout, and tolerates skill list failures", async () => {
    const catalog = new OpenCodeLiveCommandCatalog();

    // Initial live load succeeds even when listSkills fails.
    const withSkillFailure = await refreshOpenCodeCommandCatalog(
      catalog,
      {
        listCommands: async () => [
          { name: "review", description: "Review changes" },
          { name: "v1-skill", source: "skill" },
        ],
        listSkills: async () => {
          throw new Error("skills endpoint unavailable");
        },
      },
      100,
    );
    expect(withSkillFailure.source).toBe("live");
    expect(withSkillFailure.commands.map(({ invocation }) => invocation)).toEqual([
      "/compact",
      "/review",
    ]);

    // Command list rejection degrades back to static catalog.
    const afterError = await refreshOpenCodeCommandCatalog(
      catalog,
      {
        listCommands: async () => {
          throw new Error("boom");
        },
      },
      100,
    );
    expect(afterError).toEqual(OPENCODE_STATIC_COMMAND_CATALOG);
    expect(afterError.source).toBe("static");
    expect(catalog.isLive).toBe(false);

    // Command list timeout degrades cleanly without hanging.
    const afterTimeout = await refreshOpenCodeCommandCatalog(
      catalog,
      {
        listCommands: () => new Promise(() => undefined),
      },
      20,
    );
    expect(afterTimeout).toEqual(OPENCODE_STATIC_COMMAND_CATALOG);
    expect(afterTimeout.source).toBe("static");

    // Concurrent refresh calls share one in-flight request.
    const listCommands = vi.fn(async () => [{ name: "lint", description: "Run lint" }]);
    const [first, second] = await Promise.all([
      catalog.refresh({ listCommands }, 100),
      catalog.refresh({ listCommands }, 100),
    ]);
    expect(listCommands).toHaveBeenCalledTimes(1);
    expect(first).toEqual(second);
    expect(first.commands.map(({ invocation }) => invocation)).toEqual(["/compact", "/lint"]);
  });

  it("validates live command arguments strictly", () => {
    expect(parseLiveCommandArguments(undefined)).toEqual({ ok: true, value: "" });
    expect(parseLiveCommandArguments({})).toEqual({ ok: true, value: "" });
    expect(parseLiveCommandArguments({ text: "  security focus  " })).toEqual({
      ok: true,
      value: "security focus",
    });
    expect(parseLiveCommandArguments({ text: 42 as unknown as string })).toMatchObject({
      ok: false,
      error: { code: "invalidRequest" },
    });
    expect(parseLiveCommandArguments({ extra: "nope" })).toMatchObject({
      ok: false,
      error: { code: "invalidRequest" },
    });
  });
});
