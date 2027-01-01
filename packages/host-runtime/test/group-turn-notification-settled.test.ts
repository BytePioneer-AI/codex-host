import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MappingStore } from "@codexhost/mapping-store";
import {
  GROUP_NO_REPLY_MARKER,
  formatGroupMemberMentionLink,
  harnessIdSchema,
  hostThreadIdSchema,
} from "@codexhost/shared-contracts";
import { describe, expect, it } from "vitest";
import { GroupRoomHost } from "../src/group-room-host.js";
import { isGroupRoomSettled } from "../src/group-wakes.js";

describe("group room turn notification convergence (#3441)", () => {
  it("reports settled only when no other un-notified flights or pending wakes remain for the room", () => {
    const flights = new Map([
      ["thread-a", { wake: { roomId: "room-1" }, notified: false }],
      ["thread-b", { wake: { roomId: "room-1" }, notified: false }],
      ["thread-other", { wake: { roomId: "room-2" }, notified: false }],
    ]);
    const pending = new Map<string, Map<string, { roomId: string }>>();

    expect(isGroupRoomSettled("room-1", "thread-a", flights, pending)).toBe(false);

    flights.get("thread-a")!.notified = true;
    expect(isGroupRoomSettled("room-1", "thread-b", flights, pending)).toBe(true);

    pending.set("thread-a", new Map([["room-1:m-a", { roomId: "room-1" }]]));
    expect(isGroupRoomSettled("room-1", "thread-b", flights, pending)).toBe(false);

    pending.clear();
    pending.set("thread-other", new Map([["room-2:m-x", { roomId: "room-2" }]]));
    expect(isGroupRoomSettled("room-1", "thread-b", flights, pending)).toBe(true);
  });

  it("marks intermediate relay replies roomSettled=false and the final summary roomSettled=true", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "codexhost-group-settled-"));
    const store = new MappingStore({ directory: path.join(root, "store") });
    await store.initialize();
    const activeTurns = new Map<string, string>();
    const knownThreads = new Map<
      string,
      {
        threadId: ReturnType<typeof hostThreadIdSchema.parse>;
        harnessId: ReturnType<typeof harnessIdSchema.parse>;
      }
    >();
    const started: Array<{ threadId: string; turnId: string }> = [];
    const notifications: Array<{
      threadId: string;
      turnId: string;
      roomId?: string;
      silent: boolean;
      failed?: boolean;
      roomSettled?: boolean;
    }> = [];
    let seq = 0;

    const host = new GroupRoomHost({
      store,
      getRole: async () => null,
      getThread: async (threadId) => knownThreads.get(threadId) ?? null,
      createThread: async ({ harnessId }) => {
        const threadId = hostThreadIdSchema.parse(`thread-${++seq}`);
        knownThreads.set(threadId, { threadId, harnessId });
        return { threadId };
      },
      startTurn: async (threadId, _context, claimWake) => {
        if (!claimWake()) return null;
        const turnId = `turn-${++seq}`;
        activeTurns.set(threadId, turnId);
        started.push({ threadId, turnId });
        return turnId;
      },
      activeTurn: (threadId) => activeTurns.get(threadId) ?? null,
      changed: () => {},
      onTurnNotification: (event) => {
        notifications.push(event);
      },
      diagnose: () => {},
    });

    try {
      const { room } = await host.create({
        title: "Team",
        defaultCwd: root,
        allowAgentMentions: true,
        members: [
          {
            harnessId: harnessIdSchema.parse("codex"),
            displayName: "Leader",
            handle: "leader",
          },
          {
            harnessId: harnessIdSchema.parse("codex"),
            displayName: "Worker",
            handle: "worker",
          },
        ],
      });
      const leader = room.members.find((m) => m.handle === "leader")!;
      const worker = room.members.find((m) => m.handle === "worker")!;

      // User asks @leader -> leader starts
      await host.post({
        roomId: room.roomId,
        content: `${formatGroupMemberMentionLink("leader", leader.memberId)} please coordinate`,
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(started).toHaveLength(1);
      const leaderTurn1 = started[0]!;
      expect(leaderTurn1.threadId).toBe(leader.threadId);

      // Leader delegates to @worker -> worker is queued, so leaderTurn1 is NOT settled.
      activeTurns.delete(leader.threadId);
      host.turnCompleted(
        leader.threadId,
        leaderTurn1.turnId,
        () => `${formatGroupMemberMentionLink("worker", worker.memberId)} please investigate`,
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(started).toHaveLength(2);
      const workerTurn = started[1]!;
      expect(workerTurn.threadId).toBe(worker.threadId);
      expect(notifications).toHaveLength(1);
      expect(notifications[0]?.roomSettled).toBe(false);

      // Worker replies back to @leader -> leader is queued again, so workerTurn is NOT settled.
      activeTurns.delete(worker.threadId);
      host.turnCompleted(
        worker.threadId,
        workerTurn.turnId,
        () => `${formatGroupMemberMentionLink("leader", leader.memberId)} investigation done`,
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(started).toHaveLength(3);
      const leaderTurn2 = started[2]!;
      expect(leaderTurn2.threadId).toBe(leader.threadId);
      expect(notifications).toHaveLength(2);
      expect(notifications[1]?.roomSettled).toBe(false);

      // Leader posts final summary with no further mentions -> room settles!
      activeTurns.delete(leader.threadId);
      host.turnCompleted(
        leader.threadId,
        leaderTurn2.turnId,
        () => "All done, here is the summary.",
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(notifications).toHaveLength(3);
      expect(notifications[2]?.roomId).toBe(room.roomId);
      expect(notifications[2]?.silent).toBe(false);
      expect(notifications[2]?.roomSettled).toBe(true);
    } finally {
      host.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("emits a deferred roomSettled=true notification for the last public reply when a trailing member finishes silently", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "codexhost-group-settled-silent-"));
    const store = new MappingStore({ directory: path.join(root, "store") });
    await store.initialize();
    const activeTurns = new Map<string, string>();
    const knownThreads = new Map<
      string,
      {
        threadId: ReturnType<typeof hostThreadIdSchema.parse>;
        harnessId: ReturnType<typeof harnessIdSchema.parse>;
      }
    >();
    const started: Array<{ threadId: string; turnId: string }> = [];
    const notifications: Array<{
      threadId: string;
      turnId: string;
      roomId?: string;
      silent: boolean;
      failed?: boolean;
      roomSettled?: boolean;
    }> = [];
    let seq = 0;

    const host = new GroupRoomHost({
      store,
      getRole: async () => null,
      getThread: async (threadId) => knownThreads.get(threadId) ?? null,
      createThread: async ({ harnessId }) => {
        const threadId = hostThreadIdSchema.parse(`thread-${++seq}`);
        knownThreads.set(threadId, { threadId, harnessId });
        return { threadId };
      },
      startTurn: async (threadId, _context, claimWake) => {
        if (!claimWake()) return null;
        const turnId = `turn-${++seq}`;
        activeTurns.set(threadId, turnId);
        started.push({ threadId, turnId });
        return turnId;
      },
      activeTurn: (threadId) => activeTurns.get(threadId) ?? null,
      changed: () => {},
      onTurnNotification: (event) => {
        notifications.push(event);
      },
      diagnose: () => {},
    });

    try {
      const { room } = await host.create({
        title: "Parallel Team",
        defaultCwd: root,
        allowAgentMentions: true,
        members: [
          {
            harnessId: harnessIdSchema.parse("codex"),
            displayName: "Alpha",
            handle: "alpha",
          },
          {
            harnessId: harnessIdSchema.parse("codex"),
            displayName: "Beta",
            handle: "beta",
          },
        ],
      });
      const alpha = room.members.find((m) => m.handle === "alpha")!;
      const beta = room.members.find((m) => m.handle === "beta")!;

      // User wakes both Alpha and Beta in parallel.
      await host.post({
        roomId: room.roomId,
        content: `${formatGroupMemberMentionLink("alpha", alpha.memberId)} ${formatGroupMemberMentionLink("beta", beta.memberId)} check this`,
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(started).toHaveLength(2);
      const alphaTurn = started.find((entry) => entry.threadId === alpha.threadId)!;
      const betaTurn = started.find((entry) => entry.threadId === beta.threadId)!;

      // Alpha replies publicly while Beta is still running -> roomSettled=false.
      activeTurns.delete(alpha.threadId);
      host.turnCompleted(alpha.threadId, alphaTurn.turnId, () => "Alpha finished with findings.");
      await new Promise((r) => setTimeout(r, 50));
      expect(notifications).toHaveLength(1);
      expect(notifications[0]).toEqual({
        threadId: alpha.threadId,
        turnId: alphaTurn.turnId,
        roomId: room.roomId,
        silent: false,
        failed: false,
        roomSettled: false,
      });

      // Beta finishes silently ([[NO_REPLY]]) -> room is now settled, so Host also emits a
      // deferred roomSettled=true summary for Alpha's public turn.
      activeTurns.delete(beta.threadId);
      host.turnCompleted(beta.threadId, betaTurn.turnId, () => GROUP_NO_REPLY_MARKER);
      await new Promise((r) => setTimeout(r, 50));
      expect(notifications).toHaveLength(3);
      expect(notifications[1]).toEqual({
        threadId: beta.threadId,
        turnId: betaTurn.turnId,
        roomId: room.roomId,
        silent: true,
        failed: false,
      });
      expect(notifications[2]).toEqual({
        threadId: alpha.threadId,
        turnId: alphaTurn.turnId,
        roomId: room.roomId,
        silent: false,
        failed: false,
        roomSettled: true,
      });
    } finally {
      host.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
