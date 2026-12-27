import { appendFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KimiAdapter, type KimiAcpTransportLike } from "../src/kimi-adapter.js";
import { KimiRollbackError, rollbackKimiNativeSession } from "../src/native-rollback.js";
import {
  createKimiNativeSessionRef,
  extractKimiUsageFromWireLog,
  parseKimiWireLog,
} from "../src/history.js";
import { activeKimiWireRecords } from "../src/wire-history.js";
import { appendKimiCommandHistory } from "../src/command-history.js";
import { kimiModelRef as encodeKimiModelRef } from "../src/models.js";
import {
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostTurnIdSchema,
} from "@codexhost/shared-contracts";

const records = [
  { type: "turn.prompt", turnId: 0, input: [{ type: "text", text: "first" }], time: 1 },
  { type: "turn.ended", turnId: 0, reason: "completed", time: 2 },
  { type: "turn.prompt", turnId: 1, input: [{ type: "text", text: "second" }], time: 3 },
  { type: "turn.ended", turnId: 1, reason: "completed", time: 4 },
];
const wire = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";

describe("Kimi native rollback", () => {
  let root: string;
  let nativeHome: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "kimi-rollback-"));
    nativeHome = path.join(root, "native");
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  async function save(id: string, rows: unknown[]) {
    const sessionDir = path.join(nativeHome, "sessions", id);
    await mkdir(path.join(sessionDir, "agents", "main"), { recursive: true });
    await appendFile(
      path.join(nativeHome, "session_index.jsonl"),
      wire([{ sessionId: id, sessionDir }]),
    );
    await writeFile(
      path.join(sessionDir, "state.json"),
      JSON.stringify({ id, version: 2, cwd: root }),
    );
    await writeFile(path.join(sessionDir, "agents", "main", "wire.jsonl"), wire(rows));
    return sessionDir;
  }
  function setup(
    rollbackNativeSession: NonNullable<
      NonNullable<ConstructorParameters<typeof KimiAdapter>[1]>["rollbackNativeSession"]
    >,
  ) {
    const config: Record<string, string> = { model: "relay", thinking: "medium", mode: "default" };
    const transport = {
      sessionId: "derived",
      isClosed: false,
      setActivePromptHandler: vi.fn(),
      setSessionEventHandler: vi.fn(),
      inspect: vi.fn(),
      prompt: vi.fn(),
      cancel: vi.fn(),
      close: vi.fn(),
      openSession: vi.fn(async () => ({ sessionId: "derived", configOptions: [] })),
      setConfigOption: vi.fn(async (id: string, value: string) => {
        config[id] = value;
        return Object.entries(config).map(([id, currentValue]) => ({
          id,
          currentValue,
          ...(id === "thinking"
            ? { options: ["off", "medium", "high"].map((value) => ({ value, name: value })) }
            : {}),
        }));
      }),
    } satisfies KimiAcpTransportLike;
    const adapter = new KimiAdapter(
      { environment: { KIMI_CODE_HOME: nativeHome } },
      {
        resolveExecutable: () => "kimi",
        createTransport: () => transport,
        rollbackNativeSession,
      },
    );
    return { adapter, transport };
  }
  const config = {
    sessionId: "derived",
    model: "relay",
    thinking: "medium",
    mode: "default" as const,
  };

  it.each([1, 2])(
    "removes exactly the last of %i turns and preserves source and configuration",
    async (count) => {
      const source = await save("source", records.slice(0, count * 2));
      const original = await readFile(path.join(source, "agents", "main", "wire.jsonl"), "utf8");
      const native = vi.fn(async () => {
        await save("derived", records.slice(0, (count - 1) * 2));
        return config;
      });
      const { adapter, transport } = setup(native);
      const result = await adapter.open({
        kind: "rollbackLastTurn",
        sourceRef: createKimiNativeSessionRef("source", root),
        cwd: root,
        model: encodeKimiModelRef("selected"),
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
        permissionModeId: harnessPermissionModeIdSchema.parse("auto"),
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error.message);
      expect(await result.value.readSnapshot()).toMatchObject({
        ok: true,
        value: { turns: expect.any(Array) },
      });
      const snapshot = await result.value.readSnapshot();
      if (snapshot.ok) expect(snapshot.value.turns).toHaveLength(count - 1);
      expect(result.value.initialState).toMatchObject({
        effectiveModel: encodeKimiModelRef("selected"),
        effectiveThinkingOptionId: "high",
        effectivePermissionModeId: "auto",
      });
      expect(transport.openSession).toHaveBeenCalledWith({
        kind: "load",
        sessionId: "derived",
        cwd: root,
      });
      expect(native).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceSessionId: "source",
          environment: expect.objectContaining({ KIMI_CODE_HOME: nativeHome }),
        }),
      );
      expect(await readFile(path.join(source, "agents", "main", "wire.jsonl"), "utf8")).toBe(
        original,
      );
      await adapter.close();
    },
  );

  it("does not create a copy for an empty session or unfinished turn", async () => {
    const native = vi.fn();
    const { adapter } = setup(native);
    await save("source", []);
    expect(
      await adapter.open({
        kind: "rollbackLastTurn",
        sourceRef: createKimiNativeSessionRef("source", root),
        cwd: root,
      }),
    ).toMatchObject({ ok: false, error: { code: "invalidState" } });
    await save("source", records.slice(0, 1));
    expect(
      await adapter.open({
        kind: "rollbackLastTurn",
        sourceRef: createKimiNativeSessionRef("source", root),
        cwd: root,
      }),
    ).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    await save("source", [
      ...records.slice(0, 2),
      { ...records[2], trigger: "notify" },
      { type: "turn.cancel", turnId: 1 },
    ]);
    expect(
      await adapter.open({
        kind: "rollbackLastTurn",
        sourceRef: createKimiNativeSessionRef("source", root),
        cwd: root,
      }),
    ).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(native).not.toHaveBeenCalled();
  });

  it("preserves earlier command replies under the derived identity and rejects revising commands", async () => {
    await save("source", records);
    await appendKimiCommandHistory(
      {
        nativeTurnRef: {
          ...createKimiNativeSessionRef("source", root),
          nativeTurnKey: "turn:command:status",
        },
        input: [{ type: "text", text: "/status" }],
        items: [],
        outcome: { status: "succeeded" },
        startedAtMs: 2.5,
      },
      { kimiCodeHome: nativeHome },
    );
    const native = vi.fn(async () => {
      await save("derived", records.slice(0, 2));
      return config;
    });
    const { adapter } = setup(native);
    const result = await adapter.open({
      kind: "rollbackLastTurn",
      sourceRef: createKimiNativeSessionRef("source", root),
      cwd: root,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    const snapshot = await result.value.readSnapshot();
    expect(snapshot).toMatchObject({
      ok: true,
      value: {
        turns: [
          { nativeTurnRef: { nativeSessionId: "derived", nativeTurnKey: "turn:0" } },
          { nativeTurnRef: { nativeSessionId: "derived", nativeTurnKey: "turn:command:status" } },
        ],
      },
    });
    expect(
      await adapter.open({
        kind: "rollbackLastTurn",
        sourceRef: createKimiNativeSessionRef("derived", root),
        cwd: root,
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(native).toHaveBeenCalledTimes(1);
    await adapter.close();
  });

  it("keeps source intact when native undo is unavailable and rejects a wrong prefix", async () => {
    const source = await save("source", records);
    const original = await readFile(path.join(source, "agents", "main", "wire.jsonl"), "utf8");
    const native = vi.fn(async () => {
      throw new KimiRollbackError("unsupported", "compaction boundary");
    });
    const { adapter, transport } = setup(native);
    expect(
      await adapter.open({
        kind: "rollbackLastTurn",
        sourceRef: createKimiNativeSessionRef("source", root),
        cwd: root,
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    const wrong = setup(async () => {
      await save("derived", records.slice(2));
      return config;
    });
    expect(
      await wrong.adapter.open({
        kind: "rollbackLastTurn",
        sourceRef: createKimiNativeSessionRef("source", root),
        cwd: root,
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "nativeFailure", message: expect.stringContaining("preceding conversation") },
    });
    expect(transport.openSession).not.toHaveBeenCalled();
    expect(wrong.transport.openSession).not.toHaveBeenCalled();
    expect(await readFile(path.join(source, "agents", "main", "wire.jsonl"), "utf8")).toBe(
      original,
    );
  });

  it("rejects rollback while a reopened session has an active turn after an earlier session closed", async () => {
    await save("source", records);
    const native = vi.fn(async () => {
      await save("derived", records.slice(0, 2));
      return config;
    });
    const promptBlocked = Promise.withResolvers<{ stopReason: "end_turn" | "cancelled" }>();
    const promptStarted = Promise.withResolvers<undefined>();
    const closeSpies: Array<ReturnType<typeof vi.fn>> = [];
    let transportIndex = 0;
    const adapter = new KimiAdapter(
      { environment: { KIMI_CODE_HOME: nativeHome } },
      {
        resolveExecutable: () => "kimi",
        rollbackNativeSession: native,
        createTransport: () => {
          const idx = ++transportIndex;
          const close = vi.fn(async () => undefined);
          closeSpies.push(close);
          return {
            sessionId: "source",
            isClosed: false,
            setActivePromptHandler: vi.fn(),
            setSessionEventHandler: vi.fn(),
            inspect: vi.fn(),
            cancel: vi.fn(async () => {
              if (idx === 2) promptBlocked.resolve({ stopReason: "cancelled" });
            }),
            close,
            openSession: vi.fn(async () => ({ sessionId: "source", configOptions: [] })),
            setConfigOption: vi.fn(async () => []),
            prompt: vi.fn(async () => {
              if (idx === 2) {
                promptStarted.resolve(undefined);
                return promptBlocked.promise;
              }
              return { stopReason: "end_turn" as const };
            }),
          };
        },
      },
    );
    const sourceRef = createKimiNativeSessionRef("source", root);
    const first = await adapter.open({ kind: "resume", nativeRef: sourceRef, cwd: root });
    if (!first.ok) throw new Error(first.error.message);
    await first.value.close();

    const second = await adapter.open({ kind: "resume", nativeRef: sourceRef, cwd: root });
    if (!second.ok) throw new Error(second.error.message);
    try {
      const started = await second.value.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("active-turn-after-reopen"),
        input: [{ type: "text", text: "still running" }],
      });
      expect(started.ok).toBe(true);
      await promptStarted.promise;

      expect(
        await adapter.open({
          kind: "rollbackLastTurn",
          sourceRef,
          cwd: root,
        }),
      ).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
      expect(native).not.toHaveBeenCalled();
    } finally {
      await adapter.close();
      promptBlocked.resolve({ stopReason: "cancelled" });
    }
    expect(closeSpies[0]).toHaveBeenCalledTimes(1);
    expect(closeSpies[1]).toHaveBeenCalledTimes(1);
  });

  it("restores a rolled-back session whose model advertises no thinking options", async () => {
    await save("source", records);
    const native = vi.fn(async () => {
      await save("derived", records.slice(0, 2));
      return {
        sessionId: "derived",
        model: "no-think-model",
        thinking: "medium",
        mode: "plan" as const,
      };
    });
    const config: Record<string, string> = { model: "no-think-model", mode: "plan" };
    const transport = {
      sessionId: "derived",
      isClosed: false,
      setActivePromptHandler: vi.fn(),
      setSessionEventHandler: vi.fn(),
      inspect: vi.fn(),
      prompt: vi.fn(),
      cancel: vi.fn(),
      close: vi.fn(),
      openSession: vi.fn(async () => ({
        sessionId: "derived",
        configOptions: [
          { id: "model", currentValue: "no-think-model" },
          { id: "mode", currentValue: "plan" },
        ],
      })),
      setConfigOption: vi.fn(async (id: string, value: string) => {
        config[id] = value;
        return Object.entries(config).map(([id, currentValue]) => ({ id, currentValue }));
      }),
    } satisfies KimiAcpTransportLike;
    const adapter = new KimiAdapter(
      { environment: { KIMI_CODE_HOME: nativeHome } },
      {
        resolveExecutable: () => "kimi",
        createTransport: () => transport,
        rollbackNativeSession: native,
      },
    );
    const result = await adapter.open({
      kind: "rollbackLastTurn",
      sourceRef: createKimiNativeSessionRef("source", root),
      cwd: root,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.initialState).toMatchObject({
      effectiveModel: encodeKimiModelRef("no-think-model"),
      effectivePermissionModeId: "plan",
      availableThinkingOptions: [],
    });
    expect(transport.setConfigOption).not.toHaveBeenCalledWith("thinking", expect.anything());
    expect(transport.setConfigOption).not.toHaveBeenCalledWith("mode", "plan");
    await adapter.close();
  });
});

it("reads the active native branch after repeated undo and continuation, including usage", async () => {
  const log = wire([
    ...records,
    { type: "agent.switched", branch: "b1", base: { branch: "main", line: 3 } },
    { type: "context.undo", count: 1 },
    { type: "context.undone", fromTurnId: 1, turns: 1 },
    { type: "token_counting.truncated", tokens: 15 },
    { ...records[2], input: [{ type: "text", text: "revised" }] },
    records[3],
    { type: "agent.switched", branch: "b2", base: { branch: "main", line: 2 } },
    { type: "context.undo", count: 1 },
    { type: "token_counting.truncated", tokens: 10 },
  ]);
  expect((await parseKimiWireLog(log, "source")).map((turn) => turn.input)).toEqual([
    [{ type: "text", text: "first" }],
  ]);
  expect(extractKimiUsageFromWireLog(log)?.contextUsedTokens).toBe(10);
  expect(() =>
    activeKimiWireRecords(
      wire([{ type: "agent.switched", branch: "b1", base: { branch: "missing", line: 0 } }]),
    ),
  ).toThrow("Invalid Kimi branch base");
});

describe("rollbackKimiNativeSession HTTP protocol", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "kimi-native-rollback-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function writeFakeKimiCli(mode: "kap" | "kap-undo-40911" | "kap-busy-40901" | "legacy") {
    const logPath = path.join(root, `requests-${mode}.jsonl`);
    const scriptPath = path.join(root, `fake-kimi-${mode}.mjs`);
    const script = `
import http from "node:http";
import fs from "node:fs";

const mode = ${JSON.stringify(mode)};
const logPath = ${JSON.stringify(logPath)};
const token = "test-ephemeral-token";
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => (raw += chunk));
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : undefined;
    fs.appendFileSync(logPath, JSON.stringify({ method: req.method, url: req.url, body }) + "\\n");
    if (req.headers.authorization !== "Bearer " + token) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "unauthorized" }));
      return;
    }
    const send = (status, payload) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (req.method === "POST" && req.url === "/api/v1/sessions/source:fork") {
      return send(200, { code: 0, msg: "success", data: { id: "derived-1" } });
    }
    if (req.method === "POST" && req.url === "/api/v1/sessions/derived-1:archive") {
      return send(200, { code: 0, msg: "success", data: { archived: true } });
    }
    if (req.method === "POST" && req.url === "/api/v1/shutdown") {
      send(200, { code: 0, msg: "success", data: {} });
      setImmediate(() => server.close(() => process.exit(0)));
      return;
    }
    if (mode === "legacy") {
      if (req.method === "GET" && req.url === "/api/v1/sessions/derived-1/status") {
        return send(200, {
          code: 0,
          data: { model: "legacy-model", thinking_level: "medium", permission: "manual", plan_mode: false },
        });
      }
      if (req.method === "POST" && req.url === "/api/v1/sessions/derived-1:undo") {
        if (body?.count !== 1) return send(200, { code: 40001, message: "expected count=1" });
        return send(200, { code: 0, data: {} });
      }
      return send(404, { statusCode: 404, error: "Not Found", message: "Route " + req.method + ":" + req.url + " not found" });
    }
    if (req.method === "POST" && req.url === "/api/v1/sessions/derived-1/profile") {
      return send(200, {
        code: 0,
        msg: "success",
        data: {
          session: { id: "derived-1" },
          agent: { model: "kimi-k2", thinking: "high", permission_mode: "auto", plan_mode: false },
        },
      });
    }
    if (req.method === "GET" && req.url === "/api/v1/sessions/derived-1/agents/main/turns?page_size=1") {
      return send(200, {
        code: 0,
        msg: "success",
        data: { turns: [{ turn_id: "t_last_turn", ordinal: 1, kind: "agent", status: "ended" }] },
      });
    }
    if (req.method === "POST" && req.url === "/api/v1/sessions/derived-1:undo") {
      if (typeof body?.turn_id !== "string") {
        return send(200, { code: 40001, msg: "expected string at turn_id", data: null });
      }
      if (mode === "kap-undo-40911") {
        return send(200, { code: 40911, msg: "compaction boundary", data: null });
      }
      if (mode === "kap-busy-40901") {
        return send(200, { code: 40901, msg: "session is running a turn", data: null });
      }
      return send(200, { code: 0, msg: "success", data: { removed_turn_ids: [body.turn_id] } });
    }
    return send(404, { statusCode: 404, error: "Not Found", message: "Route " + req.method + ":" + req.url + " not found" });
  });
});
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address();
  process.stdout.write("http://127.0.0.1:" + port + "/#token=" + token + "\\n");
});
`;
    await writeFile(scriptPath, script, "utf8");
    const binPath =
      process.platform === "win32"
        ? path.join(root, `kimi-${mode}.cmd`)
        : path.join(root, `kimi-${mode}`);
    await writeFile(
      binPath,
      process.platform === "win32"
        ? `@"${process.execPath}" "${scriptPath}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
      { mode: 0o755 },
    );
    return { binPath, logPath };
  }

  it("uses KAP profile, turns, and turn_id undo routes on Kimi 2.11+", async () => {
    const { binPath, logPath } = await writeFakeKimiCli("kap");
    const result = await rollbackKimiNativeSession({
      command: binPath,
      cwd: root,
      environment: process.env,
      sourceSessionId: "source",
      timeoutMs: 10_000,
    });
    expect(result).toEqual({
      sessionId: "derived-1",
      model: "kimi-k2",
      thinking: "high",
      mode: "auto",
    });
    const requests = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; url: string; body?: unknown });
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST /api/v1/sessions/source:fork",
      "POST /api/v1/sessions/derived-1/profile",
      "GET /api/v1/sessions/derived-1/agents/main/turns?page_size=1",
      "POST /api/v1/sessions/derived-1:undo",
      "POST /api/v1/shutdown",
    ]);
    expect(requests[1]?.body).toEqual({ agent_config: {} });
    expect(requests[3]?.body).toEqual({ turn_id: "t_last_turn" });
  });

  it("falls back to legacy /status and count undo when /profile returns 404", async () => {
    const { binPath, logPath } = await writeFakeKimiCli("legacy");
    const result = await rollbackKimiNativeSession({
      command: binPath,
      cwd: root,
      environment: process.env,
      sourceSessionId: "source",
      timeoutMs: 10_000,
    });
    expect(result).toEqual({
      sessionId: "derived-1",
      model: "legacy-model",
      thinking: "medium",
      mode: "default",
    });
    const requests = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; url: string; body?: unknown });
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST /api/v1/sessions/source:fork",
      "POST /api/v1/sessions/derived-1/profile",
      "GET /api/v1/sessions/derived-1/status",
      "POST /api/v1/sessions/derived-1:undo",
      "POST /api/v1/shutdown",
    ]);
    expect(requests[3]?.body).toEqual({ count: 1 });
  });

  it("maps KAP 40911 and 40901 error envelopes with msg and archives the derived fork", async () => {
    const unsupported = await writeFakeKimiCli("kap-undo-40911");
    await expect(
      rollbackKimiNativeSession({
        command: unsupported.binPath,
        cwd: root,
        environment: process.env,
        sourceSessionId: "source",
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({
      code: "unsupported",
      message: expect.stringContaining("compaction boundary"),
    });
    expect(await readFile(unsupported.logPath, "utf8")).toContain(
      "/api/v1/sessions/derived-1:archive",
    );

    const busy = await writeFakeKimiCli("kap-busy-40901");
    await expect(
      rollbackKimiNativeSession({
        command: busy.binPath,
        cwd: root,
        environment: process.env,
        sourceSessionId: "source",
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({
      code: "sessionBusy",
      message: expect.stringContaining("session is running a turn"),
    });
    expect(await readFile(busy.logPath, "utf8")).toContain("/api/v1/sessions/derived-1:archive");
  });
});
