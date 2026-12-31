import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  GROUPS_CREATE_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUP_NO_REPLY_MARKER,
  formatGroupMemberMentionLink,
  groupsCreateResultSchema,
  groupsPostMessageResultSchema,
  groupsReadMessagesResultSchema,
  harnessIdSchema,
  hostItemIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  type JsonObject,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OwnedOfficialBackend } from "../src/codex-runtime/official-runtime-owner.js";
import { OfficialRuntimeScope } from "../src/codex-runtime/official-runtime-scope.js";
import { GroupRoomHost } from "../src/group-room-host.js";
import { groupTurnFinalItemId } from "../src/group-turn-text.js";
import { createFixture, messageParams, stopFixture, turnEvent } from "./app-server-host-fixture.js";

const fixtures: ReturnType<typeof createFixture>[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await stopFixture(fixture);
});

async function setupHostApp() {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;
  const call = async (method: string, params: JsonObject = {}) => {
    const response = await fixture.host.handleClientRequest(method, params);
    if ("error" in response) throw new Error(response.error.message);
    return response.result;
  };
  const create = async (members: JsonObject[], extra: JsonObject = {}) =>
    groupsCreateResultSchema.parse(
      await call(GROUPS_CREATE_METHOD, {
        defaultCwd: "/synthetic",
        unmentionedPolicy: "none",
        members,
        ...extra,
      }),
    ).room;
  const post = async (roomId: string, content: string, extra: JsonObject = {}) =>
    groupsPostMessageResultSchema.parse(
      await call(GROUPS_POST_MESSAGE_METHOD, { roomId, content, ...extra }),
    );
  const read = async (roomId: string) =>
    groupsReadMessagesResultSchema.parse(await call(GROUPS_READ_MESSAGES_METHOD, { roomId }))
      .messages;
  const answered = new Set<string>();
  const started = async (threadId: string, excluded?: string) => {
    const event = await fixture.collector.waitFor((message) => {
      const params = messageParams(message);
      const id = (params.turn as JsonObject | undefined)?.id;
      return (
        message.method === "turn/started" &&
        params.threadId === threadId &&
        typeof id === "string" &&
        id !== excluded &&
        !answered.has(id)
      );
    });
    const id = String((messageParams(event).turn as JsonObject).id);
    answered.add(id);
    return id;
  };
  return { fixture, call, create, post, read, started };
}

describe("group mid-turn final reply publishing", () => {
  it("publishes mid-turn final answers immediately, wakes teammates, deduplicates at turn completion, and preserves private steer isolation", async () => {
    const fixture = createFixture();
    fixtures.push(fixture);
    await fixture.ready;

    const activeTurns = new Map<string, string>();
    const knownThreads = new Map<
      string,
      {
        threadId: ReturnType<typeof hostThreadIdSchema.parse>;
        harnessId?: ReturnType<typeof harnessIdSchema.parse>;
      }
    >();
    const delivered: Array<{ threadId: string; context: string; turnId: string }> = [];
    const notifications: Array<{ threadId: string; turnId: string; silent: boolean }> = [];
    let seqTurn = 0;

    const host = new GroupRoomHost({
      store: fixture.mappingStore,
      getRole: async () => null,
      getThread: async (threadId) => knownThreads.get(threadId) ?? null,
      createThread: async ({ harnessId }) => {
        const threadId = hostThreadIdSchema.parse(`thread-mid-${++seqTurn}-${harnessId}`);
        knownThreads.set(threadId, { threadId, harnessId });
        return { threadId };
      },
      startTurn: async (threadId, context, claimWake) => {
        if (!claimWake()) return null;
        const turnId = `turn-mid-${++seqTurn}`;
        activeTurns.set(threadId, turnId);
        delivered.push({ threadId, context, turnId });
        return turnId;
      },
      activeTurn: (threadId) => activeTurns.get(threadId),
      changed: () => {},
      onTurnNotification: (event) => {
        notifications.push({
          threadId: event.threadId,
          turnId: event.turnId,
          silent: event.silent,
        });
      },
      diagnose: () => {},
    });

    try {
      const { room } = await host.create({
        defaultCwd: "/synthetic",
        members: [
          { kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" },
          { kind: "harness", harnessId: "pi", handle: "b", displayName: "Beta" },
        ],
      });
      const [a, b] = room.members;

      await host.post({
        roomId: room.roomId,
        content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} run long task`,
      });
      await vi.waitFor(() =>
        expect(delivered.filter((d) => d.threadId === a!.threadId)).toHaveLength(1),
      );
      const aTurn1 = delivered.filter((d) => d.threadId === a!.threadId)[0]!;

      // Mid-turn final #1 publishes immediately while turn is still open and wakes @Beta.
      host.publishMidTurnFinal(a!.threadId, aTurn1.turnId, "mid-1", "Block 1 done, @Beta review");
      await vi.waitFor(() =>
        expect(delivered.filter((d) => d.threadId === b!.threadId)).toHaveLength(1),
      );
      const bTurn1 = delivered.filter((d) => d.threadId === b!.threadId)[0]!;
      activeTurns.delete(b!.threadId);
      host.turnCompleted(b!.threadId, bTurn1.turnId, () => GROUP_NO_REPLY_MARKER);

      // Private 1:1 steer guard blocks publication.
      host.publishMidTurnFinal(
        a!.threadId,
        aTurn1.turnId,
        "mid-private",
        "Secret DM reply",
        () => true,
      );

      // Mid-turn final #2 also publishes without overwriting #1.
      host.publishMidTurnFinal(a!.threadId, aTurn1.turnId, "mid-2", "Block 2 done as well");
      await vi.waitFor(async () =>
        expect((await host.read({ roomId: room.roomId })).messages.at(-1)?.content).toBe(
          "Block 2 done as well",
        ),
      );

      // Turn finishes with the same finalItemId ("mid-2") -> deduplicated (no double post).
      activeTurns.delete(a!.threadId);
      host.turnCompleted(a!.threadId, aTurn1.turnId, () => "Block 2 done as well", {
        finalItemId: "mid-2",
      });
      await vi.waitFor(() =>
        expect(notifications.some((n) => n.turnId === aTurn1.turnId && !n.silent)).toBe(true),
      );
      const alphaMsgs1 = (await host.read({ roomId: room.roomId })).messages.filter(
        (m) => m.senderHandle === "a",
      );
      expect(alphaMsgs1.map((m) => m.content)).toEqual([
        `Block 1 done, ${formatGroupMemberMentionLink("Beta", b!.memberId)} review`,
        "Block 2 done as well",
      ]);

      // Turn 2: mid-turn final followed by trailing [[NO_REPLY]] keeps the mid-turn post and stays non-silent.
      await host.post({
        roomId: room.roomId,
        content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} run task 2`,
      });
      await vi.waitFor(() =>
        expect(delivered.filter((d) => d.threadId === a!.threadId)).toHaveLength(2),
      );
      const aTurn2 = delivered.filter((d) => d.threadId === a!.threadId)[1]!;
      host.publishMidTurnFinal(a!.threadId, aTurn2.turnId, "mid-3", "Interim progress complete");
      await vi.waitFor(async () =>
        expect((await host.read({ roomId: room.roomId })).messages.at(-1)?.content).toBe(
          "Interim progress complete",
        ),
      );
      activeTurns.delete(a!.threadId);
      host.turnCompleted(a!.threadId, aTurn2.turnId, () => GROUP_NO_REPLY_MARKER);
      await vi.waitFor(() =>
        expect(notifications.some((n) => n.turnId === aTurn2.turnId && !n.silent)).toBe(true),
      );
      const alphaMsgs2 = (await host.read({ roomId: room.roomId })).messages.filter(
        (m) => m.senderHandle === "a",
      );
      expect(alphaMsgs2.map((m) => m.content)).toContain("Interim progress complete");
    } finally {
      host.close();
    }
  });

  it("publishes multiple mid-turn final_answer items via ExternalTurnProjection without swallowing earlier replies or duplicating at turn end", async () => {
    const { fixture, create, post, read, started } = await setupHostApp();
    fixture.adapter.supportsSteer = true;
    const {
      roomId,
      members: [alpha, beta],
    } = await create([
      { kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" },
      { kind: "harness", harnessId: "pi", handle: "beta", displayName: "Beta" },
    ]);

    await post(roomId, `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} start wave`);
    const alphaTurnId = await started(alpha!.threadId);
    const alphaSession = fixture.adapter.sessions[0]!;

    // Mid-turn final_answer #1 arrives while the turn is still open (e.g. background task running).
    const midItem1 = hostItemIdSchema.parse("mid-final-1");
    alphaSession.emitEvent({
      type: "item.started",
      turnId: hostTurnIdSchema.parse(alphaTurnId),
      item: { type: "agentMessage", itemId: midItem1, text: "" },
    });
    alphaSession.emitEvent({
      type: "item.updated",
      turnId: hostTurnIdSchema.parse(alphaTurnId),
      itemId: midItem1,
      update: { type: "text.append", text: "Wave 1 ready, @Beta please inspect" },
    });
    alphaSession.emitEvent({
      type: "item.completed",
      turnId: hostTurnIdSchema.parse(alphaTurnId),
      snapshot: {
        item: {
          type: "agentMessage",
          itemId: midItem1,
          phase: "final_answer",
          text: "Wave 1 ready, @Beta please inspect",
        },
        outcome: { status: "succeeded" },
      },
    });

    // Beta must be woken immediately from mid-turn final #1 while Alpha's turn is still open.
    const betaTurnId = await started(beta!.threadId);
    const betaSession = fixture.adapter.sessions[1]!;
    betaSession.appendText(GROUP_NO_REPLY_MARKER);
    betaSession.succeedTurn();
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", betaTurnId));

    // Mid-turn final_answer #2 arrives later in the same turn, then the turn completes.
    const midItem2 = hostItemIdSchema.parse("mid-final-2");
    alphaSession.emitEvent({
      type: "item.started",
      turnId: hostTurnIdSchema.parse(alphaTurnId),
      item: { type: "agentMessage", itemId: midItem2, text: "" },
    });
    alphaSession.emitEvent({
      type: "item.updated",
      turnId: hostTurnIdSchema.parse(alphaTurnId),
      itemId: midItem2,
      update: { type: "text.append", text: "Wave 2 also complete" },
    });
    alphaSession.emitEvent({
      type: "item.completed",
      turnId: hostTurnIdSchema.parse(alphaTurnId),
      snapshot: {
        item: {
          type: "agentMessage",
          itemId: midItem2,
          phase: "final_answer",
          text: "Wave 2 also complete",
        },
        outcome: { status: "succeeded" },
      },
    });
    await vi.waitFor(async () => {
      const msgs = (await read(roomId)).filter((m) => m.senderHandle === "alpha");
      expect(msgs).toHaveLength(2);
    });

    alphaSession.succeedTurn();
    await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", alphaTurnId));
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Both mid-turn replies stay in the room in order, with zero duplication at turn end.
    const alphaMessages = (await read(roomId)).filter((m) => m.senderHandle === "alpha");
    expect(alphaMessages.map((m) => m.content)).toEqual([
      `Wave 1 ready, ${formatGroupMemberMentionLink("Beta", beta!.memberId)} please inspect`,
      "Wave 2 also complete",
    ]);
  });

  it("blocks official Codex mid-turn final publishing when a private 1:1 userMessage was observed on the same turn", async () => {
    const { fixture, create, post, read } = await setupHostApp();
    let officialRequestBuf = "";
    let startedOfficialThreadId: string | undefined;
    let startedOfficialTurnId: string | undefined;

    fixture.official.stdin.on("data", (chunk: Buffer | string) => {
      officialRequestBuf += String(chunk);
      while (officialRequestBuf.includes("\n")) {
        const idx = officialRequestBuf.indexOf("\n");
        const line = officialRequestBuf.slice(0, idx).trim();
        officialRequestBuf = officialRequestBuf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as {
          id?: unknown;
          method?: string;
          params?: JsonObject;
        };
        if (msg.id === undefined || !msg.method) continue;
        if (msg.method === "thread/start") {
          startedOfficialThreadId = "official-mid-thread-1";
          fixture.official.stdout.write(
            `${JSON.stringify({
              id: msg.id,
              result: {
                thread: {
                  id: startedOfficialThreadId,
                  cwd: "/synthetic",
                  createdAt: 1_700_000_000,
                  updatedAt: 1_700_000_000,
                },
              },
            })}\n`,
          );
        } else if (msg.method === "turn/start") {
          startedOfficialTurnId = "official-mid-turn-1";
          fixture.official.stdout.write(
            `${JSON.stringify({
              id: msg.id,
              result: { turn: { id: startedOfficialTurnId, status: "inProgress", items: [] } },
            })}\n`,
          );
          fixture.official.stdout.write(
            `${JSON.stringify({
              method: "turn/started",
              params: {
                threadId: startedOfficialThreadId,
                turn: { id: startedOfficialTurnId, status: "inProgress", items: [] },
              },
            })}\n`,
          );
        } else {
          fixture.official.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
        }
      }
    });

    const {
      roomId,
      members: [codex],
    } = await create([
      { kind: "harness", harnessId: "codex", handle: "codex", displayName: "Codex" },
    ]);

    await post(roomId, `${formatGroupMemberMentionLink("Codex", codex!.memberId)} start work`);
    await vi.waitFor(() => expect(startedOfficialTurnId).toBe("official-mid-turn-1"));

    // Initial group userMessage, then a private 1:1 userMessage (not delivered by group steer).
    fixture.official.stdout.write(
      `${JSON.stringify({
        method: "item/completed",
        params: {
          threadId: startedOfficialThreadId,
          turnId: startedOfficialTurnId,
          item: {
            id: "u-init",
            type: "userMessage",
            content: [{ type: "text", text: "group prompt" }],
          },
        },
      })}\n`,
    );
    fixture.official.stdout.write(
      `${JSON.stringify({
        method: "item/completed",
        params: {
          threadId: startedOfficialThreadId,
          turnId: startedOfficialTurnId,
          item: {
            id: "u-private-dm",
            type: "userMessage",
            content: [{ type: "text", text: "private 1:1 steer outside group" }],
          },
        },
      })}\n`,
    );
    fixture.official.stdout.write(
      `${JSON.stringify({
        method: "item/completed",
        params: {
          threadId: startedOfficialThreadId,
          turnId: startedOfficialTurnId,
          item: {
            id: "a-private-reply",
            type: "agentMessage",
            phase: "final_answer",
            text: "Private 1:1 answer that must not leak",
          },
        },
      })}\n`,
    );

    await new Promise((resolve) => setTimeout(resolve, 80));
    const msgs = await read(roomId);
    expect(msgs.some((m) => m.content.includes("must not leak"))).toBe(false);
  });

  it("awaits early-buffered mid-turn finals before turnCompleted deduplicates and resolves projected relative image paths", async () => {
    const fixture = createFixture();
    fixtures.push(fixture);
    await fixture.ready;

    const activeTurns = new Map<string, string>();
    const knownThreads = new Map<
      string,
      {
        threadId: ReturnType<typeof hostThreadIdSchema.parse>;
        harnessId?: ReturnType<typeof harnessIdSchema.parse>;
      }
    >();
    const delivered: Array<{ threadId: string; turnId: string }> = [];
    let seqTurn = 0;
    let releaseAlphaStart: (() => void) | undefined;
    let host!: GroupRoomHost;

    host = new GroupRoomHost({
      store: fixture.mappingStore,
      getRole: async () => null,
      getThread: async (threadId) => knownThreads.get(threadId) ?? null,
      createThread: async ({ harnessId }) => {
        const threadId = hostThreadIdSchema.parse(`thread-early-mid-${++seqTurn}-${harnessId}`);
        knownThreads.set(threadId, { threadId, harnessId });
        return { threadId };
      },
      startTurn: async (threadId, _context, claimWake) => {
        if (!claimWake()) return null;
        const turnId = `turn-early-mid-${++seqTurn}`;
        activeTurns.set(threadId, turnId);
        delivered.push({ threadId, turnId });
        if (delivered.length === 1) {
          // Simulate two mid-turn finals AND turnCompleted arriving before startTurn returns.
          await new Promise<void>((resolve) => {
            releaseAlphaStart = () => {
              host.publishMidTurnFinal(threadId, turnId, "early-a", "Early A, @Beta check");
              host.publishMidTurnFinal(threadId, turnId, "early-b", "Early B final");
              activeTurns.delete(threadId);
              host.turnCompleted(threadId, turnId, () => "Early B final", {
                finalItemId: "early-b",
              });
              resolve();
            };
          });
        }
        return turnId;
      },
      activeTurn: (threadId) => activeTurns.get(threadId),
      changed: () => {},
      diagnose: () => {},
    });

    try {
      const { room } = await host.create({
        defaultCwd: "/synthetic",
        members: [
          { kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" },
          { kind: "harness", harnessId: "pi", handle: "b", displayName: "Beta" },
        ],
      });
      const [a, b] = room.members;

      await host.post({
        roomId: room.roomId,
        content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} go`,
      });
      await vi.waitFor(() => expect(releaseAlphaStart).toBeDefined());
      releaseAlphaStart!();

      // Early A must be published (waking Beta) and Early B must be published once without loss.
      await vi.waitFor(() =>
        expect(delivered.filter((d) => d.threadId === b!.threadId)).toHaveLength(1),
      );
      await vi.waitFor(async () => {
        const alphaMsgs = (await host.read({ roomId: room.roomId })).messages.filter(
          (m) => m.senderHandle === "a",
        );
        expect(alphaMsgs.map((m) => m.content)).toEqual([
          `Early A, ${formatGroupMemberMentionLink("Beta", b!.memberId)} check`,
          "Early B final",
        ]);
      });
    } finally {
      host.close();
    }

    // Verify groupTurnFinalItemId follows post-steer selection alongside groupTurnFinal.
    expect(
      groupTurnFinalItemId([
        { type: "userMessage", content: [{ type: "text", text: "init" }] },
        { id: "pre-1", type: "agentMessage", phase: "final_answer", text: "pre" },
        { type: "userMessage", content: [{ type: "text", text: "steer" }] },
        { id: "post-2", type: "agentMessage", text: "post" },
      ]),
    ).toBe("post-2");

    // Verify ExternalTurnProjection publishes projected text (resolving relative image paths).
    const workDir = mkdtempSync(path.join(tmpdir(), "ch-mid-img-"));
    try {
      writeFileSync(path.join(workDir, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const app = await setupHostApp();
      const {
        roomId,
        members: [alpha],
      } = await app.create(
        [{ kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" }],
        {
          defaultCwd: workDir,
        },
      );
      await app.post(roomId, `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} capture`);
      const turnId = await app.started(alpha!.threadId);
      const session = app.fixture.adapter.sessions[0]!;
      const itemId = hostItemIdSchema.parse("mid-img-1");
      session.emitEvent({
        type: "item.started",
        turnId: hostTurnIdSchema.parse(turnId),
        item: { type: "agentMessage", itemId, text: "" },
      });
      session.emitEvent({
        type: "item.updated",
        turnId: hostTurnIdSchema.parse(turnId),
        itemId,
        update: { type: "text.append", text: "Captured: ![shot](shot.png)" },
      });
      session.emitEvent({
        type: "item.completed",
        turnId: hostTurnIdSchema.parse(turnId),
        snapshot: {
          item: {
            type: "agentMessage",
            itemId,
            phase: "final_answer",
            text: "Captured: ![shot](shot.png)",
          },
          outcome: { status: "succeeded" },
        },
      });
      await vi.waitFor(async () => {
        const msg = (await app.read(roomId)).find((m) => m.senderHandle === "alpha");
        expect(msg?.content).toBeDefined();
        expect(msg?.content).not.toContain("(shot.png)");
        expect(msg?.content).toContain("shot.png");
      });
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("preserves private 1:1 isolation for early official mid-turn finals even if turn/completed clears tracking before turn/start returns", async () => {
    const { fixture, create, post, read } = await setupHostApp();
    let officialRequestBuf = "";
    let pendingTurnStartId: unknown;
    const threadId = "official-early-priv-thread";
    const turnId = "official-early-priv-turn";

    fixture.official.stdin.on("data", (chunk: Buffer | string) => {
      officialRequestBuf += String(chunk);
      while (officialRequestBuf.includes("\n")) {
        const idx = officialRequestBuf.indexOf("\n");
        const line = officialRequestBuf.slice(0, idx).trim();
        officialRequestBuf = officialRequestBuf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as { id?: unknown; method?: string };
        if (msg.id === undefined || !msg.method) continue;
        if (msg.method === "thread/start") {
          fixture.official.stdout.write(
            `${JSON.stringify({
              id: msg.id,
              result: {
                thread: {
                  id: threadId,
                  cwd: "/synthetic",
                  createdAt: 1_700_000_000,
                  updatedAt: 1_700_000_000,
                },
              },
            })}\n`,
          );
        } else if (msg.method === "turn/start") {
          // Hold turn/start response while private userMessage, final_answer, and turn/completed arrive first.
          pendingTurnStartId = msg.id;
          fixture.official.stdout.write(
            `${JSON.stringify({
              method: "turn/started",
              params: { threadId, turn: { id: turnId, status: "inProgress", items: [] } },
            })}\n`,
          );
          fixture.official.stdout.write(
            `${JSON.stringify({
              method: "item/completed",
              params: {
                threadId,
                turnId,
                item: {
                  id: "u-init-early",
                  type: "userMessage",
                  content: [{ type: "text", text: "group prompt" }],
                },
              },
            })}\n`,
          );
          fixture.official.stdout.write(
            `${JSON.stringify({
              method: "item/completed",
              params: {
                threadId,
                turnId,
                item: {
                  id: "u-priv-early",
                  type: "userMessage",
                  content: [{ type: "text", text: "private 1:1 follow-up" }],
                },
              },
            })}\n`,
          );
          fixture.official.stdout.write(
            `${JSON.stringify({
              method: "item/completed",
              params: {
                threadId,
                turnId,
                item: {
                  id: "a-priv-early",
                  type: "agentMessage",
                  phase: "final_answer",
                  text: "Private early answer that must not leak",
                },
              },
            })}\n`,
          );
          fixture.official.stdout.write(
            `${JSON.stringify({
              method: "turn/completed",
              params: {
                threadId,
                turn: { id: turnId, status: "completed", items: [] },
              },
            })}\n`,
          );
        } else {
          fixture.official.stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
        }
      }
    });

    const {
      roomId,
      members: [codex],
    } = await create([
      { kind: "harness", harnessId: "codex", handle: "codex", displayName: "Codex" },
    ]);

    await post(roomId, `${formatGroupMemberMentionLink("Codex", codex!.memberId)} start work`);
    await vi.waitFor(() => expect(pendingTurnStartId).toBeDefined());
    // Wait briefly so turn/completed has already cleared officialTurnUserMessages before turn/start returns.
    await new Promise((resolve) => setTimeout(resolve, 40));
    fixture.official.stdout.write(
      `${JSON.stringify({
        id: pendingTurnStartId,
        result: { turn: { id: turnId, status: "inProgress", items: [] } },
      })}\n`,
    );

    await new Promise((resolve) => setTimeout(resolve, 80));
    const msgs = await read(roomId);
    expect(msgs.some((m) => m.content.includes("must not leak"))).toBe(false);
  });

  it("awaits queued mid-turn final publishes before appending a turn failure notice", async () => {
    const fixture = createFixture();
    fixtures.push(fixture);
    await fixture.ready;

    const activeTurns = new Map<string, string>();
    const knownThreads = new Map<
      string,
      {
        threadId: ReturnType<typeof hostThreadIdSchema.parse>;
        harnessId?: ReturnType<typeof harnessIdSchema.parse>;
      }
    >();
    let seqTurn = 0;
    let releaseStart: (() => void) | undefined;
    let host!: GroupRoomHost;

    host = new GroupRoomHost({
      store: fixture.mappingStore,
      getRole: async () => null,
      getThread: async (threadId) => knownThreads.get(threadId) ?? null,
      createThread: async ({ harnessId }) => {
        const threadId = hostThreadIdSchema.parse(`thread-fail-mid-${++seqTurn}-${harnessId}`);
        knownThreads.set(threadId, { threadId, harnessId });
        return { threadId };
      },
      startTurn: async (threadId, _context, claimWake) => {
        if (!claimWake()) return null;
        const turnId = `turn-fail-mid-${++seqTurn}`;
        activeTurns.set(threadId, turnId);
        await new Promise<void>((resolve) => {
          releaseStart = () => {
            host.publishMidTurnFinal(
              threadId,
              turnId,
              "mid-before-fail",
              "Step 1 done before error",
            );
            activeTurns.delete(threadId);
            host.turnCompleted(threadId, turnId, () => undefined, {
              status: "failed",
              errorMessage: "step 2 crashed",
            });
            resolve();
          };
        });
        return turnId;
      },
      activeTurn: (threadId) => activeTurns.get(threadId),
      changed: () => {},
      diagnose: () => {},
    });

    try {
      const { room } = await host.create({
        defaultCwd: "/synthetic",
        members: [{ kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" }],
      });
      const [a] = room.members;

      await host.post({
        roomId: room.roomId,
        content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} run`,
      });
      await vi.waitFor(() => expect(releaseStart).toBeDefined());
      releaseStart!();

      await vi.waitFor(async () => {
        const messages = (await host.read({ roomId: room.roomId })).messages;
        const midIdx = messages.findIndex((m) => m.content === "Step 1 done before error");
        const failIdx = messages.findIndex((m) => m.senderType === "system");
        expect(midIdx).toBeGreaterThan(-1);
        expect(failIdx).toBeGreaterThan(midIdx);
      });
    } finally {
      host.close();
    }
  });

  it("drains early-buffered mid-turn finals before post-startTurn persistence awaits and preserves order when turnCompleted arrives mid-await", async () => {
    const fixture = createFixture();
    fixtures.push(fixture);
    await fixture.ready;

    const activeTurns = new Map<string, string>();
    const knownThreads = new Map<
      string,
      {
        threadId: ReturnType<typeof hostThreadIdSchema.parse>;
        harnessId?: ReturnType<typeof harnessIdSchema.parse>;
      }
    >();
    let seqTurn = 0;
    let pausedSave = false;
    let releaseSave: (() => void) | undefined;
    const origSave = fixture.mappingStore.saveGroupRoom.bind(fixture.mappingStore);
    const wrappedStore = Object.assign(Object.create(Object.getPrototypeOf(fixture.mappingStore)), {
      ...fixture.mappingStore,
      getGroupRoom: fixture.mappingStore.getGroupRoom.bind(fixture.mappingStore),
      listGroupRooms: fixture.mappingStore.listGroupRooms.bind(fixture.mappingStore),
      appendGroupMessage: fixture.mappingStore.appendGroupMessage.bind(fixture.mappingStore),
      readGroupMessages: fixture.mappingStore.readGroupMessages.bind(fixture.mappingStore),
      saveGroupRoom: async (room: Parameters<typeof origSave>[0]) => {
        if (pausedSave) {
          pausedSave = false;
          await new Promise<void>((resolve) => {
            releaseSave = resolve;
          });
        }
        return origSave(room);
      },
    }) as typeof fixture.mappingStore;

    let host!: GroupRoomHost;
    let turn1Id = "";
    let alphaThreadId = "";
    host = new GroupRoomHost({
      store: wrappedStore,
      getRole: async () => null,
      getThread: async (threadId) => knownThreads.get(threadId) ?? null,
      createThread: async ({ harnessId }) => {
        const threadId = hostThreadIdSchema.parse(`thread-drain-${++seqTurn}-${harnessId}`);
        knownThreads.set(threadId, { threadId, harnessId });
        return { threadId };
      },
      startTurn: async (threadId, _context, claimWake) => {
        if (!claimWake()) return null;
        turn1Id = `turn-drain-${++seqTurn}`;
        alphaThreadId = threadId;
        activeTurns.set(threadId, turn1Id);
        // Buffer A and B before startTurn returns, then pause the post-startTurn save lock.
        host.publishMidTurnFinal(threadId, turn1Id, "drain-a", "Early A");
        host.publishMidTurnFinal(threadId, turn1Id, "drain-b", "Early B");
        pausedSave = true;
        return turn1Id;
      },
      activeTurn: (threadId) => activeTurns.get(threadId),
      changed: () => {},
      diagnose: () => {},
    });

    try {
      const { room } = await host.create({
        defaultCwd: "/synthetic",
        members: [{ kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" }],
      });
      const [a] = room.members;
      await host.post({
        roomId: room.roomId,
        content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} start`,
      });
      await vi.waitFor(() => expect(releaseSave).toBeDefined());

      // While post-startTurn save is awaiting, C and turnCompleted arrive concurrently.
      host.publishMidTurnFinal(alphaThreadId, turn1Id, "drain-c", "Late C");
      activeTurns.delete(alphaThreadId);
      host.turnCompleted(alphaThreadId, turn1Id, () => "Late C", { finalItemId: "drain-c" });
      releaseSave!();

      await vi.waitFor(async () => {
        const msgs = (await host.read({ roomId: room.roomId })).messages.filter(
          (m) => m.senderHandle === "a",
        );
        expect(msgs.map((m) => m.content)).toEqual(["Early A", "Early B", "Late C"]);
      });
    } finally {
      host.close();
    }
  });

  it("recovers an unpublished final reply followed by trailing [[NO_REPLY]] even when an earlier mid-turn final succeeded", async () => {
    const fixture = createFixture();
    fixtures.push(fixture);
    await fixture.ready;

    const activeTurns = new Map<string, string>();
    const knownThreads = new Map<
      string,
      {
        threadId: ReturnType<typeof hostThreadIdSchema.parse>;
        harnessId?: ReturnType<typeof harnessIdSchema.parse>;
      }
    >();
    let seqTurn = 0;
    let failOnce = false;
    const origAppend = fixture.mappingStore.appendGroupMessage.bind(fixture.mappingStore);
    const wrappedStore = Object.assign(Object.create(Object.getPrototypeOf(fixture.mappingStore)), {
      ...fixture.mappingStore,
      getGroupRoom: fixture.mappingStore.getGroupRoom.bind(fixture.mappingStore),
      listGroupRooms: fixture.mappingStore.listGroupRooms.bind(fixture.mappingStore),
      saveGroupRoom: fixture.mappingStore.saveGroupRoom.bind(fixture.mappingStore),
      readGroupMessages: fixture.mappingStore.readGroupMessages.bind(fixture.mappingStore),
      appendGroupMessage: async (...args: Parameters<typeof origAppend>) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("Transient mid-turn append error");
        }
        return origAppend(...args);
      },
    }) as typeof fixture.mappingStore;

    let startedTurnId = "";
    const host = new GroupRoomHost({
      store: wrappedStore,
      getRole: async () => null,
      getThread: async (threadId) => knownThreads.get(threadId) ?? null,
      createThread: async ({ harnessId }) => {
        const threadId = hostThreadIdSchema.parse(`thread-recover-${++seqTurn}-${harnessId}`);
        knownThreads.set(threadId, { threadId, harnessId });
        return { threadId };
      },
      startTurn: async (threadId, _context, claimWake) => {
        if (!claimWake()) return null;
        startedTurnId = `turn-recover-${++seqTurn}`;
        activeTurns.set(threadId, startedTurnId);
        return startedTurnId;
      },
      activeTurn: (threadId) => activeTurns.get(threadId),
      changed: () => {},
      diagnose: () => {},
    });

    try {
      const { room } = await host.create({
        defaultCwd: "/synthetic",
        members: [{ kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" }],
      });
      const [a] = room.members;
      await host.post({
        roomId: room.roomId,
        content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} start`,
      });
      await vi.waitFor(() => expect(startedTurnId).not.toBe(""));

      host.publishMidTurnFinal(a!.threadId, startedTurnId, "rec-a", "Step A ok");
      await vi.waitFor(async () =>
        expect((await host.read({ roomId: room.roomId })).messages.at(-1)?.content).toBe(
          "Step A ok",
        ),
      );
      failOnce = true;
      host.publishMidTurnFinal(a!.threadId, startedTurnId, "rec-b", "Step B recovered");
      await vi.waitFor(() => expect(failOnce).toBe(false));

      activeTurns.delete(a!.threadId);
      host.turnCompleted(
        a!.threadId,
        startedTurnId,
        () => ({ text: "Step B recovered", trailingNoReply: true }),
        { finalItemId: "rec-b" },
      );
      await vi.waitFor(async () => {
        const msgs = (await host.read({ roomId: room.roomId })).messages.filter(
          (m) => m.senderHandle === "a",
        );
        expect(msgs.map((m) => m.content)).toEqual(["Step A ok", "Step B recovered"]);
      });
    } finally {
      host.close();
    }
  });

  it("publishes official mid-turn finals observed on a peer OfficialRuntimeOwner connection even when turn/completed wins on that peer", async () => {
    const connections: Array<{ stdin: PassThrough; stdout: PassThrough; close: () => void }> = [];
    const backendClosed = Promise.withResolvers<{ code: number | null; signal: string | null }>();
    const threadId = "official-peer-thread-1";
    const turnId = "official-peer-turn-1";
    let startedOnHost = false;

    let peerConn: { stdin: PassThrough; stdout: PassThrough; close: () => void } | undefined;
    let hostConn: { stdin: PassThrough; stdout: PassThrough; close: () => void } | undefined;

    const backend: OwnedOfficialBackend = {
      closed: backendClosed.promise,
      start: async () => {},
      connect: async () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const connClosed = Promise.withResolvers<{ code: number | null; signal: string | null }>();
        const close = () => {
          stdout.end();
          stderr.end();
          connClosed.resolve({ code: 0, signal: null });
        };
        const entry = { stdin, stdout, close };
        let buf = "";
        stdin.on("data", (chunk: Buffer | string) => {
          buf += String(chunk);
          while (buf.includes("\n")) {
            const idx = buf.indexOf("\n");
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const req = JSON.parse(line) as {
              id?: unknown;
              method?: string;
              params?: { clientInfo?: { name?: string } };
            };
            if (req.id === undefined || !req.method) continue;
            if (req.method === "initialize") {
              if (req.params?.clientInfo?.name === "peer-gui") peerConn = entry;
              else hostConn = entry;
              stdout.write(`${JSON.stringify({ id: req.id, result: { userAgent: "test" } })}\n`);
            } else if (req.method === "thread/start") {
              stdout.write(
                `${JSON.stringify({
                  id: req.id,
                  result: {
                    thread: {
                      id: threadId,
                      cwd: "/synthetic",
                      createdAt: 1_700_000_000,
                      updatedAt: 1_700_000_000,
                    },
                  },
                })}\n`,
              );
            } else if (req.method === "turn/start") {
              startedOnHost = true;
              hostConn = entry;
              stdout.write(
                `${JSON.stringify({
                  id: req.id,
                  result: { turn: { id: turnId, status: "inProgress", items: [] } },
                })}\n`,
              );
              stdout.write(
                `${JSON.stringify({
                  method: "turn/started",
                  params: { threadId, turn: { id: turnId, status: "inProgress", items: [] } },
                })}\n`,
              );
            } else {
              stdout.write(`${JSON.stringify({ id: req.id, result: {} })}\n`);
            }
          }
        });
        connections.push(entry);
        return { stdin, stdout, stderr, closed: connClosed.promise, close };
      },
      stop: async () => {
        for (const c of connections) c.close();
        backendClosed.resolve({ code: 0, signal: null });
      },
    };

    const scopeDir = mkdtempSync(path.join(tmpdir(), "ch-peer-mid-"));
    const scope = new OfficialRuntimeScope({
      diagnosticOutput: new PassThrough(),
      permanentHome: path.join(scopeDir, ".codex"),
      createBackend: () => backend,
    });
    const peerClient = scope.owner.attach(() => {});
    try {
      await scope.start();
      const fixture = createFixture({ officialRuntimeScope: scope });
      fixtures.push(fixture);
      await fixture.ready;
      await vi.waitFor(() => fixture.mappingStore.listGroupRooms());
      await peerClient.initialize({
        clientInfo: { name: "peer-gui", version: "1" },
        capabilities: { experimentalApi: true },
      });
      await vi.waitFor(() => expect(peerConn).toBeDefined());

      const call = async (method: string, params: JsonObject = {}) => {
        const response = await fixture.host.handleClientRequest(method, params);
        if ("error" in response) throw new Error(response.error.message);
        return response.result;
      };
      const { room } = groupsCreateResultSchema.parse(
        await call(GROUPS_CREATE_METHOD, {
          defaultCwd: "/synthetic",
          unmentionedPolicy: "none",
          members: [{ kind: "harness", harnessId: "codex", handle: "codex", displayName: "Codex" }],
        }),
      );
      const [codex] = room.members;
      await call(GROUPS_POST_MESSAGE_METHOD, {
        roomId: room.roomId,
        content: `${formatGroupMemberMentionLink("Codex", codex!.memberId)} start`,
      });
      await vi.waitFor(() => {
        expect(startedOnHost).toBe(true);
        expect(hostConn).toBeDefined();
      });

      // Peer connection delivers final #1, final #2, and turn/completed ahead of Host's connection.
      for (const frame of [
        {
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: { id: "peer-f1", type: "agentMessage", phase: "final_answer", text: "Peer F1" },
          },
        },
        {
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: { id: "peer-f2", type: "agentMessage", phase: "final_answer", text: "Peer F2" },
          },
        },
        {
          method: "turn/completed",
          params: {
            threadId,
            turn: {
              id: turnId,
              status: "completed",
              items: [
                { id: "peer-f1", type: "agentMessage", phase: "final_answer", text: "Peer F1" },
                { id: "peer-f2", type: "agentMessage", phase: "final_answer", text: "Peer F2" },
              ],
            },
          },
        },
      ]) {
        peerConn!.stdout.write(`${JSON.stringify(frame)}\n`);
      }

      // Lagging duplicate on Host's connection arrives after turn/completed.
      await new Promise((resolve) => setTimeout(resolve, 40));
      hostConn!.stdout.write(
        `${JSON.stringify({
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: { id: "peer-f1", type: "agentMessage", phase: "final_answer", text: "Peer F1" },
          },
        })}\n`,
      );

      await vi.waitFor(async () => {
        const msgs = groupsReadMessagesResultSchema
          .parse(await call(GROUPS_READ_MESSAGES_METHOD, { roomId: room.roomId }))
          .messages.filter((m) => m.senderHandle === "codex");
        expect(msgs.map((m) => m.content)).toEqual(["Peer F1", "Peer F2"]);
      });
    } finally {
      peerClient.close();
      await scope.stop();
      rmSync(scopeDir, { recursive: true, force: true });
    }
  });

  it("still publishes generated image attachments on turn completion when final text was already published mid-turn", async () => {
    const fixture = createFixture();
    fixtures.push(fixture);
    await fixture.ready;

    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const activeTurns = new Map<string, string>();
    const knownThreads = new Map<
      string,
      {
        threadId: ReturnType<typeof hostThreadIdSchema.parse>;
        harnessId?: ReturnType<typeof harnessIdSchema.parse>;
      }
    >();
    let seqTurn = 0;
    let activeThreadId = "";
    let activeTurnId = "";
    const host = new GroupRoomHost({
      dataDir: fixture.mappingStoreDirectory,
      store: fixture.mappingStore,
      getRole: async () => null,
      getThread: async (threadId) => knownThreads.get(threadId) ?? null,
      createThread: async ({ harnessId }) => {
        const threadId = hostThreadIdSchema.parse(`thread-img-${++seqTurn}-${harnessId}`);
        knownThreads.set(threadId, { threadId, harnessId });
        return { threadId };
      },
      startTurn: async (threadId, _context, claimWake) => {
        if (!claimWake()) return null;
        activeThreadId = threadId;
        activeTurnId = `turn-img-${++seqTurn}`;
        activeTurns.set(threadId, activeTurnId);
        return activeTurnId;
      },
      activeTurn: (threadId) => activeTurns.get(threadId),
      changed: () => {},
      diagnose: () => {},
    });

    try {
      const { room } = await host.create({
        defaultCwd: "/synthetic",
        members: [{ kind: "harness", harnessId: "pi", handle: "a", displayName: "Alpha" }],
      });
      const [a] = room.members;
      await host.post({
        roomId: room.roomId,
        content: `${formatGroupMemberMentionLink("Alpha", a!.memberId)} draw a chart`,
      });
      await vi.waitFor(() => expect(activeTurnId).not.toBe(""));

      host.publishMidTurnFinal(activeThreadId, activeTurnId, "final-img-1", "Here is the chart");
      await vi.waitFor(async () => {
        const msgs = (await host.read({ roomId: room.roomId })).messages.filter(
          (m) => m.senderHandle === "a",
        );
        expect(msgs.map((m) => m.content)).toEqual(["Here is the chart"]);
      });

      activeTurns.delete(activeThreadId);
      host.turnCompleted(
        activeThreadId,
        activeTurnId,
        () => ({ text: "Here is the chart", generatedImages: [pngBase64] }),
        { finalItemId: "final-img-1" },
      );

      await vi.waitFor(async () => {
        const msgs = (await host.read({ roomId: room.roomId })).messages.filter(
          (m) => m.senderHandle === "a",
        );
        expect(msgs).toMatchObject([
          { content: "Here is the chart" },
          {
            content: "",
            attachments: [{ kind: "image", mediaType: "image/png", width: 1, height: 1 }],
          },
        ]);
      });
    } finally {
      host.close();
    }
  });
});
