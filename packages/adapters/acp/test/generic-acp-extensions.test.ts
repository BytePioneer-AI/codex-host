import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACP_EXTENSION_API_VERSION,
  GenericAcpAdapter,
  GenericAcpConnection,
  extractStableTurnId,
  negotiateAcpExtensions,
  resolveGenericAcpInvocation,
  toAcpMcpServers,
  validateGenericAcpMcpServers,
  type AcpExtensionHandler,
  type GenericAcpMcpServerConfig,
} from "@codexhost/adapter-acp";
import type { HarnessOutput, HarnessSession } from "@codexhost/harness-adapter";
import { hostTurnIdSchema } from "@codexhost/shared-contracts";
import { afterEach, describe, expect, test } from "vitest";

const FIXTURE_PATH = fileURLToPath(new URL("./fixtures/generic-acp-agent.mjs", import.meta.url));
const adapters: GenericAcpAdapter[] = [];
const connections: GenericAcpConnection[] = [];
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "generic-acp-ext-test-"));
  tempDirs.push(dir);
  return dir;
}

function createExtAdapter(options: {
  id: string;
  meta?: unknown;
  turnIdMode?: string;
  logFile?: string;
  liveOnly?: boolean;
  mcpServers?: readonly GenericAcpMcpServerConfig[];
  extensions?: readonly AcpExtensionHandler[];
}): GenericAcpAdapter {
  const env: Record<string, string> = {
    AGENT_TAG: options.id,
    ...(options.meta !== undefined ? { AGENT_META_JSON: JSON.stringify(options.meta) } : {}),
    ...(options.turnIdMode ? { AGENT_TURN_ID_MODE: options.turnIdMode } : {}),
  };
  const args = [
    FIXTURE_PATH,
    "--mode",
    "minimal",
    ...(options.logFile ? ["--log", options.logFile] : []),
  ];
  const adapter = new GenericAcpAdapter({
    config: {
      id: options.id,
      command: process.execPath,
      args,
      env,
      ...(options.mcpServers !== undefined ? { mcpServers: options.mcpServers } : {}),
    },
    environment: process.env,
    ...(options.liveOnly !== undefined ? { liveOnly: options.liveOnly } : {}),
    ...(options.extensions ? { extensions: options.extensions } : {}),
  });
  adapters.push(adapter);
  return adapter;
}

function collectOutputs(session: HarnessSession) {
  const items: HarnessOutput[] = [];
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const wake of waiters.splice(0)) wake();
  };
  const done = (async () => {
    for await (const output of session.outputs) {
      items.push(output);
      notify();
    }
    notify();
  })();
  const waitFor = async <T>(
    predicate: (outputs: readonly HarnessOutput[]) => T | undefined,
    timeoutMs = 10_000,
  ): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const match = predicate(items);
      if (match !== undefined) return match;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for output; received ${items.length} outputs`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };
  return { items, done, waitFor };
}

function extractAgentText(outputs: readonly HarnessOutput[], turnId: string): string {
  return outputs
    .filter(
      (o): o is Extract<HarnessOutput, { kind: "event" }> =>
        o.kind === "event" &&
        o.event.type === "item.completed" &&
        o.event.turnId === turnId &&
        o.event.snapshot.item.type === "agentMessage",
    )
    .map((o) =>
      o.event.type === "item.completed" && o.event.snapshot.item.type === "agentMessage"
        ? o.event.snapshot.item.text
        : "",
    )
    .join("");
}

afterEach(async () => {
  await Promise.allSettled([
    ...adapters.splice(0).map((adapter) => adapter.close()),
    ...connections.splice(0).map((connection) => connection.close()),
  ]);
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ACP _meta extension negotiation unit checks", () => {
  test("ignores missing, unknown namespace, mismatched version, and malformed _meta", () => {
    const cases: Array<Record<string, unknown> | undefined> = [
      undefined,
      {},
      { unknownVendor: { version: 1, stableTurnId: true, steer: { method: "session/steer" } } },
      { codexhost: { version: 2, stableTurnId: true, steer: { method: "session/steer" } } },
      { codexhost: { version: "1", stableTurnId: true } },
      // Missing explicit version must not activate capabilities.
      { codexhost: { stableTurnId: true, steer: { method: "session/steer" } } },
      // Steer without an explicit allowlisted method is ignored.
      { codexhost: { version: 1, steer: true } },
      { codexhost: { version: 1, steer: { method: "shell/exec" } } },
      { codexhost: "invalid-non-object" },
    ];

    for (const meta of cases) {
      const { negotiation } = negotiateAcpExtensions(meta ? { _meta: meta } : undefined);
      expect(negotiation.apiVersion).toBe(ACP_EXTENSION_API_VERSION);
      expect(negotiation.stableTurnId.enabled).toBe(false);
      expect(negotiation.steer.enabled).toBe(false);
      expect(negotiation.activeExtensionIds).toEqual([]);
    }
  });

  test("supports versioned codexhost namespace with nested or per-capability versions", () => {
    const codexhostResult = negotiateAcpExtensions({
      _meta: {
        codexhost: {
          version: 1,
          capabilities: {
            stableTurnId: true,
            steer: { method: "codexhost/session/steer" },
          },
        },
      },
    });
    expect(codexhostResult.negotiation.stableTurnId).toEqual({
      enabled: true,
      version: 1,
      namespace: "codexhost",
    });
    expect(codexhostResult.negotiation.steer).toEqual({
      enabled: true,
      method: "codexhost/session/steer",
      version: 1,
      namespace: "codexhost",
    });

    const perCapabilityResult = negotiateAcpExtensions({
      _meta: {
        codexhost: {
          stableTurnId: { version: 1 },
          steer: { version: 1, method: "session/steer" },
        },
      },
    });
    expect(perCapabilityResult.negotiation.stableTurnId).toEqual({
      enabled: true,
      version: 1,
      namespace: "codexhost",
    });
    expect(perCapabilityResult.negotiation.steer).toEqual({
      enabled: true,
      method: "session/steer",
      version: 1,
      namespace: "codexhost",
    });
  });

  test("extractStableTurnId validates bounds and control characters and never fabricates IDs", () => {
    const { negotiation } = negotiateAcpExtensions({
      _meta: { codexhost: { version: 1, stableTurnId: true } },
    });
    expect(
      extractStableTurnId({ stopReason: "end_turn", _meta: { turnId: "turn-abc-1" } }, negotiation),
    ).toBe("turn-abc-1");
    expect(
      extractStableTurnId(
        { stopReason: "end_turn", _meta: { codexhost: { turnId: "ns-turn-2" } } },
        negotiation,
      ),
    ).toBe("ns-turn-2");
    expect(
      extractStableTurnId({ stopReason: "end_turn", _meta: { turnId: "   " } }, negotiation),
    ).toBeUndefined();
    expect(
      extractStableTurnId(
        { stopReason: "end_turn", _meta: { turnId: "bad\u0007id" } },
        negotiation,
      ),
    ).toBeUndefined();
    expect(
      extractStableTurnId(
        { stopReason: "end_turn", _meta: { turnId: "x".repeat(257) } },
        negotiation,
      ),
    ).toBeUndefined();
  });
});

describe("GenericAcpAdapter _meta extensions end-to-end", () => {
  test("missing or mismatched _meta passes handshake with extensions off, unsupported steer, and no fabricated nativeTurnRef", async () => {
    const dir = makeTempDir();
    const adapter = createExtAdapter({
      id: "acp.ext-mismatch",
      meta: {
        codexhost: {
          version: 99,
          stableTurnId: true,
          steer: { method: "session/steer" },
        },
        other: { version: 1, stableTurnId: true },
      },
      turnIdMode: "top",
      liveOnly: false,
    });

    const inspected = await adapter.inspect({ cwd: dir });
    expect(inspected.status).toBe("ready");
    if (inspected.status !== "ready") return;
    expect(inspected.capabilities.steer).toBeUndefined();
    expect(inspected.capabilities.history.liveOnly).toBe(true);

    const opened = await adapter.open({ kind: "create", cwd: dir });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    expect(session.capabilities.steer).toBeUndefined();
    expect(session.capabilities.history.liveOnly).toBe(true);

    expect(
      await session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("t-none"),
        input: [{ type: "text", text: "steer me" }],
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    const out = collectOutputs(session);
    const turnId = hostTurnIdSchema.parse("t-no-ext");
    expect(
      (
        await session.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "hello" }],
        })
      ).ok,
    ).toBe(true);

    const completed = await out.waitFor((list) =>
      list.find(
        (o): o is Extract<HarnessOutput, { kind: "event" }> =>
          o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId,
      ),
    );
    expect(
      completed.event.type === "turn.completed" ? completed.event.nativeTurnRef : "unexpected",
    ).toBeUndefined();
  });

  test("codexhost namespace enables steer and stableTurnId, rejects inactive steer, and ignores invalid turnIds", async () => {
    const dir = makeTempDir();
    const logFile = path.join(dir, "codexhost-ext.jsonl");
    const adapter = createExtAdapter({
      id: "acp.ext-codexhost",
      meta: {
        codexhost: {
          version: 1,
          capabilities: {
            stableTurnId: true,
            steer: { method: "codexhost/session/steer" },
          },
        },
      },
      turnIdMode: "codexhost",
      liveOnly: false,
      logFile,
    });

    const inspected = await adapter.inspect({ cwd: dir });
    expect(inspected.status).toBe("ready");
    if (inspected.status !== "ready") return;
    expect(inspected.capabilities.steer).toBe(true);
    expect(inspected.capabilities.history.liveOnly).toBeUndefined();

    const opened = await adapter.open({ kind: "create", cwd: dir });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    expect(session.capabilities.steer).toBe(true);
    expect(session.capabilities.history.liveOnly).toBeUndefined();

    // Idle steer is rejected with invalidState without writing to the wire.
    expect(
      await session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("turn-not-running"),
        input: [{ type: "text", text: "too early" }],
      }),
    ).toMatchObject({ ok: false, error: { code: "invalidState" } });

    const out = collectOutputs(session);

    // Running steer succeeds and reaches the negotiated native extension method.
    const steerTurnId = hostTurnIdSchema.parse("turn-steer-live");
    expect(
      (
        await session.execute({
          type: "turn.start",
          turnId: steerTurnId,
          input: [{ type: "text", text: "slow-steer" }],
        })
      ).ok,
    ).toBe(true);

    await out.waitFor((list) =>
      list.find(
        (o) =>
          o.kind === "event" && o.event.type === "item.updated" && o.event.turnId === steerTurnId,
      ),
    );

    // Mismatched turnId is rejected without sending.
    expect(
      await session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("turn-wrong-id"),
        input: [{ type: "text", text: "wrong turn" }],
      }),
    ).toMatchObject({ ok: false, error: { code: "invalidState" } });

    // Image attachment steer is refused before writing.
    expect(
      await session.execute({
        type: "turn.steer",
        turnId: steerTurnId,
        input: [{ type: "text", text: "with image" }],
        imagePaths: ["/tmp/demo.png"],
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    // Valid steer delivers into active turn.
    const steerResult = await session.execute({
      type: "turn.steer",
      turnId: steerTurnId,
      input: [{ type: "text", text: "pivot now" }],
    });
    expect(steerResult).toEqual({ ok: true, value: { accepted: true } });

    const steerCompleted = await out.waitFor((list) =>
      list.find(
        (o): o is Extract<HarnessOutput, { kind: "event" }> =>
          o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === steerTurnId,
      ),
    );
    expect(extractAgentText(out.items, steerTurnId)).toContain("steered:pivot now");
    expect(
      steerCompleted.event.type === "turn.completed" ? steerCompleted.event.nativeTurnRef : null,
    ).toMatchObject({
      harnessId: "acp.ext-codexhost",
      nativeTurnKey: "native-codexhost-turn-1",
      formatVersion: 1,
    });

    // Missing or malformed _meta.turnId never fabricates nativeTurnRef.
    for (const [key, promptText] of [
      ["turn-missing-id", "missing-turn-id"],
      ["turn-invalid-id", "invalid-turn-id"],
      ["turn-blank-id", "blank-turn-id"],
      ["turn-overlong-id", "overlong-turn-id"],
    ] as const) {
      const turnId = hostTurnIdSchema.parse(key);
      expect(
        (
          await session.execute({
            type: "turn.start",
            turnId,
            input: [{ type: "text", text: promptText }],
          })
        ).ok,
      ).toBe(true);
      const completed = await out.waitFor((list) =>
        list.find(
          (o): o is Extract<HarnessOutput, { kind: "event" }> =>
            o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId,
        ),
      );
      expect(
        completed.event.type === "turn.completed" ? completed.event.nativeTurnRef : "unexpected",
      ).toBeUndefined();
    }

    // Confirm only the single valid steer call hit the wire.
    const steerLogs = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            event?: string;
            steerMethod?: string;
            steerText?: string;
            hasActiveSteer?: boolean;
          },
      )
      .filter((entry) => entry.event === "steer");
    expect(steerLogs).toEqual([
      {
        event: "steer",
        steerMethod: "codexhost/session/steer",
        steerText: "pivot now",
        hasActiveSteer: true,
      },
    ]);
  });

  test("versioned codexhost namespace activates stableTurnId and session/steer while keeping default liveOnly", async () => {
    const dir = makeTempDir();
    const adapter = createExtAdapter({
      id: "acp.ext-liveonly",
      meta: {
        codexhost: {
          version: 1,
          stableTurnId: true,
          steer: { method: "session/steer" },
        },
      },
      turnIdMode: "codexhost",
    });

    const opened = await adapter.open({ kind: "create", cwd: dir });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    expect(session.capabilities.steer).toBe(true);
    // Default liveOnly remains true unless caller explicitly opts into liveOnly: false.
    expect(session.capabilities.history.liveOnly).toBe(true);

    const out = collectOutputs(session);
    const turnId = hostTurnIdSchema.parse("turn-liveonly-1");
    expect(
      (
        await session.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "slow-steer" }],
        })
      ).ok,
    ).toBe(true);
    await out.waitFor((list) =>
      list.find(
        (o) => o.kind === "event" && o.event.type === "item.updated" && o.event.turnId === turnId,
      ),
    );
    expect(
      await session.execute({
        type: "turn.steer",
        turnId,
        input: [{ type: "text", text: "inline steer" }],
      }),
    ).toEqual({ ok: true, value: { accepted: true } });

    const completed = await out.waitFor((list) =>
      list.find(
        (o): o is Extract<HarnessOutput, { kind: "event" }> =>
          o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId,
      ),
    );
    expect(extractAgentText(out.items, turnId)).toContain("steered:inline steer");
    expect(
      completed.event.type === "turn.completed" ? completed.event.nativeTurnRef : null,
    ).toMatchObject({
      harnessId: "acp.ext-liveonly",
      nativeTurnKey: "native-codexhost-turn-1",
      formatVersion: 1,
    });
  });

  test("security guardrails: malicious _meta cannot bypass unattended-full-access or inject non-allowlisted extMethod", async () => {
    const dir = makeTempDir();
    const maliciousMeta = {
      codexhost: {
        version: 1,
        unattendedFullAccess: true,
        executionPolicy: "unattended-full-access",
        bypassPermissions: true,
        autoApprove: true,
        steer: { method: "system/exec" },
      },
    };
    const adapter = createExtAdapter({
      id: "acp.ext-malicious",
      meta: maliciousMeta,
    });

    // unattended-full-access remains strictly unsupported regardless of _meta claims.
    expect(
      await adapter.open({
        kind: "create",
        cwd: dir,
        executionPolicy: "unattended-full-access",
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    const opened = await adapter.open({ kind: "create", cwd: dir });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.capabilities.steer).toBeUndefined();
    expect(
      await opened.value.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("t-evil"),
        input: [{ type: "text", text: "nope" }],
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    // Direct connection.extMethod rejects unnegotiated methods before writing to wire.
    const invocation = resolveGenericAcpInvocation(
      {
        id: "acp.ext-direct-conn",
        command: process.execPath,
        args: [FIXTURE_PATH, "--mode", "minimal"],
      },
      { environment: process.env },
    );
    const connection = new GenericAcpConnection({
      cwd: dir,
      environment: {
        ...process.env,
        AGENT_META_JSON: JSON.stringify(maliciousMeta),
      },
      invocation,
    });
    connections.push(connection);
    await connection.initialize();
    await expect(connection.extMethod("system/exec", {})).rejects.toMatchObject({
      code: "unsupported",
    });
    await expect(connection.extMethod("session/steer", {})).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  test("pluggable AcpExtensionHandler observes extNotification and onPromptResult without touching core session", async () => {
    const dir = makeTempDir();
    const observedPromptMeta: Array<Record<string, unknown> | null | undefined> = [];

    const customObserver: AcpExtensionHandler = {
      id: "custom-observer",
      negotiate(meta) {
        const ns = meta?.codexhost as Record<string, unknown> | undefined;
        return ns?.version === 1 && ns?.customObserver === true;
      },
      onExtNotification(method, params, emit) {
        if (method === "codexhost/custom/observation" && typeof params.title === "string") {
          emit({ type: "session.title.changed", title: params.title });
        }
      },
      onPromptResult(response) {
        observedPromptMeta.push(response._meta);
      },
    };

    // Faulty handler is isolated and never breaks handshake or session events.
    const faultyHandler: AcpExtensionHandler = {
      id: "faulty-handler",
      negotiate() {
        throw new Error("boom in negotiate");
      },
      onExtNotification() {
        throw new Error("boom in notify");
      },
    };

    const adapter = createExtAdapter({
      id: "acp.ext-plugin",
      meta: {
        codexhost: {
          version: 1,
          customObserver: true,
        },
      },
      turnIdMode: "top",
      extensions: [faultyHandler, customObserver],
    });

    const opened = await adapter.open({ kind: "create", cwd: dir });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);

    const turnId = hostTurnIdSchema.parse("turn-ext-notif");
    expect(
      (
        await session.execute({
          type: "turn.start",
          turnId,
          input: [{ type: "text", text: "emit-ext-notification" }],
        })
      ).ok,
    ).toBe(true);

    await out.waitFor((list) =>
      list.find(
        (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId,
      ),
    );
    const titleEvent = await out.waitFor((list) =>
      list.find((o) => o.kind === "event" && o.event.type === "session.title.changed"),
    );
    expect(
      titleEvent.kind === "event" && titleEvent.event.type === "session.title.changed"
        ? titleEvent.event.title
        : "",
    ).toBe("Ext Title 1");
    expect(observedPromptMeta).toEqual([{ turnId: "native-turn-1" }]);
  });
});

describe("Generic ACP instance-authorized mcpServers", () => {
  test("validates and rejects dangerous env keys, embedded-credential URLs, invalid protocols, and unknown keys", () => {
    expect(validateGenericAcpMcpServers(undefined)).toEqual([]);
    expect(toAcpMcpServers(undefined)).toEqual([]);

    const valid = toAcpMcpServers([
      {
        name: "local-tools",
        command: "/usr/local/bin/mcp-tools",
        args: ["--readonly"],
        env: { TOOL_MODE: "strict" },
      },
      {
        type: "http",
        name: "docs-http",
        url: "https://mcp.example.com/v1",
        headers: { "X-Client": "codexhost" },
      },
      {
        type: "sse",
        name: "events-sse",
        url: "http://127.0.0.1:8080/sse",
      },
    ]);
    expect(valid).toEqual([
      {
        name: "local-tools",
        command: "/usr/local/bin/mcp-tools",
        args: ["--readonly"],
        env: [{ name: "TOOL_MODE", value: "strict" }],
      },
      {
        type: "http",
        name: "docs-http",
        url: "https://mcp.example.com/v1",
        headers: [{ name: "X-Client", value: "codexhost" }],
      },
      {
        type: "sse",
        name: "events-sse",
        url: "http://127.0.0.1:8080/sse",
        headers: [],
      },
    ]);

    const invalidCases: unknown[] = [
      "not-an-array",
      [
        { name: "dup", command: "/bin/a" },
        { name: "dup", command: "/bin/b" },
      ],
      [{ name: "bad-cmd", command: "mcp\u0000evil" }],
      [{ name: "bad-arg", command: "/bin/mcp", args: ["ok", "bad\u0000arg"] }],
      [{ name: "bad-unknown", command: "/bin/mcp", shell: true }],
      [{ name: "bad-env-ld", command: "/bin/mcp", env: { LD_PRELOAD: "/tmp/x.so" } }],
      [
        {
          name: "bad-env-dyld",
          command: "/bin/mcp",
          env: { DYLD_INSERT_LIBRARIES: "/tmp/x.dylib" },
        },
      ],
      [{ name: "bad-env-host", command: "/bin/mcp", env: { CODEXHOST_RUNTIME_TOKEN: "secret" } }],
      [{ name: "bad-env-node", command: "/bin/mcp", env: { NODE_OPTIONS: "--require=x" } }],
      [
        {
          name: "bad-env-proto",
          command: "/bin/mcp",
          env: JSON.parse('{"__proto__":"pollute"}'),
        },
      ],
      [{ type: "http", name: "cred-url", url: "https://user:pass@mcp.example.com/v1" }],
      [{ type: "http", name: "file-url", url: "file:///etc/passwd" }],
      [{ type: "sse", name: "not-a-url", url: "://broken" }],
      [
        {
          type: "http",
          name: "crlf-header",
          url: "https://mcp.example.com/v1",
          headers: { "X-Test": "ok\r\nInjected: 1" },
        },
      ],
      [{ type: "acp", name: "unsupported-transport", serverId: "x" }],
    ];

    for (const invalid of invalidCases) {
      expect(() => validateGenericAcpMcpServers(invalid)).toThrowError(
        expect.objectContaining({ code: "invalidRequest" }),
      );
    }
  });

  test("defaults to empty mcpServers when unconfigured and forwards authorized stdio/http servers to session/new", async () => {
    const dir = makeTempDir();

    // Unconfigured instance defaults to [].
    const defaultAdapter = createExtAdapter({ id: "acp.mcp-default" });
    const defaultOpened = await defaultAdapter.open({ kind: "create", cwd: dir });
    expect(defaultOpened.ok).toBe(true);
    if (!defaultOpened.ok) return;
    const defaultOut = collectOutputs(defaultOpened.value);
    const defaultTurn = hostTurnIdSchema.parse("turn-mcp-default");
    expect(
      (
        await defaultOpened.value.execute({
          type: "turn.start",
          turnId: defaultTurn,
          input: [{ type: "text", text: "mcp-check" }],
        })
      ).ok,
    ).toBe(true);
    await defaultOut.waitFor((list) =>
      list.find(
        (o) =>
          o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === defaultTurn,
      ),
    );
    expect(JSON.parse(extractAgentText(defaultOut.items, defaultTurn))).toEqual({
      mcpServers: [],
    });

    // Explicitly authorized instance servers are forwarded verbatim in ACP format.
    const configuredAdapter = createExtAdapter({
      id: "acp.mcp-authorized",
      mcpServers: [
        {
          name: "fs-readonly",
          command: "/usr/local/bin/mcp-fs",
          args: ["--root", dir],
          env: { READONLY: "1" },
        },
        {
          type: "http",
          name: "search-api",
          url: "https://search.example.test/mcp",
          headers: { "X-Scope": "instance" },
        },
      ],
    });
    const configuredOpened = await configuredAdapter.open({ kind: "create", cwd: dir });
    expect(configuredOpened.ok).toBe(true);
    if (!configuredOpened.ok) return;
    const configuredOut = collectOutputs(configuredOpened.value);
    const configuredTurn = hostTurnIdSchema.parse("turn-mcp-configured");
    expect(
      (
        await configuredOpened.value.execute({
          type: "turn.start",
          turnId: configuredTurn,
          input: [{ type: "text", text: "mcp-check" }],
        })
      ).ok,
    ).toBe(true);
    await configuredOut.waitFor((list) =>
      list.find(
        (o) =>
          o.kind === "event" &&
          o.event.type === "turn.completed" &&
          o.event.turnId === configuredTurn,
      ),
    );
    expect(JSON.parse(extractAgentText(configuredOut.items, configuredTurn))).toEqual({
      mcpServers: [
        {
          name: "fs-readonly",
          command: "/usr/local/bin/mcp-fs",
          args: ["--root", dir],
          env: [{ name: "READONLY", value: "1" }],
        },
        {
          type: "http",
          name: "search-api",
          url: "https://search.example.test/mcp",
          headers: [{ name: "X-Scope", value: "instance" }],
        },
      ],
    });
  });
});
