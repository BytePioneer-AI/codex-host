// SPDX-License-Identifier: LGPL-3.0-only

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import type { HarnessOutput, HarnessSession } from "@codexhost/harness-adapter";
import {
  harnessModelRefSchema,
  harnessPluginManifestSchema,
  harnessThinkingOptionIdSchema,
  hostTurnIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";

import {
  DEFAULT_ROOM_DEGRADED_POLL_MS,
  DEFAULT_ROOM_WS_POLL_MS,
  OPENAI_DOTS_DEFAULT_MODEL_ID,
  OPENAI_DOTS_HARNESS_ID,
  OpenAiDotsAdapter,
  RoomDotsSession,
} from "../src/index.js";
import { MockDotsServer, createMockJwt } from "./mock-dots-server.js";

function collectOutputs(session: HarnessSession): {
  items: HarnessOutput[];
  waitFor: (
    predicate: (output: HarnessOutput) => boolean,
    timeoutMs?: number,
  ) => Promise<HarnessOutput>;
  done: Promise<void>;
} {
  const items: HarnessOutput[] = [];
  const waiters: Array<{
    predicate: (output: HarnessOutput) => boolean;
    resolve: (output: HarnessOutput) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  const done = (async () => {
    for await (const output of session.outputs) {
      items.push(output);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const waiter = waiters[i]!;
        if (waiter.predicate(output)) {
          clearTimeout(waiter.timer);
          waiters.splice(i, 1);
          waiter.resolve(output);
        }
      }
    }
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Session outputs ended before expected event"));
    }
  })();

  const waitFor = (predicate: (output: HarnessOutput) => boolean, timeoutMs = 5_000) => {
    const existing = items.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<HarnessOutput>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for session output")),
        timeoutMs,
      );
      waiters.push({ predicate, resolve, reject, timer });
    });
  };

  return { items, waitFor, done };
}

describe("OpenAI Dots Adapter — room sessions, primary Dot create, import, cancel, autonomous turns & plugin loading", () => {
  const tempDirs: string[] = [];
  const servers: MockDotsServer[] = [];
  const adapters: OpenAiDotsAdapter[] = [];

  afterEach(async () => {
    for (const adapter of adapters.splice(0)) await adapter.close();
    for (const server of servers.splice(0)) await server.close();
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function setup(options?: {
    server?: ConstructorParameters<typeof MockDotsServer>[0];
    adapter?: Partial<ConstructorParameters<typeof OpenAiDotsAdapter>[0]>;
  }) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-dots-e2e-"));
    tempDirs.push(dir);
    const token = createMockJwt({ accountId: "acct-dots", email: "owner@example.com" });
    await writeFile(
      path.join(dir, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: token, account_id: "acct-dots" },
      }),
      "utf8",
    );

    const server = new MockDotsServer({
      validTokens: [token],
      dots: [
        {
          id: "dot_secondary",
          display_name: "Research Dot",
          messaging_room_id: "room_secondary",
          is_primary: false,
          status: "active",
          is_paused: false,
          cloud_browser_enabled: false,
          updated_at: "2026-12-30T10:00:00Z",
          owner_account_user_id: "user-owner-1",
        },
        {
          id: "dot_primary",
          display_name: "My Primary Dot",
          messaging_room_id: "room_primary",
          is_primary: true,
          status: "active",
          is_paused: false,
          cloud_browser_enabled: true,
          updated_at: "2026-12-31T12:00:00Z",
          owner_account_user_id: "user-owner-1",
          messaging_room_preview: {
            id: "room_primary",
            members: [
              { account_user_id: "user-owner-1" },
              { account_user_id: "calpico-dot-1", aeon_id: "dot_primary" },
            ],
          },
        },
      ],
      roomMessages: {
        room_primary: [
          {
            id: "m1",
            created_at: "2026-12-31T01:00:00Z",
            updated_at: "2026-12-31T01:00:00Z",
            role: "user",
            account_user_id: "user-owner-1",
            content: { text: "Hello Dot", attachments: [] },
            request_id: "req-old-1",
          },
          {
            id: "m2",
            created_at: "2026-12-31T01:00:05Z",
            updated_at: "2026-12-31T01:00:05Z",
            role: "user",
            account_user_id: "calpico-dot-1",
            content: { text: "Hi there! How can I help?", attachments: [] },
            message_metadata: { turn_trigger: "chatgpt_messaging" },
          },
        ],
      },
      ...options?.server,
    });
    await server.start();
    servers.push(server);

    const adapter = new OpenAiDotsAdapter({
      environment: { CODEX_HOME: dir },
      baseUrl: server.baseUrl,
      cancelGraceMs: 80,
      roomWsPollIntervalMs: 80,
      roomDegradedPollIntervalMs: 30,
      roomWsSilentThresholdMs: 200,
      roomSettleDelayMs: 40,
      celsiusPingIntervalMs: 0,
      ...options?.adapter,
    });
    adapters.push(adapter);
    return { dir, token, server, adapter };
  }

  it("inspects fixed single-model catalog via /backend-api/tbo without opening any WS", async () => {
    const { server, adapter } = await setup();

    const avail = await adapter.inspect({ purpose: "availability" });
    expect(avail.status).toBe("ready");

    const full = await adapter.inspect();
    expect(full.status).toBe("ready");
    if (full.status === "ready") {
      expect(full.catalog.models.map((m) => m.ref.id)).toEqual([OPENAI_DOTS_DEFAULT_MODEL_ID]);
      expect(full.catalog.defaultModel?.id).toBe(OPENAI_DOTS_DEFAULT_MODEL_ID);
      expect(full.catalog.thinkingOptions).toEqual([]);
      expect(full.capabilities.configuration.selectModel).toBe(false);
      expect(full.capabilities.configuration.selectThinkingOption).toBe(false);
      expect(full.capabilities.configuration.selectPermissionMode).toBe(false);
      expect(full.capabilities.autonomousTurns).toEqual({ observe: true });
    }
    expect(
      server.receivedRequests.filter((r) => r.url.startsWith("/backend-api/tbo")),
    ).toHaveLength(1);
  });

  it("binds open(create) to Primary Dot and defers nativeRef publication until first turn.start", async () => {
    const { dir, adapter } = await setup({
      server: {
        onRoomPostMessage: ({ roomId, pushCelsius, addMessage }) => {
          const nowIso = new Date().toISOString();
          const reply = {
            id: "dot-create-reply-1",
            created_at: nowIso,
            updated_at: nowIso,
            role: "user",
            account_user_id: "calpico-dot-1",
            content: { text: "Primary Dot reply", attachments: [] },
            message_metadata: { turn_trigger: "chatgpt_messaging" },
          };
          addMessage(reply);
          setTimeout(
            () => pushCelsius([{ type: "calpico_message", room_id: roomId, message: reply }]),
            15,
          );
        },
      },
    });

    const opened = await adapter.open({ kind: "create", cwd: dir, prewarm: true });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);

    // Prewarm/create draft must NOT expose nativeRef early or leak room history before first turn.
    expect(session.initialState.nativeRef).toBeUndefined();
    expect(await session.readSnapshot()).toMatchObject({ ok: true, value: { turns: [] } });

    // model.select and thinking.select are unsupported.
    expect(
      await session.execute({
        type: "model.select",
        model: harnessModelRefSchema.parse({ id: OPENAI_DOTS_DEFAULT_MODEL_ID }),
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(
      await session.execute({
        type: "thinking.select",
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    const turnId = hostTurnIdSchema.parse("create-turn-1");
    const started = await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "Hello from create" }],
    });
    expect(started).toEqual({ ok: true, value: { turnId } });

    // Busy while turn is running.
    expect(
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("create-turn-busy"),
        input: [{ type: "text", text: "Overlap" }],
      }),
    ).toMatchObject({ ok: false, error: { code: "sessionBusy" } });

    await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId,
    );

    // nativeRef is published on first turn.start via session.state.changed, pointing to Primary Dot.
    const stateEvt = out.items.find(
      (o) =>
        o.kind === "event" && o.event.type === "session.state.changed" && o.event.state.nativeRef,
    );
    expect(stateEvt).toBeDefined();
    if (stateEvt?.kind === "event" && stateEvt.event.type === "session.state.changed") {
      expect(stateEvt.event.state.nativeRef?.nativeSessionId).toBe("room:dot_primary:room_primary");
    }

    await session.close();
    await out.done;

    expect(await session.readSnapshot()).toMatchObject({
      ok: false,
      error: { code: "invalidState" },
    });
  });

  it("rejects empty Dot accounts, unsupported open modes, and non-room resume refs", async () => {
    const { dir, server, adapter } = await setup({
      server: { dots: [] },
    });

    // No Dot on account -> configurationRequired.
    expect(await adapter.open({ kind: "create", cwd: dir })).toMatchObject({
      ok: false,
      error: { code: "configurationRequired" },
    });

    // Unsupported open kinds & options.
    expect(
      await adapter.open({ kind: "create", cwd: dir, executionPolicy: "unattended-full-access" }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(
      await adapter.open({
        kind: "create",
        cwd: dir,
        model: harnessModelRefSchema.parse({ id: "other-model" }),
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(
      await adapter.open({
        kind: "create",
        cwd: dir,
        thinkingOptionId: harnessThinkingOptionIdSchema.parse("high"),
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(
      await adapter.open({
        kind: "fork",
        cwd: dir,
        sourceRef: nativeSessionRefSchema.parse({
          harnessId: OPENAI_DOTS_HARNESS_ID,
          nativeSessionId: "room:dot_primary:room_primary",
          formatVersion: 1,
        }),
        checkpoint: nativeCheckpointRefSchema.parse({
          harnessId: OPENAI_DOTS_HARNESS_ID,
          nativeSessionId: "room:dot_primary:room_primary",
          checkpointId: "cp1",
          formatVersion: 1,
        }),
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(
      await adapter.open({
        kind: "resume",
        cwd: dir,
        nativeRef: nativeSessionRefSchema.parse({
          harnessId: OPENAI_DOTS_HARNESS_ID,
          nativeSessionId: "cloud:legacy_id",
          formatVersion: 1,
        }),
      }),
    ).toMatchObject({ ok: false, error: { code: "invalidRequest" } });

    // Non-empty non-primary fallback selects first Dot.
    server.dots = [
      {
        id: "dot_only",
        display_name: "Solo Dot",
        messaging_room_id: "room_only",
        is_primary: false,
        updated_at: "2026-12-31T12:00:00Z",
      },
    ];
    await adapter.inspect({ refresh: true });
    const fallbackOpen = await adapter.open({ kind: "create", cwd: dir });
    expect(fallbackOpen.ok).toBe(true);
    if (fallbackOpen.ok) await fallbackOpen.value.close();
  });

  it("pins Primary Dot in sessionImport, streams room replies, guards done bubbles, supports pause & autonomous turns", async () => {
    const { dir, server, adapter } = await setup({
      server: {
        onRoomPostMessage: ({ roomId, text, pushCelsius, addMessage }) => {
          if (text === "pause-me") return;
          const replyId = "dot-reply-1";
          const nowIso = new Date().toISOString();
          const part1 = {
            id: replyId,
            created_at: nowIso,
            updated_at: nowIso,
            role: "user",
            account_user_id: "calpico-dot-1",
            content: { text: "Hello ", attachments: [] },
            message_metadata: { turn_trigger: "chatgpt_messaging" },
          };
          const part2 = {
            ...part1,
            content: { text: "Hello from Primary Dot!", attachments: [] },
          };
          addMessage(part1);
          setTimeout(
            () => pushCelsius([{ type: "calpico_message", room_id: roomId, message: part1 }]),
            10,
          );
          setTimeout(() => {
            addMessage(part2);
            pushCelsius([{ type: "calpico_message", room_id: roomId, message: part2 }]);
          }, 25);
        },
      },
    });

    // Primary Dot must be pinned first with [Primary] label.
    const listed = await adapter.sessionImport.listCandidates();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value).toHaveLength(2);
    expect(listed.value[0]?.nativeSessionId).toBe("room:dot_primary:room_primary");
    expect(listed.value[0]?.title).toBe("[Primary] My Primary Dot");
    expect(listed.value[1]?.nativeSessionId).toBe("room:dot_secondary:room_secondary");

    const resolved = await adapter.sessionImport.resolveCandidate!("room:dot_primary:room_primary");
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const opened = await adapter.open({
      kind: "resume",
      nativeRef: resolved.value.nativeRef,
      cwd: dir,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value as RoomDotsSession;
    expect(session.initialState.nativeRef?.nativeSessionId).toBe("room:dot_primary:room_primary");
    const out = collectOutputs(session);

    // Room snapshot projects historical messages with correct role classification.
    const snap = await session.readSnapshot();
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.value.turns).toHaveLength(1);
      expect(snap.value.turns[0]?.input).toEqual([{ type: "text", text: "Hello Dot" }]);
      expect(snap.value.turns[0]?.items[0]?.item).toMatchObject({
        type: "agentMessage",
        text: "Hi there! How can I help?",
      });
    }

    // Send turn and settle via Celsius WS + idle settle.
    const t1 = hostTurnIdSchema.parse("room-t1");
    const started = await session.execute({
      type: "turn.start",
      turnId: t1,
      input: [{ type: "text", text: "Status?" }],
    });
    expect(started).toEqual({ ok: true, value: { turnId: t1 } });

    await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === t1,
    );

    // Push a duplicate update for the already-done bubble; must NOT emit another item.updated!
    const updatesBefore = out.items.filter(
      (o) => o.kind === "event" && o.event.type === "item.updated",
    ).length;
    server.pushCelsiusEvent([
      {
        type: "calpico_message",
        room_id: "room_primary",
        message: {
          id: "dot-reply-1",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          role: "user",
          account_user_id: "calpico-dot-1",
          content: { text: "Hello from Primary Dot!", attachments: [] },
          message_metadata: { turn_trigger: "chatgpt_messaging" },
        },
      },
    ]);
    await new Promise((r) => setTimeout(r, 30));
    const updatesAfter = out.items.filter(
      (o) => o.kind === "event" && o.event.type === "item.updated",
    ).length;
    expect(updatesAfter).toBe(updatesBefore);

    // Autonomous message while idle emits turn.autonomous.completed.
    server.pushCelsiusEvent([
      {
        type: "calpico_message",
        room_id: "room_primary",
        message: {
          id: "dot-auto-99",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          role: "user",
          account_user_id: "calpico-dot-1",
          content: { text: "Scheduled reminder ready!", attachments: [] },
          message_metadata: { turn_trigger: "scheduled_check_in" },
        },
      },
    ]);
    const autoEvt = await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.autonomous.completed",
    );
    expect(
      autoEvt.kind === "event" &&
        autoEvt.event.type === "turn.autonomous.completed" &&
        autoEvt.event.snapshot.items[0]?.item,
    ).toMatchObject({ type: "agentMessage", text: "Scheduled reminder ready!" });

    // Cancel triggers runtime/pause.
    const t2 = hostTurnIdSchema.parse("room-t2");
    await session.execute({
      type: "turn.start",
      turnId: t2,
      input: [{ type: "text", text: "pause-me" }],
    });
    await session.execute({ type: "turn.cancel", turnId: t2 });
    await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === t2,
    );
    expect(server.pausedDotIds).toContain("dot_primary");

    await session.close();
    await out.done;
  });

  it("adapts room polling interval between healthy WS (8s default) and degraded/silent (1.8s default)", async () => {
    const { dir, adapter } = await setup({
      adapter: {
        roomWsPollIntervalMs: DEFAULT_ROOM_WS_POLL_MS,
        roomDegradedPollIntervalMs: DEFAULT_ROOM_DEGRADED_POLL_MS,
      },
    });
    const opened = await adapter.open({
      kind: "resume",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: OPENAI_DOTS_HARNESS_ID,
        nativeSessionId: "room:dot_primary:room_primary",
        formatVersion: 1,
      }),
      cwd: dir,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value as RoomDotsSession;
    expect(session.currentPollIntervalMs()).toBe(DEFAULT_ROOM_DEGRADED_POLL_MS);
    await session.close();
  });

  it("validates manifest.json (with icon.png) and loads the built plugin factory cleanly", async () => {
    const pluginSourceDir = path.resolve("packages/adapters/openai-dots");
    const manifestRaw = JSON.parse(
      await readFile(path.join(pluginSourceDir, "manifest.json"), "utf8"),
    );
    const manifest = harnessPluginManifestSchema.parse(manifestRaw);
    expect(manifest.id).toBe("openai-dots");
    expect(manifest.entry).toBe("./dist/plugin.js");
    expect(manifest.icon).toBe("./assets/icon.png");

    const isolatedHome = await mkdtemp(path.join(os.tmpdir(), "codexhost-dots-loader-"));
    tempDirs.push(isolatedHome);

    const entryUrl = pathToFileURL(path.join(pluginSourceDir, manifest.entry)).href;
    const mod = (await import(entryUrl)) as {
      createHarnessAdapter: (ctx: {
        environment: Record<string, string | undefined>;
        platform: string;
        managedRemoteHost: boolean;
      }) => OpenAiDotsAdapter;
    };

    const adapter = mod.createHarnessAdapter({
      environment: { CODEX_HOME: path.join(isolatedHome, "missing-codex-home") },
      platform: process.platform,
      managedRemoteHost: false,
    });
    adapters.push(adapter);
    expect(adapter.harnessId).toBe("openai-dots");
    const inspection = await adapter.inspect();
    expect(inspection).toMatchObject({
      status: "unavailable",
      error: { code: "authenticationRequired" },
    });
  });
});
