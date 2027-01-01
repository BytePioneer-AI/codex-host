import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AgentSideConnection,
  RequestError,
  ndJsonStream,
  type Agent,
  type AgentCapabilities,
  type AuthMethod,
  type DeleteSessionRequest,
  type DisableProviderRequest,
  type ForkSessionRequest,
  type ListSessionsRequest,
  type LoadSessionRequest,
  type ProviderInfo,
  type ResumeSessionRequest,
  type SessionNotification,
  type SetProviderRequest,
} from "@agentclientprotocol/sdk";
import { harnessAuthStatusSchema, harnessIdSchema } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AcpProcess } from "../src/acp-process.js";
import { createGenericAcpAuth } from "../src/generic-acp-auth.js";
import { GenericAcpConnection } from "../src/generic-acp-connection.js";
import { GenericAcpError } from "../src/generic-acp-errors.js";
import {
  GenericAcpProviderClient,
  disableProvider,
  listProviders,
  setProvider,
} from "../src/generic-acp-providers.js";
import {
  createGenericAcpSessionImport,
  listAllAcpSessions,
  replayAcpSessionSnapshot,
} from "../src/generic-acp-session-import.js";
import {
  MAX_ADDITIONAL_DIRECTORIES,
  deleteAcpSession,
  forkAcpSession,
  loadAcpSession,
  resumeAcpSession,
  validateAdditionalDirectories,
} from "../src/generic-acp-session-ops.js";
import { AcpSessionRouter } from "../src/session-router.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function makeTempDir(prefix = "acp-session-ops-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createInMemoryConnection(
  handlers: Partial<Agent> & {
    onConnected?: (agentConnection: AgentSideConnection) => void;
  } = {},
): {
  connection: GenericAcpConnection;
  closeSpy: ReturnType<typeof vi.spyOn>;
  getAgentConnection: () => AgentSideConnection;
} {
  let agentConnection!: AgentSideConnection;
  const connection = new GenericAcpConnection({
    cwd: process.cwd(),
    environment: {},
    invocation: { command: "in-memory-acp", arguments: [] },
    timeoutMs: 5_000,
    spawn: (options) => {
      const clientToAgent = new TransformStream<Uint8Array>();
      const agentToClient = new TransformStream<Uint8Array>();
      const agentStream = ndJsonStream(agentToClient.writable, clientToAgent.readable);
      agentConnection = new AgentSideConnection((conn) => {
        handlers.onConnected?.(conn as unknown as AgentSideConnection);
        return {
          initialize:
            handlers.initialize ??
            (async () => ({
              protocolVersion: 1,
              agentCapabilities: {},
            })),
          newSession: handlers.newSession ?? (async () => ({ sessionId: "new-session" })),
          prompt: handlers.prompt ?? (async () => ({ stopReason: "end_turn" })),
          cancel: handlers.cancel ?? (async () => {}),
          authenticate: handlers.authenticate ?? (async () => ({})),
          ...(handlers.listSessions ? { listSessions: handlers.listSessions } : {}),
          ...(handlers.loadSession ? { loadSession: handlers.loadSession } : {}),
          ...(handlers.resumeSession ? { resumeSession: handlers.resumeSession } : {}),
          ...(handlers.unstable_forkSession
            ? { unstable_forkSession: handlers.unstable_forkSession }
            : {}),
          ...(handlers.deleteSession ? { deleteSession: handlers.deleteSession } : {}),
          ...(handlers.logout ? { logout: handlers.logout } : {}),
          ...(handlers.unstable_listProviders
            ? { unstable_listProviders: handlers.unstable_listProviders }
            : {}),
          ...(handlers.unstable_setProvider
            ? { unstable_setProvider: handlers.unstable_setProvider }
            : {}),
          ...(handlers.unstable_disableProvider
            ? { unstable_disableProvider: handlers.unstable_disableProvider }
            : {}),
        };
      }, agentStream);
      return AcpProcess.fromStreams(
        { readable: agentToClient.readable, writable: clientToAgent.writable },
        options,
      );
    },
  });
  const closeSpy = vi.spyOn(connection, "close");
  cleanups.push(() => connection.close().catch(() => undefined));
  return {
    connection,
    closeSpy,
    getAgentConnection: () => agentConnection,
  };
}

afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((fn) => fn()));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("listAllAcpSessions & createGenericAcpSessionImport", () => {
  test("paginates across multiple pages and forwards cwd filter", async () => {
    const receivedRequests: ListSessionsRequest[] = [];
    const { connection } = createInMemoryConnection({
      initialize: async () => ({
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { list: {} } },
      }),
      listSessions: async (params) => {
        receivedRequests.push(params);
        if (!params.cursor) {
          return {
            sessions: [
              {
                sessionId: "s-1",
                cwd: "/workspace/a",
                title: "First",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
            nextCursor: "cursor-2",
          };
        }
        if (params.cursor === "cursor-2") {
          return {
            sessions: [
              {
                sessionId: "s-2",
                cwd: "/workspace/a",
                title: "Second",
                updatedAt: "2026-01-02T00:00:00.000Z",
              },
            ],
            nextCursor: null,
          };
        }
        throw new Error(`Unexpected cursor: ${params.cursor}`);
      },
    });

    await connection.initialize();
    const sessions = await listAllAcpSessions(connection, { cwd: "/workspace/a" });
    expect(sessions.map((s) => s.sessionId)).toEqual(["s-1", "s-2"]);
    expect(receivedRequests).toEqual([
      { cwd: "/workspace/a" },
      { cwd: "/workspace/a", cursor: "cursor-2" },
    ]);
  });

  test("rejects missing capability, repeated cursor, duplicate sessionId, and max page overflow", async () => {
    const unsupported = createInMemoryConnection({
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
    });
    await unsupported.connection.initialize();
    await expect(listAllAcpSessions(unsupported.connection)).rejects.toMatchObject({
      name: "GenericAcpError",
      code: "unsupported",
    });

    const repeatedCursor = createInMemoryConnection({
      initialize: async () => ({
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { list: {} } },
      }),
      listSessions: async () => ({
        sessions: [{ sessionId: `s-${Math.random()}`, cwd: "/repo" }],
        nextCursor: "loop-cursor",
      }),
    });
    await repeatedCursor.connection.initialize();
    await expect(listAllAcpSessions(repeatedCursor.connection)).rejects.toMatchObject({
      name: "GenericAcpError",
      code: "protocolError",
    });

    const duplicateIds = createInMemoryConnection({
      initialize: async () => ({
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { list: {} } },
      }),
      listSessions: async (params) =>
        params.cursor
          ? { sessions: [{ sessionId: "dup-1", cwd: "/repo" }], nextCursor: null }
          : { sessions: [{ sessionId: "dup-1", cwd: "/repo" }], nextCursor: "p2" },
    });
    await duplicateIds.connection.initialize();
    await expect(listAllAcpSessions(duplicateIds.connection)).rejects.toMatchObject({
      name: "GenericAcpError",
      code: "protocolError",
    });

    let pageCounter = 0;
    const tooManyPages = createInMemoryConnection({
      initialize: async () => ({
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { list: {} } },
      }),
      listSessions: async () => {
        pageCounter += 1;
        return {
          sessions: [{ sessionId: `page-${pageCounter}`, cwd: "/repo" }],
          nextCursor: `next-${pageCounter}`,
        };
      },
    });
    await tooManyPages.connection.initialize();
    await expect(
      listAllAcpSessions(tooManyPages.connection, { maxPages: 3 }),
    ).rejects.toMatchObject({
      name: "GenericAcpError",
      code: "protocolError",
    });
    expect(pageCounter).toBe(3);
  });

  test("createGenericAcpSessionImport authenticates when required, resolves candidates, and always closes temp connections", async () => {
    const closeSpies: Array<ReturnType<typeof vi.spyOn>> = [];
    const authCalls: string[] = [];
    let shouldFailList = false;

    const importer = createGenericAcpSessionImport({
      harnessId: harnessIdSchema.parse("acp.import-test"),
      createConnection: () => {
        let authed = false;
        const created = createInMemoryConnection({
          initialize: async () => ({
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { list: {} } },
            authMethods: [{ id: "token-auth", name: "Token Auth" }],
          }),
          authenticate: async ({ methodId }) => {
            authCalls.push(methodId);
            authed = true;
            return {};
          },
          listSessions: async () => {
            if (shouldFailList) {
              throw new RequestError(-32603, "list boom");
            }
            if (!authed) {
              throw new RequestError(-32000, "Authentication required");
            }
            return {
              sessions: [
                {
                  sessionId: "sess-1",
                  cwd: "/workspace/one",
                  title: "Refactor engine",
                  updatedAt: "2026-05-01T10:00:00.000Z",
                },
                {
                  sessionId: "sess-no-ts",
                  cwd: "/workspace/two",
                  title: null,
                  updatedAt: null,
                },
              ],
            };
          },
        });
        closeSpies.push(created.closeSpy);
        return created.connection;
      },
    });

    const listed = await importer.listCandidates();
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.value).toEqual([
        {
          nativeSessionId: "sess-1",
          title: "Refactor engine",
          updatedAt: Date.parse("2026-05-01T10:00:00.000Z"),
          cwd: "/workspace/one",
          running: null,
        },
        {
          nativeSessionId: "sess-no-ts",
          title: null,
          updatedAt: 0,
          cwd: "/workspace/two",
          running: null,
        },
      ]);
    }
    expect(authCalls).toEqual(["token-auth"]);
    expect(closeSpies[0]).toHaveBeenCalledTimes(1);

    const resolved = await importer.resolveCandidate!("sess-1");
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.value.nativeRef).toEqual({
        harnessId: "acp.import-test",
        nativeSessionId: "sess-1",
        formatVersion: 1,
      });
      expect(resolved.value.candidate.title).toBe("Refactor engine");
    }
    expect(closeSpies[1]).toHaveBeenCalledTimes(1);

    const missing = await importer.resolveCandidate!("sess-missing");
    expect(missing).toMatchObject({ ok: false, error: { code: "sessionNotFound" } });
    expect(closeSpies[2]).toHaveBeenCalledTimes(1);

    // Temp connection is still closed when listSessions throws.
    shouldFailList = true;
    const failed = await importer.listCandidates();
    expect(failed.ok).toBe(false);
    expect(closeSpies[3]).toHaveBeenCalledTimes(1);
  });
});

describe("replayAcpSessionSnapshot", () => {
  test("reports hasStableTurnIds=true when every turn has a unique native messageId, toolCallId, or _meta.turnId", () => {
    const notifications: SessionNotification[] = [
      {
        sessionId: "s-replay",
        update: {
          sessionUpdate: "user_message_chunk",
          messageId: "u-1",
          content: { type: "text", text: "Explain " },
        },
      },
      {
        sessionId: "s-replay",
        update: {
          sessionUpdate: "user_message_chunk",
          messageId: "u-1",
          content: { type: "text", text: "ACP" },
        },
      },
      {
        sessionId: "s-replay",
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "a-1",
          content: { type: "text", text: "Agent Client Protocol" },
        },
      },
      {
        sessionId: "s-replay",
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Run check" },
        },
      },
      {
        sessionId: "s-replay",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-9",
          title: "npm test",
          kind: "execute",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "ok" } }],
        },
      },
      {
        sessionId: "s-replay",
        _meta: { turnId: "native-turn-3" },
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Meta turn" },
        },
      },
      {
        sessionId: "s-replay",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done" },
        },
      },
    ];

    const replayed = replayAcpSessionSnapshot("acp.test", "s-replay", notifications);
    expect(replayed.hasStableTurnIds).toBe(true);
    expect(replayed.replayOverflow).toBe(false);
    expect(replayed.turns).toHaveLength(3);
    expect(replayed.turns.map((t) => t.nativeTurnRef.nativeTurnKey)).toEqual([
      "m:a-1",
      "t:tc-9",
      "native-turn-3",
    ]);
    expect(replayed.turns[0]!.input).toEqual([{ type: "text", text: "Explain ACP" }]);
    expect(replayed.turns[0]!.items[0]?.item).toMatchObject({
      type: "agentMessage",
      text: "Agent Client Protocol",
    });
    expect(replayed.turns[1]!.items[0]?.item).toMatchObject({
      type: "commandExecution",
      command: "npm test",
      output: "ok",
    });
  });

  test("reports hasStableTurnIds=false when native IDs are absent, duplicated, empty, or overflowed", () => {
    const noNativeIds: SessionNotification[] = [
      {
        sessionId: "s-1",
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Hello" },
        },
      },
      {
        sessionId: "s-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Hi there" },
        },
      },
    ];
    const positional = replayAcpSessionSnapshot("acp.test", "s-1", noNativeIds);
    expect(positional.hasStableTurnIds).toBe(false);
    expect(positional.turns[0]!.nativeTurnRef.nativeTurnKey).toBe("p:0");

    const duplicateIds: SessionNotification[] = [
      {
        sessionId: "s-1",
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "T1" } },
      },
      {
        sessionId: "s-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "same-msg",
          content: { type: "text", text: "R1" },
        },
      },
      {
        sessionId: "s-1",
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "T2" } },
      },
      {
        sessionId: "s-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "same-msg",
          content: { type: "text", text: "R2" },
        },
      },
    ];
    const dupReplayed = replayAcpSessionSnapshot("acp.test", "s-1", duplicateIds);
    expect(dupReplayed.hasStableTurnIds).toBe(false);
    expect(dupReplayed.turns[0]!.nativeTurnRef.nativeTurnKey).toBe("m:same-msg");
    expect(dupReplayed.turns[1]!.nativeTurnRef.nativeTurnKey).toBe("m:same-msg#1");

    const overflowed = replayAcpSessionSnapshot(
      "acp.test",
      "s-1",
      [
        {
          sessionId: "s-1",
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "u-1",
            content: { type: "text", text: "Q" },
          },
        },
      ],
      { replayOverflow: true },
    );
    expect(overflowed.hasStableTurnIds).toBe(false);
    expect(overflowed.replayOverflow).toBe(true);

    const empty = replayAcpSessionSnapshot("acp.test", "s-1", []);
    expect(empty.hasStableTurnIds).toBe(false);
    expect(empty.turns).toEqual([]);
  });
});

describe("generic-acp-session-ops", () => {
  test("validateAdditionalDirectories checks absolute existing dirs, deduplicates, and caps count", () => {
    const dirA = makeTempDir("add-a-");
    const dirB = makeTempDir("add-b-");
    const filePath = path.join(dirA, "file.txt");
    writeFileSync(filePath, "hello");

    expect(validateAdditionalDirectories(undefined)).toEqual([]);
    expect(validateAdditionalDirectories([dirA, `${dirA}${path.sep}.`, dirB])).toEqual([
      path.resolve(dirA),
      path.resolve(dirB),
    ]);

    expect(() => validateAdditionalDirectories(["relative/path"])).toThrow(GenericAcpError);
    expect(() => validateAdditionalDirectories([path.join(dirA, "does-not-exist")])).toThrow(
      GenericAcpError,
    );
    expect(() => validateAdditionalDirectories([filePath])).toThrow(GenericAcpError);

    const tooMany = Array.from({ length: MAX_ADDITIONAL_DIRECTORIES + 1 }, () => dirA);
    expect(() => validateAdditionalDirectories(tooMany)).toThrow(GenericAcpError);
  });

  test("loadAcpSession captures replay notifications via router, filters foreign sessions, and reports overflow", async () => {
    const dir = makeTempDir("load-cwd-");
    const extraDir = makeTempDir("load-extra-");
    let receivedLoad: LoadSessionRequest | undefined;
    let emitUpdate: ((notification: SessionNotification) => Promise<void>) | undefined;

    const { connection } = createInMemoryConnection({
      onConnected: (agentConn) => {
        emitUpdate = (notification) => agentConn.sessionUpdate(notification);
      },
      initialize: async () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { additionalDirectories: {} },
        },
      }),
      loadSession: async (params) => {
        receivedLoad = params;
        await emitUpdate!({
          sessionId: "other-session",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ignore me" },
          },
        });
        await emitUpdate!({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: "u-1",
            content: { type: "text", text: "hello" },
          },
        });
        await emitUpdate!({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "a-1",
            content: { type: "text", text: "world" },
          },
        });
        return {
          modes: {
            currentModeId: "plan",
            availableModes: [{ id: "plan", name: "Plan" }],
          },
        };
      },
    });

    await connection.initialize();
    const result = await loadAcpSession(
      connection.acp,
      connection.router,
      {
        sessionId: "sess-load-1",
        cwd: dir,
        additionalDirectories: [extraDir, extraDir],
        capabilities: connection.agentCapabilities,
      },
      5_000,
    );

    expect(receivedLoad).toEqual({
      sessionId: "sess-load-1",
      cwd: path.resolve(dir),
      mcpServers: [],
      additionalDirectories: [path.resolve(extraDir)],
    });
    expect(result.response.modes?.currentModeId).toBe("plan");
    expect(result.replayOverflow).toBe(false);
    expect(result.replayNotifications).toHaveLength(2);
    expect(result.replayNotifications.every((n) => n.sessionId === "sess-load-1")).toBe(true);

    // Bounded router overflow is preserved before takeReplay clears the flag.
    const smallRouter = new AcpSessionRouter({ maxReplayNotifications: 1 });
    const acpWithSmallRouter = AcpProcess.fromStreams(
      (() => {
        const c2a = new TransformStream<Uint8Array>();
        const a2c = new TransformStream<Uint8Array>();
        const agentStream = ndJsonStream(a2c.writable, c2a.readable);
        new AgentSideConnection(
          (conn) => ({
            initialize: async () => ({ protocolVersion: 1 }),
            newSession: async () => ({ sessionId: "x" }),
            prompt: async () => ({ stopReason: "end_turn" }),
            cancel: async () => {},
            authenticate: async () => ({}),
            loadSession: async (params) => {
              await conn.sessionUpdate({
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "user_message_chunk",
                  content: { type: "text", text: "1" },
                },
              });
              await conn.sessionUpdate({
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "2" },
                },
              });
              return {};
            },
          }),
          agentStream,
        );
        return { readable: a2c.readable, writable: c2a.writable };
      })(),
      { onSessionUpdate: (n) => smallRouter.update(n) },
    );
    cleanups.push(() => acpWithSmallRouter.close().catch(() => undefined));

    const overflowResult = await loadAcpSession(acpWithSmallRouter, smallRouter, {
      sessionId: "sess-ovf",
      cwd: dir,
    });
    expect(overflowResult.replayOverflow).toBe(true);
    expect(overflowResult.replayNotifications).toHaveLength(1);
  });

  test("resumeAcpSession, forkAcpSession, and deleteAcpSession enforce capabilities and reject same-id fork", async () => {
    const dir = makeTempDir("ops-cwd-");
    const extraDir = makeTempDir("ops-extra-");
    let receivedResume: ResumeSessionRequest | undefined;
    let receivedFork: ForkSessionRequest | undefined;
    let receivedDelete: DeleteSessionRequest | undefined;
    let forkReturnsSameId = false;

    const fullCaps: AgentCapabilities = {
      loadSession: true,
      sessionCapabilities: {
        resume: {},
        fork: {},
        delete: {},
        additionalDirectories: {},
      },
    };

    const { connection } = createInMemoryConnection({
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: fullCaps }),
      resumeSession: async (params) => {
        receivedResume = params;
        return {
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
        };
      },
      unstable_forkSession: async (params) => {
        receivedFork = params;
        return {
          sessionId: forkReturnsSameId ? params.sessionId : "sess-forked-2",
        };
      },
      deleteSession: async (params) => {
        receivedDelete = params;
        return {};
      },
    });
    await connection.initialize();

    const resumed = await resumeAcpSession(connection.acp, connection.agentCapabilities, {
      sessionId: "sess-1",
      cwd: dir,
      additionalDirectories: [extraDir],
    });
    expect(resumed.modes?.currentModeId).toBe("default");
    expect(receivedResume?.additionalDirectories).toEqual([path.resolve(extraDir)]);

    const forked = await forkAcpSession(connection.acp, connection.agentCapabilities, {
      sessionId: "sess-1",
      cwd: dir,
      additionalDirectories: [extraDir],
    });
    expect(forked.sessionId).toBe("sess-forked-2");
    expect(receivedFork?.sessionId).toBe("sess-1");

    // Fake fork returning the source sessionId must be rejected as protocolError.
    forkReturnsSameId = true;
    await expect(
      forkAcpSession(connection.acp, connection.agentCapabilities, {
        sessionId: "sess-1",
        cwd: dir,
      }),
    ).rejects.toMatchObject({ name: "GenericAcpError", code: "protocolError" });

    await deleteAcpSession(connection.acp, connection.agentCapabilities, "sess-forked-2");
    expect(receivedDelete).toEqual({ sessionId: "sess-forked-2" });

    // Undeclared capabilities reject cleanly with unsupported.
    const emptyCaps: AgentCapabilities = {};
    await expect(
      resumeAcpSession(connection.acp, emptyCaps, { sessionId: "sess-1", cwd: dir }),
    ).rejects.toMatchObject({ name: "GenericAcpError", code: "unsupported" });
    await expect(
      forkAcpSession(connection.acp, emptyCaps, { sessionId: "sess-1", cwd: dir }),
    ).rejects.toMatchObject({ name: "GenericAcpError", code: "unsupported" });
    await expect(deleteAcpSession(connection.acp, emptyCaps, "sess-1")).rejects.toMatchObject({
      name: "GenericAcpError",
      code: "unsupported",
    });
    await expect(
      resumeAcpSession(
        connection.acp,
        { sessionCapabilities: { resume: {} } },
        { sessionId: "sess-1", cwd: dir, additionalDirectories: [extraDir] },
      ),
    ).rejects.toMatchObject({ name: "GenericAcpError", code: "unsupported" });
  });
});

describe("createGenericAcpAuth", () => {
  test("status, authenticate, logout, terminal guidance, and unsupported multi-slot errors conform to harnessAuthStatusSchema", async () => {
    const harnessId = harnessIdSchema.parse("acp.auth-test");
    const closeSpies: Array<ReturnType<typeof vi.spyOn>> = [];
    const authCalls: string[] = [];
    const envOverridesSeen: Array<Readonly<Record<string, string>> | undefined> = [];
    let logoutCalls = 0;
    let supportsLogout = true;
    let authMethods: AuthMethod[] = [
      { id: "agent-oauth", name: "Agent Sign-In", description: "Native ACP auth" },
      {
        type: "env_var",
        id: "api-key",
        name: "API Key",
        description: "Set API key env var",
        link: "https://example.com/keys",
        vars: [{ name: "MY_ACP_KEY", label: "ACP API Key", secret: true }],
      },
      {
        type: "terminal",
        id: "cli-login",
        name: "Terminal Login",
        description: "Interactive CLI login",
        args: ["login"],
      },
    ];

    const authChanges: Array<{ activeMethodId?: string; loggedOut: boolean }> = [];
    const auth = createGenericAcpAuth({
      harnessId,
      command: "my-acp",
      displayName: "My ACP",
      onAuthChanged: (state) => {
        authChanges.push({
          ...(state.activeMethodId ? { activeMethodId: state.activeMethodId } : {}),
          loggedOut: state.loggedOut,
        });
      },
      createConnection: (envOverrides) => {
        envOverridesSeen.push(envOverrides);
        const created = createInMemoryConnection({
          initialize: async () => ({
            protocolVersion: 1,
            agentInfo: { name: "my-acp", title: "My ACP", version: "1.0.0" },
            authMethods,
            agentCapabilities: {
              auth: supportsLogout ? { logout: {} } : {},
            },
          }),
          authenticate: async ({ methodId }) => {
            authCalls.push(methodId);
            return {};
          },
          logout: async () => {
            logoutCalls += 1;
            return {};
          },
        });
        closeSpies.push(created.closeSpy);
        return created.connection;
      },
    });

    // 1. status: side-effect-free initialize, valid schema, closes temp connection.
    const initial = await auth.handle({ harnessId, action: "status" });
    expect(() => harnessAuthStatusSchema.parse(initial)).not.toThrow();
    expect(initial.authenticated).toBe(false);
    expect(initial.methods.map((m) => m.id)).toEqual(["agent-oauth", "api-key", "cli-login"]);
    expect(initial.methods[1]).toMatchObject({
      primitive: "secret-form",
      fields: [{ id: "MY_ACP_KEY", type: "secret", helpUrl: "https://example.com/keys" }],
    });
    expect(initial.methods[2]?.remoteSupported).toBe(false);
    expect(closeSpies.at(-1)).toHaveBeenCalledTimes(1);

    // 2. terminal-only loginStart returns clear guidance without hanging or calling authenticate.
    const terminalStart = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "cli-login",
    });
    expect(() => harnessAuthStatusSchema.parse(terminalStart)).not.toThrow();
    expect(terminalStart.activeLogin?.state).toBe("waiting");
    expect(terminalStart.activeLogin?.instructions).toContain("my-acp login");
    expect(authCalls).toEqual([]);

    const terminalPoll = await auth.handle({
      harnessId,
      action: "loginStatus",
      loginId: terminalStart.activeLogin!.loginId,
    });
    expect(terminalPoll.activeLogin?.loginId).toBe(terminalStart.activeLogin!.loginId);

    const terminalCancelled = await auth.handle({
      harnessId,
      action: "loginCancel",
      loginId: terminalStart.activeLogin!.loginId,
    });
    expect(terminalCancelled.activeLogin).toBeUndefined();

    // 2b. When terminal login converges because the method disappeared from authMethods,
    // auth succeeds without retaining the disappeared methodId as activeMethodId.
    const terminalStart2 = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "cli-login",
    });
    const savedMethods = authMethods;
    authMethods = savedMethods.filter((method) => method.id !== "cli-login");
    const terminalConverged = await auth.handle({
      harnessId,
      action: "loginStatus",
      loginId: terminalStart2.activeLogin!.loginId,
    });
    expect(terminalConverged.authenticated).toBe(true);
    expect(terminalConverged.activeLogin?.state).toBe("succeeded");
    expect(authChanges.at(-1)).toEqual({ loggedOut: false });
    expect(authChanges.at(-1)?.activeMethodId).toBeUndefined();
    authMethods = savedMethods;

    // 3. Standard non-terminal authenticate method succeeds and reports removable=true (logout supported).
    const agentLogin = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "agent-oauth",
    });
    expect(() => harnessAuthStatusSchema.parse(agentLogin)).not.toThrow();
    expect(agentLogin.authenticated).toBe(true);
    expect(agentLogin.activeAccountId).toBe("agent-oauth");
    expect(agentLogin.accounts[0]?.removable).toBe(true);
    expect(agentLogin.activeLogin?.state).toBe("succeeded");
    expect(authCalls).toEqual(["agent-oauth"]);

    // 4. env_var method forwards collected secrets into createConnection and authenticates.
    const envLogin = await auth.handle({
      harnessId,
      action: "loginStart",
      methodId: "api-key",
      secrets: { MY_ACP_KEY: "super-secret-token" },
    });
    expect(envLogin.authenticated).toBe(true);
    expect(envOverridesSeen.at(-1)).toEqual({ MY_ACP_KEY: "super-secret-token" });
    expect(authCalls).toEqual(["agent-oauth", "api-key"]);

    // 5. logout calls connection.logout({}) and clears authenticated state.
    const loggedOut = await auth.handle({ harnessId, action: "logout" });
    expect(() => harnessAuthStatusSchema.parse(loggedOut)).not.toThrow();
    expect(logoutCalls).toBe(1);
    expect(loggedOut.authenticated).toBe(false);
    expect(loggedOut.accounts).toEqual([]);

    // 6. logout when agent does not advertise auth.logout rejects with unsupported.
    supportsLogout = false;
    await expect(auth.handle({ harnessId, action: "logout" })).rejects.toMatchObject({
      name: "GenericAcpError",
      code: "unsupported",
    });

    // 7. Unsupported multi-account slot operations honestly reject without fabricating fake slots.
    await expect(
      auth.handle({ harnessId, action: "switchAccount", accountId: "slot-2" }),
    ).rejects.toMatchObject({ name: "GenericAcpError", code: "unsupported" });
    await expect(
      auth.handle({ harnessId, action: "loginStart", methodId: "agent-oauth", addAsNewSlot: true }),
    ).rejects.toMatchObject({ name: "GenericAcpError", code: "unsupported" });
    await expect(
      auth.handle({ harnessId, action: "loginSubmit", loginId: "any", input: "code" }),
    ).rejects.toMatchObject({ name: "GenericAcpError", code: "unsupported" });

    // Every single spawned connection was closed.
    for (const spy of closeSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }

    // Verify status when agent advertises no authMethods and logout=false.
    authMethods = [];
    const openAuth = createGenericAcpAuth({
      harnessId,
      createConnection: () =>
        createInMemoryConnection({
          initialize: async () => ({
            protocolVersion: 1,
            authMethods: [],
            agentCapabilities: {},
          }),
        }).connection,
    });
    const openStatus = await openAuth.handle({ harnessId, action: "status" });
    expect(() => harnessAuthStatusSchema.parse(openStatus)).not.toThrow();
    expect(openStatus.authenticated).toBe(true);
    expect(openStatus.accounts).toEqual([]);
  });
});

describe("generic-acp-providers", () => {
  test("listProviders, setProvider, and disableProvider invoke ACP unstable provider RPCs and enforce capability", async () => {
    const providerState: ProviderInfo[] = [
      {
        providerId: "main",
        supported: ["openai", "anthropic"],
        required: true,
        current: { apiType: "openai", baseUrl: "https://api.openai.com/v1" },
      },
      {
        providerId: "secondary",
        supported: ["openai"],
        required: false,
        current: null,
      },
    ];
    let lastSet: SetProviderRequest | undefined;
    let lastDisable: DisableProviderRequest | undefined;

    const { connection } = createInMemoryConnection({
      initialize: async () => ({
        protocolVersion: 1,
        agentCapabilities: { providers: {} },
      }),
      unstable_listProviders: async () => ({ providers: providerState }),
      unstable_setProvider: async (request) => {
        lastSet = request;
        return {};
      },
      unstable_disableProvider: async (request) => {
        lastDisable = request;
        return {};
      },
    });
    await connection.initialize();

    const listed = await listProviders(connection.acp, connection.agentCapabilities);
    expect(listed.providers).toHaveLength(2);
    expect(listed.providers[0]?.providerId).toBe("main");

    await setProvider(connection.acp, connection.agentCapabilities, {
      providerId: "secondary",
      apiType: "openai",
      baseUrl: "https://proxy.example.com/v1",
      headers: { Authorization: "Bearer test-token" },
    });
    expect(lastSet).toEqual({
      providerId: "secondary",
      apiType: "openai",
      baseUrl: "https://proxy.example.com/v1",
      headers: { Authorization: "Bearer test-token" },
    });

    await disableProvider(connection.acp, connection.agentCapabilities, {
      providerId: "secondary",
    });
    expect(lastDisable).toEqual({ providerId: "secondary" });

    // GenericAcpProviderClient bound instance delegates identically.
    const client = new GenericAcpProviderClient(connection);
    const listedViaClient = await client.listProviders();
    expect(listedViaClient.providers.map((p) => p.providerId)).toEqual(["main", "secondary"]);

    // Rejects invalid baseUrl and header control characters before sending.
    await expect(
      client.setProvider({
        providerId: "secondary",
        apiType: "openai",
        baseUrl: "file:///etc/passwd",
      }),
    ).rejects.toMatchObject({ name: "GenericAcpError", code: "invalidRequest" });
    await expect(
      client.setProvider({
        providerId: "secondary",
        apiType: "openai",
        baseUrl: "https://proxy.example.com/v1",
        headers: { "X-Bad": "line1\r\nInjected: 1" },
      }),
    ).rejects.toMatchObject({ name: "GenericAcpError", code: "invalidRequest" });

    // Undeclared providers capability rejects all three operations with unsupported.
    const noProvidersCaps: AgentCapabilities = {};
    await expect(listProviders(connection.acp, noProvidersCaps)).rejects.toMatchObject({
      name: "GenericAcpError",
      code: "unsupported",
    });
    await expect(
      setProvider(connection.acp, noProvidersCaps, {
        providerId: "secondary",
        apiType: "openai",
        baseUrl: "https://proxy.example.com/v1",
      }),
    ).rejects.toMatchObject({ name: "GenericAcpError", code: "unsupported" });
    await expect(
      disableProvider(connection.acp, noProvidersCaps, { providerId: "secondary" }),
    ).rejects.toMatchObject({ name: "GenericAcpError", code: "unsupported" });
  });
});
