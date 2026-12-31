// SPDX-License-Identifier: LGPL-3.0-only

import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HarnessOutput, HarnessSession } from "@codexhost/harness-adapter";
import { hostTurnIdSchema, nativeSessionRefSchema } from "@codexhost/shared-contracts";

import { GROK_BOT_HARNESS_ID, GROK_BOT_SECRET_METHOD_ID, GrokBotAdapter } from "../src/index.js";
import { MockGrokConnectServer, makeFakeJwt } from "./mock-connect-server.js";

function collectOutputs(session: HarnessSession) {
  const received: HarnessOutput[] = [];
  const waiters: Array<() => void> = [];
  const pump = (async () => {
    for await (const output of session.outputs) {
      received.push(output);
      for (const wake of waiters.splice(0)) wake();
    }
    for (const wake of waiters.splice(0)) wake();
  })();

  const waitFor = async (
    predicate: (list: readonly HarnessOutput[]) => boolean,
    timeoutMs = 4_000,
  ) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(received)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for output. Got: ${JSON.stringify(received)}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return received;
  };

  return { received, waitFor, done: pump };
}

describe("GrokBotAdapter & GrokBotSession end-to-end against local Mock ConnectRPC server", () => {
  let server: MockGrokConnectServer;
  let tempDir: string;
  let emptyCwd: string;
  let adapter: GrokBotAdapter;
  let jwt: string;

  beforeEach(async () => {
    server = new MockGrokConnectServer();
    await server.start();
    tempDir = await mkdtemp(path.join(os.tmpdir(), "grok-bot-e2e-"));
    emptyCwd = path.join(tempDir, "workspace");
    await mkdtemp(path.join(os.tmpdir(), "grok-bot-noop-")).then((d) =>
      rm(d, { recursive: true, force: true }),
    );
    jwt = makeFakeJwt({
      email: "tester@example.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    adapter = new GrokBotAdapter({
      authSlotsDir: path.join(tempDir, "slots"),
      desktopAppDataDir: path.join(tempDir, "empty-desktop"),
      apiBaseUrl: server.baseUrl,
      pollIntervalMs: 80,
      settleDelayMs: 60,
      watchReconnectBaseMs: 60,
      watchLifetimeLeadMs: 100,
    });
  });

  afterEach(async () => {
    await adapter.close();
    await server.stop();
    await rm(tempDir, { recursive: true, force: true });
  });

  async function signIn(): Promise<void> {
    await adapter.auth.handle({
      harnessId: GROK_BOT_HARNESS_ID,
      action: "loginStart",
      methodId: GROK_BOT_SECRET_METHOD_ID,
      secrets: { credential: JSON.stringify({ accessToken: jwt, refreshToken: "r1" }) },
    });
  }

  it("handles availability inspection without Watch stream, shares 1 Watch stream across multiple Bots, and cleans up on close", async () => {
    const sentMessages: Array<{ agentId: string; messageId: string; text: string }> = [];
    server.onUnary = (method, body) => {
      if (method === "ListGrokBotAgents") {
        return {
          body: {
            agents: [
              { agent_id: "bot-alpha", name: "Alpha Analyst", updated_at_ms: 1700000001000 },
              {
                agent_id: "bot-beta",
                name: "Beta Researcher",
                is_default: true,
                updated_at_ms: 1700000002000,
              },
            ],
          },
        };
      }
      if (method === "ListGrokBotTranscriptEntries") {
        return { body: { entries: [], current_updated_seq: "10", generation: 1 } };
      }
      if (method === "SendGrokBotUserMessage") {
        sentMessages.push({
          agentId: String(body["agent_id"]),
          messageId: String(body["message_id"]),
          text: String(body["text"]),
        });
        return { body: { dispatched: true, delivery: 1 } };
      }
      return { body: {} };
    };

    // Unauthenticated inspect returns authenticationRequired
    const unauth = await adapter.inspect();
    expect(unauth.status).toBe("unavailable");
    if (unauth.status !== "ready") expect(unauth.error.code).toBe("authenticationRequired");

    await signIn();

    // purpose: "availability" must NOT start a Watch stream
    const avail = await adapter.inspect({ purpose: "availability" });
    expect(avail.status).toBe("ready");
    expect(server.watchStreams).toHaveLength(0);

    // sessionImport pins primary/default Bot first with [Primary] label
    const listed = await adapter.sessionImport.listCandidates();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value.map((c) => [c.nativeSessionId, c.title])).toEqual([
      ["bot-beta", "[Primary] Beta Researcher"],
      ["bot-alpha", "Alpha Analyst"],
    ]);

    const resolved = await adapter.sessionImport.resolveCandidate!("bot-beta");
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.value.nativeRef.nativeSessionId).toBe("bot-beta");

    // Open two concurrent Bot sessions (e.g. group chat members with different bots)
    const s1Res = await adapter.open({
      kind: "resume",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: GROK_BOT_HARNESS_ID,
        nativeSessionId: "bot-alpha",
        formatVersion: 1,
      }),
      cwd: emptyCwd,
    });
    const s2Res = await adapter.open({
      kind: "resume",
      nativeRef: resolved.value.nativeRef,
      cwd: emptyCwd,
    });
    expect(s1Res.ok && s2Res.ok).toBe(true);
    if (!s1Res.ok || !s2Res.ok) return;

    const out1 = collectOutputs(s1Res.value);
    const out2 = collectOutputs(s2Res.value);

    // Wait for shared Watch stream carrying both bots (reconnects once when 2nd bot subscribes)
    await new Promise((r) => setTimeout(r, 80));
    const latestWatch = server.watchStreams.at(-1)!;
    const watchedAgents = (
      (latestWatch.requestBody["cursors"] as Array<{ agent_id: string }>) ?? []
    )
      .map((c) => c.agent_id)
      .sort();
    expect(watchedAgents).toEqual(["bot-alpha", "bot-beta"]);
    // Only 1 active stream is kept open for both sessions
    const watchCountBeforeTurns = server.watchStreams.length;

    const t1 = hostTurnIdSchema.parse("turn-alpha");
    const t2 = hostTurnIdSchema.parse("turn-beta");
    expect(
      await s1Res.value.execute({
        type: "turn.start",
        turnId: t1,
        input: [{ type: "text", text: "@Alpha compare pricing and hand off to @Codex" }],
      }),
    ).toEqual({ ok: true, value: { turnId: t1 } });
    expect(
      await s2Res.value.execute({
        type: "turn.start",
        turnId: t2,
        input: [{ type: "text", text: "@Beta summarize docs" }],
      }),
    ).toEqual({ ok: true, value: { turnId: t2 } });

    // Deliver multiplexed 5-byte framed chunks (with TCP chunk splitting!) on the SINGLE shared stream
    latestWatch.sendFrame(
      {
        rows: {
          agent_id: "bot-alpha",
          generation: 1,
          entries: [
            {
              id: "a1",
              seq: "11",
              updated_seq: "11",
              role: "assistant",
              text: "Alpha ",
              is_streaming: true,
            },
          ],
        },
      },
      { splitChunks: true },
    );
    latestWatch.sendFrame({
      rows: {
        agent_id: "bot-beta",
        generation: 1,
        entries: [
          {
            id: "b1",
            seq: "11",
            updated_seq: "11",
            role: "assistant",
            text: "Beta summary ready",
            is_streaming: false,
          },
        ],
      },
    });
    latestWatch.sendFrame({
      rows: {
        agent_id: "bot-alpha",
        generation: 1,
        entries: [
          {
            id: "a1",
            seq: "11",
            updated_seq: "12",
            role: "assistant",
            text: "Alpha done @Codex",
            is_streaming: false,
          },
        ],
      },
    });
    latestWatch.sendFrame({ agent_state: { agent_id: "bot-alpha", is_running: false } });
    latestWatch.sendFrame({ agent_state: { agent_id: "bot-beta", is_running: false } });

    await out1.waitFor((list) =>
      list.some((o) => o.kind === "event" && o.event.type === "turn.completed"),
    );
    await out2.waitFor((list) =>
      list.some((o) => o.kind === "event" && o.event.type === "turn.completed"),
    );

    // Still the exact same single shared Watch stream!
    expect(server.watchStreams.length).toBe(watchCountBeforeTurns);

    // Verify streamed delta + completion text on alpha
    expect(
      out1.received.some(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.updated" &&
          o.event.update.type === "text.append" &&
          o.event.update.text === "done @Codex",
      ),
    ).toBe(true);

    // Verify autonomous turn when no foreground turn is active
    latestWatch.sendFrame({
      rows: {
        agent_id: "bot-beta",
        generation: 1,
        entries: [
          {
            id: "auto-1",
            seq: "13",
            updated_seq: "13",
            role: "assistant",
            text: "Cloud scheduled digest complete",
            is_streaming: false,
          },
        ],
      },
    });
    await out2.waitFor((list) =>
      list.some((o) => o.kind === "event" && o.event.type === "turn.autonomous.completed"),
    );

    // Local cwd was never created or touched
    await expect(readdir(emptyCwd)).rejects.toThrow();

    // Closing both sessions gracefully closes the shared Watch stream
    await s1Res.value.close();
    expect(adapter.watchManager.activeSubscriptionCount).toBe(1);
    await s2Res.value.close();
    expect(adapter.watchManager.activeSubscriptionCount).toBe(0);
    await latestWatch.closed;
    await Promise.all([out1.done, out2.done]);
  });

  it("handles absolute_lifetime_ms proactive reconnect, cursor_too_old gap backfill, polling fallback, and idempotent send", async () => {
    let sendCount = 0;
    let lastSentMessageId = "";
    let transcriptRows: Array<Record<string, unknown>> = [];

    server.onUnary = (method, body) => {
      if (method === "ListGrokBotAgents") return { body: { agents: [] } };
      if (method === "CreateGrokBotAgent") {
        return { body: { agent: { agent_id: "bot-created-1", name: "Grok Bot" } } };
      }
      if (method === "SendGrokBotUserMessage") {
        sendCount += 1;
        lastSentMessageId = String(body["message_id"]);
        return { body: { dispatched: true, delivery: 1 } };
      }
      if (method === "GetGrokBotSendStatus") {
        return { body: { echo_entry_id: "echo-u1" } };
      }
      if (method === "ListGrokBotTranscriptEntries") {
        return {
          body: {
            entries: transcriptRows,
            current_updated_seq: String(transcriptRows.length + 5),
            generation: 1,
          },
        };
      }
      return { body: {} };
    };

    await signIn();
    const opened = await adapter.open({ kind: "create", cwd: emptyCwd });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.initialState.nativeRef?.nativeSessionId).toBe("bot-created-1");
    const out = collectOutputs(opened.value);

    const stream1 = await server.waitForWatchStream(0);

    // 1. Proactive reconnect before `absolute_lifetime_ms`
    stream1.sendFrame({ absolute_lifetime_ms: 160 });
    const stream2 = await server.waitForWatchStream(1);
    expect(stream2.id).toBeGreaterThan(stream1.id);

    // 2. `cursor_too_old` triggers gap backfill via ListGrokBotTranscriptEntries
    transcriptRows = [
      {
        id: "gap-auto",
        seq: "6",
        updated_seq: "6",
        role: "assistant",
        text: "Recovered missed cloud update",
        is_streaming: false,
      },
    ];
    stream2.sendFrame({
      cursor_too_old: {
        agent_id: "bot-created-1",
        oldest_available_updated_seq: "6",
      },
    });
    await out.waitFor((list) =>
      list.some(
        (o) =>
          o.kind === "event" &&
          o.event.type === "turn.autonomous.completed" &&
          o.event.snapshot.items.some(
            (i) =>
              i.item.type === "agentMessage" && i.item.text === "Recovered missed cloud update",
          ),
      ),
    );

    // 3. Stream breaks mid-turn -> falls back to polling with GetGrokBotSendStatus echo_entry_id
    // AND NEVER resends SendGrokBotUserMessage (idempotent send)
    const stream3 = await server.waitForWatchStream(2);
    const turnId = hostTurnIdSchema.parse("turn-poll-fallback");
    const started = await opened.value.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "Check polling fallback" }],
    });
    expect(started.ok).toBe(true);
    expect(sendCount).toBe(1);

    // Reject Watch reconnects so session must finish via polling
    server.watchRejectStatus = { status: 503, body: { code: "unavailable" } };
    stream3.end({ code: "unavailable", message: "stream dropped" });

    transcriptRows = [
      {
        id: "echo-u1",
        seq: "20",
        updated_seq: "20",
        role: "user",
        client_nonce: lastSentMessageId,
        text: "Check polling fallback",
      },
      {
        id: "poll-reply-1",
        seq: "21",
        updated_seq: "21",
        role: "assistant",
        text: "Delivered via polling fallback",
        is_streaming: false,
      },
    ];

    await out.waitFor((list) =>
      list.some(
        (o) =>
          o.kind === "event" &&
          o.event.type === "turn.completed" &&
          o.event.turnId === turnId &&
          o.event.outcome.status === "succeeded",
      ),
    );
    expect(sendCount).toBe(1);

    // Verify readSnapshot decodes stable turns
    const snap = await opened.value.readSnapshot();
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      expect(snap.value.turns).toHaveLength(1);
      expect(snap.value.turns[0]?.nativeTurnRef.nativeTurnKey).toBe("u:echo-u1");
      expect(snap.value.turns[0]?.items[0]?.item).toMatchObject({
        type: "agentMessage",
        text: "Delivered via polling fallback",
      });
    }

    await opened.value.close();
    await out.done;
  });

  it("maps all 4 approval types, user forms, widgets, cancel, and rejects unsupported operations honestly", async () => {
    const rpcCalls: Array<{ method: string; body: Record<string, unknown> }> = [];

    server.onUnary = (method, body) => {
      rpcCalls.push({ method, body });
      if (method === "ListGrokBotAgents") return { body: { agents: [] } };
      if (method === "ListGrokBotTranscriptEntries") {
        return { body: { entries: [], current_updated_seq: "1", generation: 1 } };
      }
      if (method === "SendGrokBotUserMessage") return { body: { dispatched: true, delivery: 1 } };
      return { body: { ok: true } };
    };

    await signIn();

    // Honest unsupported rejections on Adapter.open
    expect(
      await adapter.open({
        kind: "create",
        cwd: emptyCwd,
        executionPolicy: "unattended-full-access",
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    expect(
      await adapter.open({
        kind: "fork",
        cwd: emptyCwd,
        sourceRef: nativeSessionRefSchema.parse({
          harnessId: GROK_BOT_HARNESS_ID,
          nativeSessionId: "bot-1",
          formatVersion: 1,
        }),
        checkpoint: {
          harnessId: GROK_BOT_HARNESS_ID,
          nativeSessionId: "bot-1",
          checkpointId: "cp-1",
          formatVersion: 1,
        },
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    expect(
      await adapter.open({
        kind: "rollbackLastTurn",
        cwd: emptyCwd,
        sourceRef: nativeSessionRefSchema.parse({
          harnessId: GROK_BOT_HARNESS_ID,
          nativeSessionId: "bot-1",
          formatVersion: 1,
        }),
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    const opened = await adapter.open({
      kind: "resume",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: GROK_BOT_HARNESS_ID,
        nativeSessionId: "bot-approvals",
        formatVersion: 1,
      }),
      cwd: emptyCwd,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);

    // Unsupported session commands
    expect(
      await session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("t-x"),
        input: [{ type: "text", text: "steer" }],
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    const watch = await server.waitForWatchStream(0);
    const turnId = hostTurnIdSchema.parse("turn-interactions");
    expect(
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Run cloud actions needing approvals and form" }],
      }),
    ).toEqual({ ok: true, value: { turnId } });

    // Emit all 4 native approval types + a user form + an option widget
    watch.sendFrame({
      rows: {
        agent_id: "bot-approvals",
        generation: 1,
        entries: [
          {
            id: "e-auto",
            seq: "2",
            updated_seq: "2",
            role: "assistant",
            message: {
              type: "auto-review-approval",
              approval: { requestId: "req-auto", title: "Publish PR", command: "gh pr create" },
            },
          },
          {
            id: "e-conn",
            seq: "3",
            updated_seq: "3",
            role: "assistant",
            message: {
              type: "connector-grant",
              connectorGrant: { requestId: "req-conn", connector: "Linear", scope: "issues:write" },
            },
          },
          {
            id: "e-card",
            seq: "4",
            updated_seq: "4",
            role: "assistant",
            message: {
              type: "virtual-card",
              virtualCard: {
                requestId: "req-card",
                merchantName: "CloudHost",
                amountCents: 1999,
                currency: "USD",
              },
            },
          },
          {
            id: "e-local",
            seq: "5",
            updated_seq: "5",
            role: "assistant",
            message: {
              type: "local-tool-permission",
              ask: { requestId: "req-local", target: "bash", description: "Run shell" },
            },
          },
          {
            id: "e-form",
            seq: "6",
            updated_seq: "6",
            role: "assistant",
            message: {
              type: "user-form",
              form: {
                title: "Deploy settings",
                fields: [
                  { id: "env", label: "Environment", required: true, options: ["staging", "prod"] },
                  { id: "note", label: "Release note", required: false },
                ],
              },
            },
          },
          {
            id: "e-widget",
            seq: "7",
            updated_seq: "7",
            role: "assistant",
            message: {
              widget: {
                prompt: "Pick region",
                options: [
                  { id: "us-east", label: "US East" },
                  { id: "eu-west", label: "EU West" },
                ],
              },
            },
          },
        ],
      },
    });

    await out.waitFor((list) => list.filter((o) => o.kind === "interaction").length === 6);

    const interactions = out.received
      .filter((o): o is Extract<HarnessOutput, { kind: "interaction" }> => o.kind === "interaction")
      .map((o) => o.interaction);

    const localTool = interactions.find(
      (i) => i.type === "approval" && i.title.includes("Local tool permission"),
    );
    expect(localTool?.type === "approval" && localTool.description).toContain(
      "does not provide local host shell or file execution",
    );

    // Respond to each of the 4 approvals + form + widget
    for (const interaction of interactions) {
      if (interaction.type === "approval") {
        const actionId = interaction.title.includes("Virtual card") ? "deny" : "allow_once";
        expect(
          await session.execute({
            type: "interaction.respond",
            interactionId: interaction.interactionId,
            response: { type: "approval", actionId },
          }),
        ).toEqual({ ok: true, value: { accepted: true } });
      } else if (interaction.title === "Deploy settings") {
        expect(
          await session.execute({
            type: "interaction.respond",
            interactionId: interaction.interactionId,
            response: { type: "question", answers: { env: ["prod"], note: ["v1.0"] } },
          }),
        ).toEqual({ ok: true, value: { accepted: true } });
      } else {
        expect(
          await session.execute({
            type: "interaction.respond",
            interactionId: interaction.interactionId,
            response: { type: "question", answers: { choice: ["eu-west"] } },
          }),
        ).toEqual({ ok: true, value: { accepted: true } });
      }
    }

    expect(rpcCalls.some((c) => c.method === "ResolveGrokBotAutoReviewApproval")).toBe(true);
    expect(rpcCalls.some((c) => c.method === "ResolveGrokBotConnectorGrant")).toBe(true);
    expect(rpcCalls.some((c) => c.method === "ResolveGrokBotVirtualCardApproval")).toBe(true);
    expect(rpcCalls.some((c) => c.method === "ResolveGrokBotLocalToolPermission")).toBe(true);
    expect(rpcCalls.some((c) => c.method === "SubmitGrokBotUserForm")).toBe(true);
    expect(rpcCalls.some((c) => c.method === "RespondGrokBotWidget")).toBe(true);

    // Cancel active turn -> calls InterruptGrokBotAgentRun and lets next turn proceed
    expect(await session.execute({ type: "turn.cancel", turnId })).toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    expect(rpcCalls.some((c) => c.method === "InterruptGrokBotAgentRun")).toBe(true);

    const turn2 = hostTurnIdSchema.parse("turn-after-cancel");
    expect(
      await session.execute({
        type: "turn.start",
        turnId: turn2,
        input: [{ type: "text", text: "Follow-up after cancel" }],
      }),
    ).toEqual({ ok: true, value: { turnId: turn2 } });

    await session.close();
    await out.done;
  });

  it("settles after settleDelayMs despite running heartbeats, and emits later replies autonomously without duplicating settled entries", async () => {
    server.onUnary = (method) => {
      if (method === "ListGrokBotAgents") return { body: { agents: [] } };
      if (method === "ListGrokBotTranscriptEntries") {
        return { body: { entries: [], current_updated_seq: "1", generation: 1, has_more: false } };
      }
      if (method === "SendGrokBotUserMessage") return { body: { dispatched: true, delivery: 1 } };
      return { body: { ok: true } };
    };

    await signIn();
    const opened = await adapter.open({
      kind: "resume",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: GROK_BOT_HARNESS_ID,
        nativeSessionId: "bot-running-heartbeat",
        formatVersion: 1,
      }),
      cwd: emptyCwd,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);
    const watch = await server.waitForWatchStream(0);

    const turnId = hostTurnIdSchema.parse("turn-fast-settle");
    expect(
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Reply without sending idle state" }],
      }),
    ).toEqual({ ok: true, value: { turnId } });

    watch.sendFrame({
      agent_state: {
        agent_id: "bot-running-heartbeat",
        is_running: true,
        is_composing_message: false,
      },
    });
    watch.sendFrame({
      rows: {
        agent_id: "bot-running-heartbeat",
        generation: 1,
        entries: [
          {
            id: "a-settled-1",
            seq: "2",
            updated_seq: "2",
            role: "assistant",
            text: "First complete reply.",
            is_streaming: false,
          },
        ],
      },
    });

    // Keep sending running heartbeats faster than settleDelayMs (60ms) — must NOT stall settle
    const heartbeat = setInterval(() => {
      watch.sendFrame({
        agent_state: {
          agent_id: "bot-running-heartbeat",
          is_running: true,
          is_composing_message: false,
        },
      });
    }, 20);
    try {
      await out.waitFor(
        (list) =>
          list.some(
            (o) =>
              o.kind === "event" &&
              o.event.type === "turn.completed" &&
              o.event.turnId === turnId &&
              o.event.outcome.status === "succeeded",
          ),
        1_000,
      );
    } finally {
      clearInterval(heartbeat);
    }

    // Re-delivering the already-settled entry after turn completion must NOT emit a duplicate autonomous turn,
    // while a brand-new follow-up reply MUST emit turn.autonomous.completed.
    watch.sendFrame({
      rows: {
        agent_id: "bot-running-heartbeat",
        generation: 1,
        entries: [
          {
            id: "a-settled-1",
            seq: "2",
            updated_seq: "3",
            role: "assistant",
            text: "First complete reply.",
            is_streaming: false,
          },
          {
            id: "a-followup-2",
            seq: "3",
            updated_seq: "4",
            role: "assistant",
            text: "Second follow-up reply.",
            is_streaming: false,
          },
        ],
      },
    });

    await out.waitFor((list) =>
      list.some((o) => o.kind === "event" && o.event.type === "turn.autonomous.completed"),
    );

    const autonomousTexts = out.received
      .filter(
        (
          o,
        ): o is Extract<
          HarnessOutput,
          { kind: "event"; event: { type: "turn.autonomous.completed" } }
        > => o.kind === "event" && o.event.type === "turn.autonomous.completed",
      )
      .flatMap((o) =>
        o.event.snapshot.items
          .filter((i) => i.item.type === "agentMessage")
          .map((i) => (i.item.type === "agentMessage" ? i.item.text : "")),
      );
    expect(autonomousTexts).toEqual(["Second follow-up reply."]);

    await session.close();
    await out.done;
  });

  it("allows an orphan running tool before a completed reply to settle and close, while pausing for tools started after a reply", async () => {
    server.onUnary = (method) => {
      if (method === "ListGrokBotAgents") return { body: { agents: [] } };
      if (method === "ListGrokBotTranscriptEntries") {
        return { body: { entries: [], current_updated_seq: "1", generation: 1, has_more: false } };
      }
      if (method === "SendGrokBotUserMessage") return { body: { dispatched: true, delivery: 1 } };
      return { body: { ok: true } };
    };

    await signIn();
    const opened = await adapter.open({
      kind: "resume",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: GROK_BOT_HARNESS_ID,
        nativeSessionId: "bot-orphan-tool",
        formatVersion: 1,
      }),
      cwd: emptyCwd,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);
    const watch = await server.waitForWatchStream(0);

    // Turn 1: a running tool precedes the final reply and never sends a completed update
    const turn1 = hostTurnIdSchema.parse("turn-orphan-tool");
    expect(
      await session.execute({
        type: "turn.start",
        turnId: turn1,
        input: [{ type: "text", text: "Search and answer" }],
      }),
    ).toEqual({ ok: true, value: { turnId: turn1 } });

    watch.sendFrame({
      rows: {
        agent_id: "bot-orphan-tool",
        generation: 1,
        entries: [
          {
            id: "tool-orphan",
            seq: "2",
            updated_seq: "2",
            kind: "tool-call",
            event: { type: "search", status: "running", summary: "Searching docs" },
          },
          {
            id: "a-after-orphan",
            seq: "3",
            updated_seq: "3",
            role: "assistant",
            text: "Here is the final answer.",
            is_streaming: false,
          },
        ],
      },
    });

    await out.waitFor(
      (list) =>
        list.some(
          (o) =>
            o.kind === "event" &&
            o.event.type === "turn.completed" &&
            o.event.turnId === turn1 &&
            o.event.outcome.status === "succeeded",
        ),
      1_000,
    );

    expect(
      out.received.some(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.completed" &&
          o.event.turnId === turn1 &&
          o.event.snapshot.item.type === "toolExecution" &&
          o.event.snapshot.item.itemId === "tool:tool-orphan" &&
          o.event.snapshot.outcome.status === "succeeded",
      ),
    ).toBe(true);

    // Turn 2: a running tool started AFTER an intermediate reply pauses settlement until follow-up reply arrives
    const turn2 = hostTurnIdSchema.parse("turn-post-reply-tool");
    expect(
      await session.execute({
        type: "turn.start",
        turnId: turn2,
        input: [{ type: "text", text: "Do two steps" }],
      }),
    ).toEqual({ ok: true, value: { turnId: turn2 } });

    watch.sendFrame({
      rows: {
        agent_id: "bot-orphan-tool",
        generation: 1,
        entries: [
          {
            id: "a-step-1",
            seq: "4",
            updated_seq: "4",
            role: "assistant",
            text: "Working on step 1...",
            is_streaming: false,
          },
        ],
      },
    });
    await out.waitFor((list) =>
      list.some(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.completed" &&
          o.event.turnId === turn2 &&
          o.event.snapshot.item.type === "agentMessage",
      ),
    );

    watch.sendFrame({
      rows: {
        agent_id: "bot-orphan-tool",
        generation: 1,
        entries: [
          {
            id: "tool-step-2",
            seq: "5",
            updated_seq: "5",
            kind: "tool-call",
            event: { type: "search", status: "running", summary: "Running step 2" },
          },
        ],
      },
    });

    await new Promise((r) => setTimeout(r, 140));
    expect(
      out.received.some(
        (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turn2,
      ),
    ).toBe(false);

    watch.sendFrame({
      rows: {
        agent_id: "bot-orphan-tool",
        generation: 1,
        entries: [
          {
            id: "a-step-2",
            seq: "6",
            updated_seq: "6",
            role: "assistant",
            text: "Step 2 finished.",
            is_streaming: false,
          },
        ],
      },
    });

    await out.waitFor(
      (list) =>
        list.some(
          (o) =>
            o.kind === "event" &&
            o.event.type === "turn.completed" &&
            o.event.turnId === turn2 &&
            o.event.outcome.status === "succeeded",
        ),
      1_000,
    );

    await session.close();
    await out.done;
  });

  it("toggles Watch health across proactive reconnects without losing replies and avoids swallowing first-turn replies on prewarmed agents", async () => {
    let lastSentMessageId = "";
    let watchDelivered = false;
    server.onUnary = (method, body) => {
      if (method === "ListGrokBotAgents") return { body: { agents: [] } };
      if (method === "CreateGrokBotAgent") {
        return { body: { agent: { agent_id: "bot-prewarm-1", name: "Grok Bot" } } };
      }
      if (method === "SendGrokBotUserMessage") {
        lastSentMessageId = String(body["message_id"]);
        return { body: { dispatched: true, delivery: 1 } };
      }
      if (method === "ListGrokBotTranscriptEntries") {
        return {
          body: {
            entries: [
              {
                id: "u-prewarm-1",
                seq: "1",
                updated_seq: "1",
                role: "user",
                client_nonce: lastSentMessageId,
                text: "First message",
              },
              ...(watchDelivered
                ? [
                    {
                      id: "a-prewarm-1",
                      seq: "2",
                      updated_seq: "2",
                      role: "assistant",
                      text: "First reply delivered across reconnect",
                      is_streaming: false,
                    },
                  ]
                : []),
            ],
            current_updated_seq: watchDelivered ? "2" : "1",
            generation: 1,
            has_more: false,
          },
        };
      }
      return { body: { ok: true } };
    };

    await signIn();
    const opened = await adapter.open({ kind: "create", cwd: emptyCwd, prewarm: true });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);

    const turn1 = hostTurnIdSchema.parse("turn-prewarm-first");
    expect(
      await session.execute({
        type: "turn.start",
        turnId: turn1,
        input: [{ type: "text", text: "First message" }],
      }),
    ).toEqual({ ok: true, value: { turnId: turn1 } });

    const stream1 = await server.waitForWatchStream(0);
    // New agent starts at after_updated_seq "0" so initial Watch never swallows first-turn entries
    expect(stream1.requestBody["cursors"]).toEqual([
      expect.objectContaining({
        agent_id: "bot-prewarm-1",
        after_updated_seq: "0",
      }),
    ]);

    const healthTransitions: boolean[] = [];
    const unsubProbe = adapter.watchManager.subscribe({
      agentId: "bot-prewarm-1",
      sessionId: "",
      onEvent: () => undefined,
      onHealthChange: (healthy) => {
        healthTransitions.push(healthy);
      },
    });

    // Trigger proactive reconnect mid-turn and verify health flips false -> true
    stream1.sendFrame({ absolute_lifetime_ms: 140 });
    const stream2 = await server.waitForWatchStream(1);
    await new Promise((r) => setTimeout(r, 30));

    watchDelivered = true;
    stream2.sendFrame({
      rows: {
        agent_id: "bot-prewarm-1",
        generation: 1,
        entries: [
          {
            id: "a-prewarm-1",
            seq: "2",
            updated_seq: "2",
            role: "assistant",
            text: "First reply delivered across reconnect",
            is_streaming: false,
          },
        ],
      },
    });

    await out.waitFor(
      (list) =>
        list.some(
          (o) =>
            o.kind === "event" &&
            o.event.type === "turn.completed" &&
            o.event.turnId === turn1 &&
            o.event.outcome.status === "succeeded",
        ),
      1_000,
    );

    expect(
      out.received.some(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.completed" &&
          o.event.turnId === turn1 &&
          o.event.snapshot.item.type === "agentMessage" &&
          o.event.snapshot.item.text === "First reply delivered across reconnect",
      ),
    ).toBe(true);

    // Health transitioned from true -> false (during proactive reconnect) -> true (on stream2 open)
    expect(healthTransitions).toContain(false);
    expect(healthTransitions.at(-1)).toBe(true);
    const firstFalse = healthTransitions.indexOf(false);
    expect(healthTransitions.slice(firstFalse + 1)).toContain(true);

    unsubProbe();
    await session.close();
    await out.done;
  });

  it("blocks settlement for older streaming messages, streaming reasoning, and out-of-order newer tools, and re-arms after reasoning finishes", async () => {
    server.onUnary = (method) => {
      if (method === "ListGrokBotAgents") return { body: { agents: [] } };
      if (method === "ListGrokBotTranscriptEntries") {
        return { body: { entries: [], current_updated_seq: "1", generation: 1, has_more: false } };
      }
      if (method === "SendGrokBotUserMessage") return { body: { dispatched: true, delivery: 1 } };
      return { body: { ok: true } };
    };

    await signIn();
    const opened = await adapter.open({
      kind: "resume",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: GROK_BOT_HARNESS_ID,
        nativeSessionId: "bot-settle-guards",
        formatVersion: 1,
      }),
      cwd: emptyCwd,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);
    const watch = await server.waitForWatchStream(0);

    // Turn 1: older streaming assistant message (seq=2) must NOT be truncated when seq=3 completes first
    const turn1 = hostTurnIdSchema.parse("turn-older-streaming-msg");
    expect(
      await session.execute({
        type: "turn.start",
        turnId: turn1,
        input: [{ type: "text", text: "Stream two messages" }],
      }),
    ).toEqual({ ok: true, value: { turnId: turn1 } });

    watch.sendFrame({
      rows: {
        agent_id: "bot-settle-guards",
        generation: 1,
        entries: [
          {
            id: "a-partial",
            seq: "2",
            updated_seq: "2",
            role: "assistant",
            text: "partial",
            is_streaming: true,
          },
          {
            id: "a-later-done",
            seq: "3",
            updated_seq: "3",
            role: "assistant",
            text: "later complete",
            is_streaming: false,
          },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 140));
    expect(
      out.received.some(
        (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turn1,
      ),
    ).toBe(false);

    // Completing the streaming message delivers the full text and lets the turn settle
    watch.sendFrame({
      rows: {
        agent_id: "bot-settle-guards",
        generation: 1,
        entries: [
          {
            id: "a-partial",
            seq: "2",
            updated_seq: "4",
            role: "assistant",
            text: "partial with final tail",
            is_streaming: false,
          },
        ],
      },
    });
    await out.waitFor(
      (list) =>
        list.some(
          (o) =>
            o.kind === "event" &&
            o.event.type === "turn.completed" &&
            o.event.turnId === turn1 &&
            o.event.outcome.status === "succeeded",
        ),
      1_000,
    );
    expect(
      out.received.some(
        (o) =>
          o.kind === "event" &&
          o.event.type === "item.completed" &&
          o.event.turnId === turn1 &&
          o.event.snapshot.item.type === "agentMessage" &&
          o.event.snapshot.item.text === "partial with final tail",
      ),
    ).toBe(true);

    // Turn 2: newer running tool (seq=6) arriving before older reply completion (seq=5, updated_seq=7) still blocks settle
    const turn2 = hostTurnIdSchema.parse("turn-out-of-order-tool");
    expect(
      await session.execute({
        type: "turn.start",
        turnId: turn2,
        input: [{ type: "text", text: "Out of order tool" }],
      }),
    ).toEqual({ ok: true, value: { turnId: turn2 } });

    watch.sendFrame({
      rows: {
        agent_id: "bot-settle-guards",
        generation: 1,
        entries: [
          {
            id: "tool-newer",
            seq: "6",
            updated_seq: "6",
            kind: "tool-call",
            event: { type: "search", status: "running", summary: "Still running" },
          },
          {
            id: "a-older",
            seq: "5",
            updated_seq: "7",
            role: "assistant",
            text: "Intermediate reply",
            is_streaming: false,
          },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 140));
    expect(
      out.received.some(
        (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turn2,
      ),
    ).toBe(false);

    // Finishing the tool lets turn 2 settle; then verify streaming reasoning-only entry pauses and re-arms settle
    watch.sendFrame({
      rows: {
        agent_id: "bot-settle-guards",
        generation: 1,
        entries: [
          {
            id: "tool-newer",
            seq: "6",
            updated_seq: "8",
            kind: "tool-call",
            event: { type: "search", status: "completed", summary: "Done" },
          },
          {
            id: "r-tail",
            seq: "7",
            updated_seq: "9",
            role: "assistant",
            reasoning: "Thinking...",
            text: "",
            is_streaming: true,
          },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 140));
    expect(
      out.received.some(
        (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turn2,
      ),
    ).toBe(false);

    // Reasoning completes with empty text -> must re-arm settle even without another text or idle event
    watch.sendFrame({
      rows: {
        agent_id: "bot-settle-guards",
        generation: 1,
        entries: [
          {
            id: "r-tail",
            seq: "7",
            updated_seq: "10",
            role: "assistant",
            reasoning: "Thinking done.",
            text: "",
            is_streaming: false,
          },
        ],
      },
    });
    await out.waitFor(
      (list) =>
        list.some(
          (o) =>
            o.kind === "event" &&
            o.event.type === "turn.completed" &&
            o.event.turnId === turn2 &&
            o.event.outcome.status === "succeeded",
        ),
      1_000,
    );

    await session.close();
    await out.done;
  });

  it("delivers post-settle approvals and questions through an autonomous continuation turn instead of dropping them", async () => {
    const answeredCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    server.onUnary = (method, body) => {
      if (method === "ListGrokBotAgents") return { body: { agents: [] } };
      if (method === "ListGrokBotTranscriptEntries") {
        return { body: { entries: [], current_updated_seq: "1", generation: 1, has_more: false } };
      }
      if (method === "SendGrokBotUserMessage") return { body: { dispatched: true, delivery: 1 } };
      if (method === "AnswerGrokBotMessagingCard") {
        answeredCalls.push({ method, body });
        return { body: { ok: true } };
      }
      return { body: { ok: true } };
    };

    await signIn();
    const opened = await adapter.open({
      kind: "resume",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: GROK_BOT_HARNESS_ID,
        nativeSessionId: "bot-post-settle-card",
        formatVersion: 1,
      }),
      cwd: emptyCwd,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);
    const watch = await server.waitForWatchStream(0);

    const turn1 = hostTurnIdSchema.parse("turn-early-settle-card");
    expect(
      await session.execute({
        type: "turn.start",
        turnId: turn1,
        input: [{ type: "text", text: "Do something requiring confirmation later" }],
      }),
    ).toEqual({ ok: true, value: { turnId: turn1 } });

    watch.sendFrame({
      rows: {
        agent_id: "bot-post-settle-card",
        generation: 1,
        entries: [
          {
            id: "a-early-1",
            seq: "2",
            updated_seq: "2",
            role: "assistant",
            text: "Working on it...",
            is_streaming: false,
          },
        ],
      },
    });
    await out.waitFor(
      (list) =>
        list.some(
          (o) =>
            o.kind === "event" &&
            o.event.type === "turn.completed" &&
            o.event.turnId === turn1 &&
            o.event.outcome.status === "succeeded",
        ),
      1_000,
    );

    // Post-settle text-less question card arrives while #activeTurn is null
    watch.sendFrame({
      rows: {
        agent_id: "bot-post-settle-card",
        generation: 1,
        entries: [
          {
            id: "e-post-q",
            seq: "3",
            updated_seq: "3",
            role: "assistant",
            message: {
              card: {
                card_id: "mc-post-choice",
                version: 1,
                state: 1,
                kind: 2,
                title: "Confirm environment",
                options: [
                  { id: "staging", label: "Staging" },
                  { id: "prod", label: "Prod" },
                ],
              },
            },
          },
        ],
      },
    });

    await out.waitFor((list) => list.some((o) => o.kind === "interaction"), 1_000);
    const autoStarted = out.received.find(
      (o) => o.kind === "event" && o.event.type === "turn.autonomous.started",
    );
    const interactionOut = out.received.find((o) => o.kind === "interaction");
    expect(autoStarted?.kind).toBe("event");
    expect(interactionOut?.kind).toBe("interaction");
    if (autoStarted?.kind !== "event" || autoStarted.event.type !== "turn.autonomous.started") {
      return;
    }
    if (interactionOut?.kind !== "interaction" || interactionOut.interaction.type !== "question") {
      return;
    }

    const contTurnId = autoStarted.event.turnId;
    expect(contTurnId).not.toBe(turn1);
    expect(interactionOut.interaction.turnId).toBe(contTurnId);
    expect(
      out.received.some(
        (o) =>
          o.kind === "event" && o.event.type === "turn.started" && o.event.turnId === contTurnId,
      ),
    ).toBe(true);

    // The interaction is genuinely respondable
    expect(
      await session.execute({
        type: "interaction.respond",
        interactionId: interactionOut.interaction.interactionId,
        response: { type: "question", answers: { choice: ["staging"] }, cancelled: false },
      }),
    ).toEqual({ ok: true, value: { accepted: true } });
    expect(answeredCalls).toHaveLength(1);
    expect(answeredCalls[0]?.body).toMatchObject({
      card_id: "mc-post-choice",
      answer: 3,
      option_id: "staging",
    });

    await session.close();
    await out.done;
  });

  it("paginates transcript history in readSnapshot() across >100 entries without splitting turns", async () => {
    const allEntries: Array<Record<string, unknown>> = [];
    for (let turn = 1; turn <= 60; turn += 1) {
      const userSeq = turn * 2 - 1;
      const assistantSeq = turn * 2;
      allEntries.push(
        {
          id: `u-${turn}`,
          seq: String(userSeq),
          updated_seq: String(userSeq),
          role: "user",
          text: `Prompt ${turn}`,
        },
        {
          id: `a-${turn}`,
          seq: String(assistantSeq),
          updated_seq: String(assistantSeq),
          role: "assistant",
          text: `Reply ${turn}`,
          is_streaming: false,
        },
      );
    }
    // Total 120 entries; return newest-first slices with page boundary splitting turn 21
    // (page 1 has seq 42..120 starting at assistant a-21; page 2 has seq 1..41 ending at user u-21).
    const requestedBeforeSeq: Array<string | undefined> = [];
    server.onUnary = (method, body) => {
      if (method === "ListGrokBotAgents") return { body: { agents: [] } };
      if (method === "ListGrokBotTranscriptEntries") {
        const beforeSeq = body["before_seq"] === undefined ? undefined : String(body["before_seq"]);
        requestedBeforeSeq.push(beforeSeq);
        if (!beforeSeq) {
          return {
            body: {
              entries: allEntries.slice(41),
              has_more: true,
              next_before_seq: "42",
              generation: 1,
            },
          };
        }
        return {
          body: {
            entries: allEntries.slice(0, 41),
            has_more: false,
            generation: 1,
          },
        };
      }
      return { body: {} };
    };

    await signIn();
    const opened = await adapter.open({
      kind: "resume",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: GROK_BOT_HARNESS_ID,
        nativeSessionId: "bot-long-history",
        formatVersion: 1,
      }),
      cwd: emptyCwd,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const snap = await opened.value.readSnapshot();
    expect(snap.ok).toBe(true);
    if (!snap.ok) return;

    expect(requestedBeforeSeq).toContain(undefined);
    expect(requestedBeforeSeq).toContain("42");
    expect(snap.value.turns).toHaveLength(60);
    expect(snap.value.turns[0]?.nativeTurnRef.nativeTurnKey).toBe("u:u-1");
    expect(snap.value.turns[20]?.nativeTurnRef.nativeTurnKey).toBe("u:u-21");
    expect(snap.value.turns[20]?.items[0]?.item).toMatchObject({
      type: "agentMessage",
      text: "Reply 21",
    });
    expect(snap.value.turns[59]?.nativeTurnRef.nativeTurnKey).toBe("u:u-60");

    await opened.value.close();
  });

  it("closes pending choice and form messaging card questions when settled remotely", async () => {
    server.onUnary = (method) => {
      if (method === "ListGrokBotAgents") return { body: { agents: [] } };
      if (method === "ListGrokBotTranscriptEntries") {
        return { body: { entries: [], current_updated_seq: "1", generation: 1, has_more: false } };
      }
      if (method === "SendGrokBotUserMessage") return { body: { dispatched: true, delivery: 1 } };
      return { body: { ok: true } };
    };

    await signIn();
    const opened = await adapter.open({
      kind: "resume",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: GROK_BOT_HARNESS_ID,
        nativeSessionId: "bot-cards",
        formatVersion: 1,
      }),
      cwd: emptyCwd,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);
    const watch = await server.waitForWatchStream(0);

    const turnId = hostTurnIdSchema.parse("turn-settled-cards");
    expect(
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Ask me with messaging cards" }],
      }),
    ).toEqual({ ok: true, value: { turnId } });

    watch.sendFrame({
      rows: {
        agent_id: "bot-cards",
        generation: 1,
        entries: [
          {
            id: "e-choice-card",
            seq: "2",
            updated_seq: "2",
            role: "assistant",
            message: {
              card: {
                card_id: "mc-choice",
                version: 1,
                state: "GROK_BOT_MESSAGING_CARD_STATE_PENDING",
                kind: 2,
                title: "Pick target",
                options: [
                  { id: "a", label: "Alpha" },
                  { id: "b", label: "Beta" },
                ],
              },
            },
          },
          {
            id: "e-form-card",
            seq: "3",
            updated_seq: "3",
            role: "assistant",
            message: {
              card: {
                card_id: "mc-form",
                version: 2,
                state: 1,
                kind: 3,
                title: "Provide token",
                fields: [{ id: "token", label: "Token", required: true }],
              },
            },
          },
          {
            id: "e-reply",
            seq: "4",
            updated_seq: "4",
            role: "assistant",
            text: "Waiting for your answers.",
            is_streaming: false,
          },
        ],
      },
    });

    await out.waitFor((list) => list.filter((o) => o.kind === "interaction").length === 2);

    // Native agent goes idle while both cards are still pending -> turn must remain open
    watch.sendFrame({ agent_state: { agent_id: "bot-cards", is_running: false } });
    await new Promise((r) => setTimeout(r, 100));
    expect(out.received.some((o) => o.kind === "event" && o.event.type === "turn.completed")).toBe(
      false,
    );

    // Settle both cards remotely (with bumped version) -> both Host interactions close and turn finishes
    watch.sendFrame({
      rows: {
        agent_id: "bot-cards",
        generation: 1,
        entries: [
          {
            id: "e-choice-card",
            seq: "2",
            updated_seq: "5",
            role: "assistant",
            message: {
              card: {
                card_id: "mc-choice",
                version: 2,
                state: "GROK_BOT_MESSAGING_CARD_STATE_ANSWERED",
                kind: 2,
              },
            },
          },
          {
            id: "e-form-card",
            seq: "3",
            updated_seq: "6",
            role: "assistant",
            message: {
              card: {
                card_id: "mc-form",
                version: 3,
                state: 2,
                kind: 3,
              },
            },
          },
        ],
      },
    });

    await out.waitFor(
      (list) =>
        list.filter((o) => o.kind === "event" && o.event.type === "interaction.closed").length ===
          2 &&
        list.some(
          (o) =>
            o.kind === "event" &&
            o.event.type === "turn.completed" &&
            o.event.turnId === turnId &&
            o.event.outcome.status === "succeeded",
        ),
    );

    const closedIds = out.received
      .filter(
        (
          o,
        ): o is Extract<HarnessOutput, { kind: "event"; event: { type: "interaction.closed" } }> =>
          o.kind === "event" && o.event.type === "interaction.closed",
      )
      .map((o) => o.event.interactionId)
      .sort();
    expect(closedIds).toEqual(["q:card:mc-choice:choice:1", "q:card:mc-form:form:2"]);

    await session.close();
    await out.done;
  });

  it("re-arms turn settlement if the Watch stream drops after a completed reply without agent idle", async () => {
    server.onUnary = (method) => {
      if (method === "ListGrokBotAgents") return { body: { agents: [] } };
      if (method === "ListGrokBotTranscriptEntries") {
        return {
          body: {
            entries: [
              {
                id: "echo-drop",
                seq: "10",
                updated_seq: "10",
                role: "user",
                text: "Wait for idle then drop",
              },
              {
                id: "reply-drop",
                seq: "11",
                updated_seq: "11",
                role: "assistant",
                text: "Final answer before disconnect",
                is_streaming: false,
              },
            ],
            current_updated_seq: "11",
            generation: 1,
            has_more: false,
          },
        };
      }
      if (method === "SendGrokBotUserMessage") return { body: { dispatched: true, delivery: 1 } };
      return { body: { ok: true } };
    };

    await signIn();
    const opened = await adapter.open({
      kind: "resume",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: GROK_BOT_HARNESS_ID,
        nativeSessionId: "bot-drop-settle",
        formatVersion: 1,
      }),
      cwd: emptyCwd,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const session = opened.value;
    const out = collectOutputs(session);
    const watch = await server.waitForWatchStream(0);

    const turnId = hostTurnIdSchema.parse("turn-drop-after-reply");
    expect(
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Wait for idle then drop" }],
      }),
    ).toEqual({ ok: true, value: { turnId } });

    // Assistant reply completes while stream is healthy and agentState is still running -> stays open
    watch.sendFrame({
      rows: {
        agent_id: "bot-drop-settle",
        generation: 1,
        entries: [
          {
            id: "reply-drop",
            seq: "11",
            updated_seq: "11",
            role: "assistant",
            text: "Final answer before disconnect",
            is_streaming: false,
          },
        ],
      },
    });
    await out.waitFor((list) =>
      list.some((o) => o.kind === "event" && o.event.type === "item.completed"),
    );

    // Drop the stream and reject reconnects before agent_state(is_running: false) arrives
    server.watchRejectStatus = { status: 503, body: { code: "unavailable" } };
    watch.end({ code: "unavailable", message: "dropped before idle" });

    await out.waitFor((list) =>
      list.some(
        (o) =>
          o.kind === "event" &&
          o.event.type === "turn.completed" &&
          o.event.turnId === turnId &&
          o.event.outcome.status === "succeeded",
      ),
    );

    await session.close();
    await out.done;
  });
});
