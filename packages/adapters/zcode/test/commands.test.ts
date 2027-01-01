import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { harnessCommandCatalogSchema, hostTurnIdSchema } from "@codexhost/shared-contracts";
import { ZcodeAdapter } from "../src/adapter.js";
import { COMMAND_CATALOG } from "../src/commands.js";
import { snapshotSchema, type NativeSnapshot } from "../src/protocol.js";
import { ZcodeSession } from "../src/session.js";
import type { CliTransport } from "../src/transport.js";

const WORKSPACE = { workspacePath: tmpdir(), workspaceKey: tmpdir() };

type SlashCommandInput = { name: string; description: string; source?: string };

function makeSnapshot(
  options: {
    sessionId?: string;
    slashCommands?: SlashCommandInput[];
  } = {},
): NativeSnapshot {
  return snapshotSchema.parse({
    protocol: { name: "ZCode Protocol", version: 1 },
    session: {
      sessionId: options.sessionId ?? "native-session",
      workspace: WORKSPACE,
      title: "",
      status: "idle",
      mode: "build",
      createdAt: 0,
      updatedAt: 0,
      sessionKind: "main",
    },
    settings: {
      model: { available: [] },
      thoughtLevel: { enabled: false, available: [] },
      mode: { current: "build" },
    },
    projection: { status: "idle", contextUsed: 0, contextWindow: 0 },
    messages: [],
    runtime: {},
    ...(options.slashCommands !== undefined ? { slashCommands: options.slashCommands } : {}),
  });
}

function createSessionFixture(
  options: {
    sessionId?: string;
    initialSlashCommands?: SlashCommandInput[];
    nextSnapshot?: () => NativeSnapshot;
  } = {},
) {
  const sessionId = options.sessionId ?? "native-session";
  const initial = makeSnapshot({
    sessionId,
    ...(options.initialSlashCommands !== undefined
      ? { slashCommands: options.initialSlashCommands }
      : {}),
  });
  let current = initial;
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const commands: Array<{
    sessionId: string | null;
    type: string;
    payload: unknown;
    commandId?: string;
  }> = [];
  const transport = {
    options: { cwd: WORKSPACE.workspacePath },
    locator: { backend: "local-service" },
    onFault: undefined as ((error: Error) => void) | undefined,
    listen: vi.fn(async () => async () => {}),
    request: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      requests.push({ method, params });
      if (method === "readSession") {
        current = options.nextSnapshot ? options.nextSnapshot() : current;
        return current;
      }
      if (method === "listSessionSubagents") {
        return { running: [], ended: { items: [] } };
      }
      if (method === "compactSession") {
        return { accepted: true };
      }
      if (method === "goalSession") {
        return { startedTurn: false, response: "Goal updated" };
      }
      return current;
    }),
    command: vi.fn(
      async (
        targetSessionId: string | null,
        type: string,
        payload: unknown,
        commandId?: string,
      ) => {
        commands.push({ sessionId: targetSessionId, type, payload, commandId });
        return { status: "accepted" };
      },
    ),
    close: vi.fn(async () => undefined),
  };
  const session = new ZcodeSession(transport as unknown as CliTransport, initial, vi.fn());
  return {
    session,
    transport,
    requests,
    commands,
    setSnapshot(next: NativeSnapshot) {
      current = next;
    },
  };
}

describe("ZCode live slash command catalog", () => {
  it("declares liveCommandCatalog and keeps the adapter default catalog static and immutable", async () => {
    const adapter = new ZcodeAdapter();
    try {
      expect(adapter.liveCommandCatalog).toBe(true);
      expect(adapter.commandCatalog).toEqual(COMMAND_CATALOG);
      expect(adapter.commandCatalog.source).toBe("static");
      expect(adapter.commandCatalog.commands.map((command) => command.invocation)).toEqual([
        "/compact",
        "/goal",
      ]);

      const before = structuredClone(adapter.commandCatalog);
      const { session } = createSessionFixture({
        initialSlashCommands: [
          { name: "review", description: "Review pending changes", source: "custom" },
        ],
      });
      const listed = await session.commands.list();
      expect(listed.ok).toBe(true);
      if (!listed.ok) throw new Error(listed.error.message);
      expect(listed.value.source).toBe("live");
      expect(listed.value.commands.some((command) => command.invocation === "/review")).toBe(true);
      expect(adapter.commandCatalog).toEqual(before);
      expect(session.commands.staticCatalog).toEqual(COMMAND_CATALOG);
      await session.close();
    } finally {
      await adapter.close();
    }
  });

  it("returns the static default catalog before a snapshot reports slashCommands, then refreshes to live", async () => {
    const fixture = createSessionFixture();
    try {
      expect(fixture.session.commands.staticCatalog).toEqual(COMMAND_CATALOG);
      const initial = await fixture.session.commands.list();
      expect(initial).toEqual({ ok: true, value: COMMAND_CATALOG });

      fixture.setSnapshot(
        makeSnapshot({
          slashCommands: [
            { name: "init", description: "Initialize workspace instructions", source: "builtin" },
            { name: "review", description: "Review staged changes", source: "custom" },
          ],
        }),
      );
      await fixture.session.subscribe();

      const live = await fixture.session.commands.list();
      expect(live.ok).toBe(true);
      if (!live.ok) throw new Error(live.error.message);
      expect(harnessCommandCatalogSchema.parse(live.value)).toEqual(live.value);
      expect(live.value.source).toBe("live");
      expect(live.value.commands.map((command) => command.invocation)).toEqual([
        "/compact",
        "/goal",
        "/init",
        "/review",
      ]);

      // A later snapshot omitting slashCommands preserves the already-loaded live catalog.
      fixture.setSnapshot(makeSnapshot());
      expect((await fixture.session.readSnapshot()).ok).toBe(true);
      const preserved = await fixture.session.commands.list();
      expect(preserved).toEqual(live);
    } finally {
      await fixture.session.close();
    }
  });

  it("filters excluded live commands and preserves built-in /compact and /goal on clashes", async () => {
    const fixture = createSessionFixture({
      initialSlashCommands: [
        { name: "compact", description: "Native compact override", source: "builtin" },
        { name: "goal", description: "Native goal override", source: "builtin" },
        { name: "clear", description: "Clear session", source: "builtin" },
        { name: "model", description: "Switch model", source: "builtin" },
        { name: "exit", description: "Exit session", source: "builtin" },
        { name: "login", description: "Login", source: "builtin" },
        { name: "mcp", description: "Manage MCP", source: "builtin" },
        { name: "__internal", description: "Internal command", source: "custom" },
        { name: "review", description: "Review diff", source: "custom" },
      ],
    });
    try {
      const listed = await fixture.session.commands.list();
      expect(listed.ok).toBe(true);
      if (!listed.ok) throw new Error(listed.error.message);
      expect(listed.value.source).toBe("live");
      expect(listed.value.commands.map((command) => command.invocation)).toEqual([
        "/compact",
        "/goal",
        "/review",
      ]);

      // Built-ins win on name clashes and retain their dedicated descriptors and RPC paths.
      expect(listed.value.commands[0]).toEqual(COMMAND_CATALOG.commands[0]);
      expect(listed.value.commands[1]).toEqual(COMMAND_CATALOG.commands[1]);

      const compactResult = await fixture.session.commands.execute({
        commandId: "compact",
        turnId: hostTurnIdSchema.parse("turn-compact"),
        arguments: { text: "keep decisions" },
      });
      expect(compactResult).toEqual({ ok: true, value: { turnId: "turn-compact" } });
      expect(fixture.requests).toContainEqual({
        method: "compactSession",
        params: {
          sessionId: "native-session",
          inputId: "turn-compact",
          instructions: "keep decisions",
        },
      });
      expect(fixture.commands).toEqual([]);
    } finally {
      await fixture.session.close();
    }

    const goalFixture = createSessionFixture({
      initialSlashCommands: [
        { name: "goal", description: "Native goal override", source: "builtin" },
      ],
    });
    try {
      const goalResult = await goalFixture.session.commands.execute({
        commandId: "goal",
        turnId: hostTurnIdSchema.parse("turn-goal"),
        arguments: { text: "ship feature" },
      });
      expect(goalResult).toEqual({ ok: true, value: { turnId: "turn-goal" } });
      expect(goalFixture.requests).toContainEqual({
        method: "goalSession",
        params: {
          sessionId: "native-session",
          inputId: "turn-goal",
          action: "set",
          objective: "ship feature",
        },
      });
      expect(goalFixture.commands).toEqual([]);
    } finally {
      await goalFixture.session.close();
    }
  });

  it("reports source: live even when all live commands are filtered out", async () => {
    const fixture = createSessionFixture({
      initialSlashCommands: [
        { name: "clear", description: "Clear session", source: "builtin" },
        { name: "compact", description: "Compact", source: "builtin" },
      ],
    });
    try {
      const listed = await fixture.session.commands.list();
      expect(listed.ok).toBe(true);
      if (!listed.ok) throw new Error(listed.error.message);
      expect(listed.value.source).toBe("live");
      expect(listed.value.commands).toEqual(COMMAND_CATALOG.commands);
    } finally {
      await fixture.session.close();
    }
  });

  it("executes live commands via sendText as `/<name> <args>` and rejects unknown or excluded commands", async () => {
    const fixture = createSessionFixture({
      initialSlashCommands: [
        { name: "review", description: "Review code", source: "custom" },
        { name: "init", description: "Initialize project", source: "builtin" },
        { name: "clear", description: "Clear conversation", source: "builtin" },
      ],
    });
    try {
      const listed = await fixture.session.commands.list();
      expect(listed.ok).toBe(true);
      if (!listed.ok) throw new Error(listed.error.message);
      const reviewCommand = listed.value.commands.find(
        (command) => command.invocation === "/review",
      );
      const initCommand = listed.value.commands.find((command) => command.invocation === "/init");
      expect(reviewCommand).toBeDefined();
      expect(initCommand).toBeDefined();

      const excludedResult = await fixture.session.commands.execute({
        commandId: "zcode:live:clear",
        turnId: hostTurnIdSchema.parse("turn-excluded"),
      });
      expect(excludedResult).toMatchObject({ ok: false, error: { code: "invalidRequest" } });

      const unknownResult = await fixture.session.commands.execute({
        commandId: "zcode:live:missing",
        turnId: hostTurnIdSchema.parse("turn-unknown"),
      });
      expect(unknownResult).toMatchObject({ ok: false, error: { code: "invalidRequest" } });

      const runWithArgs = await fixture.session.commands.execute({
        commandId: reviewCommand!.id,
        turnId: hostTurnIdSchema.parse("turn-review"),
        arguments: { text: "packages/adapters/zcode" },
      });
      expect(runWithArgs).toEqual({ ok: true, value: { turnId: "turn-review" } });
      expect(fixture.commands).toEqual([
        {
          sessionId: "native-session",
          type: "sendText",
          payload: { text: "/review packages/adapters/zcode" },
          commandId: "turn-review",
        },
      ]);
    } finally {
      await fixture.session.close();
    }

    const noArgsFixture = createSessionFixture({
      initialSlashCommands: [
        { name: "init", description: "Initialize project", source: "builtin" },
      ],
    });
    try {
      const listed = await noArgsFixture.session.commands.list();
      if (!listed.ok) throw new Error(listed.error.message);
      const initCommand = listed.value.commands.find((command) => command.invocation === "/init");
      const runNoArgs = await noArgsFixture.session.commands.execute({
        commandId: initCommand!.id,
        turnId: hostTurnIdSchema.parse("turn-init"),
        arguments: { text: "   " },
      });
      expect(runNoArgs).toEqual({ ok: true, value: { turnId: "turn-init" } });
      expect(noArgsFixture.commands).toEqual([
        {
          sessionId: "native-session",
          type: "sendText",
          payload: { text: "/init" },
          commandId: "turn-init",
        },
      ]);
    } finally {
      await noArgsFixture.session.close();
    }
  });

  it("isolates live command catalogs across sessions opened from the same adapter", async () => {
    let createdCount = 0;
    const snapshotsBySession = new Map<string, NativeSnapshot>([
      [
        "session-a",
        makeSnapshot({
          sessionId: "session-a",
          slashCommands: [{ name: "alpha", description: "Alpha command", source: "custom" }],
        }),
      ],
      [
        "session-b",
        makeSnapshot({
          sessionId: "session-b",
          slashCommands: [{ name: "beta", description: "Beta command", source: "custom" }],
        }),
      ],
    ]);
    const adapter = new ZcodeAdapter({
      createTransport: () =>
        ({
          options: { cwd: WORKSPACE.workspacePath },
          locator: { backend: "local-service" },
          startPlan: false,
          start: async () => undefined,
          close: async () => undefined,
          listen: async () => async () => {},
          command: async (_id: null, type: string) => {
            if (type === "createSession") {
              createdCount += 1;
              return {
                result: {
                  type: "createSession",
                  sessionId: createdCount === 1 ? "session-a" : "session-b",
                },
              };
            }
            return { status: "accepted" };
          },
          request: async (method: string, params?: { sessionId?: string }) => {
            if (method === "createDraftSession") return makeSnapshot({ sessionId: "draft" });
            if (method === "closeSession") return undefined;
            if (method === "readSession" && params?.sessionId) {
              return snapshotsBySession.get(params.sessionId);
            }
            throw new Error(`Unexpected request: ${method}`);
          },
        }) as unknown as CliTransport,
    });
    try {
      const openedA = await adapter.open({ kind: "create", cwd: WORKSPACE.workspacePath });
      const openedB = await adapter.open({ kind: "create", cwd: WORKSPACE.workspacePath });
      expect(openedA.ok).toBe(true);
      expect(openedB.ok).toBe(true);
      if (!openedA.ok || !openedB.ok) throw new Error("Failed to open test sessions");

      const listA = await openedA.value.commands?.list();
      const listB = await openedB.value.commands?.list();
      expect(listA?.ok).toBe(true);
      expect(listB?.ok).toBe(true);
      if (!listA?.ok || !listB?.ok) throw new Error("Failed to list session commands");

      expect(listA.value.commands.map((command) => command.invocation)).toEqual([
        "/compact",
        "/goal",
        "/alpha",
      ]);
      expect(listB.value.commands.map((command) => command.invocation)).toEqual([
        "/compact",
        "/goal",
        "/beta",
      ]);
      expect(adapter.commandCatalog).toEqual(COMMAND_CATALOG);
    } finally {
      await adapter.close();
    }
  });
});
