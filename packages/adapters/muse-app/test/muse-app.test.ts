import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessOutput, HarnessSession } from "@codexhost/harness-adapter";
import { CodexTurnProjector } from "@codexhost/protocol-core";
import { hostTurnIdSchema, nativeSessionRefSchema } from "@codexhost/shared-contracts";

import {
  MUSE_APP_HARNESS_ID,
  MUSE_BROWSER_METHOD_ID,
  MUSE_COOKIE_METHOD_ID,
  MuseAppAdapter,
  parseMuseCookieInput,
} from "../src/index.js";
import { MockMuseServer } from "./mock-muse-server.js";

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

describe("Meta Muse HarnessAdapter, Auth, Session, Approvals & Import", () => {
  const tempDirs: string[] = [];
  const servers: MockMuseServer[] = [];
  const adapters: MuseAppAdapter[] = [];

  afterEach(async () => {
    for (const adapter of adapters.splice(0)) await adapter.close();
    for (const server of servers.splice(0)) await server.close();
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function setup(options?: {
    server?: ConstructorParameters<typeof MockMuseServer>[0];
    adapter?: Partial<ConstructorParameters<typeof MuseAppAdapter>[0]>;
  }) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-muse-test-"));
    tempDirs.push(dir);
    const server = new MockMuseServer({
      accounts: [
        {
          cookieToken: "sess-alpha",
          viewerId: "viewer-alpha",
          email: "alpha@muse.test",
          name: "Alpha",
        },
        {
          cookieToken: "sess-beta",
          viewerId: "viewer-beta",
          email: "beta@muse.test",
          name: "Beta",
        },
      ],
      ...options?.server,
    });
    await server.start();
    servers.push(server);

    const adapter = new MuseAppAdapter({
      authSlotsDir: path.join(dir, "auth-slots"),
      baseUrl: server.baseUrl,
      noiseUrl: server.noiseUrl,
      browserExecutable: null,
      localBrowserDiscovery: false,
      settleDelayMs: 30,
      cancelGraceMs: 80,
      gatewayOptions: {
        heartbeatIntervalMs: 0,
        idleTimeoutMs: 0,
        autoReconnect: false,
      },
      ...options?.adapter,
    });
    adapters.push(adapter);
    return { dir, server, adapter };
  }

  it("parses Cookie header, Copy as cURL, and Netscape cookie jar inputs", () => {
    const fromHeader = parseMuseCookieInput("Cookie: hatch_sess=abc; hatch_gw=xyz");
    expect(fromHeader.cookies).toEqual({ hatch_sess: "abc", hatch_gw: "xyz" });

    const fromCurl = parseMuseCookieInput(
      `curl 'https://muse.ai/api/auth/check' -H 'cookie: hatch_sess=curl123; hatch_vml=v1'`,
    );
    expect(fromCurl.cookies).toEqual({ hatch_sess: "curl123", hatch_vml: "v1" });

    const netscape = [
      "# Netscape HTTP Cookie File",
      "#HttpOnly_.muse.ai\tTRUE\t/\tTRUE\t1999999999\thatch_sess\tjar999",
      ".other.example\tTRUE\t/\tTRUE\t1999999999\tignored\t123",
    ].join("\n");
    expect(parseMuseCookieInput(netscape).cookies).toEqual({ hatch_sess: "jar999" });
  });

  it("verifies cookies before persisting, supports multi-account slot switching, and sanitizes errors", async () => {
    const { server, adapter } = await setup();

    // Unauthenticated inspect returns authenticationRequired without waking VM.
    expect(await adapter.inspect({ purpose: "availability" })).toMatchObject({
      status: "unavailable",
      error: { code: "authenticationRequired" },
    });

    // Invalid cookies must be rejected and NOT persisted to disk.
    await expect(
      adapter.auth.handle({
        harnessId: MUSE_APP_HARNESS_ID,
        action: "loginStart",
        methodId: MUSE_COOKIE_METHOD_ID,
        secrets: { cookies: "hatch_sess=bad-secret-token" },
      }),
    ).rejects.toThrow(/401|unauthorized|expired/iu);
    const afterBad = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "status",
    });
    expect(afterBad.authenticated).toBe(false);
    expect(afterBad.accounts).toHaveLength(0);

    // Sign in Account Alpha.
    const alphaStatus = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_COOKIE_METHOD_ID,
      secrets: { cookies: "Cookie: hatch_sess=sess-alpha; hatch_gw=gw-1" },
    });
    expect(alphaStatus.authenticated).toBe(true);
    expect(alphaStatus.accounts).toHaveLength(1);
    expect(alphaStatus.accounts[0]?.email).toBe("alpha@muse.test");
    const alphaNodeId = (await adapter.auth.getActiveCredential())?.nodeId;
    expect(alphaNodeId).toBeTruthy();

    // availability inspect calls only /api/auth/check, never /api/hatch/vm/wake.
    const wakeCallsBefore = server.controlPlaneCalls.filter((c) => c.path.includes("wake")).length;
    expect(await adapter.inspect({ purpose: "availability" })).toMatchObject({ status: "ready" });
    expect(server.controlPlaneCalls.filter((c) => c.path.includes("wake")).length).toBe(
      wakeCallsBefore,
    );

    // Another verified account must not overwrite Alpha unless added explicitly.
    const betaLogin = {
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_COOKIE_METHOD_ID,
      secrets: { cookies: "hatch_sess=sess-beta; hatch_gw=gw-2" },
    } as const;
    const beforeRelogin = await adapter.auth.getActiveCredential();
    await expect(adapter.auth.handle(betaLogin)).rejects.toThrow(/saved account/iu);
    expect(await adapter.auth.getActiveCredential()).toEqual(beforeRelogin);
    const betaStatus = await adapter.auth.handle({ ...betaLogin, addAsNewSlot: true });
    expect(betaStatus.accounts).toHaveLength(2);
    const betaNodeId = (await adapter.auth.getActiveCredential())?.nodeId;
    expect(betaNodeId).toBeTruthy();
    expect(betaNodeId).not.toBe(alphaNodeId);

    // Switch back to Alpha.
    const switched = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "switchAccount",
      accountId: alphaStatus.activeAccountId!,
    });
    expect(switched.activeAccountId).toBe(alphaStatus.activeAccountId);
    expect((await adapter.auth.getActiveCredential())?.nodeId).toBe(alphaNodeId);
  });

  it("supports temporary browser login polling and cleans up the browser session", async () => {
    let pollCount = 0;
    const closeSpy = vi.fn(async () => undefined);
    const { adapter } = await setup({
      adapter: {
        browserPollIntervalMs: 15,
        launchBrowserSession: async () => ({
          cookies: async () => {
            pollCount += 1;
            return pollCount >= 2 ? { hatch_sess: "sess-alpha", hatch_gw: "gw-1" } : {};
          },
          close: closeSpy,
        }),
      },
    });

    const initial = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "status",
    });
    expect(initial.methods.map((m) => m.id)).toEqual([
      MUSE_BROWSER_METHOD_ID,
      MUSE_COOKIE_METHOD_ID,
    ]);

    const started = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_BROWSER_METHOD_ID,
    });
    expect(started.activeLogin?.state).toBe("waiting");
    expect(started.activeLogin?.verificationUri).toBeUndefined();
    expect(started.activeLogin?.instructionsLocalizations?.["zh-CN"]).toBeTruthy();
    const loginId = started.activeLogin!.loginId;

    await vi.waitFor(async () => {
      const polled = await adapter.auth.handle({
        harnessId: MUSE_APP_HARNESS_ID,
        action: "loginStatus",
        loginId,
      });
      expect(polled.authenticated).toBe(true);
      expect(polled.activeLogin?.state).toBe("succeeded");
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps browser login pending through 401/403 and transient network errors during 2FA", async () => {
    const responses = [401, 403, 401, 403, 0, 200];
    const { adapter } = await setup({
      adapter: {
        browserPollIntervalMs: 10,
        launchBrowserSession: async () => ({
          cookies: async () => ({ hatch_sess: "fixture" }),
          close: async () => undefined,
        }),
        fetch: async () => {
          const status = responses.shift() ?? 200;
          if (!status) throw new TypeError("fetch failed");
          return Response.json(
            status === 200 ? { ok: true, viewerId: "viewer" } : { message: "pending" },
            { status },
          );
        },
      },
    });
    const started = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_BROWSER_METHOD_ID,
    });
    await vi.waitFor(async () => {
      const status = await adapter.auth.handle({
        harnessId: MUSE_APP_HARNESS_ID,
        action: "loginStatus",
        loginId: started.activeLogin!.loginId,
      });
      expect(status.activeLogin?.state).toBe("succeeded");
    });
  });

  it("enforces 4-tier risk circuit breakers including 2-strike needs_login threshold", async () => {
    const { server, adapter } = await setup();
    await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_COOKIE_METHOD_ID,
      secrets: { cookies: "hatch_sess=sess-alpha" },
    });

    // 1st 401 does not permanently trip needs_login; a following 200 resets the counter.
    server.nextAuthCheckResponses.push(
      { status: 401, body: { error: "transient_auth" } },
      { status: 200, body: { ok: true, viewer_id: "viewer-alpha" } },
    );
    const first = await adapter.inspect({ refresh: true });
    expect(first.status).toBe("unavailable");
    expect(adapter.controlPlane.riskGuard.riskState).toBeNull();
    expect(await adapter.inspect({ refresh: true })).toMatchObject({ status: "ready" });
    expect(adapter.controlPlane.riskGuard.consecutiveAuthFailures).toBe(0);

    // 2 consecutive 401s trip needs_login.
    server.nextAuthCheckResponses.push(
      { status: 401, body: { error: "expired" } },
      { status: 403, body: { error: "expired" } },
    );
    await adapter.inspect({ refresh: true });
    await adapter.inspect({ refresh: true });
    expect(adapter.controlPlane.riskGuard.riskState?.level).toBe("needs_login");

    // Reset and verify immediate trip on checkpoint & anomaly.
    adapter.controlPlane.riskGuard.reset();
    server.nextAuthCheckResponses.push({
      status: 403,
      body: { error: "checkpoint_captcha_required" },
    });
    const checkpointed = await adapter.inspect({ refresh: true });
    expect(checkpointed.status).toBe("unavailable");
    expect(adapter.controlPlane.riskGuard.riskState?.level).toBe("checkpoint");

    adapter.controlPlane.riskGuard.reset();
    server.nextAuthCheckResponses.push({
      status: 403,
      body: { error: "unusual_activity" },
    });
    await adapter.inspect({ refresh: true });
    expect(adapter.controlPlane.riskGuard.riskState?.level).toBe("anomaly");

    adapter.controlPlane.riskGuard.reset();
    server.nextAuthCheckResponses.push(
      { status: 429, body: { error: "rate_limit" } },
      { status: 429, body: { error: "rate_limit" } },
      { status: 429, body: { error: "rate_limit" } },
    );
    const rateLimited = await adapter.inspect({ refresh: true });
    expect(rateLimited).toMatchObject({
      status: "unavailable",
      error: { code: "rateLimited" },
    });
  });

  it("streams chat, handles delayed media, autonomous push, Sentinel approvals, cancel, disconnect backfill, import & group compatibility", async () => {
    let streamSubmitCount = 0;
    let decidedPayload: unknown = null;
    let cancelCount = 0;
    let activeSub: ReturnType<typeof Object> | null = null;
    let releaseHelloCloud: (() => void) | null = null;
    const historyEvents: Array<Record<string, unknown>> = [
      {
        seq: 1,
        event: "message.user",
        payload: { message_id: "u-1", text: "hello cloud", session_id: "sess-cloud-1" },
      },
    ];

    const { dir, server, adapter } = await setup({
      server: {
        onGatewayRequest: (ctx) => {
          if (ctx.pathname === "/chat/subscribe") {
            activeSub = ctx.startNdjson({ ok: true, subscribed: true });
            return;
          }
          if (ctx.pathname === "/chat/stream") {
            streamSubmitCount += 1;
            const body = JSON.parse(new TextDecoder().decode(ctx.body)) as {
              items: Array<{ text: string }>;
            };
            const prompt = body.items[0]?.text ?? "";
            const stream = ctx.startNdjson(
              { ok: true, session_id: "sess-cloud-1", message_id: `u-${streamSubmitCount}` },
              true,
            );
            void stream;

            const push = (obj: Record<string, unknown>) => {
              for (const sub of server.activeSubscriptions) sub.sendNdjson(obj);
            };

            if (prompt === "hello cloud") {
              releaseHelloCloud = () => {
                historyEvents.push({
                  seq: 4,
                  event: "delta.message_done",
                  payload: {
                    message_id: "a-1",
                    session_id: "sess-cloud-1",
                    status: "completed",
                    text: "Hello world!",
                  },
                });
                push({
                  type: "event",
                  event: "delta.message_start",
                  seq: 2,
                  payload: { session_id: "sess-cloud-1", message_id: "a-1" },
                });
                push({
                  type: "event",
                  event: "delta.text_append",
                  seq: 3,
                  payload: { session_id: "sess-cloud-1", message_id: "a-1", text: "Hello " },
                });
                push({
                  type: "event",
                  event: "delta.text_replace",
                  seq: 4,
                  payload: {
                    session_id: "sess-cloud-1",
                    message_id: "a-1",
                    text: "Hello world!",
                  },
                });
                push({
                  type: "event",
                  event: "delta.message_done",
                  seq: 5,
                  payload: {
                    session_id: "sess-cloud-1",
                    message_id: "a-1",
                    status: "completed",
                    text: "Hello world!",
                  },
                });
              };
              return;
            }

            if (prompt === "needs approval") {
              setTimeout(() => {
                push({
                  type: "event",
                  event: "agent.status",
                  seq: 10,
                  payload: { session_id: "sess-cloud-1", activity_code: "needs_approval" },
                });
              }, 10);
              return;
            }

            if (prompt === "drop mid turn") {
              setTimeout(() => {
                push({
                  type: "event",
                  event: "delta.message_start",
                  seq: 20,
                  payload: { session_id: "sess-cloud-1", message_id: "a-drop" },
                });
                push({
                  type: "event",
                  event: "delta.text_append",
                  seq: 21,
                  payload: { session_id: "sess-cloud-1", message_id: "a-drop", text: "Partial " },
                });
                historyEvents.push({
                  seq: 25,
                  event: "delta.message_done",
                  payload: {
                    session_id: "sess-cloud-1",
                    message_id: "a-drop",
                    status: "completed",
                    text: "Partial recovered via history!",
                  },
                });
                server.dropAllSockets();
              }, 15);
              return;
            }

            if (prompt === "cancel me") {
              setTimeout(() => {
                push({
                  type: "event",
                  event: "delta.message_start",
                  seq: 30,
                  payload: { session_id: "sess-cloud-1", message_id: "a-cancel" },
                });
              }, 5);
              return;
            }
          }
          if (ctx.pathname === "/approvals") {
            ctx.sendJson(200, {
              pending: [
                {
                  approval_id: "appr-1",
                  status: "pending",
                  display: { title: "Allow outbound request to api.github.com" },
                  host: "api.github.com",
                  decision_options: ["allow_once", "allow_always", "deny"],
                },
              ],
            });
            return;
          }
          if (ctx.pathname === "/approvals/appr-1/decide") {
            decidedPayload = JSON.parse(new TextDecoder().decode(ctx.body));
            ctx.sendJson(200, { ok: true });
            setTimeout(() => {
              for (const sub of server.activeSubscriptions) {
                sub.sendNdjson({
                  type: "event",
                  event: "delta.message_done",
                  seq: 12,
                  payload: {
                    session_id: "sess-cloud-1",
                    message_id: "a-appr",
                    status: "completed",
                    text: "Approved and fetched!",
                  },
                });
              }
            }, 10);
            return;
          }
          if (ctx.pathname === "/chat/cancel") {
            cancelCount += 1;
            ctx.sendJson(200, { ok: true });
            return;
          }
          if (ctx.pathname === "/chat/history") {
            ctx.sendJson(200, { events: historyEvents });
            return;
          }
          if (ctx.pathname === "/api/session/list") {
            ctx.sendJson(200, {
              sessions: [
                {
                  id: "sess-cloud-1",
                  title: "Pricing Research",
                  is_primary: false,
                  is_thread: true,
                  updated_at_ms: 1735550000000,
                },
                {
                  id: "sess-primary",
                  title: "Main Assistant",
                  is_primary: true,
                  is_thread: false,
                  updated_at_ms: 1735540000000,
                },
              ],
            });
            return;
          }
          ctx.sendJson(200, { ok: true });
        },
      },
    });

    await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_COOKIE_METHOD_ID,
      secrets: { cookies: "hatch_sess=sess-alpha" },
    });

    // Unsupported open policies & history derivations are honestly rejected.
    expect(
      await adapter.open({
        kind: "create",
        cwd: dir,
        executionPolicy: "unattended-full-access",
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(
      await adapter.open({
        kind: "fork",
        cwd: dir,
        sourceRef: nativeSessionRefSchema.parse({
          harnessId: MUSE_APP_HARNESS_ID,
          nativeSessionId: "sess-cloud-1",
          formatVersion: 1,
        }),
        checkpoint: {
          harnessId: MUSE_APP_HARNESS_ID,
          nativeSessionId: "sess-cloud-1",
          checkpointId: "cp-1",
          formatVersion: 1,
        },
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });
    expect(
      await adapter.open({
        kind: "rollbackLastTurn",
        cwd: dir,
        sourceRef: nativeSessionRefSchema.parse({
          harnessId: MUSE_APP_HARNESS_ID,
          nativeSessionId: "sess-cloud-1",
          formatVersion: 1,
        }),
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    // Group chat compatibility: non-existent local cwd is metadata-only and never created on disk.
    const virtualCwd = path.join(dir, "nonexistent-group-workspace");
    const opened = await adapter.open({ kind: "create", cwd: virtualCwd });
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    expect(existsSync(virtualCwd)).toBe(false);
    const out = collectOutputs(session);

    // Unsupported session commands.
    expect(
      await session.execute({
        type: "turn.steer",
        turnId: hostTurnIdSchema.parse("turn-1"),
        input: [{ type: "text", text: "steer" }],
      }),
    ).toMatchObject({ ok: false, error: { code: "unsupported" } });

    // 1. Streaming Turn + busy rejection.
    const turn1 = hostTurnIdSchema.parse("turn-1");
    expect(
      await session.execute({
        type: "turn.start",
        turnId: turn1,
        input: [{ type: "text", text: "hello cloud" }],
      }),
    ).toEqual({ ok: true, value: { turnId: turn1 } });
    expect(
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("turn-busy"),
        input: [{ type: "text", text: "busy" }],
      }),
    ).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(releaseHelloCloud).not.toBeNull();
    releaseHelloCloud!();

    const done1 = await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turn1,
    );
    expect(done1).toMatchObject({
      kind: "event",
      event: {
        type: "turn.completed",
        outcome: { status: "succeeded" },
        nativeTurnRef: { nativeSessionId: "sess-cloud-1", nativeTurnKey: "msg:a-1" },
      },
    });
    expect(existsSync(virtualCwd)).toBe(false);

    // 2. Delayed delta.presentation media arrives after Turn 1 completes -> item.background.started.
    for (const sub of server.activeSubscriptions) {
      sub.sendNdjson({
        type: "event",
        event: "delta.presentation",
        seq: 6,
        payload: {
          session_id: "sess-cloud-1",
          media: [{ path: "/media/raw/workspace/chart.png", name: "chart.png" }],
        },
      });
    }
    const bgEvent = await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "item.background.started",
    );
    expect(bgEvent).toMatchObject({
      kind: "event",
      event: { type: "item.background.started", turnId: turn1 },
    });

    // 3. Autonomous cloud push (self-referencing reply_to_message_id) -> turn.autonomous.completed.
    for (const sub of server.activeSubscriptions) {
      sub.sendNdjson({
        type: "event",
        event: "message.assistant",
        seq: 7,
        payload: {
          session_id: "sess-cloud-1",
          message_id: "auto-1",
          reply_to_message_id: "auto-1",
          text: "Scheduled digest ready",
        },
      });
    }
    const autoEvent = await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.autonomous.completed",
    );
    expect(autoEvent).toMatchObject({
      kind: "event",
      event: {
        type: "turn.autonomous.completed",
        snapshot: { items: [{ item: { text: "Scheduled digest ready" } }] },
      },
    });

    // 4. Sentinel egress approval roundtrip (invalid action rejected, allow_always accepted).
    const turn2 = hostTurnIdSchema.parse("turn-2");
    await session.execute({
      type: "turn.start",
      turnId: turn2,
      input: [{ type: "text", text: "needs approval" }],
    });
    const approvalOut = await out.waitFor((o) => o.kind === "interaction");
    expect(approvalOut.kind).toBe("interaction");
    if (approvalOut.kind !== "interaction" || approvalOut.interaction.type !== "approval") {
      throw new Error("Expected approval interaction");
    }
    const badRespond = await session.execute({
      type: "interaction.respond",
      interactionId: approvalOut.interaction.interactionId,
      response: { type: "approval", actionId: "nonexistent" },
    });
    expect(badRespond).toMatchObject({ ok: false, error: { code: "invalidRequest" } });

    const goodRespond = await session.execute({
      type: "interaction.respond",
      interactionId: approvalOut.interaction.interactionId,
      response: { type: "approval", actionId: "allow_always" },
    });
    expect(goodRespond).toEqual({ ok: true, value: { accepted: true } });
    expect(decidedPayload).toMatchObject({
      decision: "allow_always",
      always_scope: "destination_domain",
      allow_always_scope: "destination_domain",
    });
    await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turn2,
    );

    // 5. Disconnect mid-turn after ack: must NOT resend chat.stream; reconnect backfills via chat.history.
    const submitsBeforeDrop = streamSubmitCount;
    const turn3 = hostTurnIdSchema.parse("turn-3");
    await session.execute({
      type: "turn.start",
      turnId: turn3,
      input: [{ type: "text", text: "drop mid turn" }],
    });
    await vi.waitFor(() => expect(server.openSocketCount).toBe(0));
    // Reconnect gateway and verify history backfill settles turn3 without re-sending chat.stream.
    await adapter.gateway.connect();
    const done3 = await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turn3,
    );
    expect(done3).toMatchObject({
      kind: "event",
      event: { type: "turn.completed", outcome: { status: "succeeded" } },
    });
    expect(streamSubmitCount).toBe(submitsBeforeDrop + 1);

    // 6. Cancel releases turn and ignores late events.
    const turn4 = hostTurnIdSchema.parse("turn-4");
    await session.execute({
      type: "turn.start",
      turnId: turn4,
      input: [{ type: "text", text: "cancel me" }],
    });
    await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "item.started" && o.event.turnId === turn4,
    );
    expect(await session.execute({ type: "turn.cancel", turnId: turn4 })).toEqual({
      ok: true,
      value: { cancellationRequested: true },
    });
    const done4 = await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turn4,
    );
    expect(done4).toMatchObject({
      kind: "event",
      event: { type: "turn.completed", outcome: { status: "cancelled" } },
    });
    expect(cancelCount).toBeGreaterThanOrEqual(1);

    // 7. sessionImport (pins primary session first with [Primary] label) + readSnapshot + idempotent close.
    const candidates = await adapter.sessionImport.listCandidates();
    expect(candidates).toMatchObject({
      ok: true,
      value: [
        { nativeSessionId: "sess-primary", title: "[Primary] Main Assistant" },
        { nativeSessionId: "sess-cloud-1", title: "Pricing Research" },
      ],
    });
    const resolved = await adapter.sessionImport.resolveCandidate!("sess-cloud-1");
    expect(resolved).toMatchObject({
      ok: true,
      value: { nativeRef: { harnessId: MUSE_APP_HARNESS_ID, nativeSessionId: "sess-cloud-1" } },
    });

    const snap1 = await session.readSnapshot();
    const snap2 = await session.readSnapshot();
    expect(snap1.ok).toBe(true);
    expect(snap2).toEqual(snap1);

    await session.close();
    await session.close();
    await out.done;
    expect(
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("after-close"),
        input: [{ type: "text", text: "hi" }],
      }),
    ).toMatchObject({ ok: false, error: { code: "invalidState" } });
    await adapter.close();
    await vi.waitFor(() => expect(server.openSocketCount).toBe(0));
    void activeSub;
  });

  it("allocates isolated side-chat UUIDs for new threads and subscribes scoped after chat.stream ack", async () => {
    const callLog: Array<{ pathname: string; body: Record<string, unknown> }> = [];
    const createdSessions = new Set<string>();

    const { dir, server, adapter } = await setup({
      server: {
        onGatewayRequest: (ctx) => {
          const body =
            ctx.body.byteLength > 0
              ? (JSON.parse(new TextDecoder().decode(ctx.body)) as Record<string, unknown>)
              : {};
          callLog.push({ pathname: ctx.pathname, body });

          if (ctx.pathname === "/chat/subscribe") {
            const sessionId = typeof body["session_id"] === "string" ? body["session_id"] : "";
            if (!sessionId || !createdSessions.has(sessionId)) {
              ctx.sendJson(404, { ok: false, error: "session not found" });
              return;
            }
            const sub = ctx.startNdjson({ ok: true, subscribed: true, session_id: sessionId });
            setTimeout(() => {
              sub.sendNdjson({
                type: "event",
                event: "delta.message_start",
                seq: 1,
                payload: { session_id: sessionId, message_id: `msg-${sessionId}` },
              });
              sub.sendNdjson({
                type: "event",
                event: "delta.text_append",
                seq: 2,
                payload: {
                  session_id: sessionId,
                  message_id: `msg-${sessionId}`,
                  text: `reply:${sessionId}\n\n[[hatch_`,
                },
              });
              sub.sendNdjson({
                type: "event",
                event: "delta.text_append",
                seq: 3,
                payload: {
                  session_id: sessionId,
                  message_id: `msg-${sessionId}`,
                  text: "widget:widget-pending]]",
                },
              });
              sub.sendNdjson({
                type: "event",
                event: "delta.message_done",
                seq: 4,
                payload: {
                  session_id: sessionId,
                  message_id: `msg-${sessionId}`,
                  status: "completed",
                  text: `reply:${sessionId}\n\n[[hatch_widget:widget-pending]]`,
                },
              });
            }, 10);
            return;
          }

          if (ctx.pathname === "/chat/stream") {
            const sessionId = typeof body["session_id"] === "string" ? body["session_id"] : "";
            createdSessions.add(sessionId);
            ctx.startNdjson(
              { ok: true, session_id: sessionId, message_id: `u-${sessionId}` },
              true,
            );
            return;
          }

          if (ctx.pathname === "/chat/history") {
            ctx.sendJson(200, { ok: true, result: { chat_events: [] } });
            return;
          }

          ctx.sendJson(200, { ok: true });
        },
      },
    });

    await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_COOKIE_METHOD_ID,
      secrets: { cookies: "hatch_sess=sess-alpha" },
    });

    const opened1 = await adapter.open({ kind: "create", cwd: dir });
    const opened2 = await adapter.open({ kind: "create", cwd: dir });
    expect(opened1.ok).toBe(true);
    expect(opened2.ok).toBe(true);
    if (!opened1.ok || !opened2.ok) throw new Error("Failed to open sessions");

    const out1 = collectOutputs(opened1.value);
    const out2 = collectOutputs(opened2.value);

    const turn1 = hostTurnIdSchema.parse("side-1");
    await opened1.value.execute({
      type: "turn.start",
      turnId: turn1,
      input: [{ type: "text", text: "first isolated chat" }],
    });
    const done1 = await out1.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turn1,
    );

    const turn2 = hostTurnIdSchema.parse("side-2");
    await opened2.value.execute({
      type: "turn.start",
      turnId: turn2,
      input: [{ type: "text", text: "second isolated chat" }],
    });
    const done2 = await out2.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turn2,
    );

    const streamCalls = callLog.filter((c) => c.pathname === "/chat/stream");
    const subCalls = callLog.filter((c) => c.pathname === "/chat/subscribe");
    expect(streamCalls).toHaveLength(2);
    const sid1 = String(streamCalls[0]?.body["session_id"] ?? "");
    const sid2 = String(streamCalls[1]?.body["session_id"] ?? "");
    expect(sid1).toMatch(/^[0-9a-f-]{36}$/iu);
    expect(sid2).toMatch(/^[0-9a-f-]{36}$/iu);
    expect(sid1).not.toBe(sid2);

    // Scoped subscribe must happen AFTER chat.stream for each new side-chat.
    const scopedSubCalls = subCalls.filter((c) => typeof c.body["session_id"] === "string");
    expect(scopedSubCalls.map((c) => c.body["session_id"])).toEqual([sid1, sid2]);
    const stream1Idx = callLog.findIndex(
      (c) => c.pathname === "/chat/stream" && c.body["session_id"] === sid1,
    );
    const sub1Idx = callLog.findIndex(
      (c) => c.pathname === "/chat/subscribe" && c.body["session_id"] === sid1,
    );
    const stream2Idx = callLog.findIndex(
      (c) => c.pathname === "/chat/stream" && c.body["session_id"] === sid2,
    );
    const sub2Idx = callLog.findIndex(
      (c) => c.pathname === "/chat/subscribe" && c.body["session_id"] === sid2,
    );
    expect(stream1Idx).toBeGreaterThanOrEqual(0);
    expect(sub1Idx).toBeGreaterThan(stream1Idx);
    expect(stream2Idx).toBeGreaterThanOrEqual(0);
    expect(sub2Idx).toBeGreaterThan(stream2Idx);

    expect(done1).toMatchObject({
      kind: "event",
      event: {
        outcome: { status: "succeeded" },
        nativeTurnRef: { nativeSessionId: sid1 },
      },
    });
    expect(done2).toMatchObject({
      kind: "event",
      event: {
        outcome: { status: "succeeded" },
        nativeTurnRef: { nativeSessionId: sid2 },
      },
    });

    const completedMsg1 = out1.items.find(
      (o) =>
        o.kind === "event" &&
        o.event.type === "item.completed" &&
        o.event.snapshot.item.type === "agentMessage",
    );
    expect(completedMsg1).toMatchObject({
      kind: "event",
      event: {
        snapshot: { item: { type: "agentMessage", text: `reply:${sid1}` } },
      },
    });
    const streamedTexts1 = out1.items
      .filter((o) => o.kind === "event" && o.event.type === "item.updated")
      .map((o) =>
        o.kind === "event" && o.event.type === "item.updated" ? o.event.update.text : "",
      )
      .join("");
    expect(streamedTexts1).not.toContain("hatch_widget");
    expect(streamedTexts1).not.toContain("[[");

    await opened1.value.close();
    await opened2.value.close();
    await out1.done;
    await out2.done;
    void server;
  });

  it("preserves an accepted new-thread turn when follow-up chat.subscribe fails", async () => {
    let streamCount = 0;
    let subscribeAttempts = 0;
    const { dir, server, adapter } = await setup({
      server: {
        onGatewayRequest: (ctx) => {
          const body =
            ctx.body.byteLength > 0
              ? (JSON.parse(new TextDecoder().decode(ctx.body)) as Record<string, unknown>)
              : {};
          if (ctx.pathname === "/chat/stream") {
            streamCount += 1;
            const sid = String(body["session_id"] ?? "sess-sub-fail");
            ctx.startNdjson({ ok: true, session_id: sid, message_id: `u-${streamCount}` }, true);
            return;
          }
          if (ctx.pathname === "/chat/subscribe") {
            subscribeAttempts += 1;
            if (subscribeAttempts === 1) {
              ctx.sendJson(503, { ok: false, error: "temporarily unavailable" });
              return;
            }
            const sid = String(body["session_id"] ?? "");
            const sub = ctx.startNdjson({ ok: true, subscribed: true, session_id: sid });
            const timer = setTimeout(() => {
              if (sub.ws.readyState !== sub.ws.OPEN) return;
              sub.sendNdjson({
                type: "event",
                event: "delta.message_done",
                seq: 2,
                payload: {
                  session_id: sid,
                  message_id: "a-recovered",
                  status: "completed",
                  text: "Recovered after subscribe failure",
                },
              });
            }, 10);
            timer.unref();
            return;
          }
          if (ctx.pathname === "/chat/history") {
            ctx.sendJson(200, { ok: true, result: { chat_events: [] } });
            return;
          }
          ctx.sendJson(200, { ok: true });
        },
      },
    });

    await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_COOKIE_METHOD_ID,
      secrets: { cookies: "hatch_sess=sess-alpha" },
    });

    const opened = await adapter.open({ kind: "create", cwd: dir });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const out = collectOutputs(session);

    const turn1 = hostTurnIdSchema.parse("turn-sub-fail");
    const started = await session.execute({
      type: "turn.start",
      turnId: turn1,
      input: [{ type: "text", text: "once only" }],
    });
    expect(started).toEqual({ ok: true, value: { turnId: turn1 } });
    expect(subscribeAttempts).toBe(1);

    // Retrying must see sessionBusy and must NOT submit chat.stream a second time.
    const retried = await session.execute({
      type: "turn.start",
      turnId: hostTurnIdSchema.parse("turn-retry"),
      input: [{ type: "text", text: "once only" }],
    });
    expect(retried).toMatchObject({ ok: false, error: { code: "sessionBusy" } });
    expect(streamCount).toBe(1);

    // Subsequent reconnect recovers subscription and settles the accepted turn.
    server.dropAllSockets();
    await vi.waitFor(() => expect(server.openSocketCount).toBe(0));
    await adapter.gateway.connect();

    const done = await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turn1,
    );
    expect(done).toMatchObject({
      kind: "event",
      event: { outcome: { status: "succeeded" } },
    });

    await session.close();
    await out.done;
  });

  it("ignores delayed completion events from a cancelled turn after a new turn starts", async () => {
    let streamCount = 0;
    const { dir, server, adapter } = await setup({
      adapter: { cancelGraceMs: 40, settleDelayMs: 20 },
      server: {
        onGatewayRequest: (ctx) => {
          const body =
            ctx.body.byteLength > 0
              ? (JSON.parse(new TextDecoder().decode(ctx.body)) as Record<string, unknown>)
              : {};
          if (ctx.pathname === "/chat/subscribe") {
            ctx.startNdjson({ ok: true, subscribed: true });
            return;
          }
          if (ctx.pathname === "/chat/stream") {
            streamCount += 1;
            const sid = String(body["session_id"] ?? "sess-corr");
            const userMsgId = `u-${streamCount}`;
            ctx.startNdjson({ ok: true, session_id: sid, message_id: userMsgId }, true);
            if (streamCount === 1) {
              setTimeout(() => {
                for (const sub of server.activeSubscriptions) {
                  sub.sendNdjson({
                    type: "event",
                    event: "delta.message_start",
                    seq: 1,
                    payload: { session_id: sid, message_id: "a-old", reply_to_message_id: "u-1" },
                  });
                }
              }, 5);
            }
            return;
          }
          if (ctx.pathname === "/chat/cancel") {
            ctx.sendJson(200, { ok: true });
            return;
          }
          if (ctx.pathname === "/chat/history") {
            ctx.sendJson(200, { ok: true, result: { chat_events: [] } });
            return;
          }
          ctx.sendJson(200, { ok: true });
        },
      },
    });

    await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_COOKIE_METHOD_ID,
      secrets: { cookies: "hatch_sess=sess-alpha" },
    });

    const opened = await adapter.open({ kind: "create", cwd: dir });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const out = collectOutputs(session);

    const turn1 = hostTurnIdSchema.parse("turn-cancel-1");
    await session.execute({
      type: "turn.start",
      turnId: turn1,
      input: [{ type: "text", text: "first" }],
    });
    await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "item.started" && o.event.turnId === turn1,
    );
    await session.execute({ type: "turn.cancel", turnId: turn1 });
    await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turn1,
    );

    const sid = (session as { nativeSessionId?: string }).nativeSessionId!;
    const turn2 = hostTurnIdSchema.parse("turn-new-2");
    await session.execute({
      type: "turn.start",
      turnId: turn2,
      input: [{ type: "text", text: "second" }],
    });

    // Inject delayed events from the cancelled turn (same session, higher seq).
    for (const sub of server.activeSubscriptions) {
      sub.sendNdjson({
        type: "event",
        event: "delta.message_done",
        seq: 10,
        payload: { session_id: sid, message_id: "a-old", status: "cancelled" },
      });
      sub.sendNdjson({
        type: "event",
        event: "delta.message_done",
        seq: 11,
        payload: {
          session_id: sid,
          message_id: "a-old-late",
          reply_to_message_id: "u-1",
          status: "completed",
          text: "stale reply",
        },
      });
      sub.sendNdjson({
        type: "event",
        event: "delta.message_done",
        seq: 12,
        payload: {
          session_id: sid,
          message_id: "a-unrelated",
          reply_to_message_id: "u-other",
          status: "cancelled",
        },
      });
    }

    // Turn 2 must remain active; starting a third turn must reject with sessionBusy.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(
      await session.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("turn-check-busy"),
        input: [{ type: "text", text: "should be busy" }],
      }),
    ).toMatchObject({ ok: false, error: { code: "sessionBusy" } });

    // Deliver Turn 2's own reply and verify clean completion.
    for (const sub of server.activeSubscriptions) {
      sub.sendNdjson({
        type: "event",
        event: "delta.message_done",
        seq: 13,
        payload: {
          session_id: sid,
          message_id: "a-new",
          reply_to_message_id: "u-2",
          status: "completed",
          text: "Turn 2 reply",
        },
      });
    }
    const done2 = await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turn2,
    );
    expect(done2).toMatchObject({
      kind: "event",
      event: { outcome: { status: "succeeded" }, nativeTurnRef: { nativeTurnKey: "msg:a-new" } },
    });
    const staleItems = out.items.filter(
      (o) =>
        o.kind === "event" &&
        o.event.type === "item.completed" &&
        o.event.turnId === turn2 &&
        o.event.snapshot.item.type === "agentMessage" &&
        o.event.snapshot.item.text === "stale reply",
    );
    expect(staleItems).toHaveLength(0);

    await session.close();
    await out.done;
  });

  it("keeps the gateway connected while a turn is active past idleTimeoutMs", async () => {
    const { dir, server, adapter } = await setup({
      adapter: {
        settleDelayMs: 20,
        gatewayOptions: {
          heartbeatIntervalMs: 0,
          idleTimeoutMs: 80,
          autoReconnect: false,
        },
      },
      server: {
        onGatewayRequest: (ctx) => {
          if (ctx.pathname === "/chat/subscribe") {
            ctx.startNdjson({ ok: true, subscribed: true });
            return;
          }
          if (ctx.pathname === "/chat/stream") {
            const body = JSON.parse(new TextDecoder().decode(ctx.body)) as Record<string, unknown>;
            const sid = String(body["session_id"] ?? "sess-long");
            ctx.startNdjson({ ok: true, session_id: sid, message_id: "u-long" }, true);
            return;
          }
          if (ctx.pathname === "/chat/history") {
            ctx.sendJson(200, { ok: true, result: { chat_events: [] } });
            return;
          }
          ctx.sendJson(200, { ok: true });
        },
      },
    });

    await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_COOKIE_METHOD_ID,
      secrets: { cookies: "hatch_sess=sess-alpha" },
    });

    const opened = await adapter.open({ kind: "create", cwd: dir });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const out = collectOutputs(session);

    const turnId = hostTurnIdSchema.parse("turn-long-silent");
    await session.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "think long" }],
    });
    const sid = (session as { nativeSessionId?: string }).nativeSessionId!;

    // Wait longer than 2x idleTimeoutMs with zero outgoing or inbound traffic.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(adapter.gateway.isReady()).toBe(true);
    expect(server.openSocketCount).toBe(1);

    // Finish the long turn and verify delivery still works.
    for (const sub of server.activeSubscriptions) {
      sub.sendNdjson({
        type: "event",
        event: "delta.message_done",
        seq: 5,
        payload: {
          session_id: sid,
          message_id: "a-long",
          reply_to_message_id: "u-long",
          status: "completed",
          text: "Finished long turn",
        },
      });
    }
    const done = await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId,
    );
    expect(done).toMatchObject({ kind: "event", event: { outcome: { status: "succeeded" } } });

    // Once the turn finishes, idle disconnect resumes normally.
    const wentIdle = new Promise<void>((resolve) => {
      if (adapter.gateway.phase === "idle") resolve();
      else adapter.gateway.once("idle", () => resolve());
    });
    await wentIdle;
    expect(adapter.gateway.isReady()).toBe(false);

    await session.close();
    await out.done;
  });

  it("handles split single-'[' widget prefixes, empty-after-strip final text, and trailing '[' flush", async () => {
    let streamCount = 0;
    const { dir, server, adapter } = await setup({
      adapter: { settleDelayMs: 10 },
      server: {
        onGatewayRequest: (ctx) => {
          const body =
            ctx.body.byteLength > 0
              ? (JSON.parse(new TextDecoder().decode(ctx.body)) as Record<string, unknown>)
              : {};
          if (ctx.pathname === "/chat/subscribe") {
            ctx.startNdjson({ ok: true, subscribed: true });
            return;
          }
          if (ctx.pathname === "/chat/stream") {
            streamCount += 1;
            const sid = String(body["session_id"] ?? "sess-widget");
            ctx.startNdjson({ ok: true, session_id: sid, message_id: `u-${streamCount}` }, true);
            const caseNo = streamCount;
            setTimeout(() => {
              for (const sub of server.activeSubscriptions) {
                if (caseNo === 1) {
                  // Single trailing "[" split across chunks must not flicker before widget marker.
                  sub.sendNdjson({
                    type: "event",
                    event: "delta.text_append",
                    seq: 1,
                    payload: {
                      session_id: sid,
                      message_id: "a-1",
                      reply_to_message_id: "u-1",
                      text: "Keep me\n\n[",
                    },
                  });
                  sub.sendNdjson({
                    type: "event",
                    event: "delta.text_append",
                    seq: 2,
                    payload: {
                      session_id: sid,
                      message_id: "a-1",
                      reply_to_message_id: "u-1",
                      text: "[hatch_widget:widget-pending]]",
                    },
                  });
                  sub.sendNdjson({
                    type: "event",
                    event: "delta.message_done",
                    seq: 3,
                    payload: {
                      session_id: sid,
                      message_id: "a-1",
                      reply_to_message_id: "u-1",
                      status: "completed",
                      text: "Keep me\n\n[[hatch_widget:widget-pending]]",
                    },
                  });
                } else if (caseNo === 2) {
                  // Widget-only final text must not wipe already-streamed assistant text.
                  sub.sendNdjson({
                    type: "event",
                    event: "delta.text_append",
                    seq: 11,
                    payload: {
                      session_id: sid,
                      message_id: "a-2",
                      reply_to_message_id: "u-2",
                      text: "Draft",
                    },
                  });
                  sub.sendNdjson({
                    type: "event",
                    event: "delta.message_done",
                    seq: 12,
                    payload: {
                      session_id: sid,
                      message_id: "a-2",
                      reply_to_message_id: "u-2",
                      status: "completed",
                      text: "[[hatch_widget:widget-pending]]",
                    },
                  });
                } else {
                  // Trailing "[" held back during streaming flushes on completion without text.
                  sub.sendNdjson({
                    type: "event",
                    event: "delta.text_append",
                    seq: 21,
                    payload: {
                      session_id: sid,
                      message_id: "a-3",
                      reply_to_message_id: "u-3",
                      text: "Hello [",
                    },
                  });
                  sub.sendNdjson({
                    type: "event",
                    event: "delta.message_done",
                    seq: 22,
                    payload: {
                      session_id: sid,
                      message_id: "a-3",
                      reply_to_message_id: "u-3",
                      status: "completed",
                    },
                  });
                }
              }
            }, 10);
            return;
          }
          if (ctx.pathname === "/chat/history") {
            ctx.sendJson(200, { ok: true, result: { chat_events: [] } });
            return;
          }
          ctx.sendJson(200, { ok: true });
        },
      },
    });

    await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_COOKIE_METHOD_ID,
      secrets: { cookies: "hatch_sess=sess-alpha" },
    });

    const opened = await adapter.open({ kind: "create", cwd: dir });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const out = collectOutputs(session);

    const t1 = hostTurnIdSchema.parse("turn-split-bracket");
    await session.execute({ type: "turn.start", turnId: t1, input: [{ type: "text", text: "1" }] });
    await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === t1,
    );
    const t1Updates = out.items
      .filter((o) => o.kind === "event" && o.event.type === "item.updated" && o.event.turnId === t1)
      .map((o) =>
        o.kind === "event" && o.event.type === "item.updated" ? o.event.update.text : "",
      )
      .join("");
    expect(t1Updates).toBe("Keep me");

    const t2 = hostTurnIdSchema.parse("turn-empty-final");
    await session.execute({ type: "turn.start", turnId: t2, input: [{ type: "text", text: "2" }] });
    await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === t2,
    );
    const t2Done = out.items.find(
      (o) =>
        o.kind === "event" &&
        o.event.type === "item.completed" &&
        o.event.turnId === t2 &&
        o.event.snapshot.item.type === "agentMessage",
    );
    expect(t2Done).toMatchObject({
      kind: "event",
      event: { snapshot: { item: { type: "agentMessage", text: "Draft" } } },
    });

    const t3 = hostTurnIdSchema.parse("turn-flush-bracket");
    await session.execute({ type: "turn.start", turnId: t3, input: [{ type: "text", text: "3" }] });
    await out.waitFor(
      (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === t3,
    );
    const t3Done = out.items.find(
      (o) =>
        o.kind === "event" &&
        o.event.type === "item.completed" &&
        o.event.turnId === t3 &&
        o.event.snapshot.item.type === "agentMessage",
    );
    expect(t3Done).toMatchObject({
      kind: "event",
      event: { snapshot: { item: { type: "agentMessage", text: "Hello [" } } },
    });

    await session.close();
    await out.done;
  });

  it("projects streaming links, split widgets, display_text fallbacks, media, duplicates, and cancelled trailing '[' cleanly through CodexTurnProjector", async () => {
    let streamCount = 0;
    const { dir, server, adapter } = await setup({
      adapter: { settleDelayMs: 25, cancelGraceMs: 40 },
      server: {
        onGatewayRequest: (ctx) => {
          const body =
            ctx.body.byteLength > 0
              ? (JSON.parse(new TextDecoder().decode(ctx.body)) as Record<string, unknown>)
              : {};
          if (ctx.pathname === "/chat/subscribe") {
            ctx.startNdjson({ ok: true, subscribed: true });
            return;
          }
          if (ctx.pathname === "/chat/stream") {
            streamCount += 1;
            const sid = String(body["session_id"] ?? "sess-projector");
            ctx.startNdjson({ ok: true, session_id: sid, message_id: `u-${streamCount}` }, true);
            const caseNo = streamCount;
            setTimeout(() => {
              const send = (seq: number, event: string, payload: Record<string, unknown>) => {
                for (const sub of server.activeSubscriptions) {
                  sub.sendNdjson({
                    type: "event",
                    event,
                    seq,
                    payload: { session_id: sid, reply_to_message_id: `u-${caseNo}`, ...payload },
                  });
                }
              };
              if (caseNo === 1) {
                // Markdown link split right after newline must never trigger text.replace / wireTextStale.
                send(1, "delta.text_append", { message_id: "p-1", text: "Intro\n" });
                send(2, "delta.text_append", { message_id: "p-1", text: "[" });
                send(3, "delta.text_append", {
                  message_id: "p-1",
                  text: "Muse](https://muse.ai)\n",
                });
                send(4, "delta.text_append", { message_id: "p-1", text: "Tail" });
                send(5, "delta.message_done", {
                  message_id: "p-1",
                  status: "completed",
                  text: "Intro\n[Muse](https://muse.ai)\nTail",
                });
              } else if (caseNo === 2) {
                // Split widget after already-emitted \n\n keeps live deltas flowing without text.replace.
                send(11, "delta.text_append", { message_id: "p-2", text: "Part 1\n\n" });
                send(12, "delta.text_append", { message_id: "p-2", text: "[" });
                send(13, "delta.text_append", {
                  message_id: "p-2",
                  text: "[hatch_widget:widget-pending]]",
                });
                send(14, "delta.text_append", { message_id: "p-2", text: "\n\nPart 2" });
                send(15, "delta.message_done", {
                  message_id: "p-2",
                  status: "completed",
                  text: "Part 1\n\n[[hatch_widget:widget-pending]]\n\nPart 2",
                });
              } else if (caseNo === 3) {
                // Inline widget before punctuation keeps live streaming alive; final reconciles spacing.
                send(21, "delta.text_append", { message_id: "p-3", text: "Before " });
                send(22, "delta.text_append", {
                  message_id: "p-3",
                  text: "[[hatch_widget:a]]",
                });
                send(23, "delta.text_append", { message_id: "p-3", text: ", after" });
                send(24, "delta.text_append", { message_id: "p-3", text: " and more" });
                send(25, "delta.message_done", {
                  message_id: "p-3",
                  status: "completed",
                  text: "Before [[hatch_widget:a]], after and more",
                });
              } else if (caseNo === 4) {
                // Widget-only payload.text falls back to display_text; truly widget-only stays empty.
                send(31, "delta.message_done", {
                  message_id: "p-4",
                  status: "completed",
                  text: "[[hatch_widget:widget-pending]]",
                  display_text: "From display_text",
                });
              } else if (caseNo === 5) {
                // Truly widget-only message with no streamed text and no display_text stays empty.
                send(41, "delta.message_done", {
                  message_id: "p-5",
                  status: "completed",
                  text: "[[hatch_widget:widget-pending]]",
                });
              } else if (caseNo === 6) {
                // In-turn delta.presentation survives message_done; late post-done media/duplicate never throw.
                send(51, "delta.text_append", { message_id: "p-6", text: "Chart attached" });
                send(52, "delta.presentation", {
                  message_id: "p-6",
                  media: [{ path: "/media/raw/chart.png", name: "chart.png" }],
                });
                send(53, "delta.message_done", {
                  message_id: "p-6",
                  status: "completed",
                  text: "Chart attached",
                });
                send(54, "delta.presentation", {
                  message_id: "p-6",
                  media: [{ path: "/media/raw/late.png", name: "late.png" }],
                });
                send(55, "message.assistant", {
                  message_id: "p-6",
                  status: "completed",
                  text: "Chart attached",
                });
              } else if (caseNo === 7) {
                // Held-back trailing "[" flushes via #finishTurn when cancelled without message_done.
                send(61, "delta.text_append", { message_id: "p-7", text: "Answer [" });
              }
            }, 10);
            return;
          }
          if (ctx.pathname === "/chat/cancel") {
            ctx.sendJson(200, { ok: true });
            return;
          }
          if (ctx.pathname === "/chat/history") {
            ctx.sendJson(200, { ok: true, result: { chat_events: [] } });
            return;
          }
          ctx.sendJson(200, { ok: true });
        },
      },
    });

    await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_COOKIE_METHOD_ID,
      secrets: { cookies: "hatch_sess=sess-alpha" },
    });

    const opened = await adapter.open({ kind: "create", cwd: dir });
    if (!opened.ok) throw new Error(opened.error.message);
    const session = opened.value;
    const out = collectOutputs(session);

    const runTurn = async (id: string, prompt: string, cancelAfterStart = false) => {
      const turnId = hostTurnIdSchema.parse(id);
      const startedCount = out.items.length;
      await session.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: prompt }],
      });
      if (cancelAfterStart) {
        await out.waitFor(
          (o) => o.kind === "event" && o.event.type === "item.updated" && o.event.turnId === turnId,
        );
        await new Promise((resolve) => setTimeout(resolve, 25));
        await session.execute({ type: "turn.cancel", turnId });
      }
      await out.waitFor(
        (o) => o.kind === "event" && o.event.type === "turn.completed" && o.event.turnId === turnId,
      );
      const turnEvents = out.items
        .slice(startedCount)
        .flatMap((o) =>
          o.kind === "event" && "turnId" in o.event && o.event.turnId === turnId ? [o.event] : [],
        );
      const projector = new CodexTurnProjector({
        threadId: "thread-muse",
        turnId,
        cwd: dir,
        startedAtMs: Date.now(),
      });
      const wireMessages = turnEvents.flatMap((event) => {
        if (
          event.type === "session.state.changed" ||
          event.type === "session.accountCredits.changed" ||
          event.type === "turn.autonomous.completed"
        ) {
          return [];
        }
        return projector.project(event).messages;
      });
      const streamedDeltas = wireMessages
        .filter((msg) => msg.method === "item/agentMessage/delta")
        .map((msg) => String((msg.params as Record<string, unknown>).delta ?? ""))
        .join("");
      const completedAgent = wireMessages.findLast(
        (msg) =>
          msg.method === "item/completed" &&
          (msg.params as { item?: { type?: string } }).item?.type === "agentMessage",
      );
      const finalText = String(
        (completedAgent?.params as { item?: { text?: string } } | undefined)?.item?.text ?? "",
      );
      const replaces = turnEvents.filter(
        (event) => event.type === "item.updated" && event.update.type === "text.replace",
      );
      return { streamedDeltas, finalText, replaces };
    };

    const r1 = await runTurn("proj-1", "1");
    expect(r1.replaces).toHaveLength(0);
    expect(r1.streamedDeltas).toBe("Intro\n[Muse](https://muse.ai)\nTail");
    expect(r1.finalText).toBe("Intro\n[Muse](https://muse.ai)\nTail");

    const r2 = await runTurn("proj-2", "2");
    expect(r2.replaces).toHaveLength(0);
    expect(r2.streamedDeltas).toBe("Part 1\n\nPart 2");
    expect(r2.finalText).toBe("Part 1\n\nPart 2");

    const r3 = await runTurn("proj-3", "3");
    expect(r3.streamedDeltas).toBe("Before , after and more");
    expect(r3.finalText).toBe("Before, after and more");
    expect(r3.replaces).toHaveLength(1);

    const r4 = await runTurn("proj-4", "4");
    expect(r4.finalText).toBe("From display_text");

    const r5 = await runTurn("proj-5", "5");
    expect(r5.finalText).toBe("");

    const r6 = await runTurn("proj-6", "6");
    expect(r6.finalText).toBe("Chart attached\n\n[Media] chart.png (/media/raw/chart.png)");

    const r7 = await runTurn("proj-7", "7", true);
    expect(r7.replaces).toHaveLength(0);
    expect(r7.streamedDeltas).toBe("Answer [");
    expect(r7.finalText).toBe("Answer [");

    await session.close();
    await out.done;
  });
});
