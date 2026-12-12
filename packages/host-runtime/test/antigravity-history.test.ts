import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { decodeExternalTransportSelection } from "@codexhost/protocol-core";
import {
  encodeHarnessPluginRoute,
  harnessPluginRouteSchema,
  hostTurnIdSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";
import {
  AntigravityAdapter,
  AntigravitySession,
  type AntigravityAcpTransportLike,
} from "@codexhost/adapter-antigravity";
import {
  answerStep,
  createNativeHistoryDatabase,
  planModeSwitch,
  systemStep,
  userStep,
} from "../../../tests/fixtures/antigravity/native-history-fixture.js";
import { createExternalThreadRecordInput } from "../src/external-thread-repository.js";
import { createFixture, requestId, stopFixture, writeRequest } from "./app-server-host-fixture.js";

function protoField(field: number, value: string | Buffer): Buffer {
  const body = typeof value === "string" ? Buffer.from(value) : value;
  const tag = field * 8 + 2;
  const tagBytes = tag < 128 ? [tag] : [(tag & 0x7f) | 0x80, tag >> 7];
  return Buffer.concat([Buffer.from([...tagBytes, body.length]), body]);
}

const HOST_WAIT_TIMEOUT_MS = process.platform === "win32" ? 10_000 : 5_000;

function seedHistory(file: string, label: string): void {
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA synchronous = OFF;
      PRAGMA user_version = 1;
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB);
    `);
    const insert = db.prepare("INSERT INTO steps VALUES (?, ?, 3, ?)");
    db.exec("BEGIN");
    for (let i = 0; i < 12; i++) {
      insert.run(i * 2, 14, protoField(19, protoField(2, `${label} question ${i}`)));
      insert.run(i * 2 + 1, 15, protoField(20, protoField(1, `${label} answer ${i}`)));
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

it.each([
  { boundary: 2, occupied: 2, next: 3 },
  { boundary: 377, occupied: 594, next: 594 },
])(
  "resumes sparse Antigravity history ($occupied → $boundary) and settles new Turns",
  async ({ boundary, occupied, next }) => {
    const home = mkdtempSync(path.join(tmpdir(), "codexhost-agy-turn-identity-"));
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const conversations = path.join(home, ".gemini", "antigravity-cli", "conversations");
    mkdirSync(conversations, { recursive: true });
    const db = new DatabaseSync(path.join(conversations, `${sessionId}.db`));
    db.exec(`
    PRAGMA synchronous = OFF;
    PRAGMA user_version = 1;
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB);
  `);
    const insert = db.prepare("INSERT INTO steps VALUES (?, ?, 3, ?)");
    const visible = [...new Set([0, boundary, next - 1])];
    // Batch fixture writes to avoid a disk sync for every sparse history row.
    db.exec("BEGIN");
    for (let index = 0; index < next; index++) {
      if (visible.includes(index)) {
        insert.run(index * 2, 14, protoField(19, protoField(2, `history ${index}`)));
        insert.run(index * 2 + 1, 15, protoField(20, protoField(1, `reply ${index}`)));
      } else insert.run(index * 2, 14, protoField(19, ""));
    }
    db.exec("COMMIT");
    let liveIndex = next;
    const environment = { HOME: home, USERPROFILE: home };
    const adapter = new AntigravityAdapter({
      environment,
      createTransport: (): AntigravityAcpTransportLike => ({
        sessionId,
        isClosed: false,
        skipPermissions: false,
        initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
        openSession: async () => ({ opened: { sessionId } }),
        setSessionEventHandler: () => {},
        setSessionInteractionHandler: () => {},
        setMode: async () => {},
        setConfigOption: async () => [],
        prompt: async ([part], handler) => {
          if (part?.type !== "text") throw new Error("Expected a text prompt");
          const index = liveIndex++;
          const reply = `reply to ${part.text}`;
          db.exec("BEGIN");
          insert.run(index * 2, 14, protoField(19, protoField(2, part.text)));
          insert.run(index * 2 + 1, 15, protoField(20, protoField(1, reply)));
          db.exec("COMMIT");
          handler.onEvent({ type: "agent.text", text: reply });
          return { stopReason: "end_turn" };
        },
        steer: async () => ({ stopReason: "end_turn" }),
        cancel: async () => {},
        closeSession: async () => {},
        close: async () => {},
      }),
    });
    const fixture = createFixture({
      environment,
      additionalAdapters: new Map([["antigravity", adapter]]),
    });
    try {
      await fixture.ready;
      const { hostThreadId: threadId } = await fixture.mappingStore.createProvisional(
        createExternalThreadRecordInput({
          harnessId: adapter.harnessId,
          cwd: home,
          transportModelId: encodeHarnessPluginRoute(
            harnessPluginRouteSchema.parse({ harnessId: adapter.harnessId }),
          ),
          ephemeral: false,
          historyMode: "paginated",
        }),
      );
      const nativeSessionRef = nativeSessionRefSchema.parse({
        harnessId: adapter.harnessId,
        nativeSessionId: sessionId,
        formatVersion: 1,
      });
      const mapping = (index: number, key = index) => ({
        hostTurnId: hostTurnIdSchema.parse(`saved-${index}`),
        nativeTurnRef: { ...nativeSessionRef, nativeTurnKey: `turn-${key}` },
        nativeCheckpointRef: { ...nativeSessionRef, checkpointId: `turn-${index}` },
      });
      await fixture.mappingStore.commitReady({
        hostThreadId: threadId,
        nativeSessionRef,
        turnMappings: visible.map((index) => mapping(index, index === boundary ? occupied : index)),
      });
      expect(await fixture.host.handleClientRequest("thread/resume", { threadId })).toHaveProperty(
        "result",
      );

      for (let index = next; index < next + 3; index++) {
        const offset = fixture.collector.messages.length;
        expect(
          await fixture.host.handleClientRequest("turn/start", {
            threadId,
            input: [{ type: "text", text: `live ${index}` }],
          }),
        ).toHaveProperty("result");
        await vi.waitFor(
          () =>
            expect(fixture.collector.messages.slice(offset)).toEqual(
              expect.arrayContaining([expect.objectContaining({ method: "turn/completed" })]),
            ),
          { timeout: HOST_WAIT_TIMEOUT_MS },
        );
        expect(
          fixture.collector.messages
            .slice(offset)
            .find(({ method }) => method === "turn/completed"),
        ).toMatchObject({ params: { turn: { status: "completed" } } });
      }

      expect(await fixture.host.handleClientRequest("thread/resume", { threadId })).toHaveProperty(
        "result",
      );
      const saved = await fixture.mappingStore.getThread(threadId);
      expect(saved?.failedTurns ?? []).toEqual([]);
      expect(saved?.turnMappings.slice(0, visible.length)).toEqual(
        visible.map((index) => mapping(index)),
      );
      expect(
        saved?.turnMappings
          .slice(visible.length)
          .map(({ nativeTurnRef, nativeCheckpointRef }) => [
            nativeTurnRef.nativeTurnKey,
            nativeCheckpointRef?.checkpointId,
          ]),
      ).toEqual(
        Array.from({ length: 3 }, (_, offset) => [
          `turn-${next + offset}`,
          `turn-${next + offset}`,
        ]),
      );
      expect(fixture.diagnosticOutput.read()?.toString() ?? "").not.toContain("mapping conflicts");
    } finally {
      await stopFixture(fixture);
      db.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
);

it("removes an obsolete Plan wake mapping on resume without rekeying neighboring Turns", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "codexhost-agy-plan-identity-"));
  const environment = { HOME: home, USERPROFILE: home };
  const adapter = new AntigravityAdapter({ environment });
  const nativeSessionRef = nativeSessionRefSchema.parse({
    harnessId: adapter.harnessId,
    nativeSessionId: "plan-history",
    formatVersion: 1,
  });
  const db = await createNativeHistoryDatabase(home, nativeSessionRef.nativeSessionId);
  try {
    db.exec("BEGIN");
    userStep(db, 0, "Plan and implement", "plan");
    planModeSwitch(db, 1, "plan", "execute");
    answerStep(db, 4, "Execution reply", "execute");
    systemStep(db, 5, "wake", "task_notification");
    answerStep(db, 6, "Independent reply", "wake");
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  const fixture = createFixture({
    environment,
    additionalAdapters: new Map([[adapter.harnessId, adapter]]),
  });
  try {
    await fixture.ready;
    const { hostThreadId: threadId } = await fixture.mappingStore.createProvisional(
      createExternalThreadRecordInput({
        harnessId: adapter.harnessId,
        cwd: home,
        transportModelId: encodeHarnessPluginRoute(
          harnessPluginRouteSchema.parse({ harnessId: adapter.harnessId }),
        ),
        ephemeral: false,
        historyMode: "paginated",
      }),
    );
    const mapping = (key: string) => ({
      hostTurnId: hostTurnIdSchema.parse(`saved-${key}`),
      nativeTurnRef: { ...nativeSessionRef, nativeTurnKey: key },
      nativeCheckpointRef: { ...nativeSessionRef, checkpointId: key },
    });
    const user = mapping("turn-0");
    const wake = mapping("wake-5");
    await fixture.mappingStore.commitReady({
      hostThreadId: threadId,
      nativeSessionRef,
      turnMappings: [user, mapping("wake-3"), wake],
    });
    expect(await fixture.host.handleClientRequest("thread/resume", { threadId })).toHaveProperty(
      "result",
    );
    expect((await fixture.mappingStore.getThread(threadId))?.turnMappings).toEqual([user, wake]);
    expect(
      await fixture.host.handleClientRequest("thread/turns/list", {
        threadId,
        sortDirection: "asc",
        itemsView: "full",
      }),
    ).toMatchObject({
      result: {
        data: [
          {
            id: user.hostTurnId,
            items: expect.arrayContaining([
              expect.objectContaining({ type: "agentMessage", text: "Execution reply" }),
            ]),
          },
          { id: wake.hostTurnId },
        ],
      },
    });
  } finally {
    await stopFixture(fixture);
    rmSync(home, { recursive: true, force: true });
  }
});

it("records cold agy selections lazily and saves each confirmed configuration for queued live selections", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "codexhost-agy-cold-config-"));
  const nativeSessionId = "11111111-1111-4111-8111-111111111111";
  const agyCommand =
    process.platform === "win32" ? path.join(home, "agy.cmd") : path.join(home, "agy");
  if (process.platform === "win32") {
    const scriptPath = path.join(home, "agy.cjs");
    writeFileSync(
      scriptPath,
      [
        'if (process.argv.includes("--version")) {',
        '  process.stdout.write("agy 1.5.8\\n");',
        "} else {",
        '  process.stdout.write("old-low\\tOld Low\\nold-high\\tOld High\\nnew-low\\tNew Low\\nnew-high\\tNew High\\n");',
        "}",
      ].join("\n"),
    );
    writeFileSync(agyCommand, `@"${process.execPath}" "${scriptPath}" %*\r\n`);
  } else {
    writeFileSync(
      agyCommand,
      `#!/bin/sh\nif [ "$1" = '--version' ]; then echo 'agy 1.5.8'; else printf 'old-low\\tOld Low\\nold-high\\tOld High\\nnew-low\\tNew Low\\nnew-high\\tNew High\\n'; fi\n`,
    );
    chmodSync(agyCommand, 0o755);
  }
  const environment = {
    HOME: home,
    USERPROFILE: home,
    ...(process.platform === "win32" && process.env.ComSpec
      ? { ComSpec: process.env.ComSpec }
      : {}),
    ...(process.platform === "win32" && process.env.SystemRoot
      ? { SystemRoot: process.env.SystemRoot }
      : {}),
  };
  const modelGate = Promise.withResolvers<undefined>();
  const thinkingGate = Promise.withResolvers<undefined>();
  let config = [
    {
      id: "model",
      name: "Model",
      currentValue: "old",
      options: [
        { value: "old", name: "Old" },
        { value: "new", name: "New" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
  ];
  let handler: Parameters<AntigravityAcpTransportLike["setSessionEventHandler"]>[0];
  let transportCreated = 0;
  const setConfigOption = vi.fn(async (id: string, value: string) => {
    if (id === "model" && value === "new") {
      handler?.({ type: "config.update", configOptions: config });
      await modelGate.promise;
    } else if (id === "thought_level") {
      await thinkingGate.promise;
    }
    config = config.map((entry) =>
      entry.id === id
        ? { ...entry, currentValue: value }
        : id === "model" && value === "new"
          ? { ...entry, currentValue: "low" }
          : entry,
    );
    return config;
  });
  const adapter = new AntigravityAdapter({
    command: agyCommand,
    environment,
    createTransport: (): AntigravityAcpTransportLike => {
      transportCreated += 1;
      return {
        sessionId: nativeSessionId,
        isClosed: false,
        skipPermissions: false,
        initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
        openSession: async () => ({
          opened: { sessionId: nativeSessionId, configOptions: config },
        }),
        setSessionEventHandler: (next) => {
          handler = next;
        },
        setSessionInteractionHandler: () => {},
        setConfigOption,
        setMode: async () => {},
        prompt: async () => {
          throw new Error("Configuration selection must not send a prompt");
        },
        steer: async () => {
          throw new Error("Configuration selection must not steer");
        },
        cancel: async () => {},
        closeSession: async () => {},
        close: async () => {},
      };
    },
  });
  let openedSession: AntigravitySession | undefined;
  const openAdapter = adapter.open.bind(adapter);
  vi.spyOn(adapter, "open").mockImplementation(async (input) => {
    const result = await openAdapter(input);
    if (result.ok && result.value instanceof AntigravitySession) {
      openedSession = result.value;
    }
    return result;
  });
  const fixture = createFixture({
    environment,
    additionalAdapters: new Map([["antigravity", adapter]]),
  });
  try {
    await fixture.ready;
    const conversations = path.join(home, ".gemini", "antigravity-cli", "conversations");
    mkdirSync(conversations, { recursive: true });
    seedHistory(path.join(conversations, `${nativeSessionId}.db`), "old");
    const selection = { model: { id: "retired" }, thinkingOptionId: "high" };
    const transportModelId = encodeHarnessPluginRoute(
      harnessPluginRouteSchema.parse({ harnessId: adapter.harnessId, ...selection }),
    );
    const { hostThreadId: threadId } = await fixture.mappingStore.createProvisional(
      createExternalThreadRecordInput({
        harnessId: adapter.harnessId,
        cwd: home,
        title: "Cold configuration",
        transportModelId,
        ephemeral: false,
        historyMode: "paginated",
      }),
    );
    await fixture.mappingStore.commitReady({
      hostThreadId: threadId,
      nativeSessionRef: { harnessId: adapter.harnessId, nativeSessionId, formatVersion: 1 },
    });

    // Prime the cached CLI catalog so cold selection validates lazily without spawning agy acp.
    expect((await adapter.inspect({ cwd: home })).status).toBe("ready");
    expect(transportCreated).toBe(0);

    // Cold selection switches away from a retired model lazily without spawning agy acp.
    expect(
      await fixture.host.handleClientRequest("codexhost/thread/model/select", {
        threadId,
        model: { id: "old" },
      }),
    ).toMatchObject({ result: { effectiveModel: { id: "old" } } });
    expect(transportCreated).toBe(0);
    expect(setConfigOption).not.toHaveBeenCalled();
    const afterCold = await fixture.mappingStore.getThread(threadId);
    expect(decodeExternalTransportSelection("antigravity", afterCold?.transportModelId)).toEqual({
      model: { id: "old" },
    });

    // Once initialized, queued selections still wait for each ACP confirmation before persisting.
    if (!openedSession) throw new Error("Expected opened AntigravitySession");
    await openedSession.initialize();
    expect(transportCreated).toBe(1);
    await vi.waitFor(async () => {
      const initialized = await fixture.mappingStore.getThread(threadId);
      expect(
        decodeExternalTransportSelection("antigravity", initialized?.transportModelId),
      ).toEqual({
        model: { id: "old" },
        thinkingOptionId: "high",
        permissionModeId: "default",
      });
    });
    const transportModelIdBeforeLive = (await fixture.mappingStore.getThread(threadId))
      ?.transportModelId;

    const modelReply = fixture.host.handleClientRequest("codexhost/thread/model/select", {
      threadId,
      model: { id: "new" },
    });
    await vi.waitFor(() => expect(setConfigOption).toHaveBeenCalledWith("model", "new"), {
      timeout: HOST_WAIT_TIMEOUT_MS,
    });
    const thinkingReply = fixture.host.handleClientRequest("codexhost/thread/thinking/select", {
      threadId,
      thinkingOptionId: "high",
    });
    expect(await fixture.mappingStore.getThread(threadId)).toMatchObject({
      transportModelId: transportModelIdBeforeLive,
    });
    modelGate.resolve(undefined);
    expect(await modelReply).toMatchObject({
      result: { effectiveModel: { id: "new" }, effectiveThinkingOptionId: "low" },
    });
    const afterModel = await fixture.mappingStore.getThread(threadId);
    expect(decodeExternalTransportSelection("antigravity", afterModel?.transportModelId)).toEqual({
      model: { id: "new" },
      thinkingOptionId: "low",
      permissionModeId: "default",
    });
    thinkingGate.resolve(undefined);
    expect(await thinkingReply).toMatchObject({
      result: { effectiveModel: { id: "new" }, effectiveThinkingOptionId: "high" },
    });
    const saved = await fixture.mappingStore.getThread(threadId);
    expect(decodeExternalTransportSelection("antigravity", saved?.transportModelId)).toEqual({
      model: { id: "new" },
      thinkingOptionId: "high",
      permissionModeId: "default",
    });
  } finally {
    modelGate.resolve(undefined);
    thinkingGate.resolve(undefined);
    await stopFixture(fixture);
    rmSync(home, { recursive: true, force: true });
  }
});

it("retains a succeeded Antigravity reply when native SQLite commit lags, then reconciles once without duplicates", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "codexhost-agy-1948-reconcile-"));
  const sessionId = "22222222-2222-4222-8222-222222222222";
  const environment = { HOME: home, USERPROFILE: home };
  const db = await createNativeHistoryDatabase(home, sessionId);
  let pendingCommit: (() => void) | undefined;
  let stepIndex = 0;
  let promptIndex = 0;
  const adapter = new AntigravityAdapter({
    environment,
    createTransport: (): AntigravityAcpTransportLike => ({
      sessionId,
      isClosed: false,
      skipPermissions: false,
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
      openSession: async () => ({ opened: { sessionId } }),
      setSessionEventHandler: () => {},
      setSessionInteractionHandler: () => {},
      setMode: async () => {},
      setConfigOption: async () => [],
      prompt: async ([part], handler) => {
        if (part?.type !== "text") throw new Error("Expected a text prompt");
        const index = promptIndex++;
        const reply = `Reply for turn ${index}`;
        const commitNow = () => {
          db.exec("BEGIN");
          userStep(db, stepIndex++, part.text, `run-${index}`);
          answerStep(db, stepIndex++, reply, `run-${index}`);
          db.exec("COMMIT");
        };
        if (index === 0) {
          commitNow();
        } else if (index === 1) {
          // Simulate a long / watch wake turn whose native SQLite write is not yet visible
          // during observeNativeTurnCount's bounded probe window.
          pendingCommit = commitNow;
        } else {
          // Next turn starts right away; both the delayed turn and this turn commit together.
          pendingCommit?.();
          pendingCommit = undefined;
          commitNow();
        }
        handler.onEvent({ type: "agent.text", text: reply });
        return { stopReason: "end_turn" };
      },
      steer: async () => ({ stopReason: "end_turn" }),
      cancel: async () => {},
      closeSession: async () => {},
      close: async () => {},
    }),
  });
  const fixture = createFixture({
    environment,
    additionalAdapters: new Map([["antigravity", adapter]]),
  });
  try {
    await fixture.ready;
    const { hostThreadId: threadId } = await fixture.mappingStore.createProvisional(
      createExternalThreadRecordInput({
        harnessId: adapter.harnessId,
        cwd: home,
        transportModelId: encodeHarnessPluginRoute(
          harnessPluginRouteSchema.parse({ harnessId: adapter.harnessId }),
        ),
        ephemeral: false,
        historyMode: "paginated",
      }),
    );
    const nativeSessionRef = nativeSessionRefSchema.parse({
      harnessId: adapter.harnessId,
      nativeSessionId: sessionId,
      formatVersion: 1,
    });
    await fixture.mappingStore.commitReady({
      hostThreadId: threadId,
      nativeSessionRef,
    });
    expect(await fixture.host.handleClientRequest("thread/resume", { threadId })).toHaveProperty(
      "result",
    );

    const runTurn = async (text: string) => {
      const offset = fixture.collector.messages.length;
      const started = await fixture.host.handleClientRequest("turn/start", {
        threadId,
        input: [{ type: "text", text }],
      });
      expect(started).toHaveProperty("result");
      const turnId = ((started.result as { turn: { id: string } }) ?? {}).turn.id;
      await vi.waitFor(
        () =>
          expect(fixture.collector.messages.slice(offset)).toEqual(
            expect.arrayContaining([expect.objectContaining({ method: "turn/completed" })]),
          ),
        { timeout: HOST_WAIT_TIMEOUT_MS },
      );
      const completed = fixture.collector.messages
        .slice(offset)
        .find(({ method }) => method === "turn/completed");
      return { turnId, completed };
    };

    const turn0 = await runTurn("Initial prompt");
    expect(turn0.completed).toMatchObject({
      params: { turn: { status: "completed", error: null } },
    });

    const turn1 = await runTurn("[Watch notification] child completed");
    expect(turn1.completed).toMatchObject({
      params: {
        turn: {
          id: turn1.turnId,
          status: "completed",
          error: null,
          items: expect.arrayContaining([
            expect.objectContaining({ type: "agentMessage", text: "Reply for turn 1" }),
          ]),
        },
      },
    });

    // Even before SQLite commits turn-1, thread/turns/list must retain the live reply (not drop it as ephemeral).
    expect(
      await fixture.host.handleClientRequest("thread/turns/list", {
        threadId,
        sortDirection: "asc",
        itemsView: "full",
      }),
    ).toMatchObject({
      result: {
        data: [
          { id: turn0.turnId },
          {
            id: turn1.turnId,
            status: "completed",
            items: expect.arrayContaining([
              expect.objectContaining({ type: "agentMessage", text: "Reply for turn 1" }),
            ]),
          },
        ],
      },
    });

    // Rollback while turn-1 is still unmapped in native SQLite must refuse instead of rolling back turn-0.
    writeRequest(fixture.desktopInput, {
      id: 901,
      method: "thread/rollback",
      params: { threadId, numTurns: 1 },
    });
    expect(await fixture.collector.waitFor((message) => requestId(message, 901))).toMatchObject({
      error: { code: -32080 },
    });

    // A subsequent turn runs and both delayed turn-1 and turn-2 commit to SQLite.
    const turn2 = await runTurn("Follow-up after watch");
    expect(turn2.completed).toMatchObject({
      params: { turn: { status: "completed", error: null } },
    });

    // Resuming / listing reconciles turn-1 to its original hostTurnId with no duplicates.
    expect(await fixture.host.handleClientRequest("thread/resume", { threadId })).toHaveProperty(
      "result",
    );
    const listed = await fixture.host.handleClientRequest("thread/turns/list", {
      threadId,
      sortDirection: "asc",
      itemsView: "full",
    });
    expect(listed).toMatchObject({
      result: {
        data: [
          { id: turn0.turnId, status: "completed" },
          {
            id: turn1.turnId,
            status: "completed",
            items: expect.arrayContaining([
              expect.objectContaining({ type: "agentMessage", text: "Reply for turn 1" }),
            ]),
          },
          { id: turn2.turnId, status: "completed" },
        ],
      },
    });
    const saved = await fixture.mappingStore.getThread(threadId);
    expect(saved?.failedTurns ?? []).toEqual([]);
    expect(
      saved?.turnMappings.map(({ hostTurnId, nativeTurnRef, nativeCheckpointRef }) => [
        hostTurnId,
        nativeTurnRef.nativeTurnKey,
        nativeCheckpointRef?.checkpointId,
      ]),
    ).toEqual([
      [turn0.turnId, "turn-0", "turn-0"],
      [turn1.turnId, "turn-1", "turn-1"],
      [turn2.turnId, "turn-2", "turn-2"],
    ]);
  } finally {
    db.close();
    await stopFixture(fixture);
    rmSync(home, { recursive: true, force: true });
  }
});

it("preserves and reconciles a pending Turn across an interleaved autonomous wake and a subsequent mapped Turn", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "codexhost-agy-1948-interleaved-"));
  const sessionId = "33333333-3333-4333-8333-333333333333";
  const environment = { HOME: home, USERPROFILE: home };
  const db = await createNativeHistoryDatabase(home, sessionId);
  db.exec("ALTER TABLE steps ADD COLUMN metadata BLOB");
  const encodeVarint = (value: number | bigint) => {
    let remaining = BigInt(value);
    const bytes: number[] = [];
    while (remaining >= 0x80n) {
      bytes.push(Number((remaining & 0x7fn) | 0x80n));
      remaining >>= 7n;
    }
    bytes.push(Number(remaining));
    return Buffer.from(bytes);
  };
  const stampStep = (idx: number, atMs: number) => {
    const seconds = Math.floor(atMs / 1_000);
    const nanos = Math.round((atMs - seconds * 1_000) * 1_000_000);
    const timestamp = Buffer.concat([
      encodeVarint(1 << 3),
      encodeVarint(seconds),
      encodeVarint(2 << 3),
      encodeVarint(nanos),
    ]);
    const payload = Buffer.concat([
      encodeVarint((1 << 3) | 2),
      encodeVarint(timestamp.length),
      timestamp,
    ]);
    db.prepare("UPDATE steps SET metadata = ? WHERE idx = ?").run(payload, idx);
  };
  let promptIndex = 0;
  let commitWakeBetweenMAndA: (() => void) | undefined;
  let commitTurnA: (() => void) | undefined;
  const adapter = new AntigravityAdapter({
    environment,
    createTransport: (): AntigravityAcpTransportLike => ({
      sessionId,
      isClosed: false,
      skipPermissions: false,
      initialize: async () => ({ protocolVersion: 1, agentCapabilities: {} }),
      openSession: async () => ({ opened: { sessionId } }),
      setSessionEventHandler: () => {},
      setSessionInteractionHandler: () => {},
      setMode: async () => {},
      setConfigOption: async () => [],
      prompt: async ([part], handler) => {
        if (part?.type !== "text") throw new Error("Expected a text prompt");
        const index = promptIndex++;
        const reply = `Reply ${index}`;
        const now = Date.now();
        if (index === 0) {
          db.exec("BEGIN");
          userStep(db, 0, part.text, "run-m");
          stampStep(0, now);
          answerStep(db, 1, reply, "run-m");
          db.exec("COMMIT");
        } else if (index === 1) {
          // Turn A lags behind; an autonomous empty-input wake commits between M and A first.
          commitWakeBetweenMAndA = () => {
            db.exec("BEGIN");
            systemStep(db, 2, "run-wake", "task_notification");
            answerStep(db, 3, "Autonomous wake between M and A", "run-wake");
            db.exec("COMMIT");
          };
          commitTurnA = () => {
            db.exec("BEGIN");
            userStep(db, 4, part.text, "run-a");
            stampStep(4, now);
            answerStep(db, 5, reply, "run-a");
            db.exec("COMMIT");
          };
        } else if (index === 2) {
          // Turn A2 stays unrecorded in SQLite while Turn B commits normally afterward.
        } else if (index === 3) {
          db.exec("BEGIN");
          userStep(db, 6, part.text, "run-b");
          stampStep(6, now);
          answerStep(db, 7, reply, "run-b");
          db.exec("COMMIT");
        }
        handler.onEvent({ type: "agent.text", text: reply });
        return { stopReason: "end_turn" };
      },
      steer: async () => ({ stopReason: "end_turn" }),
      cancel: async () => {},
      closeSession: async () => {},
      close: async () => {},
    }),
  });
  const fixture = createFixture({
    environment,
    additionalAdapters: new Map([["antigravity", adapter]]),
  });
  try {
    await fixture.ready;
    const { hostThreadId: threadId } = await fixture.mappingStore.createProvisional(
      createExternalThreadRecordInput({
        harnessId: adapter.harnessId,
        cwd: home,
        transportModelId: encodeHarnessPluginRoute(
          harnessPluginRouteSchema.parse({ harnessId: adapter.harnessId }),
        ),
        ephemeral: false,
        historyMode: "paginated",
      }),
    );
    const nativeSessionRef = nativeSessionRefSchema.parse({
      harnessId: adapter.harnessId,
      nativeSessionId: sessionId,
      formatVersion: 1,
    });
    await fixture.mappingStore.commitReady({ hostThreadId: threadId, nativeSessionRef });
    expect(await fixture.host.handleClientRequest("thread/resume", { threadId })).toHaveProperty(
      "result",
    );

    const runTurn = async (text: string) => {
      const offset = fixture.collector.messages.length;
      const started = await fixture.host.handleClientRequest("turn/start", {
        threadId,
        input: [{ type: "text", text }],
      });
      const turnId = ((started.result as { turn: { id: string } }) ?? {}).turn.id;
      await vi.waitFor(
        () =>
          expect(fixture.collector.messages.slice(offset)).toEqual(
            expect.arrayContaining([expect.objectContaining({ method: "turn/completed" })]),
          ),
        { timeout: HOST_WAIT_TIMEOUT_MS },
      );
      return turnId;
    };

    const turnM = await runTurn("Turn M");
    const turnA = await runTurn("Turn A (pending across wake)");

    // Autonomous wake E commits between M and A and gets mapped on refresh before A commits.
    commitWakeBetweenMAndA?.();
    const afterWake = await fixture.host.handleClientRequest("thread/turns/list", {
      threadId,
      sortDirection: "asc",
      itemsView: "full",
    });
    expect(afterWake).toMatchObject({
      result: {
        data: [
          { id: turnM },
          {
            id: turnA,
            items: expect.arrayContaining([
              expect.objectContaining({ type: "agentMessage", text: "Reply 1" }),
            ]),
          },
          expect.objectContaining({
            items: expect.arrayContaining([
              expect.objectContaining({
                type: "agentMessage",
                text: "Autonomous wake between M and A",
              }),
            ]),
          }),
        ],
      },
    });

    // Once Turn A commits after wake E, alignSnapshot skips mapped empty-input wake E and rebinds A to turn-1.
    commitTurnA?.();
    expect(await fixture.host.handleClientRequest("thread/resume", { threadId })).toHaveProperty(
      "result",
    );
    const afterA = await fixture.host.handleClientRequest("thread/turns/list", {
      threadId,
      sortDirection: "asc",
      itemsView: "full",
    });
    const afterAData = (afterA.result as { data: Array<{ id: string }> }).data;
    expect(afterAData).toHaveLength(3);
    expect(afterAData[0]?.id).toBe(turnM);
    expect(afterAData[2]).toMatchObject({ id: turnA, status: "completed" });
    expect(afterAData[2]).not.toHaveProperty("codexhostTurnOutcome");
    const wakeTurnId = afterAData[1]?.id;

    // Next: Turn A2 completes as identityPending without a native row yet, then Turn B commits and maps.
    // Refresh must keep Turn A2 anchored after Turn A (not drop it when tail mapping advances to Turn B).
    const turnA2 = await runTurn("Turn A2 (pending before B)");
    const turnB = await runTurn("Turn B (mapped)");
    const afterB = await fixture.host.handleClientRequest("thread/turns/list", {
      threadId,
      sortDirection: "asc",
      itemsView: "full",
    });
    expect(afterB).toMatchObject({
      result: {
        data: [
          { id: turnM },
          { id: wakeTurnId },
          { id: turnA },
          {
            id: turnA2,
            items: expect.arrayContaining([
              expect.objectContaining({ type: "agentMessage", text: "Reply 2" }),
            ]),
          },
          {
            id: turnB,
            items: expect.arrayContaining([
              expect.objectContaining({ type: "agentMessage", text: "Reply 3" }),
            ]),
          },
        ],
      },
    });
    const saved = await fixture.mappingStore.getThread(threadId);
    expect(
      saved?.turnMappings.map(({ hostTurnId, nativeTurnRef }) => [
        hostTurnId,
        nativeTurnRef.nativeTurnKey,
      ]),
    ).toEqual([
      [turnM, "turn-0"],
      [wakeTurnId, "wake-2"],
      [turnA, "turn-1"],
      [turnB, "turn-2"],
    ]);
  } finally {
    db.close();
    await stopFixture(fixture);
    rmSync(home, { recursive: true, force: true });
  }
});
