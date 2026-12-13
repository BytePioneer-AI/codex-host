import fs, { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject } from "@codexhost/protocol-core";
import { MappingStore } from "@codexhost/mapping-store";
import { harnessIdSchema, hostThreadIdSchema } from "@codexhost/shared-contracts";
import { expect, it, vi } from "vitest";
import { DelegationWatchService } from "../src/delegation-watch.js";
import type { DelegationControlApi } from "../src/delegation-types.js";
import { ExternalThreadRepository } from "../src/external-thread-repository.js";
import { GroupRoomHost } from "../src/group-room-host.js";
import { openNativeRollout } from "../src/native-rollout.js";
import { ThreadHandoffReturns } from "../src/thread-handoff-return.js";

const original = hostThreadIdSchema.parse("original");
const next = hostThreadIdSchema.parse("next");
const latest = hostThreadIdSchema.parse("latest");
const controlTarget = hostThreadIdSchema.parse("control-original");
const controlSource = hostThreadIdSchema.parse("control-source");
const started = Date.now() - 10_000;
const turn = (id: string, time: number): JsonObject => ({
  id,
  status: "completed",
  completedAtMs: time,
  items: [{ type: "agentMessage", phase: "final", text: id }],
});
const params = { sourceThreadId: next, targetThreadId: original };

async function actors(watchApi?: Pick<DelegationControlApi, "read" | "send">) {
  const directory = await mkdtemp(path.join(tmpdir(), "handback-effects-"));
  const links = path.join(directory, "handoffs", "links.json");
  const sessions = path.join(directory, "sessions");
  await mkdir(sessions);
  const nativeHistory = (id: string) => path.join(sessions, id + ".jsonl");
  for (const id of [original, controlTarget])
    await writeFile(
      nativeHistory(id),
      JSON.stringify({ type: "session_meta", payload: { id } }) + "\n",
    );
  const turns = new Map([[next, [turn("first-flight-work", started + 1)]]]);
  const packets: string[] = [];
  const notices: string[] = [];
  const diagnostics: string[] = [];
  const groupWakes: Array<{ threadId: string; context: string }> = [];
  const archived = new Set<string>();
  const busy = new Set<string>();
  let onHistory: ((id: string) => void) | undefined;
  const roomLocks = new Map<string, Promise<unknown>>();
  let beforeReply: (() => Promise<void>) | undefined;
  let onRoomChange: ((roomId: string) => void) | undefined;
  const watches = new DelegationWatchService(
    watchApi ?? {
      read: async ({ threadId }) => ({
        threadId,
        harnessId: "pi",
        status: "running",
        turn: null,
        progress: [],
        result: { availability: "pending" },
      }),
      send: async () => {
        throw Error("Unexpected automatic Turn");
      },
    },
  );
  let fail: "publication" | "after publication" | "mail" | undefined;
  async function openHost() {
    const repository = new ExternalThreadRepository(
      new MappingStore({ directory, diagnose: (message) => diagnostics.push(message) }),
    );
    await repository.initialize();
    const groups = new GroupRoomHost({
      store: repository,
      roomLocks,
      getRole: async () => null,
      getThread: async (threadId) => ({ threadId, harnessId: harnessIdSchema.parse("codex") }),
      createThread: async () => {
        throw Error("Unexpected creation");
      },
      startTurn: async (threadId, context, claimWake) => {
        if (!claimWake()) return null;
        groupWakes.push({ threadId, context });
        return `room-wake-${groupWakes.length}`;
      },
      activeTurn: (threadId) => (busy.has(threadId) ? "active-turn" : undefined),
      changed(id) {
        onRoomChange?.(id);
      },
      diagnose() {},
    });
    const service = new ThreadHandoffReturns({
      repository,
      groups,
      watchRebindRegistry: watches,
      reservations: new Map(),
      local: async () => true,
      history: async (threadId) => {
        const snapshot = {
          threadId,
          cwd: "",
          harnessId: harnessIdSchema.parse("codex"),
          archived: archived.has(threadId),
          busy: busy.has(threadId),
          turns: structuredClone(turns.get(threadId) ?? []),
        };
        onHistory?.(threadId);
        return snapshot;
      },
      children: async () => [],
      nativeRollout: async (id) =>
        (await openNativeRollout(directory, id, nativeHistory(id)))?.file,
      inject: async (_target, packet) => {
        packets.push(packet);
        await beforeReply?.();
        if (fail === "publication") {
          await rename(links, links + ".prior");
          await mkdir(links);
        }
      },
      changed() {
        if (fail === "after publication") throw new Error("Host stopped after publication");
      },
      notify: async (_source, _target, operationId) => {
        if (fail === "mail") throw new Error("Mailbox storage unavailable");
        notices.push(operationId);
      },
      diagnose() {},
    });
    return {
      service,
      repository,
      groups,
      close: async () => {
        await service.stopRecovery();
        groups.close();
        await repository.close();
      },
    };
  }
  let host = await openHost();
  await host.service.link({
    sourceThreadId: original,
    targetThreadId: next,
    createdAtMs: started,
    provider: "example-plugin",
  });
  return {
    directory,
    nativeHistory,
    busy,
    observeHistory(listener: (id: string) => void) {
      onHistory = listener;
    },
    archived,
    roomLocks,
    get repository() {
      return host.repository;
    },
    setBeforeReply(fn: () => Promise<void>) {
      beforeReply = fn;
    },
    onRoomChange(fn?: (id: string) => void) {
      onRoomChange = fn;
    },
    get service() {
      return host.service;
    },
    get groups() {
      return host.groups;
    },
    watches,
    packets,
    notices,
    diagnostics,
    groupWakes,
    turns,
    failAt(value?: typeof fail) {
      fail = value;
    },
    async restart() {
      await host.close();
      if (fail === "publication") {
        await rm(links, { recursive: true });
        await rename(links + ".prior", links);
      }
      fail = undefined;
      host = await openHost();
    },
    async close() {
      watches.close();
      await host.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

it.each(["current", "legacy"] as const)(
  "retires an accepted %s journal without replaying its progress in the next head's packet",
  async (format) => {
    const h = await actors();
    try {
      h.failAt("publication");
      await expect(h.service.handback(params)).rejects.toThrow("was injected");
      if (format === "legacy") {
        const storeDir = path.join(h.directory, "handoffs");
        const journal = path.join(
          storeDir,
          (await readdir(storeDir)).find((name) => name.startsWith("pending-return-"))!,
        );
        const value = JSON.parse(await readFile(journal, "utf8"));
        delete value.context.includedProgress;
        delete value.context.finishEffects;
        delete value.context.previewRevision;
        await writeFile(journal, JSON.stringify(value));
      }
      await h.restart();
      const advanced = Date.now();
      h.turns.set(latest, [turn("last-flight-work", advanced + 1)]);
      await h.service.link({
        sourceThreadId: next,
        targetThreadId: latest,
        createdAtMs: advanced,
        provider: "example-plugin",
      });
      await expect(h.service.handback(params)).rejects.toMatchObject({ code: "CONFLICT" });
      const request = { sourceThreadId: latest, targetThreadId: original };
      const preview = await h.service.preview(request);
      expect(preview.handoffReturn.preview).toContain("last-flight-work");
      expect(preview.handoffReturn.preview).not.toContain("first-flight-work");
      expect((await h.service.chain({ threadId: original })).headThreadId).toBe(latest);
      await h.service.handback({ ...request, previewRevision: preview.previewRevision });
      expect(h.packets).toEqual([
        expect.stringContaining("first-flight-work"),
        preview.handoffReturn.preview,
      ]);
      expect(
        (await h.service.chain({ threadId: original })).links.filter((l) => l.kind === "return"),
      ).toMatchObject([{ sourceThreadId: latest, targetThreadId: original }]);
      await h.restart();
      const [evidence] = await h.repository.listSupersededThreadHandoffReturns(original);
      expect(evidence).toMatchObject({
        handoffReturn: { sourceThreadId: next, preview: h.packets[0] },
        receipt: {},
      });
    } finally {
      await h.close();
    }
  },
);

it.each(["publication", "after publication"] as const)(
  "keeps accepted progress and effects pending on an archived target after a fault at %s",
  async (fault) => {
    const h = await actors();
    try {
      const request = { ...params, rebindWatches: true };
      await h.watches.watch({ threadId: "child", notifyThreadId: next, timeoutMs: 60_000 });
      h.failAt(fault);
      await expect(h.service.handback(request)).rejects.toThrow();
      await h.restart();
      h.archived.add(original);
      await expect(h.service.handback(request)).rejects.toThrow(/unarchive|restore.*archived/i);
      expect((await h.watches.watches()).watches).toMatchObject([
        { threadId: "child", notifyThreadId: next },
      ]);
      expect(h.notices).toEqual([]);
      expect(h.packets).toHaveLength(1);
      expect((await h.service.chain({ threadId: original })).headThreadId).toBe(
        fault === "publication" ? next : original,
      );
      h.archived.delete(original);
      expect((await h.service.handback(request)).reboundWatches).toMatchObject([
        { threadId: "child" },
      ]);
      expect(h.packets).toHaveLength(1);
    } finally {
      await h.close();
    }
  },
);

it("requires a recoverable native rollout before dispatch and retries once the target history is readable", async () => {
  const h = await actors();
  try {
    const preview = await h.service.preview(params);
    const request = { ...params, previewRevision: preview.previewRevision };
    const file = h.nativeHistory(original);
    await rename(file, file + ".offline");
    await expect(h.service.handback(request)).rejects.toMatchObject({
      code: "RUNTIME_UNREACHABLE",
      details: { retryable: true },
    });
    expect(h.packets).toHaveLength(0);
    expect(await h.repository.getPendingThreadHandoffReturn(original)).toBeUndefined();
    expect((await h.service.chain({ threadId: original })).headThreadId).toBe(next);
    await rename(file + ".offline", file);
    await h.service.handback(request);
    expect(h.packets).toEqual([preview.handoffReturn.preview]);
  } finally {
    await h.close();
  }
});

it("refuses a requested seat transfer before injection if the room store becomes unreadable", async () => {
  const h = await actors();
  try {
    const { room } = await h.groups.create({
      title: "Room",
      defaultCwd: "/workspace",
      members: [{ kind: "existing", threadId: original }],
    });
    await h.groups.rebindMember({
      roomId: room.roomId,
      memberId: room.members[0]!.memberId,
      threadId: next,
    });
    const preview = await h.service.preview(params);
    expect(preview.canRebindGroupMembers).toBe(true);
    const store = path.join(h.directory, "groups");
    await rename(store, store + ".offline");
    await writeFile(store, "unreadable room store");
    const request = { ...params, previewRevision: preview.previewRevision };
    await expect(h.service.handback({ ...request, rebindGroupMembers: true })).rejects.toThrow(
      /group.*seat|group.*room/i,
    );
    expect(h.packets).toHaveLength(0);
    expect(await h.repository.getPendingThreadHandoffReturn(original)).toBeUndefined();
    expect((await h.service.chain({ threadId: original })).headThreadId).toBe(next);
    await expect(
      h.service.handback({ ...request, rebindGroupMembers: false }),
    ).resolves.toMatchObject({ threadId: original });
  } finally {
    await h.close();
  }
});

it("rejects an intermediate Turn that can finish while the Host is reading the last leg", async () => {
  const h = await actors();
  try {
    h.turns.set(latest, [turn("last-leg", started + 4)]);
    await h.service.link({
      sourceThreadId: next,
      targetThreadId: latest,
      createdAtMs: started + 2,
      provider: "example-plugin",
    });
    const request = { sourceThreadId: latest, targetThreadId: original };
    const preview = await h.service.preview(request);
    let reads = 0;
    h.observeHistory((id) => {
      if (id !== latest) return;
      if (++reads === 1) h.busy.add(next);
      if (reads === 2) {
        h.busy.delete(next);
        h.turns.get(next)!.push(turn("more-middle-work", started + 5));
      }
    });
    await expect(
      h.service.handback({ ...request, previewRevision: preview.previewRevision }),
    ).rejects.toMatchObject({ code: "THREAD_BUSY" });
    expect(h.packets).toHaveLength(0);
    h.busy.delete(next);
    h.observeHistory(() => {});
    if (!h.turns.get(next)!.some((row) => row.id === "more-middle-work"))
      h.turns.get(next)!.push(turn("more-middle-work", started + 5));
    const updated = await h.service.preview(request);
    expect(updated.handoffReturn.preview).toContain("more-middle-work");
    await expect(
      h.service.handback({ ...request, previewRevision: updated.previewRevision }),
    ).resolves.toMatchObject({ threadId: original });
  } finally {
    await h.close();
  }
});

it("only restores published delivery at startup and never starts another injection", async () => {
  const h = await actors();
  try {
    h.turns.set(controlSource, [turn("control-work", started + 1)]);
    await h.service.link({
      sourceThreadId: controlTarget,
      targetThreadId: controlSource,
      createdAtMs: started,
      provider: "example-plugin",
    });
    h.failAt("mail");
    await expect(
      h.service.handback({ sourceThreadId: controlSource, targetThreadId: controlTarget }),
    ).rejects.toThrow("was published");
    const published = (await h.repository.getPendingThreadHandoffReturn(controlTarget))!;
    h.failAt("publication");
    await expect(h.service.handback(params)).rejects.toThrow("was injected");
    await h.restart();
    await h.service.startRecovery();
    expect(h.notices).toEqual([published.operationId]);
    expect((await h.service.chain({ threadId: original })).headThreadId).toBe(next);
    // An unpublished accepted packet still needs confirmation before changing the head.
    h.failAt("mail");
    await expect(h.service.handback(params)).rejects.toThrow("was published");
    await h.restart();
    expect(h.notices).toEqual([published.operationId]);
    await h.service.startRecovery();
    expect(h.notices).toHaveLength(2);
    expect(h.packets).toHaveLength(2);
    expect((await h.service.chain({ threadId: original })).headThreadId).toBe(original);
  } finally {
    await h.close();
  }
});

it.each(["after publication", "mail"] as const)(
  "resumes only the published return's unfinished effects following a fault at %s",
  async (fault) => {
    const h = await actors();
    try {
      const request = { ...params, rebindWatches: true };
      await h.watches.watch({
        threadId: "original-child",
        notifyThreadId: next,
        timeoutMs: 60_000,
      });
      h.failAt(fault);
      await expect(h.service.handback(request)).rejects.toThrow();
      await h.restart();
      expect((await h.service.chain({ threadId: original })).headThreadId).toBe(original);
      await h.watches.watch({ threadId: "new-child", notifyThreadId: next, timeoutMs: 60_000 });
      const recovered = await h.service.handback(request);
      expect(recovered.reboundWatches).toMatchObject([{ threadId: "original-child" }]);
      const state = await h.watches.watches();
      expect(state.watches).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ threadId: "original-child", notifyThreadId: original }),
          expect.objectContaining({ threadId: "new-child", notifyThreadId: next }),
        ]),
      );
      expect(h.notices).toEqual([expect.stringMatching(/^[a-f0-9-]{36}$/u)]);
      expect(h.packets).toHaveLength(1);
    } finally {
      await h.close();
    }
  },
);

async function bindFormerSeat(h: Awaited<ReturnType<typeof actors>>, title: string) {
  const { room } = await h.groups.create({
    title,
    defaultCwd: "/workspace",
    members: [{ kind: "existing", threadId: original }],
  });
  const seat = { roomId: room.roomId, memberId: room.members[0]!.memberId };
  await h.groups.rebindMember({ ...seat, threadId: next });
  return seat;
}

it.each(["still bound", "removed"] as const)(
  "checks the saved seat is %s when replaying a committed room write without its checkpoint",
  async (state) => {
    const h = await actors();
    try {
      const seat = await bindFormerSeat(h, "Former seat");
      let journal: string | undefined;
      h.setBeforeReply(async () => {
        const directory = path.join(h.directory, "handoffs");
        const name = (await readdir(directory)).find((file) => file.startsWith("pending-return-"));
        if (!name) throw new Error("Expected a prepared handback journal");
        journal = path.join(directory, name);
        const checkpoint = journal;
        h.onRoomChange((id) => {
          if (id !== seat.roomId) return;
          h.onRoomChange();
          renameSync(checkpoint, checkpoint + ".prior");
          mkdirSync(checkpoint);
        });
      });
      const request = { ...params, rebindGroupMembers: true };
      await expect(h.service.handback(request)).rejects.toThrow("was published");
      const rebound = (await h.groups.get({ roomId: seat.roomId })).room!;
      expect(rebound.members[0]).toMatchObject({
        threadId: original,
        handbackOperationId: expect.any(String),
      });
      await rm(journal!, { recursive: true });
      await rename(journal! + ".prior", journal!);
      if (state === "removed") await h.groups.removeMember(seat);
      const saved = (await h.groups.get({ roomId: seat.roomId })).room!;
      await h.restart();
      const result = await h.service.handback(request);
      if (state === "removed") {
        expect(result.reboundGroups ?? []).toEqual([]);
        expect(result.groupRebindFailures).toMatchObject([
          { ...seat, message: expect.stringMatching(/seat changed/i) },
        ]);
      } else {
        expect(result.reboundGroups).toMatchObject([seat]);
        expect(result.groupRebindFailures ?? []).toEqual([]);
      }
      expect((await h.groups.get({ roomId: seat.roomId })).room).toEqual(saved);
      expect(h.packets).toHaveLength(1);
    } finally {
      await h.close();
    }
  },
);

it("rebinds a healthy room immediately and retries only the earlier failed room rename", async () => {
  const child = "review-child";
  const wakes: string[] = [];
  let done = false;
  const h = await actors({
    read: async ({ threadId }) => ({
      threadId,
      harnessId: "pi",
      status: threadId === child && !done ? "running" : "completed",
      turn: null,
      progress: [],
      result: { availability: "pending" },
    }),
    send: async ({ threadId }) => {
      wakes.push(threadId);
      return {
        threadId,
        turnId: "child-wake",
        harnessId: "pi",
        status: "running",
        next: { read: "read", wait: "wait" },
      };
    },
  });
  try {
    await h.watches.watch({ threadId: child, notifyThreadId: next, timeoutMs: 60_000 });
    await bindFormerSeat(h, "First candidate");
    await bindFormerSeat(h, "Second candidate");
    const [unavailable, healthy] = await h.repository.listGroupRooms();
    const file = path.join(h.directory, "groups", unavailable!.roomId + ".json");
    const request = { ...params, rebindGroupMembers: true, rebindWatches: true };
    const realRename = fs.rename;
    const fault = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === file && typeof from === "string" && from.startsWith(file + ".tmp-"))
        await rm(from);
      return realRename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await expect(h.service.handback(request)).rejects.toThrow(/was published.*ENOENT/u);
      expect(JSON.parse(await readFile(file, "utf8")).members[0].threadId).toBe(next);
      done = true;
      h.watches.nudge(child);
      await vi.waitFor(() => expect(wakes).toHaveLength(1));
      expect(wakes).toEqual([original]);
      const pending = await h.repository.getPendingThreadHandoffReturn(original);
      expect(pending?.effects).toMatchObject({
        watches: { reboundWatches: [{ threadId: child }] },
        notice: true,
      });
      expect(h.notices).toEqual([pending!.operationId]);
    } finally {
      fault.mockRestore();
      syncBuiltinESMExports();
    }
    const alreadySaved = (await h.groups.get({ roomId: healthy!.roomId })).room!;
    expect(alreadySaved.members[0]).toMatchObject({
      threadId: original,
      handbackOperationId: expect.any(String),
    });
    expect(
      (await h.repository.getPendingThreadHandoffReturn(original))?.effects?.groups,
    ).toBeUndefined();
    expect((await h.groups.get({ roomId: unavailable!.roomId })).room?.members[0]?.threadId).toBe(
      next,
    );
    await h.restart();
    const result = await h.service.handback(request);
    expect(result.reboundGroups?.map((s) => s.roomId)).toEqual([
      unavailable!.roomId,
      healthy!.roomId,
    ]);
    expect(result.groupRebindFailures ?? []).toEqual([]);
    expect(result.reboundWatches).toMatchObject([{ threadId: child }]);
    expect(h.notices).toHaveLength(1);
    expect((await h.groups.get({ roomId: healthy!.roomId })).room).toEqual(alreadySaved);
    expect((await h.groups.get({ roomId: unavailable!.roomId })).room?.members[0]?.threadId).toBe(
      original,
    );
    expect(h.packets).toHaveLength(1);
  } finally {
    await h.close();
  }
});

it("carries a queued room wake to the restored Thread when the post-rename cache probe fails", async () => {
  const h = await actors();
  try {
    const seat = await bindFormerSeat(h, "Restored");
    const file = path.join(h.directory, "groups", seat.roomId + ".json");
    h.busy.add(next);
    const queued = await h.groups.post({
      roomId: seat.roomId,
      targetMemberIds: [seat.memberId],
      content: "Finish the pending review",
    });
    expect(queued.room.pendingWakes).toMatchObject([{ memberId: seat.memberId }]);
    expect(h.groupWakes).toHaveLength(0);
    h.busy.delete(next);

    const realStat = fs.stat;
    let failed = false;
    const probe = vi.spyOn(fs, "stat").mockImplementation((candidate, options) => {
      if (!failed && candidate === file) {
        const row = JSON.parse(readFileSync(file, "utf8")).members[0];
        if (row.threadId === original && row.handbackOperationId) {
          failed = true;
          throw Object.assign(new Error("Synthetic room cache EIO"), { code: "EIO" });
        }
      }
      return realStat(candidate, options);
    });
    syncBuiltinESMExports();
    try {
      const result = await h.service.handback({ ...params, rebindGroupMembers: true });
      expect(result.reboundGroups).toMatchObject([seat]);
    } finally {
      probe.mockRestore();
      syncBuiltinESMExports();
    }
    expect(failed).toBe(true);
    expect(h.diagnostics).toContainEqual(expect.stringMatching(/Synthetic room cache EIO/u));
    await vi.waitFor(() =>
      expect(h.groupWakes).toEqual([
        { threadId: original, context: expect.stringContaining("Finish the pending review") },
      ]),
    );
    await vi.waitFor(async () =>
      expect((await h.groups.get({ roomId: seat.roomId })).room?.members[0]).toMatchObject({
        threadId: original,
        lastDeliveredSeq: queued.message.seq,
      }),
    );
    expect(h.packets).toHaveLength(1);
  } finally {
    await h.close();
  }
});

it("recovery preserves a manual replacement and ignores group seats created after publication", async () => {
  const h = await actors();
  try {
    const existing = await bindFormerSeat(h, "Existing");
    h.failAt("after publication");
    const request = { ...params, rebindGroupMembers: true };
    await expect(h.service.handback(request)).rejects.toThrow();
    await h.restart();
    const newer = await bindFormerSeat(h, "New");
    await h.groups.rebindMember({ ...existing, threadId: latest });
    const result = await h.service.handback(request);
    expect(result.reboundGroups ?? []).toEqual([]);
    expect(result.groupRebindFailures).toMatchObject([{ ...existing }]);
    for (const [seat, expected] of [
      [existing, latest],
      [newer, next],
    ] as const)
      expect((await h.groups.get(seat)).room?.members[0]?.threadId).toBe(expected);
  } finally {
    await h.close();
  }
});

it("does not rebind a seat after a different connection advances the chain while its room lock is held", async () => {
  const h = await actors();
  const busy = Promise.withResolvers<void>();
  try {
    const { room } = await h.groups.create({
      title: "Room",
      defaultCwd: "/workspace",
      members: [{ kind: "existing", threadId: original }],
    });
    await h.groups.rebindMember({
      roomId: room.roomId,
      memberId: room.members[0]!.memberId,
      threadId: next,
    });
    h.roomLocks.set(room.roomId, busy.promise);
    const returning = h.service.handback({ ...params, rebindGroupMembers: true });
    try {
      await vi.waitFor(() => expect(h.roomLocks.get(room.roomId)).not.toBe(busy.promise));
      await h.repository.linkThreadHandoff({
        sourceThreadId: next,
        targetThreadId: latest,
        provider: "example-plugin",
        createdAtMs: Date.now() + 1,
      });
    } finally {
      busy.resolve();
    }
    await expect(returning).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await h.groups.get({ roomId: room.roomId })).room?.members[0]?.threadId).toBe(next);
  } finally {
    busy.resolve();
    await h.close();
  }
});

it("freezes newly registered watches at injection acceptance and keeps later subscriptions with the source", async () => {
  const h = await actors();
  try {
    h.setBeforeReply(async () => {
      await h.watches.watch({
        threadId: "registered-during-injection",
        notifyThreadId: next,
        timeoutMs: 60_000,
      });
    });
    h.failAt("after publication");
    const request = { ...params, rebindWatches: true };
    await expect(h.service.handback(request)).rejects.toThrow();
    await h.restart();
    await h.watches.watch({
      threadId: "registered-after-publication",
      notifyThreadId: next,
      timeoutMs: 60_000,
    });
    const result = await h.service.handback(request);
    expect(result.reboundWatches).toMatchObject([{ threadId: "registered-during-injection" }]);
    expect((await h.watches.watches()).watches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ threadId: "registered-after-publication", notifyThreadId: next }),
      ]),
    );
  } finally {
    await h.close();
  }
});

it("requires a fresh confirmation to supersede an accepted return when the same source is still head", async () => {
  const h = await actors();
  try {
    const first = await h.service.preview(params);
    h.failAt("publication");
    await expect(
      h.service.handback({ ...params, previewRevision: first.previewRevision }),
    ).rejects.toThrow("was injected");
    await h.restart();
    await h.service.link({
      sourceThreadId: original,
      targetThreadId: latest,
      createdAtMs: started - 100,
      provider: "example-plugin",
    });
    h.turns.get(next)!.push(turn("later-work-on-same-head", Date.now()));
    await expect(
      h.service.handback({ ...params, previewRevision: first.previewRevision }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(h.service.handback(params)).rejects.toMatchObject({ code: "CONFLICT" });
    const fresh = await h.service.preview(params);
    expect(fresh.handoffReturn.preview).toContain("later-work-on-same-head");
    expect(fresh.handoffReturn.preview).not.toContain("first-flight-work");
    await h.service.handback({ ...params, previewRevision: fresh.previewRevision });
    expect(h.packets).toHaveLength(2);
  } finally {
    await h.close();
  }
});
