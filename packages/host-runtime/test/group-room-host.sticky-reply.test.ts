import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { MappingStore } from "@codexhost/mapping-store";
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
import { afterEach, expect, it, vi } from "vitest";
import { AppServerHost } from "../src/app-server-host.js";
import type {
  OfficialAppServerConnection,
  OfficialAppServerExit,
} from "../src/codex-runtime/official-app-server.js";
import type { OwnedOfficialBackend } from "../src/codex-runtime/official-runtime-owner.js";
import { OfficialRuntimeScope } from "../src/codex-runtime/official-runtime-scope.js";
import {
  AUTOMATIC_THREAD_DELIVERY,
  DelegationControlError,
  type DelegationControlApi,
} from "../src/delegation-types.js";
import { GroupRoomHost } from "../src/group-room-host.js";
import { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import { SharedThreadOwner } from "../src/shared-thread-owner.js";
import {
  SHARED_GROUP_DIRECT_INPUT_METHOD,
  SHARED_GROUP_TURN_INTERRUPTED_METHOD,
  type SharedThreadPeer,
} from "../src/shared-thread-peer.js";
import {
  createFixture,
  JsonLineCollector,
  messageParams,
  readJsonLine,
  requestId,
  requiredMessageId,
  stopFixture,
  turnEvent,
  writeRequest,
} from "./app-server-host-fixture.js";

const fixtures: ReturnType<typeof createFixture>[] = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await stopFixture(fixture);
});

function createGroupUnitHost(
  store: ReturnType<typeof createFixture>["mappingStore"],
  hooks: Partial<
    Pick<
      ConstructorParameters<typeof GroupRoomHost>[0],
      | "steerTurn"
      | "changed"
      | "roomLocks"
      | "interruptTurn"
      | "isBlocked"
      | "steerRpcWaitMs"
      | "diagnose"
      | "discardUnstartedThread"
    >
  > = {},
) {
  const activeTurns = new Map<string, string>();
  const knownThreads = new Map<
    string,
    {
      threadId: ReturnType<typeof hostThreadIdSchema.parse>;
      harnessId: ReturnType<typeof harnessIdSchema.parse>;
    }
  >();
  const delivered: Array<{ threadId: string; context: string; turnId: string }> = [];
  let seqTurn = 0;

  const host = new GroupRoomHost({
    store,
    getRole: async () => null,
    getThread: async (threadId) => knownThreads.get(threadId) ?? null,
    createThread: async ({ harnessId }) => {
      const threadId = hostThreadIdSchema.parse(`thread-sticky-${++seqTurn}-${harnessId}`);
      knownThreads.set(threadId, { threadId, harnessId });
      return { threadId };
    },
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `turn-sticky-${++seqTurn}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, context, turnId });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    changed: () => {},
    diagnose: () => {},
    ...hooks,
  });

  return { host, activeTurns, knownThreads, delivered };
}

async function workingGroup(
  onSteer: (beforeSend: () => void) => Promise<boolean | "unconfirmed">,
  maxAgentHops = 10,
  hooks: Parameters<typeof createGroupUnitHost>[1] = {},
) {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;
  const changed: string[] = [];
  const roomLocks = new Map<string, Promise<unknown>>();
  const { host, activeTurns, delivered } = createGroupUnitHost(fixture.mappingStore, {
    roomLocks,
    ...hooks,
    steerTurn: (_member, _turnId, _context, _paths, beforeSend) => onSteer(beforeSend),
    changed: (roomId) => changed.push(roomId),
  });
  const { room } = await host.create({
    defaultCwd: "/synthetic",
    maxAgentHops,
    members: ["sender", "target"].map((handle) => ({
      kind: "harness" as const,
      harnessId: harnessIdSchema.parse("pi"),
      handle,
    })),
  });
  const [sender, target] = room.members;
  const { roomId } = room;
  const { threadId, memberId } = target!;
  activeTurns.set(sender!.threadId, "sender-active");
  const fromAgent = (content: string) =>
    host.postFromCli({ roomId, content }, [], sender!.threadId);
  const fromUser = (content: string) => host.post({ roomId, content, targetMemberIds: [memberId] });
  await fromUser("start");
  await vi.waitFor(async () => {
    const snapshot = (await host.get({ roomId })).room;
    expect(snapshot?.steerTargets).toEqual([
      { memberId: sender!.memberId, expectedTurnId: "sender-active" },
      { memberId, expectedTurnId: activeTurns.get(threadId) },
    ]);
    expect(snapshot?.members[1]?.lastDeliveredSeq).toBe(1);
  });
  const turnId = activeTurns.get(threadId)!;
  const steer = (triggerSeq: number) =>
    host.steerWake({ roomId, memberId, triggerSeq, expectedTurnId: turnId });
  const finish = (final: (inputs?: readonly string[]) => string = () => GROUP_NO_REPLY_MARKER) => {
    activeTurns.delete(threadId);
    host.turnCompleted(threadId, delivered.at(-1)!.turnId, final, { status: "completed" });
  };
  return {
    host,
    store: fixture.mappingStore,
    roomLocks,
    roomId,
    memberId,
    delivered,
    activeTurns,
    changed,
    fromAgent,
    fromUser,
    steer,
    finish,
  };
}

it("invalidates live steer targets when a turn completes silently without pending wakes", async () => {
  const { host, roomId, changed, finish } = await workingGroup(async () => true);
  try {
    changed.length = 0;
    finish();
    await vi.waitFor(() => expect(changed).toContain(roomId));
    expect((await host.get({ roomId })).room?.steerTargets).toMatchObject([
      { expectedTurnId: "sender-active" },
    ]);
  } finally {
    host.close();
  }
});

it("interrupting coalesced relays preserves the user trigger without granting it to a later agent message", async () => {
  const { host, roomId, memberId, fromAgent, fromUser, steer } = await workingGroup(
    async () => true,
  );
  try {
    const user = await fromUser("earlier");
    const agent = await fromAgent("@target handoff");
    const disabled = await host.update({ roomId, allowAgentMentions: false });
    expect(disabled.room.pendingWakes).toEqual([
      { memberId, hop: 0, triggerSeq: user.message.seq },
    ]);
    expect((await steer(agent.message.seq)).steered).toBe(false);
    expect((await steer(user.message.seq)).steered).toBe(true);
  } finally {
    host.close();
  }
});

it("lets an Agent interrupt a teammate awaiting approval and suppresses its partial reply", async () => {
  const interrupted: string[] = [];
  const { host, fromAgent, delivered, finish, store, roomId } = await workingGroup(
    async () => true,
    10,
    {
      isBlocked: () => true,
      interruptTurn: async (_, turnId) => {
        interrupted.push(turnId);
      },
    },
  );
  try {
    await fromAgent("@!target correction");
    expect(interrupted).toEqual([delivered[0]!.turnId]);
    expect(delivered).toHaveLength(1);
    finish(() => "@sender partial reply");
    await vi.waitFor(() => expect(delivered[1]?.context).toContain("correction"));
    const { messages } = await store.readGroupMessages(roomId, {});
    expect(messages.map((m) => m.content)).not.toContainEqual(
      expect.stringContaining("partial reply"),
    );
    expect((await host.get({ roomId })).room?.pendingWakes).toBeUndefined();
  } finally {
    host.close();
  }
});

it("keeps the interrupt idle check when more work arrives without a terminal event", async () => {
  const { host, fromAgent, fromUser, activeTurns, delivered } = await workingGroup(
    async () => false,
    10,
    { interruptTurn: async () => {} },
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await fromAgent("@!target correction");
    await fromUser("later");
    activeTurns.delete(delivered[0]!.threadId);
    await vi.advanceTimersByTimeAsync(30_000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(delivered[1]?.context).toContain("correction"));
  } finally {
    vi.useRealTimers();
    host.close();
  }
});

it("charges only a new delivery when a busy teammate declines a steer", async () => {
  const { host, fromAgent, finish, delivered } = await workingGroup(async () => false, 2);
  try {
    await fromAgent("@target first");
    await fromAgent("@!target second");
    const followup = await fromAgent("@!target third");
    expect(followup.room.relayPaused).toBe(false);
    expect(followup.room.pendingWakes).toHaveLength(1);
    finish();
    await vi.waitFor(() => expect(delivered[1]?.context).toContain("second"));
    expect(delivered[1]?.context).not.toMatch(/first|third/u);
    finish();
    await vi.waitFor(() => expect(delivered[2]?.context).toContain("third"));
    expect(delivered[2]?.context).toContain("first");
    expect(delivered[2]?.context).not.toContain("second");
  } finally {
    host.close();
  }
});

it("preserves the original wake when an urgent mention has no extra relay slot", async () => {
  const corrections: string[] = [];
  const { host, fromAgent, finish, delivered } = await workingGroup(async () => {
    corrections.push("steer");
    return true;
  }, 1);
  try {
    await fromAgent("@target first");
    const urgent = await fromAgent("@!target second");
    expect(urgent.room.relayPaused).toBe(false);
    expect(urgent.room.pendingWakes?.[0]?.triggerSeq).toBe(urgent.message.seq);
    expect(corrections).toEqual([]);
    finish();
    await vi.waitFor(() => expect(delivered[1]?.context).toContain("second"));
    expect(delivered[1]?.context).toContain("first");
  } finally {
    host.close();
  }
});

it("prevents a paused steer from submitting after its capability check finishes", async () => {
  const checking = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  let sent = false;
  const { host, store, roomLocks, roomId, fromUser, memberId } = await workingGroup(
    async (beforeSend) => {
      checking.resolve();
      await ready.promise;
      try {
        beforeSend();
        sent = true;
        return true;
      } finally {
        settled.resolve();
      }
    },
  );
  const peer = createGroupUnitHost(store, { roomLocks }).host;
  try {
    const pending = fromUser("@!target correction");
    await checking.promise;
    const pause = peer.update({ roomId, relayPaused: true });
    await vi.waitFor(async () =>
      expect((await store.getGroupRoom(roomId))?.relayPaused).toBe(true),
    );
    expect((await pending).steerResults).toEqual([{ memberId, status: "queued" }]);
    expect((await pause).room.relayPaused).toBe(true);
    expect((await host.get({ roomId })).room?.pendingWakes).toMatchObject([
      { memberId, triggerSeq: 2 },
    ]);
    ready.resolve();
    await settled.promise;
    expect(sent).toBe(false);
  } finally {
    ready.resolve();
    peer.close();
    host.close();
  }
});

it.each(["stop", "pause"] as const)(
  "lets %s interrupt a pending steer receipt without replaying the correction",
  async (action) => {
    const submitted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<boolean>();
    let first = true;
    const { host, store, roomId, fromUser, steer, finish, delivered } = await workingGroup(
      (beforeSend) => {
        beforeSend();
        if (!first) return Promise.resolve(true);
        first = false;
        submitted.resolve();
        return receipt.promise;
      },
    );
    try {
      const pending =
        action === "stop"
          ? fromUser("@!target correction").then((post) => post.steerResults?.[0]?.status)
          : steer((await fromUser("correction")).message.seq).then((result) => result.status);
      await submitted.promise;
      const control =
        action === "stop" ? host.stop({ roomId }) : host.update({ roomId, relayPaused: true });
      await vi.waitFor(async () =>
        expect((await store.getGroupRoom(roomId))?.relayPaused).toBe(true),
      );
      expect((await control).room.pendingWakes ?? []).toEqual([]);
      expect(await pending).toBe("unconfirmed");
      expect((await store.getGroupRoom(roomId))?.members[1]?.steeredSeqs).toContain(2);
      if (action === "pause") await fromUser("@!target newer");
      await fromUser("next");
      const recorded = Promise.withResolvers<readonly string[] | undefined>();
      finish((inputs) => {
        recorded.resolve(inputs);
        return GROUP_NO_REPLY_MARKER;
      });
      receipt.resolve(true);
      if (action === "pause")
        expect(await recorded.promise).toEqual([
          expect.stringContaining("correction"),
          expect.stringContaining("newer"),
        ]);
      await vi.waitFor(() => expect(delivered[1]?.context).toContain("next"));
      expect(delivered[1]?.context).not.toContain("correction");
    } finally {
      receipt.resolve(true);
      host.close();
    }
  },
);

it.each(["member", "subset", "room", "other member"] as const)(
  "respects queue cancellation before a late steer refusal (%s)",
  async (scope) => {
    const submitted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<boolean>();
    const { host, roomId, memberId, fromUser, steer, finish, delivered } = await workingGroup(
      (beforeSend) => {
        beforeSend();
        submitted.resolve();
        return receipt.promise;
      },
    );
    try {
      await fromUser("earlier");
      const correction = await fromUser("correction");
      const pending = steer(correction.message.seq);
      await submitted.promise;
      const { room } = await host.update({ roomId, relayPaused: true });
      expect((await pending).status).toBe("unconfirmed");
      const cancel = host.cancelWake({
        roomId,
        ...(scope === "member"
          ? { memberId }
          : scope === "room"
            ? {}
            : { memberIds: [scope === "subset" ? memberId : room.members[0]!.memberId] }),
      });
      receipt.resolve(false);
      const cleared = await cancel;
      const other = scope === "other member";
      expect(cleared.clearedPendingMemberIds).toEqual(other ? [] : [memberId]);
      const settled = Promise.withResolvers<void>();
      finish(() => {
        settled.resolve();
        return GROUP_NO_REPLY_MARKER;
      });
      await settled.promise;
      if (other) {
        await vi.waitFor(() => expect(delivered[1]?.context).toContain("correction"));
      } else {
        expect((await host.get({ roomId })).room?.pendingWakes ?? []).toEqual([]);
        await fromUser("new work");
        await vi.waitFor(() => expect(delivered[1]?.context).toContain("new work"));
        expect(delivered[1]?.context).not.toContain("correction");
      }
    } finally {
      receipt.resolve(false);
      host.close();
    }
  },
);

it.each(["post", "pending", "lost receipt"] as const)(
  "does not replay a steer when storage fails after dispatch (%s)",
  async (mode) => {
    let submitted = false;
    const { host, store, roomId, memberId, fromUser, steer, finish, delivered } =
      await workingGroup(async () => {
        submitted = true;
        return mode === "lost receipt" ? "unconfirmed" : true;
      });
    const save = store.saveGroupRoom.bind(store);
    const append = store.appendGroupMessage.bind(store);
    let failWrite = true;
    store.saveGroupRoom = async (room) => {
      if (submitted && failWrite && mode !== "lost receipt") {
        failWrite = false;
        throw new Error("unavailable after insertion");
      }
      return save(room);
    };
    store.appendGroupMessage = async (message) => {
      if (submitted && mode === "lost receipt" && message.senderType === "system")
        throw new Error("notice write failed");
      return append(message);
    };
    try {
      await fromUser("earlier");
      if (mode === "pending") {
        const post = await fromUser("correction");
        expect((await steer(post.message.seq)).steered).toBe(true);
      } else {
        const post = await fromUser("@!target correction");
        expect(post.message.seq).toBe(3);
        expect(post.steerResults).toEqual([
          { memberId, status: mode === "lost receipt" ? "unconfirmed" : "inserted" },
        ]);
      }
      expect(submitted).toBe(true);
      expect((await store.getGroupRoom(roomId))?.members[1]?.steeredSeqs).toContain(3);
      failWrite = false;
      finish();
      await vi.waitFor(() => expect(delivered[1]?.context).toContain("earlier"));
      expect(delivered[1]?.context).not.toContain("correction");
    } finally {
      host.close();
    }
  },
);

it("does not hold the room lock while waiting for slow steer confirmation and advances lastDeliveredSeq without false error notices", async () => {
  const submitted = Promise.withResolvers<void>();
  const receipt = Promise.withResolvers<boolean>();
  const { host, store, roomId, memberId, fromAgent, fromUser, finish } = await workingGroup(
    (beforeSend) => {
      beforeSend();
      submitted.resolve();
      return receipt.promise;
    },
  );
  try {
    const pendingSteer = fromUser("@!target slow step correction");
    await submitted.promise;

    // While target's steer confirmation is still waiting on a slow tool/thinking step,
    // other room operations (teammate CLI post, room read) must not be blocked on the room lock.
    const teammatePost = await fromAgent("teammate progress update");
    expect(teammatePost.message.seq).toBe(3);
    const midWait = await host.get({ roomId });
    expect(midWait.room?.lastSeq).toBe(3);
    expect(midWait.room?.members[1]?.lastDeliveredSeq).toBe(1);
    // In-flight local reservation must stay hidden from wire reads (including no-op updateMember) until confirmed.
    expect(midWait.room?.members[1]?.steeredSeqs ?? []).not.toContain(2);
    const noopUpdate = await host.updateMember({ roomId, memberId, status: "active" });
    expect(noopUpdate.member.steeredSeqs ?? []).not.toContain(2);

    // Confirming the slow steer returns inserted, emits no unconfirmed notice, and advances
    // lastDeliveredSeq contiguously across the confirmed steer (without skipping later unread #3).
    receipt.resolve(true);
    const steered = await pendingSteer;
    expect(steered.steerResults).toEqual([{ memberId, status: "inserted" }]);
    const afterSteer = await host.get({ roomId });
    expect(afterSteer.room?.members[1]?.lastDeliveredSeq).toBe(2);
    expect(afterSteer.room?.members[1]?.steeredSeqs).toContain(2);
    const { messages } = await store.readGroupMessages(roomId, {});
    expect(
      messages.some(
        (m) => m.senderType === "system" && /Could not confirm delivery/u.test(m.content),
      ),
    ).toBe(false);

    // Steering a later queued wake (#4) while #3 is still unread for target keeps lastDeliveredSeq at 2
    // so earlier unread #3 is never skipped.
    const queued = await fromUser("later queued steer");
    expect(queued.message.seq).toBe(4);
    const steeredWake = await host.steerWake({
      roomId,
      memberId,
      triggerSeq: queued.message.seq,
    });
    expect(steeredWake.steered).toBe(true);
    expect((await host.get({ roomId })).room?.members[1]?.lastDeliveredSeq).toBe(2);
    expect((await host.get({ roomId })).room?.members[1]?.steeredSeqs).toEqual([2, 4]);

    finish(() => "handled slow step correction");
    await vi.waitFor(async () => {
      const latest = (await store.readGroupMessages(roomId, {})).messages;
      expect(latest.some((m) => m.content === "handled slow step correction")).toBe(true);
    });
  } finally {
    receipt.resolve(true);
    host.close();
  }
});

it("enforces cancelWake, cross-host stop/rebind, pre-send mute/delete veto, late pause cursor, read fault tolerance, and bounded RPC wait for unlocked local steers", async () => {
  // 1. cancelWake while unlocked local steer is awaiting confirmation prevents refusal from requeuing/interrupting.
  {
    const submitted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<boolean>();
    const interruptTurn = vi.fn(async () => undefined);
    const { host, roomId, memberId, fromUser, finish, delivered } = await workingGroup(
      (beforeSend) => {
        beforeSend();
        submitted.resolve();
        return receipt.promise;
      },
      10,
      { interruptTurn },
    );
    try {
      const pending = fromUser("@!target cancel while waiting");
      await submitted.promise;
      await host.cancelWake({ roomId, memberId });
      receipt.resolve(false);
      const res = await pending;
      expect(res.steerResults).toEqual([{ memberId, status: "queued" }]);
      expect(interruptTurn).not.toHaveBeenCalled();
      expect((await host.get({ roomId })).room?.pendingWakes ?? []).toEqual([]);
      // Next ordinary wake must not replay the cancelled steer (consistent with pause -> cancelWake).
      finish(() => GROUP_NO_REPLY_MARKER);
      await fromUser("new work after cancel");
      await vi.waitFor(() => expect(delivered[1]?.context).toContain("new work after cancel"));
      expect(delivered[1]?.context).not.toContain("cancel while waiting");
    } finally {
      receipt.resolve(false);
      host.close();
    }
  }

  // 2. Cross-host stop() on sibling host sharing roomLocks prevents Host A refusal from requeuing/interrupting.
  {
    const submitted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<boolean>();
    const interruptTurn = vi.fn(async () => undefined);
    const { host, store, roomLocks, roomId, memberId, fromUser } = await workingGroup(
      (beforeSend) => {
        beforeSend();
        submitted.resolve();
        return receipt.promise;
      },
      10,
      { interruptTurn },
    );
    const sibling = createGroupUnitHost(store, { roomLocks });
    try {
      const pending = fromUser("@!target stopped by sibling");
      await submitted.promise;
      await sibling.host.stop({ roomId });
      receipt.resolve(false);
      await pending;
      expect(interruptTurn).not.toHaveBeenCalled();
      expect((await host.get({ roomId })).room?.pendingWakes ?? []).toEqual([]);
    } finally {
      receipt.resolve(false);
      sibling.host.close();
      host.close();
    }
  }

  // 3. Cross-host rebindMember on sibling host prevents stale confirmation from advancing the new thread's cursor.
  {
    const submitted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<boolean>();
    const { host, store, roomLocks, roomId, memberId, fromUser } = await workingGroup(
      (beforeSend) => {
        beforeSend();
        submitted.resolve();
        return receipt.promise;
      },
    );
    const sibling = createGroupUnitHost(store, { roomLocks });
    const replacementThread = hostThreadIdSchema.parse("thread-rebound-replacement");
    sibling.knownThreads.set(replacementThread, {
      threadId: replacementThread,
      harnessId: harnessIdSchema.parse("pi"),
    });
    // Keep replacementThread busy so sibling does not immediately auto-deliver #2 before we assert.
    sibling.activeTurns.set(replacementThread, "busy-replacement-turn");
    try {
      const pending = fromUser("@!target stale confirmation after rebind");
      await submitted.promise;
      await sibling.host.rebindMember({
        roomId,
        memberId,
        threadId: replacementThread,
        redeliverFrom: 2,
      });
      receipt.resolve(true);
      await pending;
      const room = (await host.get({ roomId })).room;
      const rebound = room?.members.find((m) => m.memberId === memberId);
      expect(rebound?.threadId).toBe(replacementThread);
      expect(sibling.delivered).toEqual([]);
      expect(rebound?.lastDeliveredSeq).toBe(1);
    } finally {
      receipt.resolve(true);
      sibling.host.close();
      host.close();
    }
  }

  // 4. Muting a member or deleting the room during pre-send capability check vetoes native send,
  //    and deleting the room rejects instead of returning a stale room snapshot.
  {
    const gateMute = Promise.withResolvers<void>();
    const nativeSent = vi.fn();
    const { host, roomId, memberId, fromUser } = await workingGroup(async (beforeSend) => {
      await gateMute.promise;
      beforeSend();
      nativeSent();
      return true;
    });
    try {
      const pending = fromUser("@!target muted before send");
      const muted = await host.updateMember({ roomId, memberId, status: "muted" });
      expect(muted.member.steeredSeqs ?? []).not.toContain(2);
      gateMute.resolve();
      const res = await pending;
      expect(nativeSent).not.toHaveBeenCalled();
      expect(res.steerResults).toEqual([{ memberId, status: "queued" }]);
      expect(
        (await host.get({ roomId })).room?.members.find((m) => m.memberId === memberId)
          ?.steeredSeqs ?? [],
      ).toEqual([]);
    } finally {
      gateMute.resolve();
      host.close();
    }
  }
  // Cross-host removeMember invalidates unsent local steers immediately on save before async draft cleanup.
  {
    const gateRemove = Promise.withResolvers<void>();
    const cleanupStarted = Promise.withResolvers<void>();
    const cleanupGate = Promise.withResolvers<void>();
    const nativeSent = vi.fn();
    const { host, store, roomLocks, roomId, memberId, fromUser } = await workingGroup(
      async (beforeSend) => {
        await gateRemove.promise;
        beforeSend();
        nativeSent();
        return true;
      },
    );
    const sibling = createGroupUnitHost(store, {
      roomLocks,
      discardUnstartedThread: async () => {
        cleanupStarted.resolve();
        await cleanupGate.promise;
        return true;
      },
    });
    try {
      const pending = fromUser("@!target removed during cleanup");
      const removing = sibling.host.removeMember({ roomId, memberId });
      await cleanupStarted.promise;
      // Release capability check while sibling is STILL blocked inside discardUnstartedThread;
      // invalidation must already have fired on #save so native send is vetoed immediately.
      gateRemove.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      expect(nativeSent).not.toHaveBeenCalled();
      cleanupGate.resolve();
      await removing;
      const res = await pending;
      expect(nativeSent).not.toHaveBeenCalled();
      expect(res.steerResults).toEqual([{ memberId, status: "queued" }]);
    } finally {
      gateRemove.resolve();
      cleanupGate.resolve();
      sibling.host.close();
      host.close();
    }
  }
  {
    const gateDelete = Promise.withResolvers<void>();
    const nativeSent = vi.fn();
    const { host, roomId, fromUser } = await workingGroup(async (beforeSend) => {
      await gateDelete.promise;
      beforeSend();
      nativeSent();
      return true;
    });
    try {
      const pending = fromUser("@!target deleted before send");
      await host.delete({ roomId });
      gateDelete.resolve();
      await expect(pending).rejects.toThrow(/Group Room not found/u);
      expect(nativeSent).not.toHaveBeenCalled();
    } finally {
      gateDelete.resolve();
      host.close();
    }
  }

  // 5. Pause after send reports unconfirmed immediately, while late confirmation still advances lastDeliveredSeq.
  {
    const submitted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<boolean>();
    const { host, roomId, memberId, fromUser } = await workingGroup((beforeSend) => {
      beforeSend();
      submitted.resolve();
      return receipt.promise;
    });
    try {
      const pending = fromUser("@!target late confirm after pause");
      await submitted.promise;
      await host.update({ roomId, relayPaused: true });
      const res = await pending;
      expect(res.steerResults).toEqual([{ memberId, status: "unconfirmed" }]);
      receipt.resolve(true);
      await vi.waitFor(async () => {
        const room = (await host.get({ roomId })).room;
        expect(room?.members.find((m) => m.memberId === memberId)?.lastDeliveredSeq).toBe(2);
      });
    } finally {
      receipt.resolve(true);
      host.close();
    }
  }

  // 6. Storage read failure during advanceConfirmedSteerCursor does not fail an already-posted, confirmed steer.
  {
    const diagnosed: unknown[] = [];
    const submitted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<boolean>();
    const { host, store, roomId, memberId, fromUser } = await workingGroup(
      (beforeSend) => {
        beforeSend();
        submitted.resolve();
        return receipt.promise;
      },
      10,
      { diagnose: (error) => diagnosed.push(error) },
    );
    try {
      const pending = fromUser("@!target cursor read fails");
      await submitted.promise;
      vi.spyOn(store, "readGroupMessages").mockRejectedValueOnce(
        new Error("transient read failure"),
      );
      receipt.resolve(true);
      const res = await pending;
      expect(res.steerResults).toEqual([{ memberId, status: "inserted" }]);
      expect(res.room.members.find((m) => m.memberId === memberId)?.steeredSeqs).toContain(
        res.message.seq,
      );
      expect(diagnosed).toHaveLength(1);
      // Confirm message was persisted and not rolled back.
      const latest = (await store.readGroupMessages(roomId, {})).messages;
      expect(latest.some((m) => m.seq === res.message.seq)).toBe(true);
    } finally {
      receipt.resolve(true);
      host.close();
    }
  }

  // 7. A slow steer exceeding steerRpcWaitMs returns the saved message with a refreshed room
  //    snapshot (preserving concurrent metadata updates like rename) before outer RPC timeout
  //    and still completes cursor advancement & receipt exposure in the background.
  {
    const submitted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<boolean>();
    const { host, roomId, memberId, fromUser } = await workingGroup(
      (beforeSend) => {
        beforeSend();
        submitted.resolve();
        return receipt.promise;
      },
      10,
      { steerRpcWaitMs: 60 },
    );
    try {
      const pending = fromUser("@!target very long tool step");
      await submitted.promise;
      await host.update({ roomId, title: "Renamed During Steer Wait" });
      const res = await pending;
      expect(res.message.seq).toBe(2);
      expect(res.steerResults).toBeUndefined();
      expect(res.room.title).toBe("Renamed During Steer Wait");
      // Still masked while confirmation is pending in background.
      expect(
        (await host.get({ roomId })).room?.members.find((m) => m.memberId === memberId)
          ?.steeredSeqs ?? [],
      ).not.toContain(2);
      receipt.resolve(true);
      await vi.waitFor(async () => {
        const member = (await host.get({ roomId })).room?.members.find(
          (m) => m.memberId === memberId,
        );
        expect(member?.lastDeliveredSeq).toBe(2);
        expect(member?.steeredSeqs).toContain(2);
      });
    } finally {
      receipt.resolve(true);
      host.close();
    }
  }
  // Same snapshot refresh for steerWake RPC wait timeout.
  {
    const submitted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<boolean>();
    const { host, roomId, memberId, fromUser } = await workingGroup(
      (beforeSend) => {
        beforeSend();
        submitted.resolve();
        return receipt.promise;
      },
      10,
      { steerRpcWaitMs: 60 },
    );
    try {
      const queued = await fromUser("queued for wake timeout");
      const pendingWake = host.steerWake({
        roomId,
        memberId,
        triggerSeq: queued.message.seq,
      });
      await submitted.promise;
      await host.update({ roomId, title: "Renamed During Wake Wait" });
      const res = await pendingWake;
      expect(res.steered).toBe(false);
      expect(res.status).toBe("queued");
      expect(res.room.title).toBe("Renamed During Wake Wait");
      receipt.resolve(true);
      await vi.waitFor(async () => {
        const member = (await host.get({ roomId })).room?.members.find(
          (m) => m.memberId === memberId,
        );
        expect(member?.steeredSeqs).toContain(queued.message.seq);
      });
    } finally {
      receipt.resolve(true);
      host.close();
    }
  }

  // 8. Definite refusal with transient getRoom EIO still requeues the wake so the message is not lost.
  {
    const diagnosed: unknown[] = [];
    const submitted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<boolean>();
    const { host, store, roomId, memberId, fromUser, finish, delivered } = await workingGroup(
      (beforeSend) => {
        beforeSend();
        submitted.resolve();
        return receipt.promise;
      },
      10,
      { diagnose: (error) => diagnosed.push(error) },
    );
    try {
      const pending = fromUser("@!target refused during getRoom EIO");
      await submitted.promise;
      vi.spyOn(store, "getGroupRoom").mockRejectedValueOnce(new Error("EIO"));
      receipt.resolve(false);
      const res = await pending;
      expect(res.steerResults).toEqual([{ memberId, status: "queued" }]);
      expect(diagnosed).toHaveLength(1);
      expect((await host.get({ roomId })).room?.pendingWakes).toMatchObject([
        { memberId, triggerSeq: res.message.seq },
      ]);
      finish(() => GROUP_NO_REPLY_MARKER);
      await vi.waitFor(() => expect(delivered[1]?.context).toContain("refused during getRoom EIO"));
    } finally {
      receipt.resolve(false);
      host.close();
    }
  }

  // 9. Pause -> late definite refusal with transient getRoom EIO still requeues wake so the message is not lost.
  {
    const diagnosed: unknown[] = [];
    const submitted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<boolean>();
    const { host, store, roomId, memberId, fromUser, finish, delivered } = await workingGroup(
      (beforeSend) => {
        beforeSend();
        submitted.resolve();
        return receipt.promise;
      },
      10,
      { diagnose: (error) => diagnosed.push(error) },
    );
    try {
      const pending = fromUser("@!target paused refusal during getRoom EIO");
      await submitted.promise;
      await host.update({ roomId, relayPaused: true });
      const res = await pending;
      expect(res.steerResults).toEqual([{ memberId, status: "unconfirmed" }]);
      vi.spyOn(store, "getGroupRoom").mockRejectedValueOnce(new Error("EIO"));
      receipt.resolve(false);
      await vi.waitFor(() => expect(diagnosed).toHaveLength(1));
      await vi.waitFor(async () =>
        expect((await host.get({ roomId })).room?.pendingWakes).toMatchObject([
          { memberId, triggerSeq: res.message.seq },
        ]),
      );
      finish(() => GROUP_NO_REPLY_MARKER);
      await vi.waitFor(() =>
        expect(delivered[1]?.context).toContain("paused refusal during getRoom EIO"),
      );
    } finally {
      receipt.resolve(false);
      host.close();
    }
  }

  // 10. Deleting the room after native send + hitting steerRpcWaitMs still rejects instead of returning a stale room.
  {
    const submitted = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<boolean>();
    const { host, roomId, fromUser } = await workingGroup(
      (beforeSend) => {
        beforeSend();
        submitted.resolve();
        return receipt.promise;
      },
      10,
      { steerRpcWaitMs: 25 },
    );
    try {
      const pending = fromUser("@!target deleted after send then wait timeout");
      await submitted.promise;
      await host.delete({ roomId });
      await expect(pending).rejects.toThrow(/Group Room not found/u);
    } finally {
      receipt.resolve(true);
      host.close();
    }
  }
});

it("auto-posts non-flight background turns to the most recent sticky room and honors silence, failures, multi-room switching, clearStickyReply, stop, and member invalidation", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const { host, activeTurns, knownThreads, delivered } = createGroupUnitHost(fixture.mappingStore);

  try {
    const { room: roomA } = await host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" },
        { kind: "harness", harnessId: "pi", handle: "beta", displayName: "Beta" },
      ],
    });
    const [alphaA, betaA] = roomA.members;

    const { room: roomB } = await host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "existing", threadId: alphaA!.threadId, handle: "alpha", displayName: "Alpha" },
      ],
    });
    const [alphaB] = roomB.members;

    // 1. Room A wakes Alpha -> normal flight finishes -> binds sticky to Room A.
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alphaA!.memberId)} monitor task`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    const initialTurn = delivered[0]!;
    activeTurns.delete(alphaA!.threadId);
    host.turnCompleted(alphaA!.threadId, initialTurn.turnId, () => "Started background monitor");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(2),
    );

    // 2. Subsequent non-flight background turn auto-posts to Room A and wakes @Beta (hopCount: 0 -> hop 1).
    host.turnCompleted(alphaA!.threadId, "bg-turn-1", () => "Watch finished! @Beta please review", {
      status: "completed",
    });
    // Duplicate turnCompleted for the same turnId must be strictly idempotent.
    host.turnCompleted(alphaA!.threadId, "bg-turn-1", () => "Watch finished! @Beta please review", {
      status: "completed",
    });
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(3),
    );
    const bgMsg = (await host.read({ roomId: roomA.roomId })).messages.at(-1)!;
    expect(bgMsg).toMatchObject({
      senderType: "agent",
      senderMemberId: alphaA!.memberId,
      sourceTurnId: "bg-turn-1",
      hopCount: 0,
      mentionedMemberIds: [betaA!.memberId],
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    expect(delivered[1]!.threadId).toBe(betaA!.threadId);
    activeTurns.delete(betaA!.threadId);
    host.turnCompleted(betaA!.threadId, delivered[1]!.turnId, () => GROUP_NO_REPLY_MARKER);

    // 3. Non-flight [[NO_REPLY]], failed, interrupted, and cancelled background turns stay silent (no failure notices).
    host.turnCompleted(alphaA!.threadId, "bg-silent", () => GROUP_NO_REPLY_MARKER, {
      status: "completed",
    });
    host.turnCompleted(alphaA!.threadId, "bg-failed", () => "should not post", {
      status: "failed",
      errorMessage: "background timer fault",
    });
    host.turnCompleted(alphaA!.threadId, "bg-interrupted", () => "should not post", {
      status: "interrupted",
    });
    host.turnCompleted(alphaA!.threadId, "bg-cancelled", () => "should not post", {
      status: "cancelled",
    });
    await new Promise((r) => setTimeout(r, 40));
    expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(3);
    expect((await host.read({ roomId: roomB.roomId })).messages).toHaveLength(0);

    // 4. Room B wakes Alpha -> sticky switches cleanly from Room A to Room B.
    await host.post({
      roomId: roomB.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alphaB!.memberId)} switch to room B`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(3));
    const roomBTurn = delivered[2]!;
    activeTurns.delete(alphaA!.threadId);
    host.turnCompleted(alphaA!.threadId, roomBTurn.turnId, () => "On Room B now");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomB.roomId })).messages).toHaveLength(2),
    );

    host.turnCompleted(alphaA!.threadId, "bg-turn-room-b", () => "Room B background update", {
      status: "completed",
    });
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomB.roomId })).messages).toHaveLength(3),
    );
    expect((await host.read({ roomId: roomB.roomId })).messages.at(-1)?.content).toBe(
      "Room B background update",
    );
    expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(3);

    // 5. clearStickyReply detaches Alpha -> private 1:1 reply must NOT leak into Room A or Room B.
    host.clearStickyReply(alphaA!.threadId);
    host.turnCompleted(alphaA!.threadId, "private-turn-1", () => "Secret 1:1 reply", {
      status: "completed",
    });
    await new Promise((r) => setTimeout(r, 40));
    expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(3);
    expect((await host.read({ roomId: roomB.roomId })).messages).toHaveLength(3);

    // 6. Re-bind to Room A, then stop Room A -> old background turn must be blocked by stopGeneration.
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alphaA!.memberId)} start round 2`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(4));
    activeTurns.delete(alphaA!.threadId);
    host.turnCompleted(alphaA!.threadId, delivered[3]!.turnId, () => "Working on round 2");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(5),
    );

    await host.stop({ roomId: roomA.roomId });
    host.turnCompleted(alphaA!.threadId, "bg-after-stop", () => "Stale post after stop", {
      status: "completed",
    });
    await new Promise((r) => setTimeout(r, 40));
    expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(5);

    // 7. Re-bind to Room A, then mute -> blocked; rebind -> old thread blocked.
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alphaA!.memberId)} start round 3`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(5));
    activeTurns.delete(alphaA!.threadId);
    host.turnCompleted(alphaA!.threadId, delivered[4]!.turnId, () => "Round 3 ack");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(7),
    );

    await host.updateMember({
      roomId: roomA.roomId,
      memberId: alphaA!.memberId,
      status: "muted",
    });
    host.turnCompleted(alphaA!.threadId, "bg-while-muted", () => "Should not post while muted", {
      status: "completed",
    });
    await new Promise((r) => setTimeout(r, 40));
    expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(7);

    // Unmute, re-bind via wake, then rebindMember to a fresh thread -> old thread must not post.
    await host.updateMember({
      roomId: roomA.roomId,
      memberId: alphaA!.memberId,
      status: "active",
    });
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alphaA!.memberId)} round 4`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(6));
    activeTurns.delete(alphaA!.threadId);
    host.turnCompleted(alphaA!.threadId, delivered[5]!.turnId, () => "Round 4 ack");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(9),
    );

    const replacementThreadId = hostThreadIdSchema.parse("thread-rebound-new");
    knownThreads.set(replacementThreadId, {
      threadId: replacementThreadId,
      harnessId: harnessIdSchema.parse("pi"),
    });
    await host.rebindMember({
      roomId: roomA.roomId,
      memberId: alphaA!.memberId,
      threadId: replacementThreadId,
    });
    host.turnCompleted(alphaA!.threadId, "bg-after-rebind", () => "Stale old thread output", {
      status: "completed",
    });
    await new Promise((r) => setTimeout(r, 40));
    expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(9);

    // The replacement Thread must have a live sticky binding of its own before the reset, otherwise
    // "late output stays out" would pass even if reset never cleared an existing binding.
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alphaA!.memberId)} round 5`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(7));
    activeTurns.delete(replacementThreadId);
    host.turnCompleted(replacementThreadId, delivered[6]!.turnId, () => "Round 5 ack");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(11),
    );
    host.turnCompleted(
      replacementThreadId,
      "bg-replacement-sticky",
      () => "Sticky on replacement",
      {
        status: "completed",
      },
    );
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(12),
    );

    // An in-place session reset detaches the replaced Thread and drops its established sticky
    // binding: late output from the replaced Thread no longer reaches the room.
    const reset = await host.resetMember({
      roomId: roomA.roomId,
      memberId: alphaA!.memberId,
    });
    expect(reset).toMatchObject({
      previousThreadId: replacementThreadId,
      member: { memberId: alphaA!.memberId, handle: "alpha" },
    });
    host.turnCompleted(
      replacementThreadId,
      "bg-after-reset",
      () => "Stale replaced thread output",
      { status: "completed" },
    );
    await new Promise((r) => setTimeout(r, 40));
    const afterReset = await host.read({ roomId: roomA.roomId });
    expect(afterReset.messages).toHaveLength(12);
    expect((await host.get({ roomId: roomA.roomId })).room?.members[0]?.threadId).toBe(
      reset.member.threadId,
    );
  } finally {
    host.close();
  }
});

it("deduplicates background turnCompleted when postFromCli already posted for the same turnId", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const { host, activeTurns, delivered } = createGroupUnitHost(fixture.mappingStore);

  try {
    const { room: roomA } = await host.create({
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" }],
    });
    const [alpha] = roomA.members;
    const { room: roomB } = await host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "existing", threadId: alpha!.threadId, handle: "alpha", displayName: "Alpha" },
      ],
    });

    // Bind sticky to Room A.
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} run job`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(alpha!.threadId, delivered[0]!.turnId, () => "Job started");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(2),
    );

    // Case 1: Background turn posts to Room A via CLI (same turnId), then turnCompleted fires with wrap-up text -> no double-post.
    activeTurns.set(alpha!.threadId, "bg-cli-turn-1");
    await host.postFromCli(
      { roomId: roomA.roomId, content: "Background job finished via CLI" },
      [],
      alpha!.threadId,
    );
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(
      alpha!.threadId,
      "bg-cli-turn-1",
      () => "I already posted the result to the group.",
      { status: "completed" },
    );
    await new Promise((r) => setTimeout(r, 40));
    const roomAMsgs = (await host.read({ roomId: roomA.roomId })).messages;
    expect(roomAMsgs).toHaveLength(3);
    expect(roomAMsgs[2]?.content).toBe("Background job finished via CLI");
    expect(roomAMsgs[2]?.sourceTurnId).toBe("bg-cli-turn-1");

    // Case 2: CLI post to Room B during a Room-A-sticky background turn does NOT suppress Room A auto-reply.
    activeTurns.set(alpha!.threadId, "bg-cli-turn-2");
    await host.postFromCli(
      { roomId: roomB.roomId, content: "Cross-room heads-up" },
      [],
      alpha!.threadId,
    );
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(alpha!.threadId, "bg-cli-turn-2", () => "Room A still gets its update", {
      status: "completed",
    });
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(4),
    );
    expect((await host.read({ roomId: roomA.roomId })).messages[3]?.content).toBe(
      "Room A still gets its update",
    );
  } finally {
    host.close();
  }
});

it("applies restart fallback only for un-detached single-room pure group members (showInSidebar === false)", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const first = createGroupUnitHost(fixture.mappingStore);
  const existingThreadId = hostThreadIdSchema.parse("thread-existing-sidebar");
  first.knownThreads.set(existingThreadId, {
    threadId: existingThreadId,
    harnessId: harnessIdSchema.parse("pi"),
  });

  let room1Id: string;
  let pureThreadId: string;
  let detachedPureThreadId: string;
  let sharedPureThreadId: string;

  try {
    const { room: room1 } = await first.host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "harness", harnessId: "pi", handle: "pure1", displayName: "PureOne" },
        { kind: "harness", harnessId: "pi", handle: "pure2", displayName: "PureTwo" },
        { kind: "harness", harnessId: "pi", handle: "shared", displayName: "Shared" },
        {
          kind: "existing",
          threadId: existingThreadId,
          handle: "attached",
          displayName: "Attached",
        },
      ],
    });
    room1Id = room1.roomId;
    pureThreadId = room1.members[0]!.threadId;
    detachedPureThreadId = room1.members[1]!.threadId;
    sharedPureThreadId = room1.members[2]!.threadId;

    // Only the current second-room binding makes a background reply ambiguous.
    const { room: second } = await first.host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "existing", threadId: pureThreadId, handle: "shared", displayName: "Shared" },
      ],
    });
    const rebound = await first.host.rebindMember({
      roomId: second.roomId,
      memberId: second.members[0]!.memberId,
      threadId: sharedPureThreadId,
    });
    expect(rebound.member.formerThreadIds).toEqual([pureThreadId]);

    // Wake all members in room1 once so lastDeliveredSeq > 0.
    await first.host.post({ roomId: room1Id, content: "initialize", mentionAll: true });
    await vi.waitFor(() => expect(first.delivered).toHaveLength(4));
    for (const item of first.delivered) {
      first.activeTurns.delete(item.threadId);
      first.host.turnCompleted(item.threadId, item.turnId, () => GROUP_NO_REPLY_MARKER);
    }
    await vi.waitFor(async () => {
      const current = (await first.host.get({ roomId: room1Id })).room!;
      expect(current.members.every((m) => m.lastDeliveredSeq === 1)).toBe(true);
    });
  } finally {
    first.host.close();
  }

  // Simulate Host restart: fresh GroupRoomHost over the same persisted store (empty in-memory maps).
  const restarted = createGroupUnitHost(fixture.mappingStore);
  try {
    // 1. Single-room pure member (showInSidebar === false) falls back cleanly after restart.
    restarted.host.turnCompleted(pureThreadId, "post-restart-bg-1", () => "Survived restart!", {
      status: "completed",
    });
    await vi.waitFor(async () =>
      expect((await restarted.host.read({ roomId: room1Id })).messages).toHaveLength(2),
    );
    expect((await restarted.host.read({ roomId: room1Id })).messages[1]).toMatchObject({
      senderThreadId: pureThreadId,
      sourceTurnId: "post-restart-bg-1",
      content: "Survived restart!",
    });

    // 2. User opens pure2 via 1:1 after restart (clearStickyReply) -> MUST NOT fall back or leak!
    restarted.host.clearStickyReply(detachedPureThreadId);
    restarted.host.turnCompleted(
      detachedPureThreadId,
      "post-restart-1to1",
      () => "Private 1:1 reply after restart",
      { status: "completed" },
    );

    // 3. Multi-room member & attached existing 1:1 thread (showInSidebar: true) MUST NOT fall back!
    restarted.host.turnCompleted(sharedPureThreadId, "post-restart-multi", () => "Ambiguous", {
      status: "completed",
    });
    restarted.host.turnCompleted(existingThreadId, "post-restart-existing", () => "Private 1:1", {
      status: "completed",
    });

    await new Promise((r) => setTimeout(r, 40));
    expect((await restarted.host.read({ roomId: room1Id })).messages).toHaveLength(2);
  } finally {
    restarted.host.close();
  }
});

it("preserves sticky across AUTOMATIC_THREAD_DELIVERY and clears sticky on direct UI turn/start or manual thread send for both External and Official members", async () => {
  let delegationApi: DelegationControlApi | null = null;
  const fixture = createFixture({
    onDelegationApi: (api) => {
      delegationApi = api;
      return () => {
        delegationApi = null;
      };
    },
  });
  fixtures.push(fixture);
  await fixture.ready;

  const call = async (method: string, params: JsonObject = {}) => {
    const response = await fixture.host.handleClientRequest(method, params);
    if ("error" in response) throw new Error(response.error.message);
    return response.result;
  };
  const post = async (roomId: string, content: string) =>
    groupsPostMessageResultSchema.parse(
      await call(GROUPS_POST_MESSAGE_METHOD, { roomId, content }),
    );
  const read = async (roomId: string) =>
    groupsReadMessagesResultSchema.parse(await call(GROUPS_READ_MESSAGES_METHOD, { roomId }))
      .messages;

  const officialRequests: JsonObject[] = [];
  const nextOfficialRequest = async (expectedMethod: string) => {
    for (;;) {
      const request = await readJsonLine(fixture.official.stdin);
      officialRequests.push(request);
      if (request.method === expectedMethod) return request;
    }
  };
  const nativeReply = async (expectedMethod: string, result: JsonObject) => {
    const request = await nextOfficialRequest(expectedMethod);
    writeRequest(fixture.official.stdout, { id: requiredMessageId(request), result });
    return request;
  };

  // Initialize official Codex mock.
  writeRequest(fixture.desktopInput, {
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "desktop", version: "1" }, capabilities: {} },
  });
  await nativeReply("initialize", { userAgent: "codex-fake" });
  await fixture.collector.waitFor((message) => requestId(message, 1));
  writeRequest(fixture.desktopInput, { method: "initialized", params: {} });

  const officialThreadId = "official-sticky-member";
  const creating = call(GROUPS_CREATE_METHOD, {
    defaultCwd: "/synthetic",
    members: [
      { kind: "harness", harnessId: "pi", handle: "ext", displayName: "ExtMember" },
      {
        kind: "existing",
        threadId: officialThreadId,
        handle: "codex",
        displayName: "CodexMember",
      },
    ],
  });
  await nativeReply("thread/read", {
    thread: { id: officialThreadId, preview: "existing", cwd: "/synthetic" },
  });
  const room = groupsCreateResultSchema.parse(await creating).room;
  const [extMember, officialMember] = room.members;
  const extSession = fixture.adapter.sessions[0]!;

  // --- A. External Harness member ---
  // 1. Group wake binds sticky to room.
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("ExtMember", extMember!.memberId)} start work`,
  );
  const extGroupStart = await fixture.collector.waitFor((message) => {
    const params = messageParams(message);
    return message.method === "turn/started" && params.threadId === extMember!.threadId;
  });
  const extGroupTurnId = String((messageParams(extGroupStart).turn as JsonObject).id);
  extSession.appendText("Ext initial reply");
  extSession.succeedTurn();
  await fixture.collector.waitFor((message) =>
    turnEvent(message, "turn/completed", extGroupTurnId),
  );
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(2));

  // 2. AUTOMATIC_THREAD_DELIVERY (watch callback) must preserve sticky and auto-post back to group.
  const autoExtSend = await delegationApi!.send({
    [AUTOMATIC_THREAD_DELIVERY]: true,
    threadId: extMember!.threadId,
    message: "[watch callback] child finished",
  });
  extSession.appendText("Ext watch callback summary");
  extSession.succeedTurn();
  await fixture.collector.waitFor((message) =>
    turnEvent(message, "turn/completed", autoExtSend.turnId),
  );
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(3));
  expect((await read(room.roomId)).at(-1)).toMatchObject({
    senderMemberId: extMember!.memberId,
    sourceTurnId: autoExtSend.turnId,
    content: "Ext watch callback summary",
  });

  // 3a. Autonomous streaming background turn (Claude Code / Pi path: turn.autonomous.started).
  const autonomousTurnId = hostTurnIdSchema.parse("autonomous-bg-turn-1");
  const autonomousItemId = hostItemIdSchema.parse("autonomous-bg-item-1");
  extSession.emitEvent({
    type: "turn.autonomous.started",
    turnId: autonomousTurnId,
    input: [{ type: "text", text: "<SYSTEM_MESSAGE>timer wake</SYSTEM_MESSAGE>" }],
  });
  extSession.emitEvent({ type: "turn.started", turnId: autonomousTurnId });
  const autonomousItem = {
    type: "agentMessage" as const,
    itemId: autonomousItemId,
    text: "Ext autonomous timer news",
  };
  extSession.emitEvent({
    type: "item.started",
    turnId: autonomousTurnId,
    item: autonomousItem,
  });
  extSession.emitEvent({
    type: "item.completed",
    turnId: autonomousTurnId,
    snapshot: {
      item: autonomousItem,
      outcome: { status: "succeeded" },
    },
  });
  extSession.emitEvent({
    type: "turn.completed",
    turnId: autonomousTurnId,
    nativeTurnRef: {
      harnessId: extSession.harnessId,
      nativeSessionId: extSession.state.nativeRef!.nativeSessionId,
      nativeTurnKey: "pi-autonomous-1",
      formatVersion: 1,
    },
    outcome: { status: "succeeded" },
  });
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(4));
  expect((await read(room.roomId)).at(-1)).toMatchObject({
    senderMemberId: extMember!.memberId,
    sourceTurnId: autonomousTurnId,
    content: "Ext autonomous timer news",
  });

  // 3b. Autonomous settled snapshot turn (Antigravity path: turn.autonomous.completed).
  extSession.emitEvent({
    type: "turn.autonomous.completed",
    snapshot: {
      nativeTurnRef: {
        harnessId: extSession.harnessId,
        nativeSessionId: extSession.state.nativeRef!.nativeSessionId,
        nativeTurnKey: "agy-wake-1",
        formatVersion: 1,
      },
      input: [],
      items: [
        {
          item: {
            type: "agentMessage",
            itemId: hostItemIdSchema.parse("agy-wake-reply-1"),
            text: "AGY timer wake summary",
          },
          outcome: { status: "succeeded" },
        },
      ],
      outcome: { status: "unknown", reason: "Native stop reason is not recorded" },
    },
  });
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(5));
  const agyWakeMessage = (await read(room.roomId)).at(-1);
  expect(agyWakeMessage).toMatchObject({
    senderMemberId: extMember!.memberId,
    content: "AGY timer wake summary",
  });
  const agyWakeTurnId = agyWakeMessage?.sourceTurnId;

  // 4. Manual (non-automatic) thread send clears sticky -> reply stays private!
  const manualExtSend = await delegationApi!.send({
    threadId: extMember!.threadId,
    message: "Direct manual thread send",
  });
  extSession.appendText("Private manual send reply");
  extSession.succeedTurn();
  await fixture.collector.waitFor((message) =>
    turnEvent(message, "turn/completed", manualExtSend.turnId),
  );
  await new Promise((r) => setTimeout(r, 40));
  expect(await read(room.roomId)).toHaveLength(5);

  // 5. Re-bind via group wake, then direct UI turn/start clears sticky -> private 1:1 reply NEVER leaks!
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("ExtMember", extMember!.memberId)} rebind sticky`,
  );
  const extGroupStart2 = await fixture.collector.waitFor((message) => {
    const params = messageParams(message);
    const id = (params.turn as JsonObject | undefined)?.id;
    return (
      message.method === "turn/started" &&
      params.threadId === extMember!.threadId &&
      typeof id === "string" &&
      id !== extGroupTurnId &&
      id !== autoExtSend.turnId &&
      id !== autonomousTurnId &&
      id !== manualExtSend.turnId &&
      id !== (agyWakeTurnId ?? "")
    );
  });
  const extGroupTurnId2 = String((messageParams(extGroupStart2).turn as JsonObject).id);
  extSession.appendText("Ext rebound");
  extSession.succeedTurn();
  await fixture.collector.waitFor((message) =>
    turnEvent(message, "turn/completed", extGroupTurnId2),
  );
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(7));

  writeRequest(fixture.desktopInput, {
    id: 201,
    method: "turn/start",
    params: { threadId: extMember!.threadId, input: [{ type: "text", text: "1:1 chat in UI" }] },
  });
  const uiReply = await fixture.collector.waitFor((message) => requestId(message, 201));
  const uiTurnId = String(((uiReply.result as JsonObject).turn as JsonObject).id);
  extSession.appendText("Private UI 1:1 reply");
  extSession.succeedTurn();
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", uiTurnId));
  await new Promise((r) => setTimeout(r, 40));
  expect(await read(room.roomId)).toHaveLength(7);

  // 6. Queued 1:1 follow-up during an active group turn: group turn finishes via flight,
  //    then queued 1:1 turn auto-starts and clears sticky -> private queued reply NEVER leaks!
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("ExtMember", extMember!.memberId)} active group turn`,
  );
  const extGroupStart3 = await fixture.collector.waitFor((message) => {
    const params = messageParams(message);
    const id = (params.turn as JsonObject | undefined)?.id;
    return (
      message.method === "turn/started" &&
      params.threadId === extMember!.threadId &&
      typeof id === "string" &&
      id !== extGroupTurnId &&
      id !== autoExtSend.turnId &&
      id !== autonomousTurnId &&
      id !== manualExtSend.turnId &&
      id !== (agyWakeTurnId ?? "") &&
      id !== extGroupTurnId2 &&
      id !== uiTurnId
    );
  });
  const extGroupTurnId3 = String((messageParams(extGroupStart3).turn as JsonObject).id);
  const queuedReply = await call("turn/start", {
    threadId: extMember!.threadId,
    input: [{ type: "text", text: "Queued 1:1 follow-up" }],
    delivery: "queue",
  });
  expect(queuedReply).toMatchObject({ queued: true });
  extSession.appendText("Group turn 3 reply");
  extSession.succeedTurn();
  await fixture.collector.waitFor((message) =>
    turnEvent(message, "turn/completed", extGroupTurnId3),
  );
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(9));
  const queuedStart = await fixture.collector.waitFor((message) => {
    const params = messageParams(message);
    const id = (params.turn as JsonObject | undefined)?.id;
    return (
      message.method === "turn/started" &&
      params.threadId === extMember!.threadId &&
      typeof id === "string" &&
      id !== extGroupTurnId &&
      id !== autoExtSend.turnId &&
      id !== autonomousTurnId &&
      id !== manualExtSend.turnId &&
      id !== (agyWakeTurnId ?? "") &&
      id !== extGroupTurnId2 &&
      id !== uiTurnId &&
      id !== extGroupTurnId3
    );
  });
  const queuedTurnId = String((messageParams(queuedStart).turn as JsonObject).id);
  extSession.appendText("Private queued 1:1 reply");
  extSession.succeedTurn();
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", queuedTurnId));
  await new Promise((r) => setTimeout(r, 40));
  expect(await read(room.roomId)).toHaveLength(9);

  // --- B. Official Codex member ---
  // 1. Group wake binds sticky to room.
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("CodexMember", officialMember!.memberId)} check codex`,
  );
  await nativeReply("thread/resume", {
    thread: { id: officialThreadId, status: { type: "idle" } },
  });
  await nativeReply("turn/start", {
    turn: { id: "official-group-turn-1", status: "inProgress", items: [] },
  });
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: officialThreadId,
      turn: {
        id: "official-group-turn-1",
        status: "completed",
        items: [{ type: "agentMessage", text: "Codex group ack" }],
      },
    },
  });
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(11));

  // 2. AUTOMATIC_THREAD_DELIVERY to Official Codex preserves sticky -> auto-posts to group!
  const autoOfficialSendPromise = delegationApi!.send({
    [AUTOMATIC_THREAD_DELIVERY]: true,
    threadId: officialThreadId,
    message: "[watch callback] codex child done",
  });
  await nativeReply("thread/read", {
    thread: { id: officialThreadId, status: { type: "idle" }, turns: [] },
  });
  await nativeReply("thread/resume", {
    thread: { id: officialThreadId, status: { type: "idle" } },
  });
  await nativeReply("turn/start", {
    turn: { id: "official-watch-turn-1", status: "inProgress", items: [] },
  });
  await autoOfficialSendPromise;
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: officialThreadId,
      turn: {
        id: "official-watch-turn-1",
        status: "completed",
        items: [{ type: "agentMessage", text: "Codex watch callback summary" }],
      },
    },
  });
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(12));
  expect((await read(room.roomId)).at(-1)).toMatchObject({
    senderMemberId: officialMember!.memberId,
    sourceTurnId: "official-watch-turn-1",
    content: "Codex watch callback summary",
  });

  // 3. Direct UI turn/start to Official Codex clears sticky -> private 1:1 reply NEVER leaks!
  writeRequest(fixture.desktopInput, {
    id: 202,
    method: "turn/start",
    params: { threadId: officialThreadId, input: [{ type: "text", text: "Private codex 1:1" }] },
  });
  await nativeReply("turn/start", {
    turn: { id: "official-private-turn-1", status: "inProgress", items: [] },
  });
  await fixture.collector.waitFor((message) => requestId(message, 202));
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: officialThreadId,
      turn: {
        id: "official-private-turn-1",
        status: "completed",
        items: [{ type: "agentMessage", text: "Private codex reply must stay out of group" }],
      },
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  expect(await read(room.roomId)).toHaveLength(12);

  // 4. Re-bind Official Codex via group wake, then manual (non-automatic) delegation send clears sticky!
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("CodexMember", officialMember!.memberId)} rebind codex`,
  );
  await nativeReply("turn/start", {
    turn: { id: "official-group-turn-2", status: "inProgress", items: [] },
  });
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: officialThreadId,
      turn: {
        id: "official-group-turn-2",
        status: "completed",
        items: [{ type: "agentMessage", text: "Codex rebound" }],
      },
    },
  });
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(14));

  const manualOfficialSendPromise = delegationApi!.send({
    threadId: officialThreadId,
    message: "Manual direct codex thread send",
  });
  await nativeReply("thread/read", {
    thread: { id: officialThreadId, status: { type: "idle" }, turns: [] },
  });
  await nativeReply("thread/resume", {
    thread: { id: officialThreadId, status: { type: "idle" } },
  });
  await nativeReply("turn/start", {
    turn: { id: "official-manual-send-1", status: "inProgress", items: [] },
  });
  await manualOfficialSendPromise;
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: officialThreadId,
      turn: {
        id: "official-manual-send-1",
        status: "completed",
        items: [{ type: "agentMessage", text: "Manual codex send must stay private" }],
      },
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  expect(await read(room.roomId)).toHaveLength(14);

  // 5. Re-bind Official Codex via group wake, then /goal activation (thread/goal/set) clears sticky
  //    so subsequent autonomous goal turns NEVER leak into the group!
  await post(
    room.roomId,
    `${formatGroupMemberMentionLink("CodexMember", officialMember!.memberId)} rebind before goal`,
  );
  await nativeReply("turn/start", {
    turn: { id: "official-group-turn-3", status: "inProgress", items: [] },
  });
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: officialThreadId,
      turn: {
        id: "official-group-turn-3",
        status: "completed",
        items: [{ type: "agentMessage", text: "Codex rebound before goal" }],
      },
    },
  });
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(16));

  writeRequest(fixture.desktopInput, {
    id: 203,
    method: "thread/goal/set",
    params: { threadId: officialThreadId, objective: "Private 1:1 goal", status: "active" },
  });
  await nativeReply("thread/goal/set", {
    goal: { threadId: officialThreadId, objective: "Private 1:1 goal", status: "active" },
  });
  await fixture.collector.waitFor((message) => requestId(message, 203));
  writeRequest(fixture.official.stdout, {
    method: "turn/completed",
    params: {
      threadId: officialThreadId,
      turn: {
        id: "official-goal-turn-1",
        status: "completed",
        items: [{ type: "agentMessage", text: "Private goal turn must stay out of group" }],
      },
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  expect(await read(room.roomId)).toHaveLength(16);
});

it("routes sticky turn notifications to the bound room, preserves early background turns during startTurn, deduplicates turnless autonomous CLI posts, enforces maxAgentHops/leaderMode, and cleans up on forgetThread", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const activeTurns = new Map<string, string>();
  const delivered: Array<{ threadId: string; context: string; turnId: string }> = [];
  const notifications: Array<{
    threadId: string;
    turnId: string;
    roomId?: string;
    silent: boolean;
    failed?: boolean;
  }> = [];
  let seqTurn = 0;
  let holdStartTurn: (() => void) | undefined;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async ({ harnessId }) => ({
      threadId: hostThreadIdSchema.parse(`thread-l3-${++seqTurn}-${harnessId}`),
    }),
    startTurn: async (threadId, context, claimWake) => {
      if (holdStartTurn) {
        const gate = new Promise<void>((resolve) => {
          const prev = holdStartTurn;
          holdStartTurn = () => {
            prev?.();
            resolve();
          };
        });
        await gate;
      }
      if (!claimWake()) return null;
      const turnId = `turn-l3-${++seqTurn}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, context, turnId });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    changed: () => {},
    onTurnNotification: (event) => notifications.push(event),
    diagnose: () => {},
  });

  try {
    const { room } = await host.create({
      defaultCwd: "/synthetic",
      maxAgentHops: 1,
      members: [
        { kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" },
        { kind: "harness", harnessId: "pi", handle: "beta", displayName: "Beta" },
        { kind: "harness", harnessId: "pi", handle: "gamma", displayName: "Gamma" },
      ],
    });
    const [alpha, beta, gamma] = room.members;

    // Leader mode: Alpha is leader; Beta cannot directly relay to Gamma.
    await host.update({ roomId: room.roomId, leaderMemberId: alpha!.memberId });

    // 1. Bind Alpha and Beta to room.
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} ${formatGroupMemberMentionLink("Beta", beta!.memberId)} bind both`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    for (const item of delivered) {
      activeTurns.delete(item.threadId);
      host.turnCompleted(item.threadId, item.turnId, () => GROUP_NO_REPLY_MARKER);
    }
    await vi.waitFor(() => expect(notifications).toHaveLength(2));
    notifications.length = 0;

    // 2. Notification routing for sticky reply, [[NO_REPLY]], failed turn, and turnless CLI post.
    expect(host.classifyTurnNotification(alpha!.threadId, "sticky-notify-1")).toEqual({
      kind: "pending",
    });
    host.turnCompleted(alpha!.threadId, "sticky-notify-1", () => "Sticky news", {
      status: "completed",
    });
    await vi.waitFor(() =>
      expect(notifications).toContainEqual(
        expect.objectContaining({
          threadId: alpha!.threadId,
          turnId: "sticky-notify-1",
          roomId: room.roomId,
          silent: false,
        }),
      ),
    );

    expect(host.classifyTurnNotification(alpha!.threadId, "sticky-silent-1")).toEqual({
      kind: "pending",
    });
    host.turnCompleted(alpha!.threadId, "sticky-silent-1", () => GROUP_NO_REPLY_MARKER, {
      status: "completed",
    });
    await vi.waitFor(() =>
      expect(notifications).toContainEqual(
        expect.objectContaining({
          threadId: alpha!.threadId,
          turnId: "sticky-silent-1",
          roomId: room.roomId,
          silent: true,
        }),
      ),
    );

    expect(host.classifyTurnNotification(alpha!.threadId, "sticky-failed-1")).toEqual({
      kind: "pending",
    });
    host.turnCompleted(alpha!.threadId, "sticky-failed-1", () => "ignored", {
      status: "failed",
      errorMessage: "boom",
    });
    expect(notifications).toContainEqual(
      expect.objectContaining({
        threadId: alpha!.threadId,
        turnId: "sticky-failed-1",
        roomId: room.roomId,
        silent: true,
      }),
    );

    // Turnless CLI post (autonomous snapshot harness where activeTurn is null) deduplicates
    // the completing turn's wrap-up AND keeps the next autonomous turn working normally.
    await host.postFromCli(
      { roomId: room.roomId, content: "Posted via CLI during autonomous snapshot turn" },
      [],
      alpha!.threadId,
    );
    expect(host.classifyTurnNotification(alpha!.threadId, "agy-turnless-1")).toEqual({
      kind: "pending",
    });
    host.turnCompleted(
      alpha!.threadId,
      "agy-turnless-1",
      () => "Wrap-up text that must be deduplicated",
      { status: "completed" },
    );
    await vi.waitFor(() =>
      expect(notifications).toContainEqual(
        expect.objectContaining({
          threadId: alpha!.threadId,
          turnId: "agy-turnless-1",
          roomId: room.roomId,
          silent: false,
        }),
      ),
    );
    const msgsAfterTurnless = (await host.read({ roomId: room.roomId })).messages;
    expect(msgsAfterTurnless.at(-1)?.content).toBe(
      "Posted via CLI during autonomous snapshot turn",
    );

    // Next autonomous turn is NOT suppressed by the consumed turnless CLI marker.
    host.turnCompleted(alpha!.threadId, "agy-turnless-2", () => "Next tick update", {
      status: "completed",
    });
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: room.roomId })).messages.at(-1)?.content).toBe(
        "Next tick update",
      ),
    );

    // 3. Leader mode & maxAgentHops enforcement on sticky background turns:
    //    Non-leader Beta mentioning @Gamma must NOT wake Gamma (leader mode blocks peer relay).
    const deliveredBeforeBeta = delivered.length;
    host.turnCompleted(
      beta!.threadId,
      "beta-sticky-peer-mention",
      () => `Hey @${gamma!.displayName} look here`,
      { status: "completed" },
    );
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: room.roomId })).messages.at(-1)?.sourceTurnId).toBe(
        "beta-sticky-peer-mention",
      ),
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(delivered).toHaveLength(deliveredBeforeBeta);

    //    Leader Alpha mentioning @Beta consumes the 1-hop budget (wakes Beta);
    //    a second sticky background relay in the same humanEpoch trips maxAgentHops -> relayPaused!
    host.turnCompleted(
      alpha!.threadId,
      "alpha-sticky-hop-1",
      () => `@${beta!.displayName} task 1`,
      { status: "completed" },
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(deliveredBeforeBeta + 1));
    expect(delivered.at(-1)?.threadId).toBe(beta!.threadId);
    activeTurns.delete(beta!.threadId);
    host.turnCompleted(beta!.threadId, delivered.at(-1)!.turnId, () => GROUP_NO_REPLY_MARKER);

    host.turnCompleted(
      alpha!.threadId,
      "alpha-sticky-hop-2",
      () => `@${gamma!.displayName} task 2 exceeds budget`,
      { status: "completed" },
    );
    await vi.waitFor(async () =>
      expect((await host.get({ roomId: room.roomId })).room?.relayPaused).toBe(true),
    );
    expect(delivered).toHaveLength(deliveredBeforeBeta + 1);

    // 4. Early background turn completing while a new group wake is awaiting startTurn
    //    must NOT be silently dropped!
    let releaseStart: (() => void) | undefined;
    holdStartTurn = () => {};
    const postPromise = host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} wake while bg finishes`,
    });
    await postPromise;
    await new Promise((r) => setTimeout(r, 20));
    // Background turn completes while flight.turnId is still undefined!
    host.turnCompleted(
      alpha!.threadId,
      "bg-during-start-window",
      () => "Finished right during startTurn",
      { status: "completed" },
    );
    releaseStart = holdStartTurn;
    holdStartTurn = undefined;
    releaseStart?.();
    await vi.waitFor(async () =>
      expect(
        (await host.read({ roomId: room.roomId })).messages.some(
          (m) => m.sourceTurnId === "bg-during-start-window",
        ),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(delivered).toHaveLength(deliveredBeforeBeta + 2));
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(alpha!.threadId, delivered.at(-1)!.turnId, () => GROUP_NO_REPLY_MARKER);

    // 5. forgetThread cleans sticky state so a deleted thread never auto-posts.
    host.forgetThread(alpha!.threadId);
    expect(host.classifyTurnNotification(alpha!.threadId, "post-delete-turn")).toEqual({
      kind: "none",
    });
    const countBeforeForget = (await host.read({ roomId: room.roomId })).messages.length;
    host.turnCompleted(alpha!.threadId, "post-delete-turn", () => "Zombie reply after delete", {
      status: "completed",
    });
    await new Promise((r) => setTimeout(r, 40));
    expect((await host.read({ roomId: room.roomId })).messages).toHaveLength(countBeforeForget);
  } finally {
    host.close();
  }
});

it("still auto-posts turn.autonomous.completed when a concurrent history read already installed the turn", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const call = async (method: string, params: JsonObject = {}) => {
    const response = await fixture.host.handleClientRequest(method, params);
    if ("error" in response) throw new Error(response.error.message);
    return response.result;
  };
  const post = async (roomId: string, content: string) =>
    groupsPostMessageResultSchema.parse(
      await call(GROUPS_POST_MESSAGE_METHOD, { roomId, content }),
    );
  const read = async (roomId: string) =>
    groupsReadMessagesResultSchema.parse(await call(GROUPS_READ_MESSAGES_METHOD, { roomId }))
      .messages;

  const room = groupsCreateResultSchema.parse(
    await call(GROUPS_CREATE_METHOD, {
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", handle: "ext", displayName: "Ext" }],
    }),
  ).room;
  const member = room.members[0]!;
  const session = fixture.adapter.sessions[0]!;

  // Bind sticky via initial group wake.
  await post(room.roomId, `${formatGroupMemberMentionLink("Ext", member.memberId)} start`);
  const startMsg = await fixture.collector.waitFor((message) => {
    const params = messageParams(message);
    return message.method === "turn/started" && params.threadId === member.threadId;
  });
  const initialTurnId = String((messageParams(startMsg).turn as JsonObject).id);
  session.appendText("Initial ack");
  session.succeedTurn();
  await fixture.collector.waitFor((message) => turnEvent(message, "turn/completed", initialTurnId));
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(2));

  // Simulate an autonomous turn already hydrated into history by a concurrent read, followed by
  // turn.autonomous.completed (where appendAutonomousTurn returns undefined).
  const snapshot = {
    nativeTurnRef: {
      harnessId: session.harnessId,
      nativeSessionId: session.state.nativeRef!.nativeSessionId,
      nativeTurnKey: "already-hydrated-turn-1",
      formatVersion: 1,
    },
    input: [],
    items: [
      {
        item: {
          type: "agentMessage" as const,
          itemId: hostItemIdSchema.parse("hydrated-item-1"),
          text: "Autonomous reply installed via history read",
        },
        outcome: { status: "succeeded" as const },
      },
    ],
    outcome: { status: "succeeded" as const },
  };
  const originalRead = session.readSnapshot.bind(session);
  session.readSnapshot = async () => {
    const result = await originalRead();
    if (!result.ok) return result;
    result.value.turns.push(snapshot);
    return result;
  };
  await call("thread/turns/list", { threadId: member.threadId, limit: 10 });

  session.emitEvent({ type: "turn.autonomous.completed", snapshot });
  await vi.waitFor(async () => expect(await read(room.roomId)).toHaveLength(3));
  expect((await read(room.roomId)).at(-1)).toMatchObject({
    senderMemberId: member.memberId,
    content: "Autonomous reply installed via history read",
  });

  // Emitting the same turn.autonomous.completed again stays strictly idempotent.
  session.emitEvent({ type: "turn.autonomous.completed", snapshot });
  await new Promise((r) => setTimeout(r, 40));
  expect(await read(room.roomId)).toHaveLength(3);
});

it("allows only the active room leader to dispatch from a direct Turn and charges the room relay budget", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;
  const { host, activeTurns, delivered } = createGroupUnitHost(fixture.mappingStore);
  try {
    const { room } = await host.create({
      defaultCwd: "/synthetic",
      leaderMemberIndex: 0,
      maxAgentHops: 2,
      members: ["lead", "peer"].map((handle) => ({
        kind: "harness" as const,
        harnessId: harnessIdSchema.parse("pi"),
        handle,
        displayName: handle,
      })),
    });
    const { roomId } = room;
    const [lead, peer] = room.members;
    const { room: other } = await host.create({
      defaultCwd: "/synthetic",
      leaderMemberIndex: 1,
      members: room.members.map(({ threadId, handle }) => ({
        kind: "existing" as const,
        threadId,
        handle,
      })),
    });
    const post = (id = roomId, sender = lead!) =>
      host.postFromCli({ roomId: id, content: "review" }, ["peer"], sender.threadId);
    const release = await host.beginGroupHandoffGuard({
      sourceThreadId: lead!.threadId,
      rebindGroupMembers: true,
    });
    for (const member of room.members) {
      host.clearStickyReply(member.threadId);
      activeTurns.set(member.threadId, "direct");
    }
    await expect(post()).rejects.toMatchObject({ code: "FORBIDDEN" });
    release();
    await expect(post(roomId, peer!)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(post(other.roomId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await host.update({ roomId, leaderMemberId: null });
    await expect(post()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await host.update({ roomId, leaderMemberId: lead!.memberId });
    await host.update({ roomId, relayPaused: true });
    await expect(post()).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringMatching(/paused/i),
    });
    await host.update({ roomId, relayPaused: false });
    activeTurns.delete(peer!.threadId);
    expect(await post()).toMatchObject({
      message: {
        seq: 1,
        source: "direct_turn",
        senderType: "agent",
        sourceTurnId: "direct",
        hopCount: 0,
      },
      room: { humanEpoch: 0 },
      awakenedMemberIds: [peer!.memberId],
    });
    await vi.waitFor(() => expect(delivered[0]?.threadId).toBe(peer!.threadId));
    activeTurns.delete(peer!.threadId);
    host.turnCompleted(peer!.threadId, delivered[0]!.turnId, () => "@lead reviewed");
    await vi.waitFor(async () =>
      expect((await host.get({ roomId })).room?.pendingWakes).toMatchObject([
        { memberId: lead!.memberId, hop: 2 },
      ]),
    );
    expect(delivered).toHaveLength(1);
    activeTurns.delete(lead!.threadId);
    host.turnCompleted(lead!.threadId, "direct", () => "private receipt");
    await vi.waitFor(() => expect(delivered[1]?.threadId).toBe(lead!.threadId));
    activeTurns.delete(lead!.threadId);
    host.turnCompleted(lead!.threadId, delivered[1]!.turnId, () => "accepted");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId })).messages).toMatchObject([
        { source: "direct_turn", content: "review" },
        { senderMemberId: peer!.memberId, hopCount: 1 },
        { senderMemberId: lead!.memberId, hopCount: 2, content: "accepted" },
      ]),
    );
    host.clearStickyReply(lead!.threadId);
    activeTurns.set(lead!.threadId, "next-direct");
    expect(await post()).toMatchObject({
      room: { humanEpoch: 0, relayPaused: true },
      awakenedMemberIds: [],
    });
  } finally {
    host.close();
  }
});

it("blocks postFromCli when detached in a 1:1 DM without an active room flight, restores after @mention, and isolates multi-room stops", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  const { host, activeTurns, delivered } = createGroupUnitHost(fixture.mappingStore);

  try {
    const { room: roomA } = await host.create({
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" }],
    });
    const [alphaA] = roomA.members;
    const { room: roomB } = await host.create({
      defaultCwd: "/synthetic",
      members: [
        { kind: "existing", threadId: alphaA!.threadId, handle: "alpha", displayName: "Alpha" },
      ],
    });

    // 1. Group wake -> CLI post works during active flight and during subsequent background turn.
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alphaA!.memberId)} start job`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    await host.postFromCli(
      { roomId: roomA.roomId, content: "In-flight CLI update" },
      [],
      alphaA!.threadId,
    );
    activeTurns.delete(alphaA!.threadId);
    host.turnCompleted(alphaA!.threadId, delivered[0]!.turnId, () => GROUP_NO_REPLY_MARKER);
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(2),
    );

    activeTurns.set(alphaA!.threadId, "bg-watch-cli-1");
    await host.postFromCli(
      { roomId: roomA.roomId, content: "Background watch CLI report" },
      [],
      alphaA!.threadId,
    );
    activeTurns.delete(alphaA!.threadId);
    expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(3);

    // 2. User opens 1:1 DM (clearStickyReply) -> postFromCli is blocked for both rooms with a clear DM boundary error.
    host.clearStickyReply(alphaA!.threadId);
    await expect(
      host.postFromCli(
        { roomId: roomA.roomId, content: "Accidental DM leak to room A" },
        [],
        alphaA!.threadId,
      ),
    ).rejects.toMatchObject({
      name: DelegationControlError.name,
      code: "FORBIDDEN",
      message: expect.stringMatching(/1:1 direct chat/i),
    });
    await expect(
      host.postFromCli(
        { roomId: roomB.roomId, content: "Accidental DM leak to room B" },
        [],
        alphaA!.threadId,
      ),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringMatching(/1:1 direct chat/i),
    });
    expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(3);
    expect((await host.read({ roomId: roomB.roomId })).messages).toHaveLength(0);

    // 3. Re-wake in Room A via @mention -> clears DM detach; both in-flight and follow-up background CLI posts work again.
    await host.post({
      roomId: roomA.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alphaA!.memberId)} back to group`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    await host.postFromCli(
      { roomId: roomA.roomId, content: "Restored in-flight CLI reply" },
      [],
      alphaA!.threadId,
    );
    activeTurns.delete(alphaA!.threadId);
    host.turnCompleted(alphaA!.threadId, delivered[1]!.turnId, () => GROUP_NO_REPLY_MARKER);
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(5),
    );

    activeTurns.set(alphaA!.threadId, "bg-watch-cli-2");
    await host.postFromCli(
      { roomId: roomA.roomId, content: "Restored background watch CLI report" },
      [],
      alphaA!.threadId,
    );
    activeTurns.delete(alphaA!.threadId);
    expect((await host.read({ roomId: roomA.roomId })).messages).toHaveLength(6);

    // 4. Stopping Room A is not a 1:1 DM -> must NOT falsely block CLI posts into Room B.
    await host.stop({ roomId: roomA.roomId });
    await host.postFromCli(
      { roomId: roomB.roomId, content: "Legitimate Room B CLI post after Room A stop" },
      [],
      alphaA!.threadId,
    );
    expect((await host.read({ roomId: roomB.roomId })).messages).toHaveLength(1);
    expect((await host.read({ roomId: roomB.roomId })).messages[0]?.content).toBe(
      "Legitimate Room B CLI post after Room A stop",
    );
  } finally {
    host.close();
  }
});

it("syncs Desktop delegateCreates direct inputs and turn/interrupt across SharedThreadBridge before forwarding official requests", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "group-dm-dual-host-"));
  const desktopDirectory = mkdtempSync(path.join(tmpdir(), "group-dm-dual-desktop-"));
  const store = new MappingStore({ directory });
  const desktopStore = new MappingStore({ directory: desktopDirectory });
  const env = {
    HOME: directory,
    CODEX_HOME: path.join(directory, ".codex"),
    CODEXHOST_DATA_DIR: directory,
  };
  const desktopEnv = {
    HOME: desktopDirectory,
    CODEX_HOME: path.join(directory, ".codex"),
    CODEXHOST_DATA_DIR: desktopDirectory,
  };

  let createdThreadSeq = 0;
  const steerInputs: JsonObject[] = [];
  let turnSeq = 0;
  const connections: Array<{ stdin: PassThrough; stdout: PassThrough; close(): void }> = [];
  let autoCompleteTurns: Record<string, string> | null = null;
  const orderLog: string[] = [];
  const startedTurns: Array<{
    method: string;
    threadId: string;
    turnId: string;
    stdout: PassThrough;
  }> = [];
  const interruptedTurns: Array<{ threadId: string; turnId?: string }> = [];
  const completedTurnIds = new Set<string>();
  const groupTurnNotifications: Array<{
    threadId: string;
    turnId: string;
    roomId?: string;
    silent: boolean;
    failed?: boolean;
  }> = [];
  let bridgeFault: "none" | "unsupported" | "throw" = "none";
  const bridgeDiagnosed: unknown[] = [];

  const emitTurnCompleted = (
    stdout: PassThrough,
    threadId: string,
    turn: { id: string; status: string; items: JsonObject[]; error?: { message: string } },
  ) => {
    writeRequest(stdout, {
      method: "turn/completed",
      params: { threadId, turn },
    });
  };

  const closed = Promise.withResolvers<OfficialAppServerExit>();
  const backend: OwnedOfficialBackend = {
    closed: closed.promise,
    start: async () => undefined,
    connect: async (): Promise<OfficialAppServerConnection> => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const connClosed = Promise.withResolvers<OfficialAppServerExit>();
      const close = () => {
        stdin.end();
        stdout.end();
        stderr.end();
        connClosed.resolve({ code: 0, signal: null });
      };
      let buffer = "";
      stdin.setEncoding("utf8");
      stdin.on("data", (chunk: string) => {
        buffer += chunk;
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const req = JSON.parse(buffer.slice(0, newline)) as JsonObject;
          buffer = buffer.slice(newline + 1);
          const params = (req.params ?? {}) as JsonObject;
          if (req.method === "initialize") {
            writeRequest(stdout, { id: req.id, result: { userAgent: "codex-fake" } });
          } else if (req.method === "thread/start") {
            const id = `official-pure-member-${++createdThreadSeq}`;
            writeRequest(stdout, {
              id: req.id,
              result: {
                thread: {
                  id,
                  cwd: "/synthetic",
                  modelProvider: "openai",
                  name: id,
                  status: { type: "idle" },
                  turns: [],
                },
              },
            });
          } else if (req.method === "thread/read" || req.method === "thread/resume") {
            const threadId = String(params.threadId ?? "");
            writeRequest(stdout, {
              id: req.id,
              result: {
                thread: {
                  id: threadId,
                  cwd: "/synthetic",
                  modelProvider: "openai",
                  name: threadId,
                  status: { type: "idle" },
                  turns: [],
                },
              },
            });
          } else if (req.method === "turn/start" || req.method === "review/start") {
            const threadId = String(params.threadId ?? "");
            const turnId = `official-dual-turn-${++turnSeq}`;
            orderLog.push(`official:${String(req.method)}:${threadId}`);
            startedTurns.push({ method: String(req.method), threadId, turnId, stdout });
            writeRequest(stdout, {
              id: req.id,
              result: { turn: { id: turnId, status: "inProgress", items: [] } },
            });
            // Instant completion tests strict happens-before ordering of cross-process clearStickyReply.
            const instantText = autoCompleteTurns?.[threadId];
            if (instantText !== undefined) {
              emitTurnCompleted(stdout, threadId, {
                id: turnId,
                status: "completed",
                items: [{ type: "agentMessage", text: instantText }],
              });
            }
          } else if (req.method === "turn/steer") {
            steerInputs.push(params);
            const threadId = String(params.threadId ?? "");
            orderLog.push(`official:turn/steer:${threadId}`);
            writeRequest(stdout, {
              id: req.id,
              result: { turnId: String(params.expectedTurnId ?? "") },
            });
          } else if (req.method === "thread/queue/update") {
            const threadId = String(params.threadId ?? "");
            orderLog.push(`official:thread/queue/update:${threadId}`);
            writeRequest(stdout, { id: req.id, result: {} });
          } else if (req.method === "turn/interrupt") {
            const threadId = String(params.threadId ?? "");
            const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
            orderLog.push(`official:turn/interrupt:${threadId}`);
            interruptedTurns.push({ threadId, ...(turnId ? { turnId } : {}) });
            writeRequest(stdout, { id: req.id, result: {} });
          } else if (req.method === "thread/name/set" || req.method === "config/read") {
            writeRequest(stdout, { id: req.id, result: {} });
          } else if (
            req.method === "thread/turns/list" ||
            req.method === "thread/queue/list" ||
            req.method === "thread/list" ||
            req.method === "thread/items/list"
          ) {
            writeRequest(stdout, { id: req.id, result: { data: [], nextCursor: null } });
          } else if (req.id !== undefined) {
            writeRequest(stdout, { id: req.id, result: {} });
          }
          newline = buffer.indexOf("\n");
        }
      });
      connections.push({ stdin, stdout, close });
      return { stdin, stdout, stderr, closed: connClosed.promise, close };
    },
    stop: async () => {
      for (const conn of connections) conn.close();
      closed.resolve({ code: 0, signal: null });
    },
  };

  const scope = new OfficialRuntimeScope({
    diagnosticOutput: new PassThrough(),
    permanentHome: path.join(directory, ".codex"),
    createBackend: () => backend,
  });
  const unsubscribeOwnerTurns = scope.owner.onTurnCompleted((_threadId, turn) => {
    if (typeof turn.id === "string") completedTurnIds.add(turn.id);
  });

  let sharedOwner = new SharedThreadOwner();
  let sharedHost: AppServerHost | undefined;
  let sharedRunning: Promise<number> | undefined;
  let unsubscribeSharedEvents: (() => void) | undefined;
  let desktopHost: AppServerHost | undefined;
  let desktopRunning: Promise<number> | undefined;
  let desktopInput = new PassThrough();
  let desktopOutput = new PassThrough();
  let desktopCollector = new JsonLineCollector(desktopOutput);

  const startSharedHost = async () => {
    sharedOwner = new SharedThreadOwner();
    sharedHost = new AppServerHost({
      stockCodexPath: "/unused",
      arguments: [],
      externalOnly: true,
      environment: env,
      desktopInput: sharedOwner.input,
      desktopOutput: sharedOwner.output,
      diagnosticOutput: new PassThrough(),
      mappingStore: store,
      closeMappingStoreOnExit: false,
      officialRuntimeScope: scope,
    });
    unsubscribeSharedEvents = sharedHost.clientEvents.subscribe((event) => {
      if (event.type === "group-turn-notification") {
        groupTurnNotifications.push({
          threadId: event.threadId,
          turnId: event.turnId,
          ...(event.roomId !== undefined ? { roomId: event.roomId } : {}),
          silent: event.silent,
          ...(event.failed !== undefined ? { failed: event.failed } : {}),
        });
      }
    });
    sharedRunning = sharedHost.run();
    await vi.waitFor(() => expect(sharedHost).toBeDefined());
  };

  const stopSharedHost = async () => {
    unsubscribeSharedEvents?.();
    unsubscribeSharedEvents = undefined;
    if (sharedHost) {
      sharedHost.close();
      await sharedRunning;
      sharedHost = undefined;
      sharedRunning = undefined;
    }
    sharedOwner.close();
    sharedOwner.output.end();
  };

  const connectTrackedPeer = async (): Promise<SharedThreadPeer> => {
    const raw = sharedOwner.connect();
    return {
      closed: raw.closed,
      close: () => raw.close(),
      respond: (message) => raw.respond(message),
      subscribe: (listener) => raw.subscribe(listener),
      request: async (method, params) => {
        if (
          method === SHARED_GROUP_DIRECT_INPUT_METHOD ||
          method === SHARED_GROUP_TURN_INTERRUPTED_METHOD
        ) {
          const tag =
            method === SHARED_GROUP_DIRECT_INPUT_METHOD ? "direct-input" : "turn-interrupted";
          const threadId = String(params.threadId ?? "");
          orderLog.push(`bridge:${tag}:send:${threadId}`);
          if (bridgeFault === "unsupported") {
            return { error: { code: -32601, message: "Method not found" } };
          }
          if (bridgeFault === "throw") {
            throw new Error("Simulated SharedThreadBridge transport failure");
          }
          const reply = await raw.request(method, params);
          orderLog.push(`bridge:${tag}:ack:${threadId}`);
          return reply;
        }
        return raw.request(method, params);
      },
    };
  };

  const startDesktopProxy = async () => {
    desktopInput = new PassThrough();
    desktopOutput = new PassThrough();
    desktopCollector = new JsonLineCollector(desktopOutput);
    desktopHost = new AppServerHost({
      stockCodexPath: "/unused",
      arguments: [],
      environment: desktopEnv,
      desktopInput,
      desktopOutput,
      diagnosticOutput: new PassThrough(),
      mappingStore: desktopStore,
      closeMappingStoreOnExit: false,
      officialRuntimeScope: scope,
      sharedThreads: new SharedThreadBridge({
        connect: connectTrackedPeer,
        delegateCreates: true,
        ownsNativeSections: true,
        diagnose: (error) => bridgeDiagnosed.push(error),
      }),
    });
    desktopRunning = desktopHost.run();
    writeRequest(desktopInput, {
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "desktop-proxy", version: "1" }, capabilities: {} },
    });
    await desktopCollector.waitFor((message) => requestId(message, 1));
    writeRequest(desktopInput, { method: "initialized", params: {} });
  };

  const stopDesktopProxy = async () => {
    if (desktopHost) {
      desktopHost.close();
      await desktopRunning;
      desktopHost = undefined;
      desktopRunning = undefined;
    }
  };

  let nextDesktopRpcId = 10;
  const desktopRpc = async (method: string, params: JsonObject) => {
    const id = nextDesktopRpcId++;
    writeRequest(desktopInput, { id, method, params });
    return desktopCollector.waitFor((message) => requestId(message, id));
  };

  const readMessages = async (roomId: string) => {
    const reply = await desktopRpc(GROUPS_READ_MESSAGES_METHOD, { roomId });
    expect(reply.error).toBeUndefined();
    return groupsReadMessagesResultSchema.parse(reply.result).messages;
  };

  const waitTurnObserved = async (turnId: string) => {
    await vi.waitFor(() => expect(completedTurnIds.has(turnId)).toBe(true));
  };

  const waitGroupTurnNotification = async (turnId: string) => {
    let matched: (typeof groupTurnNotifications)[number] | undefined;
    await vi.waitFor(() => {
      matched = groupTurnNotifications.find((entry) => entry.turnId === turnId);
      expect(matched).toBeDefined();
    });
    return matched!;
  };

  try {
    await scope.start();
    await startSharedHost();
    await startDesktopProxy();

    // 1. Create a room with a pure official Codex group member (showInSidebar === false) via Desktop proxy.
    const createdReply = await desktopRpc(GROUPS_CREATE_METHOD, {
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "codex", handle: "codex", displayName: "Codex" }],
    });
    expect(createdReply.error).toBeUndefined();
    const room = groupsCreateResultSchema.parse(createdReply.result).room;
    const codexMember = room.members[0]!;
    expect(codexMember.showInSidebar).toBe(false);
    const officialThreadId = codexMember.threadId;

    // 2. Wake Codex member in the group -> Shared Host runs the flight & binds sticky.
    const postReply1 = await desktopRpc(GROUPS_POST_MESSAGE_METHOD, {
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Codex", codexMember.memberId)} initial task`,
    });
    expect(postReply1.error).toBeUndefined();
    await vi.waitFor(() => expect(startedTurns).toHaveLength(1));
    const groupTurn1 = startedTurns[0]!;
    emitTurnCompleted(groupTurn1.stdout, officialThreadId, {
      id: groupTurn1.turnId,
      status: "completed",
      items: [{ type: "agentMessage", text: "Group initial ack" }],
    });
    await waitGroupTurnNotification(groupTurn1.turnId);
    expect(await readMessages(room.roomId)).toHaveLength(2);

    // 3. Desktop proxy starts a 1:1 DM turn/start with INSTANT completion -> bridge ack MUST strictly
    //    precede official turn/start, and the DM reply MUST NOT leak into the group!
    orderLog.length = 0;
    autoCompleteTurns = { [officialThreadId]: "Secret 1:1 DM reply from Desktop" };
    const dmReply1 = await desktopRpc("turn/start", {
      threadId: officialThreadId,
      input: [{ type: "text", text: "Private 1:1 question" }],
    });
    expect(dmReply1.error).toBeUndefined();
    const dmTurnId1 = String(((dmReply1.result as JsonObject).turn as JsonObject).id);
    autoCompleteTurns = null;
    await waitTurnObserved(dmTurnId1);
    expect(orderLog.indexOf(`bridge:direct-input:ack:${officialThreadId}`)).toBeGreaterThanOrEqual(
      0,
    );
    expect(orderLog.indexOf(`bridge:direct-input:ack:${officialThreadId}`)).toBeLessThan(
      orderLog.indexOf(`official:turn/start:${officialThreadId}`),
    );
    expect(await readMessages(room.roomId)).toHaveLength(2);

    // 4. Re-wake Codex member in the group -> both normal group reply and background sticky reply work again!
    await desktopRpc(GROUPS_POST_MESSAGE_METHOD, {
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Codex", codexMember.memberId)} resume group`,
    });
    await vi.waitFor(() => expect(startedTurns).toHaveLength(3));
    const groupTurn2 = startedTurns[2]!;
    emitTurnCompleted(groupTurn2.stdout, officialThreadId, {
      id: groupTurn2.turnId,
      status: "completed",
      items: [{ type: "agentMessage", text: "Back in group" }],
    });
    await waitGroupTurnNotification(groupTurn2.turnId);
    expect(await readMessages(room.roomId)).toHaveLength(4);

    emitTurnCompleted(groupTurn2.stdout, officialThreadId, {
      id: "official-bg-sticky-after-rebind",
      status: "completed",
      items: [{ type: "agentMessage", text: "Background sticky update" }],
    });
    await waitGroupTurnNotification("official-bg-sticky-after-rebind");
    const afterBg = await readMessages(room.roomId);
    expect(afterBg).toHaveLength(5);
    expect(afterBg.at(-1)?.content).toBe("Background sticky update");

    // 5. Desktop proxy edits a queued DM submission via thread/queue/update -> clears sticky before
    //    forwarding and prevents any subsequent turn from leaking into the group!
    orderLog.length = 0;
    const queueUpdateReply = await desktopRpc("thread/queue/update", {
      threadId: officialThreadId,
      queuedSubmissionId: "queue-item-1",
      input: [{ type: "text", text: "Edited private queued prompt" }],
    });
    expect(queueUpdateReply.error).toBeUndefined();
    expect(orderLog.indexOf(`bridge:direct-input:ack:${officialThreadId}`)).toBeGreaterThanOrEqual(
      0,
    );
    expect(orderLog.indexOf(`bridge:direct-input:ack:${officialThreadId}`)).toBeLessThan(
      orderLog.indexOf(`official:thread/queue/update:${officialThreadId}`),
    );
    emitTurnCompleted(groupTurn2.stdout, officialThreadId, {
      id: "official-after-queue-update",
      status: "completed",
      items: [{ type: "agentMessage", text: "Edited queue DM must stay private" }],
    });
    await waitTurnObserved("official-after-queue-update");
    expect(await readMessages(room.roomId)).toHaveLength(5);

    // 6. Active group Flight steered by Desktop 1:1 turn/steer -> suppresses publishing that Flight's
    //    reply to the group even when turn/completed only carries agentMessage items!
    const turnsBeforeSteer = startedTurns.length;
    await desktopRpc(GROUPS_POST_MESSAGE_METHOD, {
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Codex", codexMember.memberId)} steerable work`,
    });
    await vi.waitFor(() => expect(startedTurns).toHaveLength(turnsBeforeSteer + 1));
    const steerableTurn = startedTurns.at(-1)!;
    orderLog.length = 0;
    const steerReply = await desktopRpc("turn/steer", {
      threadId: officialThreadId,
      expectedTurnId: steerableTurn.turnId,
      input: [{ type: "text", text: "Actually answer me privately instead" }],
    });
    expect(steerReply.error).toBeUndefined();
    expect(orderLog.indexOf(`bridge:direct-input:ack:${officialThreadId}`)).toBeGreaterThanOrEqual(
      0,
    );
    expect(orderLog.indexOf(`bridge:direct-input:ack:${officialThreadId}`)).toBeLessThan(
      orderLog.indexOf(`official:turn/steer:${officialThreadId}`),
    );
    emitTurnCompleted(steerableTurn.stdout, officialThreadId, {
      id: steerableTurn.turnId,
      status: "completed",
      items: [{ type: "agentMessage", text: "Private steered reply must not post to group" }],
    });
    expect(await waitGroupTurnNotification(steerableTurn.turnId)).toMatchObject({
      roomId: room.roomId,
      silent: true,
    });
    // Only the user wake message (seq 6) was added; steered reply stayed out of the group.
    expect(await readMessages(room.roomId)).toHaveLength(6);

    // 7. Re-bind sticky, then Desktop proxy runs native /review command -> clears sticky across
    //    processes and never leaks!
    const turnsBeforeReviewWake = startedTurns.length;
    await desktopRpc(GROUPS_POST_MESSAGE_METHOD, {
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Codex", codexMember.memberId)} wake before review`,
    });
    await vi.waitFor(() => expect(startedTurns).toHaveLength(turnsBeforeReviewWake + 1));
    const preReviewTurn = startedTurns.at(-1)!;
    emitTurnCompleted(preReviewTurn.stdout, officialThreadId, {
      id: preReviewTurn.turnId,
      status: "completed",
      items: [{ type: "agentMessage", text: "Ready before review" }],
    });
    await waitGroupTurnNotification(preReviewTurn.turnId);
    expect(await readMessages(room.roomId)).toHaveLength(8);

    orderLog.length = 0;
    autoCompleteTurns = { [officialThreadId]: "Private /review output" };
    const reviewReply = await desktopRpc("codexhost/thread/command/execute", {
      threadId: officialThreadId,
      commandId: "review",
    });
    expect(reviewReply.error).toBeUndefined();
    const reviewTurnId = String((reviewReply.result as JsonObject).turnId);
    autoCompleteTurns = null;
    await waitTurnObserved(reviewTurnId);
    expect(orderLog.indexOf(`bridge:direct-input:ack:${officialThreadId}`)).toBeGreaterThanOrEqual(
      0,
    );
    expect(orderLog.indexOf(`bridge:direct-input:ack:${officialThreadId}`)).toBeLessThan(
      orderLog.indexOf(`official:review/start:${officialThreadId}`),
    );
    expect(await readMessages(room.roomId)).toHaveLength(8);

    // 8. Restart Shared Host (empty in-memory sticky map, eligible for #resolveRestartFallbackSticky):
    //    Desktop proxy sends 1:1 turn/start -> MUST detach before restart fallback can fire!
    await stopDesktopProxy();
    await stopSharedHost();
    await startSharedHost();
    await startDesktopProxy();

    autoCompleteTurns = { [officialThreadId]: "Post-restart 1:1 DM must not leak via fallback" };
    const dmAfterRestart = await desktopRpc("turn/start", {
      threadId: officialThreadId,
      input: [{ type: "text", text: "1:1 chat right after restart" }],
    });
    expect(dmAfterRestart.error).toBeUndefined();
    const postRestartTurnId = String(((dmAfterRestart.result as JsonObject).turn as JsonObject).id);
    autoCompleteTurns = null;
    await waitTurnObserved(postRestartTurnId);
    expect(await readMessages(room.roomId)).toHaveLength(8);

    // 9. Re-wake in group, then Desktop proxy sends turn/interrupt during the active group flight ->
    //    markTurnInterrupted propagates to Shared Host so a failed/cancelled turn posts NO failure notice!
    const turnsBeforeInterrupt = startedTurns.length;
    await desktopRpc(GROUPS_POST_MESSAGE_METHOD, {
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Codex", codexMember.memberId)} interruptible work`,
    });
    await vi.waitFor(() => expect(startedTurns).toHaveLength(turnsBeforeInterrupt + 1));
    const interruptibleTurn = startedTurns.at(-1)!;

    orderLog.length = 0;
    const interruptReply = await desktopRpc("turn/interrupt", {
      threadId: officialThreadId,
      turnId: interruptibleTurn.turnId,
    });
    expect(interruptReply.error).toBeUndefined();
    expect(
      orderLog.indexOf(`bridge:turn-interrupted:ack:${officialThreadId}`),
    ).toBeGreaterThanOrEqual(0);
    expect(orderLog.indexOf(`bridge:turn-interrupted:ack:${officialThreadId}`)).toBeLessThan(
      orderLog.indexOf(`official:turn/interrupt:${officialThreadId}`),
    );
    expect(interruptedTurns).toContainEqual({
      threadId: officialThreadId,
      turnId: interruptibleTurn.turnId,
    });

    emitTurnCompleted(interruptibleTurn.stdout, officialThreadId, {
      id: interruptibleTurn.turnId,
      status: "failed",
      items: [],
      error: { message: "Interrupted by user" },
    });
    expect(await waitGroupTurnNotification(interruptibleTurn.turnId)).toMatchObject({
      roomId: room.roomId,
      silent: true,
    });
    const afterInterrupt = await readMessages(room.roomId);
    // Only the user wake message (seq 9) was added; NO failure notice was appended.
    expect(afterInterrupt).toHaveLength(9);
    expect(afterInterrupt.at(-1)?.senderType).toBe("user");

    // 10. Bridge fault boundary (-32601 unsupported & transport error):
    //     - Normal non-group 1:1 official Codex chats MUST still succeed cleanly.
    //     - Shared OfficialRuntimeOwner double-insurance STILL prevents group member DM leaks!
    const turnsBeforeFaultWake = startedTurns.length;
    await desktopRpc(GROUPS_POST_MESSAGE_METHOD, {
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Codex", codexMember.memberId)} bind before bridge fault`,
    });
    await vi.waitFor(() => expect(startedTurns).toHaveLength(turnsBeforeFaultWake + 1));
    const preFaultTurn = startedTurns.at(-1)!;
    emitTurnCompleted(preFaultTurn.stdout, officialThreadId, {
      id: preFaultTurn.turnId,
      status: "completed",
      items: [{ type: "agentMessage", text: "Bound before fault" }],
    });
    await waitGroupTurnNotification(preFaultTurn.turnId);
    expect(await readMessages(room.roomId)).toHaveLength(11);

    bridgeFault = "unsupported";
    const ordinaryThreadId = "ordinary-non-group-codex-thread";
    const ordinaryReply = await desktopRpc("turn/start", {
      threadId: ordinaryThreadId,
      input: [{ type: "text", text: "Normal 1:1 non-group chat" }],
    });
    expect(ordinaryReply.error).toBeUndefined();
    expect(bridgeDiagnosed).toHaveLength(0);

    bridgeFault = "throw";
    autoCompleteTurns = {
      [officialThreadId]: "DM during bridge transport failure must still not leak",
    };
    const dmDuringBridgeFailure = await desktopRpc("turn/start", {
      threadId: officialThreadId,
      input: [{ type: "text", text: "Private DM while bridge fails" }],
    });
    expect(dmDuringBridgeFailure.error).toBeUndefined();
    const dmFailureTurnId = String(
      ((dmDuringBridgeFailure.result as JsonObject).turn as JsonObject).id,
    );
    autoCompleteTurns = null;
    await waitTurnObserved(dmFailureTurnId);
    expect(bridgeDiagnosed.length).toBeGreaterThanOrEqual(1);
    bridgeFault = "none";
    expect(await readMessages(room.roomId)).toHaveLength(11);

    // A group-origin steer crosses the same proxy without adopting the 1:1 reply policy.
    const before = startedTurns.length;
    await desktopRpc(GROUPS_POST_MESSAGE_METHOD, {
      roomId: room.roomId,
      content: formatGroupMemberMentionLink("Codex", codexMember.memberId) + " group work",
    });
    await vi.waitFor(() => expect(startedTurns).toHaveLength(before + 1));
    const groupWork = startedTurns.at(-1)!;
    const correction = await desktopRpc(GROUPS_POST_MESSAGE_METHOD, {
      roomId: room.roomId,
      content: "@!Codex update the target",
    });
    expect(correction.error).toBeUndefined();
    const request = steerInputs.at(-1)!;
    expect(request).toMatchObject({
      threadId: officialThreadId,
      expectedTurnId: groupWork.turnId,
      input: [{ type: "text", text: expect.stringContaining("update the target") }],
    });
    emitTurnCompleted(groupWork.stdout, officialThreadId, {
      id: groupWork.turnId,
      status: "completed",
      items: [
        { type: "userMessage", content: [{ type: "text", text: "initial group prompt" }] },
        { type: "userMessage", content: request.input! },
        { type: "agentMessage", text: "corrected group answer" },
      ],
    });
    expect(await waitGroupTurnNotification(groupWork.turnId)).toMatchObject({ silent: false });
    expect((await readMessages(room.roomId)).at(-1)).toMatchObject({
      content: "corrected group answer",
      sourceTurnId: groupWork.turnId,
    });
  } finally {
    unsubscribeOwnerTurns();
    await stopDesktopProxy();
    await stopSharedHost();
    await scope.owner.stop();
    await desktopStore.close();
    await store.close();
    rmSync(desktopDirectory, { recursive: true, force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});

it("suppresses steered group Flights, blocks postFromCli during steered turns, ignores stale issuedAtMs notifications, and cancels timed-out SharedThreadBridge notifications", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  let currentNowMs = 1_000;
  const activeTurns = new Map<string, string>();
  const delivered: Array<{ threadId: string; context: string; turnId: string }> = [];
  const notifications: Array<{
    threadId: string;
    turnId: string;
    roomId?: string;
    silent: boolean;
  }> = [];
  let seqTurn = 0;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    now: () => currentNowMs,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async ({ harnessId }) => ({
      threadId: hostThreadIdSchema.parse(`thread-steer-${++seqTurn}-${harnessId}`),
    }),
    startTurn: async (threadId, context, claimWake) => {
      if (!claimWake()) return null;
      const turnId = `turn-steer-${++seqTurn}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, context, turnId });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    changed: () => {},
    onTurnNotification: (event) => notifications.push(event),
    diagnose: () => {},
  });

  try {
    const { room } = await host.create({
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" }],
    });
    const [alpha] = room.members;

    // A direct steer must not grant the leader a new public dispatch.
    await host.update({ roomId: room.roomId, leaderMemberId: alpha!.memberId });
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} start steered flight`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    const steeredTurn = delivered[0]!;
    host.clearStickyReply(alpha!.threadId, {
      issuedAtMs: currentNowMs,
      steerActiveTurn: true,
      turnId: steeredTurn.turnId,
    });
    await expect(
      host.postFromCli(
        { roomId: room.roomId, content: "Should not post after 1:1 steer" },
        [],
        alpha!.threadId,
      ),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringMatching(/1:1 direct chat/i),
    });
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(alpha!.threadId, steeredTurn.turnId, () => "Private steered reply");
    await vi.waitFor(() =>
      expect(notifications).toContainEqual(
        expect.objectContaining({
          threadId: alpha!.threadId,
          turnId: steeredTurn.turnId,
          roomId: room.roomId,
          silent: true,
        }),
      ),
    );
    expect((await host.read({ roomId: room.roomId })).messages).toHaveLength(1);

    // 2. Late-arriving direct-input notification with stale issuedAtMs MUST NOT wipe a newer group wake!
    const staleIssuedAtMs = 1_500;
    currentNowMs = 2_000;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} fresh group wake`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    const freshTurn = delivered[1]!;

    // Stale turnless interrupt & stale direct-input (issuedAtMs=1500 < wake=2000) must both be ignored!
    host.markTurnInterrupted(alpha!.threadId, undefined, { issuedAtMs: staleIssuedAtMs });
    host.clearStickyReply(alpha!.threadId, {
      issuedAtMs: staleIssuedAtMs,
      steerActiveTurn: true,
    });

    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(alpha!.threadId, freshTurn.turnId, () => "Fresh group reply");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: room.roomId })).messages).toHaveLength(3),
    );
    // Sticky binding from t=2000 survived the stale t=1500 notification.
    host.turnCompleted(
      alpha!.threadId,
      "bg-after-stale-notify",
      () => "Sticky survived stale RPC",
      {
        status: "completed",
      },
    );
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: room.roomId })).messages).toHaveLength(4),
    );
    expect((await host.read({ roomId: room.roomId })).messages.at(-1)?.content).toBe(
      "Sticky survived stale RPC",
    );
  } finally {
    host.close();
  }

  // 3. SharedThreadBridge timeout cancellation, explicit outcome classification, and single-drop retry.
  // 3a. Timeout while connect() is pending cancels before peer.request is ever called.
  const slowConnect = Promise.withResolvers<SharedThreadPeer | null>();
  const latePeerRequest = vi.fn(async () => ({ result: {} }));
  const latePeerEnded = Promise.withResolvers<undefined>();
  const diagnosed: unknown[] = [];
  const timeoutBridge = new SharedThreadBridge({
    connect: () => slowConnect.promise,
    delegateCreates: true,
    groupNotifyTimeoutMs: 20,
    now: () => 5_000,
    diagnose: (error) => diagnosed.push(error),
  });
  try {
    const timedOut = await timeoutBridge.notifyGroupDirectInput("thread-slow");
    expect(timedOut.status).toBe("failed");
    expect(diagnosed).toHaveLength(1);
    slowConnect.resolve({
      request: latePeerRequest,
      respond: async () => undefined,
      subscribe: () => () => undefined,
      closed: latePeerEnded.promise,
      close: () => latePeerEnded.resolve(undefined),
    });
    // Drain the macrotask queue so sendOnce settles past #connect() before asserting no late send.
    await new Promise((resolve) => setImmediate(resolve));
    expect(latePeerRequest).not.toHaveBeenCalledWith(
      SHARED_GROUP_DIRECT_INPUT_METHOD,
      expect.anything(),
    );
  } finally {
    timeoutBridge.close();
  }

  // 3b. Disconnected (connect returns null) -> "disconnected" without diagnosing an error.
  const disconnectedDiagnosed: unknown[] = [];
  const disconnectedBridge = new SharedThreadBridge({
    connect: async () => null,
    delegateCreates: true,
    diagnose: (error) => disconnectedDiagnosed.push(error),
  });
  try {
    expect(await disconnectedBridge.notifyGroupDirectInput("thread-none")).toEqual({
      status: "disconnected",
    });
    expect(disconnectedDiagnosed).toHaveLength(0);
  } finally {
    disconnectedBridge.close();
  }

  // 3c. Mid-flight peer drop triggers one reconnect retry and succeeds as "delivered".
  let connectCount = 0;
  const retryRequests: Array<{ method: string; params: JsonObject }> = [];
  const retryBridge = new SharedThreadBridge({
    connect: async () => {
      connectCount += 1;
      const ended = Promise.withResolvers<undefined>();
      if (connectCount === 1) {
        return {
          request: async () => {
            ended.resolve(undefined);
            throw new Error("Peer dropped mid-flight");
          },
          respond: async () => undefined,
          subscribe: () => () => undefined,
          closed: ended.promise,
          close: () => ended.resolve(undefined),
        };
      }
      return {
        request: async (method, params) => {
          if (method === SHARED_GROUP_DIRECT_INPUT_METHOD) {
            retryRequests.push({ method, params });
          }
          return { result: {} };
        },
        respond: async () => undefined,
        subscribe: () => () => undefined,
        closed: ended.promise,
        close: () => ended.resolve(undefined),
      };
    },
    delegateCreates: true,
    now: () => 9_000,
    diagnose: () => undefined,
  });
  try {
    const retried = await retryBridge.notifyGroupDirectInput("thread-retry", {
      steerActiveTurn: true,
      turnId: "turn-9",
    });
    expect(retried).toEqual({ status: "delivered" });
    expect(connectCount).toBe(2);
    expect(retryRequests).toEqual([
      {
        method: SHARED_GROUP_DIRECT_INPUT_METHOD,
        params: {
          threadId: "thread-retry",
          issuedAtMs: 9_000,
          steerActiveTurn: true,
          turnId: "turn-9",
        },
      },
    ]);
  } finally {
    retryBridge.close();
  }
});

it("forwards SHARED_GROUP_* notifications through a chained externalOnly delegateCreates proxy preserving metadata", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "group-dm-chained-proxy-"));
  const store = new MappingStore({ directory });
  const owner = new SharedThreadOwner();
  const upstreamForwarded: Array<{ method: string; params: JsonObject }> = [];
  let upstreamMode: "ok" | "failed" | "unsupported" | "disconnected" = "ok";
  let upstreamEnded = Promise.withResolvers<undefined>();

  const upstreamBridge = new SharedThreadBridge({
    connect: async () => {
      if (upstreamMode === "disconnected") return null;
      upstreamEnded = Promise.withResolvers<undefined>();
      return {
        request: async (method, params) => {
          if (
            method === SHARED_GROUP_DIRECT_INPUT_METHOD ||
            method === SHARED_GROUP_TURN_INTERRUPTED_METHOD
          ) {
            upstreamForwarded.push({ method, params });
            if (upstreamMode === "failed") {
              return { error: { code: -32090, message: "Upstream unavailable" } };
            }
            if (upstreamMode === "unsupported") {
              return { error: { code: -32601, message: "Legacy upstream unsupported" } };
            }
          }
          return { result: {} };
        },
        respond: async () => undefined,
        subscribe: () => () => undefined,
        closed: upstreamEnded.promise,
        close: () => upstreamEnded.resolve(undefined),
      };
    },
    delegateCreates: true,
    diagnose: () => undefined,
  });

  const proxyHost = new AppServerHost({
    stockCodexPath: "/unused",
    arguments: [],
    externalOnly: true,
    environment: {
      HOME: directory,
      CODEX_HOME: path.join(directory, ".codex"),
      CODEXHOST_DATA_DIR: directory,
    },
    desktopInput: owner.input,
    desktopOutput: owner.output,
    diagnosticOutput: new PassThrough(),
    mappingStore: store,
    closeMappingStoreOnExit: false,
    sharedThreads: upstreamBridge,
  });
  const running = proxyHost.run();
  const downstreamPeer = owner.connect();

  try {
    const directReply = await downstreamPeer.request(SHARED_GROUP_DIRECT_INPUT_METHOD, {
      threadId: "thread-chained-1",
      issuedAtMs: 42_000,
      steerActiveTurn: true,
      turnId: "turn-chained-1",
    });
    expect(directReply.error).toBeUndefined();

    const interruptReply = await downstreamPeer.request(SHARED_GROUP_TURN_INTERRUPTED_METHOD, {
      threadId: "thread-chained-1",
      issuedAtMs: 42_500,
      turnId: "turn-chained-1",
    });
    expect(interruptReply.error).toBeUndefined();

    expect(upstreamForwarded).toEqual([
      {
        method: SHARED_GROUP_DIRECT_INPUT_METHOD,
        params: {
          threadId: "thread-chained-1",
          issuedAtMs: 42_000,
          steerActiveTurn: true,
          turnId: "turn-chained-1",
        },
      },
      {
        method: SHARED_GROUP_TURN_INTERRUPTED_METHOD,
        params: {
          threadId: "thread-chained-1",
          issuedAtMs: 42_500,
          turnId: "turn-chained-1",
        },
      },
    ]);

    upstreamMode = "failed";
    const failedReply = await downstreamPeer.request(SHARED_GROUP_DIRECT_INPUT_METHOD, {
      threadId: "thread-chained-1",
      issuedAtMs: 43_000,
    });
    expect(failedReply.error).toMatchObject({ code: -32090 });

    upstreamMode = "unsupported";
    const unsupportedReply = await downstreamPeer.request(SHARED_GROUP_DIRECT_INPUT_METHOD, {
      threadId: "thread-chained-1",
      issuedAtMs: 43_100,
    });
    expect(unsupportedReply.error).toMatchObject({ code: -32601 });

    // Disconnect upstream peer so the intermediate bridge resolves connect() -> null ("disconnected").
    upstreamMode = "disconnected";
    upstreamEnded.resolve(undefined);
    await new Promise((resolve) => setImmediate(resolve));
    const disconnectedReply = await downstreamPeer.request(SHARED_GROUP_TURN_INTERRUPTED_METHOD, {
      threadId: "thread-chained-1",
      issuedAtMs: 43_200,
      turnId: "turn-chained-2",
    });
    expect(disconnectedReply.error).toMatchObject({
      code: -32090,
      message: "Shared Thread Host is disconnected",
    });
  } finally {
    downstreamPeer.close();
    proxyHost.close();
    await running;
    upstreamBridge.close();
    owner.close();
    owner.output.end();
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("handles GroupRoomHost clock rollback, busy startTurn failure, matching-turnId steer exemption, pre-return steer/interrupt skip of #bindStickyReply, and pending-flight interrupt issuedAtMs", async () => {
  const fixture = createFixture();
  fixtures.push(fixture);
  await fixture.ready;

  let currentNowMs = 5_000;
  const activeTurns = new Map<string, string>();
  const delivered: Array<{ threadId: string; context: string; turnId: string }> = [];
  const notifications: Array<{
    threadId: string;
    turnId: string;
    roomId?: string;
    silent: boolean;
    failed?: boolean;
  }> = [];
  let seqTurn = 0;
  let throwBusyOnce = false;
  let startTurnGate: { promise: Promise<void>; resolve: () => void } | null = null;
  let startTurnEntered: (() => void) | null = null;

  const host = new GroupRoomHost({
    store: fixture.mappingStore,
    now: () => currentNowMs,
    busyRetryDelaysMs: [],
    getRole: async () => null,
    getThread: async () => null,
    createThread: async ({ harnessId }) => ({
      threadId: hostThreadIdSchema.parse(`thread-timing-${++seqTurn}-${harnessId}`),
    }),
    startTurn: async (threadId, context, claimWake) => {
      if (startTurnGate) {
        const gate = startTurnGate.promise;
        startTurnEntered?.();
        startTurnEntered = null;
        await gate;
      }
      if (throwBusyOnce) {
        throwBusyOnce = false;
        throw new DelegationControlError("THREAD_BUSY", "Busy");
      }
      if (!claimWake()) return null;
      const turnId = `turn-timing-${++seqTurn}`;
      activeTurns.set(threadId, turnId);
      delivered.push({ threadId, context, turnId });
      return turnId;
    },
    activeTurn: (threadId) => activeTurns.get(threadId),
    changed: () => {},
    onTurnNotification: (event) => notifications.push(event),
    diagnose: () => {},
  });

  try {
    const { room } = await host.create({
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" }],
    });
    const [alpha] = room.members;

    // 1. Clock rollback (5_000 -> 1_200): #recordGroupWakeAtMs must NOT clamp high, so a
    //    subsequent direct input at 1_200 still detaches sticky.
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} wake at 5000`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(alpha!.threadId, delivered[0]!.turnId, () => "Ack 1");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: room.roomId })).messages).toHaveLength(2),
    );

    currentNowMs = 1_200;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} wake after clock rollback`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(alpha!.threadId, delivered[1]!.turnId, () => "Ack 2");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: room.roomId })).messages).toHaveLength(4),
    );

    host.clearStickyReply(alpha!.threadId, { issuedAtMs: 1_200 });
    expect(host.classifyTurnNotification(alpha!.threadId, "dm-after-rollback")).toEqual({
      kind: "none",
    });

    // 2. startTurn THREAD_BUSY at t=3_000 must NOT record wake timestamp or block an earlier
    //    concurrent clearStickyReply (issuedAtMs=2_500).
    currentNowMs = 2_000;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} bind at 2000`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(3));
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(alpha!.threadId, delivered[2]!.turnId, () => "Ack 3");
    await vi.waitFor(async () =>
      expect((await host.read({ roomId: room.roomId })).messages).toHaveLength(6),
    );

    currentNowMs = 3_000;
    throwBusyOnce = true;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} fails busy at 3000`,
    });
    await vi.waitFor(() => expect(throwBusyOnce).toBe(false));
    host.clearStickyReply(alpha!.threadId, { issuedAtMs: 2_500 });
    expect(host.classifyTurnNotification(alpha!.threadId, "dm-after-busy-fail")).toEqual({
      kind: "none",
    });

    // 3. Matching-turnId steerActiveTurn is exempt from issuedAtMs truncation even if issuedAtMs < wake time.
    currentNowMs = 4_000;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} active turn for exact steer`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(4));
    const exactSteerTurn = delivered[3]!;
    host.clearStickyReply(alpha!.threadId, {
      issuedAtMs: 3_500,
      steerActiveTurn: true,
      turnId: exactSteerTurn.turnId,
    });
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(
      alpha!.threadId,
      exactSteerTurn.turnId,
      () => "Steered reply must stay private",
    );
    await vi.waitFor(() =>
      expect(notifications).toContainEqual(
        expect.objectContaining({
          threadId: alpha!.threadId,
          turnId: exactSteerTurn.turnId,
          roomId: room.roomId,
          silent: true,
        }),
      ),
    );
    expect((await host.read({ roomId: room.roomId })).messages).toHaveLength(8);

    // 4. Steer arriving BEFORE startTurn returns must prevent #bindStickyReply from re-attaching sticky
    //    or clearing #directInputDetachedThreads.
    currentNowMs = 5_000;
    startTurnGate = Promise.withResolvers<void>();
    const entered1 = Promise.withResolvers<void>();
    startTurnEntered = () => entered1.resolve();
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} slow startTurn steered`,
    });
    await entered1.promise;
    host.clearStickyReply(alpha!.threadId, { issuedAtMs: 5_000, steerActiveTurn: true });
    startTurnGate.resolve();
    startTurnGate = null;
    await vi.waitFor(() => expect(delivered).toHaveLength(5));
    const preReturnSteeredTurn = delivered[4]!;
    await expect(
      host.postFromCli(
        { roomId: room.roomId, content: "Must stay blocked after startTurn returns" },
        [],
        alpha!.threadId,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(
      alpha!.threadId,
      preReturnSteeredTurn.turnId,
      () => "Private pre-return steer",
    );
    await vi.waitFor(() =>
      expect(notifications).toContainEqual(
        expect.objectContaining({
          threadId: alpha!.threadId,
          turnId: preReturnSteeredTurn.turnId,
          roomId: room.roomId,
          silent: true,
        }),
      ),
    );
    // Sticky was never bound by #deliver, so a follow-up turn is not classified as pending sticky.
    expect(host.classifyTurnNotification(alpha!.threadId, "post-pre-return-steer")).toEqual({
      kind: "none",
    });

    // 5. Stale markTurnInterrupted carrying an old turnId while a NEW flight is pending (flight.turnId === undefined)
    //    must be rejected by issuedAtMs < flight.startedWallMs.
    currentNowMs = 6_000;
    startTurnGate = Promise.withResolvers<void>();
    const entered2 = Promise.withResolvers<void>();
    startTurnEntered = () => entered2.resolve();
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} pending flight stale interrupt`,
    });
    await entered2.promise;
    host.markTurnInterrupted(alpha!.threadId, "old-turn-from-earlier-flight", {
      issuedAtMs: 5_500,
    });
    startTurnGate.resolve();
    startTurnGate = null;
    await vi.waitFor(() => expect(delivered).toHaveLength(6));
    const freshAfterStaleInterrupt = delivered[5]!;
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(alpha!.threadId, freshAfterStaleInterrupt.turnId, () => "", {
      status: "failed",
      errorMessage: "Real runtime failure",
    });
    await vi.waitFor(() =>
      expect(notifications).toContainEqual(
        expect.objectContaining({
          threadId: alpha!.threadId,
          turnId: freshAfterStaleInterrupt.turnId,
          roomId: room.roomId,
          silent: false,
          failed: true,
        }),
      ),
    );

    // 6. While a new flight is pending (flight.turnId === undefined):
    //    - A mismatched explicit turnId steer must NOT steer the new flight.
    //    - A delayed turnless steer with issuedAtMs < flight.startedWallMs must NOT steer the new flight.
    //    - A detached DM thread must NOT bypass postFromCli guard during the pre-turnId window.
    currentNowMs = 7_000;
    host.clearStickyReply(alpha!.threadId, { issuedAtMs: 6_500 });
    startTurnGate = Promise.withResolvers<void>();
    const entered3 = Promise.withResolvers<void>();
    startTurnEntered = () => entered3.resolve();
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} pending flight guard`,
    });
    await entered3.promise;
    // Pre-turnId flight must not let a DM-detached thread bypass postFromCli.
    await expect(
      host.postFromCli(
        { roomId: room.roomId, content: "Must stay blocked before turnId is assigned" },
        [],
        alpha!.threadId,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Mismatched explicit turnId steer and delayed turnless steer (issuedAtMs < startedWallMs=7_000)
    // must NOT steer the pending flight once startTurn resolves with the new turnId.
    host.clearStickyReply(alpha!.threadId, {
      issuedAtMs: 7_000,
      steerActiveTurn: true,
      turnId: "stale-turn-from-other-tab",
    });
    host.clearStickyReply(alpha!.threadId, {
      issuedAtMs: 6_800,
      steerActiveTurn: true,
    });
    startTurnGate.resolve();
    startTurnGate = null;
    await vi.waitFor(() => expect(delivered).toHaveLength(7));
    const confirmedFlightTurn = delivered[6]!;
    await new Promise((resolve) => setImmediate(resolve));
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(
      alpha!.threadId,
      confirmedFlightTurn.turnId,
      () => "Fresh group reply after ignored pending steers",
    );
    await vi.waitFor(async () =>
      expect(
        (await host.read({ roomId: room.roomId })).messages.map((message) => message.content),
      ).toContain("Fresh group reply after ignored pending steers"),
    );
    // Sticky was bound by #drain (not skipped), so a follow-up turn is still classified as pending sticky.
    expect(host.classifyTurnNotification(alpha!.threadId, "sticky-after-ignored-steers")).toEqual({
      kind: "pending",
    });

    // 6b. Once a group flight has a confirmed turnId, postFromCli still succeeds even after a non-steer DM detach.
    currentNowMs = 7_500;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} confirmed flight cli post`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(8));
    const confirmedCliTurn = delivered[7]!;
    await new Promise((resolve) => setImmediate(resolve));
    host.clearStickyReply(alpha!.threadId, { issuedAtMs: 7_600 });
    await host.postFromCli(
      { roomId: room.roomId, content: "Legitimate CLI post during confirmed flight" },
      [],
      alpha!.threadId,
    );
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(alpha!.threadId, confirmedCliTurn.turnId, () => "Already posted via CLI");
    await vi.waitFor(async () =>
      expect(
        (await host.read({ roomId: room.roomId })).messages.map((message) => message.content),
      ).toContain("Legitimate CLI post during confirmed flight"),
    );

    // 7. A deferred explicit turnId steer arriving before startTurn resolves DOES steer once matching turnId lands.
    currentNowMs = 8_000;
    startTurnGate = Promise.withResolvers<void>();
    const entered4 = Promise.withResolvers<void>();
    startTurnEntered = () => entered4.resolve();
    const expectedDeferredTurnId = `turn-timing-${seqTurn + 1}`;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} deferred exact steer`,
    });
    await entered4.promise;
    host.clearStickyReply(alpha!.threadId, {
      issuedAtMs: 7_500,
      steerActiveTurn: true,
      turnId: expectedDeferredTurnId,
    });
    startTurnGate.resolve();
    startTurnGate = null;
    await vi.waitFor(() => expect(delivered).toHaveLength(9));
    const deferredSteeredTurn = delivered[8]!;
    expect(deferredSteeredTurn.turnId).toBe(expectedDeferredTurnId);
    await new Promise((resolve) => setImmediate(resolve));
    await expect(
      host.postFromCli(
        { roomId: room.roomId, content: "Blocked by deferred exact steer" },
        [],
        alpha!.threadId,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(
      alpha!.threadId,
      deferredSteeredTurn.turnId,
      () => "Deferred exact steer reply stays private",
    );
    await vi.waitFor(() =>
      expect(notifications).toContainEqual(
        expect.objectContaining({
          threadId: alpha!.threadId,
          turnId: deferredSteeredTurn.turnId,
          roomId: room.roomId,
          silent: true,
        }),
      ),
    );
    expect(host.classifyTurnNotification(alpha!.threadId, "post-deferred-steer")).toEqual({
      kind: "none",
    });

    // 8. A delayed turnless steer during a pending flight that fails with THREAD_BUSY still detaches sticky.
    currentNowMs = 9_000;
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} rebind before busy`,
    });
    await vi.waitFor(() => expect(delivered).toHaveLength(10));
    activeTurns.delete(alpha!.threadId);
    host.turnCompleted(alpha!.threadId, delivered[9]!.turnId, () => "Rebound sticky at 9000");
    await vi.waitFor(async () =>
      expect(
        (await host.read({ roomId: room.roomId })).messages.map((message) => message.content),
      ).toContain("Rebound sticky at 9000"),
    );

    currentNowMs = 10_000;
    startTurnGate = Promise.withResolvers<void>();
    const entered5 = Promise.withResolvers<void>();
    startTurnEntered = () => entered5.resolve();
    await host.post({
      roomId: room.roomId,
      content: `${formatGroupMemberMentionLink("Alpha", alpha!.memberId)} pending then busy`,
    });
    await entered5.promise;
    // Delayed turnless steer (9_500 >= lastWakeAtMs 9_000, but < pending startedWallMs 10_000).
    host.clearStickyReply(alpha!.threadId, {
      issuedAtMs: 9_500,
      steerActiveTurn: true,
    });
    throwBusyOnce = true;
    startTurnGate.resolve();
    startTurnGate = null;
    await vi.waitFor(() => expect(throwBusyOnce).toBe(false));
    expect(host.classifyTurnNotification(alpha!.threadId, "dm-after-pending-busy")).toEqual({
      kind: "none",
    });
  } finally {
    startTurnGate?.resolve();
    host.close();
  }
});
